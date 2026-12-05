// Supabase Edge Function: order-agent
//
// Holds the LLM API key server-side and turns one customer utterance into
// (a) a natural-language reply and (b) the FULL updated structured order.
//
// The client sends a cafeId, NOT a menu — this function fetches that café's
// PUBLISHED, available products itself (same query shape the RLS policy on
// menu_items enforces: `status = 'published'`) and is the only source of
// truth for valid items/options fed to the model. This means the AI can
// never be steered into recommending or pricing another café's products (or
// draft/unpublished ones) no matter what a client sends — the café is
// resolved and the product list is built entirely server-side.
import { createClient } from "jsr:@supabase/supabase-js@2";

// Inlined (rather than imported from ../_shared/cors.ts) so this file is
// self-contained and can be pasted directly into the Supabase Dashboard's
// Edge Function editor, which doesn't resolve cross-function relative
// imports the way `supabase functions deploy` does.
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  // x-request-id: the app sends one per request so its logs and these match.
  // Browsers only allow custom request headers that are listed here, so this
  // function must be deployed BEFORE a web build that sends it.
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-request-id",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

/** Per-request stage timing. Logged server-side (numbers only — never
 * transcript/order content) on every request so the Supabase function logs
 * show a latency breakdown for real traffic. Also echoed back in the
 * response body as `_timing`, but only when the caller sends
 * `x-debug-timing: 1` — normal client requests never see this field. */
export class RequestTimer {
  private readonly id: string;
  private readonly t0: number;
  private marks: { label: string; atMs: number }[] = [];

  get requestId(): string {
    return this.id;
  }

  constructor(id: string) {
    this.id = id;
    this.t0 = performance.now();
  }

  mark(label: string) {
    this.marks.push({ label, atMs: Math.round(performance.now() - this.t0) });
  }

  summary(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const m of this.marks) out[m.label] = m.atMs;
    return out;
  }

  log() {
    console.log(`[order-agent ${this.id}]`, JSON.stringify(this.summary()));
  }
}

type Provider = "gemini" | "groq";

const LLM_PROVIDER = (Deno.env.get("LLM_PROVIDER") ?? "gemini") as Provider;
const LLM_API_KEY = Deno.env.get("LLM_API_KEY");
const LLM_MODEL =
  Deno.env.get("LLM_MODEL") ??
  (LLM_PROVIDER === "groq" ? "openai/gpt-oss-120b" : "gemini-3.6-flash");

interface PricedOption {
  name: string;
  priceDelta: number;
}

interface MenuItem {
  id: string;
  name: string;
  description: string;
  category: string;
  basePrice: number;
  popular: boolean;
  imageUrl?: string | null;
  available?: boolean;
  sizes: PricedOption[];
  milkOptions: PricedOption[];
  temperatureOptions: string[];
  decafAvailable: boolean;
  modifiers: PricedOption[];
  allergens: string[];
  dietaryTags: string[];
}

interface Menu {
  cafeName: string;
  items: MenuItem[];
  /** The café's id exactly as the database stores it. Rate-limit keys use
   * this, never the caller's spelling (Postgres accepts one UUID in many). */
  canonicalId?: string;
}

interface OrderItemIn {
  id?: string;
  menuItemId: string;
  name?: string;
  quantity: number;
  size?: string | null;
  milk?: string | null;
  temperature?: string | null;
  decaf?: boolean;
  modifiers?: string[];
  specialRequest?: string | null;
}

interface RequestBody {
  cafeId: string;
  transcript: string;
  currentOrder: { items: OrderItemIn[]; status?: string };
  history: { role: "customer" | "assistant"; text: string }[];
}

interface LlmToolResult {
  reply: string;
  needsClarification: boolean;
  order: { items: OrderItemIn[]; removedItemIds?: string[] };
  mentionedItemIds?: string[];
}

// The AI provider didn't answer in time. Unlike "didn't catch that", saying
// the same words again is fine — the problem was on our side, not theirs.
const TIMEOUT_REPLY =
  "Sorry, that took too long on my side. Could you try that again?";

// Distinct wording per failure (H2): before, auth problems, provider outages
// and unreadable model answers all told the customer "didn't catch that",
// which sent them round in circles repeating themselves to no effect.
// "Didn't catch that" is now only for the catch-all below.
const AUTH_REPLY =
  "I can't take orders right now — something's wrong on our side. Please ask a member of staff for help.";
const UPSTREAM_REPLY =
  "I'm having trouble reaching my ordering service. Please try again in a moment.";
const TRUNCATED_REPLY =
  "That was a lot for me to work out at once. Could you order it in smaller steps?";
const MALFORMED_REPLY =
  "Sorry, I got my wires crossed on that one. Could you say it again?";

const FALLBACK_REPLY =
  "Sorry, I didn't quite catch that. Could you say that again?";

// Shown when the LLM provider itself is throttling us (HTTP 429) — a
// different problem from "didn't understand", and repeating the same words
// won't help, so the customer shouldn't be told to.
const RATE_LIMITED_REPLY =
  "I'm a little busy right now — give me a few seconds and try that again.";

// ---------------------------------------------------------------------------
// What the model is actually shown.
//
// The model doesn't need the raw menu rows: product photo URLs, `available`
// flags, empty option lists and 36-character UUIDs (repeated in the menu,
// twice in the tool schema, and in the current order) are pure token cost —
// and tokens are what the provider's per-minute limit counts. On Groq's
// free tier (8,000 tokens/minute) an untrimmed request was ~7k tokens, so
// only about one request per minute succeeded and everything else came
// back as a generic "didn't catch that". So the prompt gets a compact menu
// with short ids (m1, m2, ...), and every id the model returns is mapped
// straight back to the real menu id BEFORE any validation — nothing
// downstream ever sees a short id.
// ---------------------------------------------------------------------------

export interface PromptMenu {
  cafeName: string;
  items: Record<string, unknown>[];
}

export interface PromptMenuBundle {
  promptMenu: PromptMenu;
  /** The short ids, in menu order — the enum the tool schema allows. */
  shortIds: string[];
  idByShort: Map<string, string>;
  shortById: Map<string, string>;
}

export function buildPromptMenu(menu: Menu): PromptMenuBundle {
  const idByShort = new Map<string, string>();
  const shortById = new Map<string, string>();

  const items = menu.items.map((item, i) => {
    const short = `m${i + 1}`;
    idByShort.set(short, item.id);
    shortById.set(item.id, short);

    const out: Record<string, unknown> = {
      id: short,
      name: item.name,
      category: item.category,
      basePrice: item.basePrice,
    };
    if (item.popular) out.popular = true;
    if (item.description) out.description = item.description;
    // Option NAMES only: the model never states or computes prices (the
    // app prices everything from the real menu), so per-option price
    // deltas would just be tokens. Names are what validateAndEnrich
    // matches against.
    const names = (opts?: PricedOption[]) => (opts ?? []).map((o) => o.name);
    if (item.sizes?.length) out.sizes = names(item.sizes);
    if (item.milkOptions?.length) out.milkOptions = names(item.milkOptions);
    if (item.temperatureOptions?.length) out.temperatureOptions = item.temperatureOptions;
    if (item.decafAvailable) out.decafAvailable = true;
    if (item.modifiers?.length) out.modifiers = names(item.modifiers);
    if (item.allergens?.length) out.allergens = item.allergens;
    if (item.dietaryTags?.length) out.dietaryTags = item.dietaryTags;
    return out;
  });

  return {
    promptMenu: { cafeName: menu.cafeName, items },
    shortIds: [...idByShort.keys()],
    idByShort,
    shortById,
  };
}

/** The customer's current order, with menu ids in the same short form the
 * model sees in the menu. Ids it doesn't recognise pass through unchanged. */
export function shortenOrderIds(
  order: RequestBody["currentOrder"],
  shortById: Map<string, string>,
): RequestBody["currentOrder"] {
  return {
    ...order,
    items: (order?.items ?? []).map((item) => ({
      ...item,
      menuItemId: shortById.get(item.menuItemId) ?? item.menuItemId,
    })),
  };
}

/** Maps every menu id in the model's reply back to the real one. A short id
 * that isn't in the map (hallucinated) passes through untouched and is then
 * dropped by validateAndEnrich / validateMentionedItemIds like any other
 * unknown id. */
export function restoreResultIds(
  result: LlmToolResult,
  idByShort: Map<string, string>,
): LlmToolResult {
  return {
    ...result,
    order: {
      ...result.order,
      items: (result.order?.items ?? []).map((item) => ({
        ...item,
        menuItemId: idByShort.get(item.menuItemId) ?? item.menuItemId,
      })),
    },
    mentionedItemIds: Array.isArray(result.mentionedItemIds)
      ? result.mentionedItemIds.map((id) => idByShort.get(id) ?? id)
      : undefined,
  };
}

/** Milliseconds to wait per a `Retry-After` header (seconds), or null when
 * absent/unusable. */
export function retryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.round(seconds * 1000);
}

/** Only a short, provider-suggested wait is worth blocking a customer on. */
const MAX_RATE_LIMIT_RETRY_WAIT_MS = 2500;

/** Hard ceiling on one whole LLM exchange (every attempt, including the
 * optional-params retry and a short 429 wait, plus reading the body). A hung
 * provider must not hold the customer's turn open: the app gives up on this
 * function at 20s (LlmOrderAgentService.requestTimeout), so this has to be
 * comfortably below that and still above a normal slow turn (~5-9s). */
export const LLM_TIMEOUT_MS = 12_000;

/** Output budget for the first attempt, and the one retry after a
 * "length" cut-off. Reasoning tokens count against this, so 1024 can be
 * spent entirely on thinking for a complicated order; the retry roughly
 * doubles it. Kept modest because completion tokens also count toward the
 * provider's per-minute token limit. */
export const TRUNCATION_RETRY_MAX_TOKENS = 2048;

/** Caps on what the CLIENT sends us, applied before it reaches the model
 * (H4). The app already sends at most 12 prior turns, but each turn's text is
 * unbounded and every request re-sends all of them — so a long order, or one
 * pasted blob, silently eats the per-minute token budget. */
export const MAX_HISTORY_TURNS_TO_LLM = 8;
export const MAX_HISTORY_TURN_CHARS = 400;
export const MAX_TRANSCRIPT_CHARS = 600;

export function trimHistory(history: RequestBody["history"] | undefined): RequestBody["history"] {
  if (!Array.isArray(history)) return [];
  return history
    .filter((h) => h && typeof h.text === "string" && (h.role === "customer" || h.role === "assistant"))
    .slice(-MAX_HISTORY_TURNS_TO_LLM)
    .map((h) => ({ role: h.role, text: h.text.slice(0, MAX_HISTORY_TURN_CHARS) }));
}

/** Why an LLM exchange produced no usable answer. Only ever a coarse label:
 * nothing from the provider's response (which can echo request details) is
 * passed on to the client. */
export type LlmFailure = "timeout" | "rate_limited" | "auth" | "malformed" | "truncated" | "upstream";

export function isTimeoutError(err: unknown): boolean {
  return err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
}

export function failureFromStatus(status: number): LlmFailure {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403) return "auth";
  return "upstream";
}

interface LlmDebug {
  info?: unknown;
  /** The provider throttled the request (HTTP 429). */
  rateLimited?: boolean;
  /** Coarse reason the exchange failed; drives the client-facing errorCode. */
  failure?: LlmFailure;
  /** Token counts the provider reported, summed over every attempt this turn. */
  usage?: TokenUsage;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

/** Token accounting (H4). The provider limit that actually bites is tokens
 * PER MINUTE (8k on Groq's free tier), so every turn logs what it spent: it
 * shows how many turns/minute the current menu size really allows and when
 * reasoning is eating the output budget. Only counts — never any content. */
export function recordUsage(data: unknown, debugRef: LlmDebug | undefined, timer: RequestTimer) {
  const u = (data as { usage?: Record<string, any> } | null)?.usage;
  if (!u) return;
  const add: TokenUsage = {
    promptTokens: Number(u.prompt_tokens) || 0,
    completionTokens: Number(u.completion_tokens) || 0,
    reasoningTokens: Number(u.completion_tokens_details?.reasoning_tokens) || 0,
    totalTokens: Number(u.total_tokens) || 0,
  };
  if (debugRef) {
    const prev = debugRef.usage;
    debugRef.usage = prev
      ? {
        promptTokens: prev.promptTokens + add.promptTokens,
        completionTokens: prev.completionTokens + add.completionTokens,
        reasoningTokens: prev.reasoningTokens + add.reasoningTokens,
        totalTokens: prev.totalTokens + add.totalTokens,
      }
      : add;
  }
  console.log(
    `[order-agent ${timer.requestId}] tokens prompt=${add.promptTokens} completion=${add.completionTokens} reasoning=${add.reasoningTokens} total=${add.totalTokens}`,
  );
}

interface PromptInputs {
  menu: PromptMenu;
  shortIds: string[];
  order: RequestBody["currentOrder"];
}

const TOOL_NAME = "update_order";
const TOOL_DESCRIPTION = "Reply to the customer and set the full, updated order state.";

export function buildSystemPrompt(menu: PromptMenu, currentOrder: RequestBody["currentOrder"]): string {
  return `You are a friendly, knowledgeable barista working the order counter at ${menu.cafeName}.
Customers speak to you naturally. Your job each turn is to:
1. Understand what they want (a question, an item to add, a change, a removal, or a confirmation).
2. Reply the way a real barista would: warm, brief, natural — not robotic.
3. Call the ${TOOL_NAME} tool with the FULL, correct order state after applying any change.

Reply length — this is spoken out loud to someone standing at a counter, not read on a screen, so keep it short:
- One short sentence. Never more than ~15 words unless the customer explicitly asked for detail (e.g. "what's in the mocha?").
- Don't repeat the whole order back after every single change — the customer can already see it on screen. Just confirm what changed ("Got it, one oat latte" not "Your order now has one oat latte, would you like anything else with your order today?").
- No filler pleasantries ("Great choice!", "Wonderful!", "Of course, right away!") — acknowledge and move on.
- Only read back the full order when the customer actually asks for it or is confirming the whole thing before payment.

Showing items on screen — set mentionedItemIds to the ids of whichever menu items your reply is actually about this turn (recommending, describing, or answering a question about them) — the app shows an informational picture/name/description/price card for each one under your reply. It is NOT the order (the customer's actual order is shown separately), so this is only what makes your answer feel visual, not just spoken:
- Answering "what's popular?" → every popular item you mention.
- "Do you have oat milk lattes?" / describing one specific item → just that item.
- Merely adding, changing or removing an item the customer already asked for by name ("one oat latte please", "make it large") → empty array; the order summary already shows it. Never list an item just because it is in the current order.
- A pure yes/no, a clarifying question, or a reply that isn't about any specific item(s) → empty array.
- Never list more than 4 — pick the most relevant ones if more would qualify.

Hard rules — never break these:
- Only ever reference items, sizes, milk options, temperatures, modifiers and decaf availability that literally appear in the MENU json below, matched by id. Never invent a product, option or price.
- If the customer asks for something not on the menu, or an option a specific item doesn't support (e.g. oat milk on an item with no milkOptions, or decaf on an item where decafAvailable is false), do NOT add or change it. Explain what's actually available instead, and leave the order for that item unchanged.
- If it's ambiguous which order item the customer means (e.g. "make it large" and there are two drinks in the order), ask a short clarifying question, set needsClarification true, and leave the order unchanged.
- If you can't understand the request at all, say so briefly and ask them to repeat it; leave the order unchanged.
- Never invent or state a price yourself — prices are computed by the app from menu data, not by you.
- "Another one" / "same again" means add another of the most recently discussed matching item (increase quantity if identical, otherwise add a new line).
- Pure questions ("what's popular", "what's in that", "how much is my order") must NOT change the order — answer in reply and return the order exactly as it was.
- Always call ${TOOL_NAME} with the complete current list of items (not a diff) — including ones you didn't just change. Return every CURRENT ORDER line with its \`id\` (changed or not); leave \`id\` out only for brand-new lines.
- Never drop a CURRENT ORDER line unless the customer asked to remove or replace it. When they do, leave that line out of items AND put its id in order.removedItemIds (otherwise removedItemIds is an empty list). Changing a line (size, milk, quantity, ...) is NOT a removal: return it with the same id.
- Never say you added, changed or removed something the order doesn't reflect. If you can't do what was asked, say so and leave the order as it was.
- If the customer adds a special request that isn't one of the menu's structured options (e.g. "extra hot", "light ice", "no whip", "cup with a lid"), capture it verbatim in that item's specialRequest field instead of dropping it or inventing a matching modifier. Don't put anything in specialRequest that's actually one of the menu's real sizes/milk/temperature/modifiers — use the proper field for those.

MENU (json):
${JSON.stringify(menu)}

CURRENT ORDER (json):
${JSON.stringify(currentOrder)}`;
}

/** Gemini's function-declaration schema: uppercase types, `nullable: true`. */
function buildGeminiFunctionDeclaration(itemIds: string[]) {
  return {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: {
      type: "OBJECT",
      properties: {
        reply: { type: "STRING", description: "What you say back to the customer." },
        needsClarification: { type: "BOOLEAN" },
        order: {
          type: "OBJECT",
          properties: {
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  id: { type: "STRING", nullable: true },
                  menuItemId: { type: "STRING", enum: itemIds },
                  quantity: { type: "INTEGER" },
                  size: { type: "STRING", nullable: true },
                  milk: { type: "STRING", nullable: true },
                  temperature: { type: "STRING", nullable: true },
                  decaf: { type: "BOOLEAN" },
                  modifiers: { type: "ARRAY", items: { type: "STRING" } },
                  specialRequest: { type: "STRING", nullable: true },
                },
                required: ["menuItemId", "quantity"],
              },
            },
            removedItemIds: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "ids of CURRENT ORDER lines the customer asked to remove or replace.",
            },
          },
          required: ["items", "removedItemIds"],
        },
        mentionedItemIds: {
          type: "ARRAY",
          items: { type: "STRING", enum: itemIds },
          description: "IDs of menu items this reply is about — see the system prompt's \"Showing items on screen\" rule.",
        },
      },
      required: ["reply", "needsClarification", "order"],
    },
  };
}

/** OpenAI-compatible (Groq) tool schema: lowercase types, `["string","null"]` unions. */
export function buildOpenAiTool(itemIds: string[]) {
  return {
    type: "function",
    function: {
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          reply: { type: "string", description: "What you say back to the customer." },
          needsClarification: { type: "boolean" },
          order: {
            type: "object",
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: ["string", "null"] },
                    menuItemId: { type: "string", enum: itemIds },
                    // No minimum/maximum here: Groq would reject the WHOLE
                    // call ("fifty lattes" -> a generic failure) instead of
                    // letting reconcileOrder refuse that line and say why.
                    quantity: { type: "integer" },
                    size: { type: ["string", "null"] },
                    milk: { type: ["string", "null"] },
                    temperature: { type: ["string", "null"] },
                    // Groq enforces this schema strictly server-side (unlike
                    // Gemini) and the model sometimes emits `null` here
                    // instead of `false` — must accept both since
                    // validateAndEnrich already treats null as falsy.
                    decaf: { type: ["boolean", "null"] },
                    // The model also sends null for "no modifiers".
                    modifiers: { type: ["array", "null"], items: { type: "string" } },
                    specialRequest: { type: ["string", "null"] },
                  },
                  required: ["menuItemId", "quantity"],
                },
              },
              removedItemIds: {
                type: ["array", "null"],
                items: { type: "string" },
                description: "ids of CURRENT ORDER lines the customer asked to remove or replace.",
              },
            },
            required: ["items", "removedItemIds"],
          },
          mentionedItemIds: {
            type: ["array", "null"],
            items: { type: "string", enum: itemIds },
            description: "IDs of menu items this reply is about — see the system prompt's \"Showing items on screen\" rule.",
          },
        },
        required: ["reply", "needsClarification", "order"],
      },
    },
  };
}

async function callGemini(
  prompt: PromptInputs,
  transcript: string,
  history: RequestBody["history"],
  timer: RequestTimer,
  debugRef?: LlmDebug
): Promise<LlmToolResult | null> {
  const contents = [
    ...(history ?? []).map((h) => ({
      role: h.role === "customer" ? "user" : "model",
      parts: [{ text: h.text }],
    })),
    { role: "user", parts: [{ text: transcript }] },
  ];

  timer.mark("llm_request_start");
  const signal = AbortSignal.timeout(LLM_TIMEOUT_MS);
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${LLM_MODEL}:generateContent`,
    {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", "x-goog-api-key": LLM_API_KEY! },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: buildSystemPrompt(prompt.menu, prompt.order) }] },
        contents,
        tools: [{ functionDeclarations: [buildGeminiFunctionDeclaration(prompt.shortIds)] }],
        tool_config: {
          function_calling_config: { mode: "ANY", allowed_function_names: [TOOL_NAME] },
        },
        // This is a deterministic structured-extraction task (pick a tool
        // call, fill known fields from a short menu) — it doesn't benefit
        // from extended reasoning, and measurement showed the default
        // (unbounded) thinking budget was the dominant source of latency
        // (single-digit seconds normally, 19-21s on some turns).
        generationConfig: {
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    }
  );
  timer.mark("llm_response_headers_received");

  if (!res.ok) {
    const text = await res.text();
    console.error("Gemini API error:", res.status, text.slice(0, 500));
    if (debugRef) {
      debugRef.info = { status: res.status, body: text.slice(0, 2000) };
      debugRef.rateLimited = res.status === 429;
      debugRef.failure = failureFromStatus(res.status);
    }
    return null;
  }

  const data = await res.json();
  timer.mark("llm_response_body_parsed");
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const functionCallPart = parts.find((p: { functionCall?: unknown }) => p.functionCall);
  if (!functionCallPart) {
    if (debugRef) debugRef.failure = "malformed";
    if (debugRef) debugRef.info = { status: res.status, candidates: data.candidates, promptFeedback: data.promptFeedback };
    return null;
  }

  return functionCallPart.functionCall.args as LlmToolResult;
}

export async function callGroq(
  prompt: PromptInputs,
  transcript: string,
  history: RequestBody["history"],
  timer: RequestTimer,
  debugRef?: LlmDebug,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = LLM_TIMEOUT_MS,
): Promise<LlmToolResult | null> {
  // ONE deadline for the whole exchange (all attempts + reading the body):
  // an aborted fetch rejects with a TimeoutError, which the handler maps to
  // its own "timeout" failure instead of a generic one.
  const signal = AbortSignal.timeout(timeoutMs);
  const messages = [
    { role: "system", content: buildSystemPrompt(prompt.menu, prompt.order) },
    ...(history ?? []).map((h) => ({
      role: h.role === "customer" ? "user" : "assistant",
      content: h.text,
    })),
    { role: "user", content: transcript },
  ];

  const baseBody = {
    model: LLM_MODEL,
    messages,
    tools: [buildOpenAiTool(prompt.shortIds)],
    tool_choice: { type: "function", function: { name: TOOL_NAME } },
  };

  // Same reasoning as Gemini's thinkingBudget: 0 above — picking a tool call
  // from a short menu needs no extended reasoning, and gpt-oss's reasoning
  // tokens count against the per-minute limit and add latency. The output
  // cap keeps a runaway generation from doing the same. These are OPTIONAL
  // extras: if the provider rejects them (400), the request is retried
  // without them rather than taking ordering down.
  const tunedBody = { ...baseBody, reasoning_effort: "low", max_completion_tokens: 1024 };

  const post = (body: unknown) =>
    fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${LLM_API_KEY}`,
      },
      body: JSON.stringify(body),
    });

  timer.mark("llm_request_start");
  let body: unknown = tunedBody;
  let res = await post(body);

  if (res.status === 400) {
    console.error("Groq rejected the request, retrying without optional params:", (await res.text()).slice(0, 500));
    body = baseBody;
    res = await post(body);
  }

  if (res.status === 429) {
    const waitMs = retryAfterMs(res.headers.get("retry-after"));
    if (waitMs !== null && waitMs <= MAX_RATE_LIMIT_RETRY_WAIT_MS) {
      await res.text();
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      signal.throwIfAborted();
      res = await post(body);
    }
  }
  timer.mark("llm_response_headers_received");

  // Shared by the first answer and the truncation retry below.
  const failHttp = async (r: Response): Promise<null> => {
    const text = await r.text();
    console.error("Groq API error:", r.status, text.slice(0, 500));
    if (debugRef) {
      debugRef.info = { status: r.status, body: text.slice(0, 2000) };
      debugRef.rateLimited = r.status === 429;
      debugRef.failure = failureFromStatus(r.status);
    }
    return null;
  };

  if (!res.ok) return await failHttp(res);

  let data = await res.json();
  timer.mark("llm_response_body_parsed");
  recordUsage(data, debugRef, timer);

  // `finish_reason: "length"` means the model ran out of its output budget
  // — and on gpt-oss that budget is shared with its hidden reasoning, so a
  // long reasoning pass can leave NO room for the tool call (or cut the
  // call's JSON off mid-way). That used to surface as a generic failure.
  // Retry once with a bigger budget; skip it if the optional cap isn't set
  // (the provider rejected it earlier), since the budget couldn't be raised.
  if (data.choices?.[0]?.finish_reason === "length" && body !== baseBody) {
    console.error("Groq answer hit the output cap; retrying once with a larger budget");
    res = await post({ ...tunedBody, max_completion_tokens: TRUNCATION_RETRY_MAX_TOKENS });
    if (!res.ok) return await failHttp(res);
    data = await res.json();
    recordUsage(data, debugRef, timer);
  }
  if (data.choices?.[0]?.finish_reason === "length") {
    if (debugRef) debugRef.failure = "truncated";
    return null;
  }

  const toolCall = data.choices?.[0]?.message?.tool_calls?.[0];
  if (!toolCall) {
    if (debugRef) debugRef.failure = "malformed";
    return null;
  }

  return JSON.parse(toolCall.function.arguments) as LlmToolResult;
}

/** Strips any option the LLM might have hallucinated so the order can never
 * contain something outside what the menu actually allows. */
export function validateAndEnrich(items: OrderItemIn[], menu: Menu): OrderItemIn[] {
  const result: OrderItemIn[] = [];
  for (const raw of items) {
    const menuItem = menu.items.find((m) => m.id === raw.menuItemId);
    if (!menuItem) continue; // drop hallucinated item entirely

    const size =
      raw.size && menuItem.sizes.some((s) => s.name === raw.size) ? raw.size : null;
    const milk =
      raw.milk && menuItem.milkOptions.some((m) => m.name === raw.milk)
        ? raw.milk
        : null;
    const temperature =
      raw.temperature && menuItem.temperatureOptions.includes(raw.temperature)
        ? raw.temperature
        : null;
    const decaf = Boolean(raw.decaf) && menuItem.decafAvailable;
    const modifiers = (raw.modifiers ?? []).filter((m) =>
      menuItem.modifiers.some((mod) => mod.name === m)
    );
    // Free text (e.g. "extra hot", "no whip") — not menu-validated like the
    // structured fields above, just length-capped so one turn can't smuggle
    // in an unbounded blob of text.
    const specialRequest = raw.specialRequest?.trim()
      ? raw.specialRequest.trim().slice(0, 140)
      : null;

    result.push({
      id: raw.id,
      menuItemId: raw.menuItemId,
      name: menuItem.name,
      quantity: Math.max(1, Math.floor(raw.quantity ?? 1)),
      size,
      milk,
      temperature,
      decaf,
      modifiers,
      specialRequest,
    });
  }
  return result;
}

/** Drops any id that isn't a real, current menu item (hallucinated or
 * stale) and caps the list — same "never trust the LLM's ids blindly"
 * posture as validateAndEnrich above. */
export function validateMentionedItemIds(ids: string[] | undefined, menu: Menu): string[] {
  if (!Array.isArray(ids)) return [];
  const validIds = new Set(menu.items.map((i) => i.id));
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (typeof id === "string" && validIds.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
      if (result.length >= 4) break;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Reconciling the model's proposed order with the real one (H5).
//
// The model returns its reply AND a full proposed order in one call, before
// anything is validated. validateAndEnrich alone used to drop unknown items
// and strip invalid options silently, so the spoken reply ("added an oat
// latte") could disagree with the cart (a plain latte, or nothing). Here the
// validated result is authoritative: nothing is discarded without a record,
// existing lines survive unless explicitly removed, and whenever the outcome
// differs from what the model proposed the reply is written from the actual
// result instead of trusting the model's wording.
// ---------------------------------------------------------------------------

export interface Rejection {
  /** add: new line refused. change: edit to an existing line refused (line
   * left as it was). unavailable: cart line no longer orderable, removed.
   * restored: the model omitted a line nobody asked to remove, so it stays. */
  action: "add" | "change" | "unavailable" | "restored";
  item: string;
  reasons: string[];
}

export interface Reconciled {
  items: OrderItemIn[];
  added: OrderItemIn[];
  changed: OrderItemIn[];
  removed: OrderItemIn[];
  rejections: Rejection[];
}

/** Most of one line a single order may hold. A kiosk order is a handful of
 * drinks; anything above this is far more likely a mis-heard number ("fifty")
 * than a real order, so it is refused and the customer asked, never clamped. */
export const MAX_LINE_QUANTITY = 20;

const quantityOf = (l: OrderItemIn) => Number(l.quantity ?? 1);

function lineSignature(l: OrderItemIn): string {
  return JSON.stringify([
    l.menuItemId,
    l.size || null,
    l.milk || null,
    l.temperature || null,
    Boolean(l.decaf),
    (Array.isArray(l.modifiers) ? [...l.modifiers] : []).sort(),
    (typeof l.specialRequest === "string" ? l.specialRequest.trim() : "") || null,
  ]);
}

const sameLine = (a: OrderItemIn, b: OrderItemIn) =>
  lineSignature(a) === lineSignature(b) && quantityOf(a) === quantityOf(b);

/** Why [raw] can't be ordered as asked, in customer-facing words. Empty when
 * it is fine. Strict where validateAndEnrich is lenient: an option the item
 * doesn't offer is a reason to refuse the line, not to quietly drop the option. */
export function checkProposedLine(raw: OrderItemIn, item: MenuItem): string[] {
  const reasons: string[] = [];
  const names = (opts?: PricedOption[]) => (opts ?? []).map((o) => o.name);
  // Strict: a missing, fractional, zero, negative, non-finite or huge quantity
  // is refused — it must never quietly become 1 (or be floored/clamped).
  const q = raw.quantity;
  if (typeof q !== "number" || !Number.isInteger(q) || q < 1 || q > MAX_LINE_QUANTITY) {
    reasons.push(`the quantity has to be a whole number from 1 to ${MAX_LINE_QUANTITY}`);
  }
  if (raw.size && !names(item.sizes).includes(raw.size)) {
    reasons.push(
      names(item.sizes).length
        ? `${item.name} comes in ${names(item.sizes).join(", ")}, not ${raw.size}`
        : `${item.name} doesn't come in different sizes`,
    );
  }
  if (raw.milk && !names(item.milkOptions).includes(raw.milk)) {
    reasons.push(
      names(item.milkOptions).length
        ? `${item.name} can't be made with ${raw.milk} (options: ${names(item.milkOptions).join(", ")})`
        : `${item.name} doesn't have milk options`,
    );
  }
  if (raw.temperature && !(item.temperatureOptions ?? []).includes(raw.temperature)) {
    reasons.push(
      (item.temperatureOptions ?? []).length
        ? `${item.name} can't be served ${raw.temperature} (options: ${item.temperatureOptions.join(", ")})`
        : `${item.name} doesn't have a temperature choice`,
    );
  }
  if (raw.decaf === true && !item.decafAvailable) {
    reasons.push(`${item.name} isn't available decaf`);
  }
  for (const m of Array.isArray(raw.modifiers) ? raw.modifiers : []) {
    if (!names(item.modifiers).includes(m)) {
      reasons.push(
        names(item.modifiers).length
          ? `${item.name} doesn't have "${m}" (options: ${names(item.modifiers).join(", ")})`
          : `${item.name} doesn't have "${m}"`,
      );
    }
  }
  return reasons;
}

const normOption = (v: unknown) => String(v).trim().toLowerCase().replace(/\s+/g, " ");

/** The menu's own spelling of an option the model wrote loosely ("oat",
 * " LARGE ", "extra  shot"). An exact match always wins; otherwise a
 * case/whitespace-insensitive match is used only if it is unambiguous. Anything
 * else is returned untouched, so checkProposedLine still refuses it. */
function canonicalOption(value: unknown, allowed: string[]): unknown {
  if (typeof value !== "string" || !value.trim()) return value;
  if (allowed.includes(value)) return value;
  const matches = allowed.filter((a) => normOption(a) === normOption(value));
  return matches.length === 1 ? matches[0] : value;
}

/** [raw] with every option spelled exactly as the menu item spells it. */
export function canonicaliseOptions(raw: OrderItemIn, item: MenuItem): OrderItemIn {
  const names = (opts?: PricedOption[]) => (opts ?? []).map((o) => o.name);
  return {
    ...raw,
    size: canonicalOption(raw.size, names(item.sizes)) as OrderItemIn["size"],
    milk: canonicalOption(raw.milk, names(item.milkOptions)) as OrderItemIn["milk"],
    temperature: canonicalOption(raw.temperature, item.temperatureOptions ?? []) as OrderItemIn["temperature"],
    modifiers: Array.isArray(raw.modifiers)
      ? raw.modifiers.map((m) => canonicalOption(m, names(item.modifiers)) as string)
      : raw.modifiers,
  };
}

export function reconcileOrder(
  existing: OrderItemIn[] | undefined,
  proposedRaw: unknown,
  removedRaw: unknown,
  menu: Menu,
): Reconciled {
  const menuById = new Map(menu.items.map((m) => [m.id, m]));
  const current = (Array.isArray(existing) ? existing : []).filter((e) => e && typeof e === "object");
  const out: Reconciled = { items: [], added: [], changed: [], removed: [], rejections: [] };
  const claimed = new Set<OrderItemIn>();
  const nameOf = (l: OrderItemIn) => l.name || menuById.get(l.menuItemId)?.name || "that item";

  // A cart line whose product is no longer orderable can't be checked out
  // (create_canonical_order rejects it), so it leaves the cart — but with a
  // notice, whatever the model did with it.
  for (const e of current) {
    if (!menuById.has(e.menuItemId)) {
      claimed.add(e);
      out.rejections.push({ action: "unavailable", item: nameOf(e), reasons: [] });
    }
  }

  // No usable proposal: nothing to apply, nothing to lose.
  if (!Array.isArray(proposedRaw)) {
    out.items = current.filter((e) => !claimed.has(e));
    return out;
  }

  const proposed = proposedRaw.filter((p): p is OrderItemIn => !!p && typeof p === "object");
  const removedIds = new Set(
    (Array.isArray(removedRaw) ? removedRaw : []).filter((x): x is string => typeof x === "string"),
  );

  // Which existing line is the model talking about? By id when it echoed one,
  // else by identical content (it may return unchanged lines without ids).
  const findPrior = (raw: OrderItemIn) => {
    if (typeof raw.id === "string") {
      const byId = current.find((e) => e.id === raw.id && !claimed.has(e));
      if (byId) return byId;
    }
    const sig = lineSignature(raw);
    return current.find((e) => !claimed.has(e) && lineSignature(e) === sig);
  };

  for (const rawIn of proposed) {
    // Spell options the way the menu does BEFORE matching or checking, so
    // "oat" is the same as "Oat" everywhere below (an unchanged line echoed
    // in different case is not a "change", and a real one isn't refused).
    const menuForLine = menuById.get(rawIn.menuItemId);
    const raw = menuForLine ? canonicaliseOptions(rawIn, menuForLine) : rawIn;
    const prior = findPrior(raw);
    if (prior) claimed.add(prior); // claimed at once, so a repeated id becomes a NEW line
    // The model both returned this line and listed it for removal. We can't
    // tell which it meant, so the safe reading is "keep" — and say so, since
    // its reply may well claim the removal.
    if (prior && typeof prior.id === "string" && removedIds.has(prior.id)) {
      out.rejections.push({ action: "restored", item: nameOf(prior), reasons: [] });
    }
    const menuItem = menuById.get(raw.menuItemId);

    const reasons = !menuItem
      ? [prior ? "I couldn't match that to our menu" : "it isn't on our menu"]
      : prior && sameLine(prior, raw)
      ? []
      : checkProposedLine(raw, menuItem);

    if (reasons.length) {
      if (prior) out.items.push(prior); // a refused edit never touches the existing line
      out.rejections.push({
        action: prior ? "change" : "add",
        item: prior
          ? nameOf(prior)
          : menuItem?.name ?? (typeof raw.name === "string" && raw.name ? raw.name : "that item"),
        reasons,
      });
      continue;
    }

    if (prior && sameLine(prior, raw)) {
      out.items.push(prior);
      continue;
    }
    const clean = validateAndEnrich([raw], menu)[0];
    if (prior) {
      clean.id = prior.id;
      out.changed.push(clean);
    } else {
      delete clean.id; // the app mints ids for new lines; never trust the model's
      out.added.push(clean);
    }
    out.items.push(clean);
  }

  // Lines the model left out: gone only if the customer asked for that.
  for (const e of current) {
    if (claimed.has(e)) continue;
    if (typeof e.id === "string" && removedIds.has(e.id)) {
      out.removed.push(e);
      continue;
    }
    out.items.push(e);
    out.rejections.push({ action: "restored", item: nameOf(e), reasons: [] });
  }
  return out;
}

/** Removals the model's reply doesn't acknowledge. A removed line is the one
 * destructive change, so the customer always hears about it: when the reply
 * already names the item nothing is added (no repetition); otherwise a short
 * "Removed X." is appended. Matching is on any significant word of the name. */
export function unannouncedRemovals(reply: string, removed: OrderItemIn[]): string[] {
  const text = reply.toLowerCase();
  return removed
    .map((l) => l.name ?? "an item")
    .filter((name) => {
      const words = name.toLowerCase().split(/\W+/).filter((w) => w.length >= 4);
      return words.length ? !words.some((w) => text.includes(w)) : !text.includes(name.toLowerCase());
    });
}

/** The customer-facing reply for a turn whose outcome differs from what the
 * model proposed, built only from what actually happened to the cart. */
export function composeReconciledReply(r: Reconciled): string {
  const parts: string[] = [];
  if (r.added.length) parts.push(`Added ${r.added.map((l) => `${l.quantity} ${l.name}`).join(" and ")}.`);
  if (r.changed.length) parts.push(`Updated ${r.changed.map((l) => l.name).join(" and ")}.`);
  if (r.removed.length) parts.push(`Removed ${r.removed.map((l) => l.name ?? "an item").join(" and ")}.`);
  for (const rej of r.rejections) {
    const why = rej.reasons.join("; ");
    if (rej.action === "add") parts.push(`I couldn't add ${rej.item}: ${why}.`);
    else if (rej.action === "change") parts.push(`I couldn't change ${rej.item}: ${why}. It's unchanged.`);
    else if (rej.action === "unavailable") {
      parts.push(`${rej.item} is no longer available, so I've taken it off your order.`);
    } else parts.push(`I've kept ${rej.item} on your order — tell me if you'd like it removed.`);
  }
  return parts.join(" ");
}

/** Fetches ONE café's published, available products straight from the
 * database (anon key, same RLS a customer's own client is bound by) — the
 * only place this function decides what the AI is even allowed to see.
 * Never trusts anything about product identity/pricing from the client. */
async function fetchCafeMenu(cafeId: string, timer: RequestTimer): Promise<Menu | null> {
  const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  // The café-name lookup and the menu-items lookup don't depend on each
  // other (both only need cafeId) — run them concurrently instead of
  // serially so this stage costs one round trip instead of two.
  timer.mark("db_fetch_start");
  const [{ data: cafe }, { data: rows, error }] = await Promise.all([
    supabase.from("cafes").select("id, name").eq("id", cafeId).maybeSingle(),
    supabase.from("menu_items").select("data").eq("cafe_id", cafeId).eq("status", "published"),
  ]);
  timer.mark("db_fetch_end");

  if (!cafe) return null;
  if (error) throw new Error(`Could not load menu: ${error.message}`);

  const items = ((rows ?? []) as { data: MenuItem }[])
    .map((row) => row.data)
    .filter((item) => item.available !== false);

  return { cafeName: cafe.name as string, items, canonicalId: String(cafe.id ?? cafeId).toLowerCase() };
}

// ---------------------------------------------------------------------------
// Abuse protection (M4). This function is public (verify_jwt = false: the
// kiosk has no user login, only the anon key, which ships in the app), so
// without limits anyone could spend the Groq quota. Three layers: bounded
// request size, per-IP + per-café rate limits (Postgres-backed, see
// supabase/endpoint_rate_limits.sql), and debug output only for the operator.
// ---------------------------------------------------------------------------

/** A real request is ~2-6 KB; this is generous headroom, not a tight fit. */
export const MAX_BODY_CHARS = 64_000;
/** A kiosk order is a handful of lines. Refused, never truncated: silently
 * cutting the cart would corrupt the customer's order. */
export const MAX_ORDER_LINES = 50;
const MAX_CAFE_ID_CHARS = 64;

const RATE_LIMITED_ABUSE_REPLY =
  "You're sending requests a little fast — please wait a few seconds and try again.";

function intEnv(name: string, fallback: number): number {
  const n = Number(Deno.env.get(name));
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

/** IPv4 as-is; IPv6 reduced to its /64 (one subscriber), so cycling through
 * addresses in a prefix can't mint fresh buckets. Anything else is rejected,
 * which also keeps arbitrary header text out of bucket keys. */
export function normaliseIp(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s || s.length > 45) return null;
  const v4 = (x: string) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(x);
    if (!m) return null;
    const o = m.slice(1).map(Number);
    return o.every((n) => n <= 255) ? o.join(".") : null;
  };
  const plain = v4(s);
  if (plain) return plain;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return v4(mapped[1]);
  if (!s.includes(":") || !/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const toGroups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = toGroups(halves[0]);
  const tail = halves.length === 2 ? toGroups(halves[1]) : [];
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && head.length + tail.length > 7) return null;
  const groups = halves.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
    : head;
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":") + "/64";
}

/** The caller's address, from Cloudflare's header ONLY: it is overwritten at
 * the edge, so a caller cannot choose it. x-forwarded-for / x-real-ip can be
 * client-supplied and are deliberately ignored — trusting them would let a
 * caller pick their own bucket (evading the limit) or name someone else's
 * (locking them out). No usable header -> "unknown", a shared bucket with its
 * own, larger limit. */
export function clientIp(req: Request): string {
  return normaliseIp(req.headers.get("cf-connecting-ip")) ?? "unknown";
}

type LimitResult = { allowed: true } | { allowed: false; retryAfter: number };

// Per-instance counters, used ONLY while the shared (Postgres) limiter can't
// answer. Each instance counts separately, so this is far weaker than the
// shared limiter — but it means an outage or a missing migration is bounded
// per connection instead of unlimited, and it never blocks a normal customer
// (the first requests of every window always pass).
const localHits = new Map<string, { window: number; hits: number }>();

export function resetLocalRateLimits() {
  localHits.clear();
}

function localRateLimit(buckets: { key: string; limit: number }[], windowSeconds: number): LimitResult {
  const nowS = Date.now() / 1000;
  const window = Math.floor(nowS / windowSeconds);
  if (localHits.size > 2000) {
    for (const [k, v] of localHits) if (v.window !== window) localHits.delete(k);
    if (localHits.size > 5000) localHits.clear(); // hard memory bound
  }
  for (const b of buckets) {
    let e = localHits.get(b.key);
    if (!e || e.window !== window) {
      e = { window, hits: 0 };
      localHits.set(b.key, e);
    }
    e.hits++;
    if (e.hits > b.limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((window + 1) * windowSeconds - nowS)) };
    }
  }
  return { allowed: true };
}

/** Counts one hit against each bucket (in order, stopping at the first one
 * that is over) in the shared Postgres limiter. If that limiter can't give a
 * clear answer (not set up, down, slow, odd response) the per-instance
 * counters above decide instead — a limiter fault must never stop a customer
 * ordering, but must not mean unlimited upstream spend either. */
export async function checkRateLimits(
  buckets: { key: string; limit: number }[],
  windowSeconds: number,
  fetchImpl: typeof fetch = fetch,
): Promise<LimitResult> {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) return { allowed: true }; // not configured (local/dev)
  try {
    const res = await fetchImpl(`${url}/rest/v1/rpc/check_rate_limits`, {
      method: "POST",
      headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        p_buckets: buckets.map((b) => b.key),
        p_limits: buckets.map((b) => b.limit),
        p_window_seconds: windowSeconds,
      }),
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = await res.json();
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row.allowed !== "boolean") throw new Error("unexpected limiter response");
    return row.allowed ? { allowed: true } : { allowed: false, retryAfter: Number(row.retry_after_seconds) || 1 };
  } catch (err) {
    console.error(
      "order-agent: shared rate limiter unavailable — using this instance's own counters:",
      err instanceof Error ? err.message : err,
    );
    return localRateLimit(buckets, windowSeconds);
  }
}

/** Constant-time string comparison for the debug token. */
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** Timing/usage/provider-error detail is for the operator only: it needs the
 * secret DEBUG_TIMING_TOKEN on the server AND the matching x-debug-token
 * header. With no secret configured, debug output is off for everyone. */
export function debugAllowed(req: Request): boolean {
  const token = Deno.env.get("DEBUG_TIMING_TOKEN");
  if (!token || req.headers.get("x-debug-timing") !== "1") return false;
  return safeEqual(req.headers.get("x-debug-token") ?? "", token);
}

/** The caller's request id, made safe to put in logs: caller-controlled, so
 * reduced to a short run of id-like characters (no newlines or other log
 * injection). Falls back to a server-generated id. */
export function safeRequestId(raw: string | null): string {
  const cleaned = (raw ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return cleaned || crypto.randomUUID().slice(0, 8);
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return jsonError(405, "Method not allowed.");

  if (!LLM_API_KEY) {
    return new Response(
      JSON.stringify({ error: "LLM_API_KEY is not configured on the server." }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  // Correlates this request's timing marks with the client-side pipeline
  // stages (STT/TTS) logged in the app — the client generates and sends one
  // id per customer turn. Falls back to a server-generated id for calls
  // that don't send one (e.g. the debug curl probes used to measure this).
  const requestId = safeRequestId(req.headers.get("x-request-id"));
  const debugTiming = debugAllowed(req);
  const timer = new RequestTimer(requestId);
  timer.mark("request_received");

  // Declared outside the try so EVERY failure path can hand the customer's
  // own cart back untouched — a failed turn must never blank their order.
  let cartForFailure: RequestBody["currentOrder"] = { items: [] };

  // `retryable` tells the app this turn produced no real answer (the
  // provider was throttling or failed), so it can leave the failed exchange
  // out of the conversation history instead of feeding it to the next turn.
  const failureResponse = (reply: string, extra: Record<string, unknown> = {}) =>
    new Response(
      JSON.stringify({
        reply,
        order: cartForFailure,
        needsClarification: true,
        retryable: true,
        ...extra,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  try {
    // Bounded before it is parsed: cheap early refusal by declared size, then
    // the real check on what was actually received.
    const declared = Number(req.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_CHARS * 4) {
      return jsonError(413, "Request is too large.");
    }
    const rawBody = await req.text();
    if (rawBody.length > MAX_BODY_CHARS) return jsonError(413, "Request is too large.");
    let body: RequestBody;
    try {
      body = JSON.parse(rawBody) as RequestBody;
    } catch {
      return jsonError(400, "Request body must be valid JSON.");
    }
    const { cafeId, transcript, currentOrder, history } = body ?? ({} as RequestBody);
    timer.mark("body_parsed");

    if (!cafeId || typeof cafeId !== "string" || cafeId.length > MAX_CAFE_ID_CHARS) {
      return jsonError(400, "cafeId is required.");
    }
    if (!currentOrder || !Array.isArray(currentOrder.items) || currentOrder.items.length > MAX_ORDER_LINES) {
      return jsonError(400, `currentOrder.items must be a list of at most ${MAX_ORDER_LINES} lines.`);
    }
    cartForFailure = currentOrder;

    const menu = await fetchCafeMenu(cafeId, timer);

    if (!menu) {
      return new Response(
        JSON.stringify({
          reply: "Sorry, we couldn't find this café.",
          order: currentOrder,
          needsClarification: true,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Only a café that really exists gets a bucket (so random cafeIds can't
    // mint counter rows), and the caller's own IP is charged first, so a
    // flooding IP is refused before it can use up the café's allowance.
    const ip = clientIp(req);
    if (ip === "unknown") console.warn("order-agent: no trusted client IP header on this request");
    const limit = await checkRateLimits(
      [
        {
          key: `order-agent:ip:${ip}`,
          limit: ip === "unknown" ? intEnv("ORDER_AGENT_UNKNOWN_IP_PER_MIN", 300) : intEnv("ORDER_AGENT_IP_PER_MIN", 30),
        },
        { key: `order-agent:cafe:${menu.canonicalId ?? cafeId.toLowerCase()}`, limit: intEnv("ORDER_AGENT_CAFE_PER_MIN", 120) },
      ],
      60,
    );
    if (!limit.allowed) {
      timer.log();
      return failureResponse(RATE_LIMITED_ABUSE_REPLY, {
        errorCode: "rate_limited",
        retryAfterSeconds: limit.retryAfter,
      });
    }

    if (menu.items.length === 0) {
      return new Response(
        JSON.stringify({
          reply: `${menu.cafeName} hasn't published its menu yet — nothing to order right now.`,
          order: currentOrder,
          needsClarification: true,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const bundle = buildPromptMenu(menu);
    const prompt: PromptInputs = {
      menu: bundle.promptMenu,
      shortIds: bundle.shortIds,
      order: shortenOrderIds(currentOrder, bundle.shortById),
    };

    const debugRef: LlmDebug = {};
    const llmHistory = trimHistory(history);
    const llmTranscript = String(transcript ?? "").slice(0, MAX_TRANSCRIPT_CHARS);
    let llmResult: LlmToolResult | null = null;
    try {
      llmResult =
        LLM_PROVIDER === "groq"
          ? await callGroq(prompt, llmTranscript, llmHistory, timer, debugRef)
          : await callGemini(prompt, llmTranscript, llmHistory, timer, debugRef);
    } catch (err) {
      // Classified, never forwarded: the provider's own error text can echo
      // request details, so the client only gets a coarse errorCode.
      debugRef.failure = isTimeoutError(err)
        ? "timeout"
        : err instanceof SyntaxError
        ? "malformed"
        : "upstream";
      console.error(`order-agent: LLM call failed (${debugRef.failure}):`, err);
    }

    if (!llmResult) {
      timer.log();
      const failure = debugRef.failure ?? "upstream";
      const reply = failure === "timeout"
        ? TIMEOUT_REPLY
        : failure === "rate_limited" || debugRef.rateLimited
        ? RATE_LIMITED_REPLY
        : failure === "auth"
        ? AUTH_REPLY
        : failure === "malformed"
        ? MALFORMED_REPLY
        : failure === "truncated"
        ? TRUNCATED_REPLY
        : UPSTREAM_REPLY;
      return failureResponse(reply, {
        errorCode: `llm_${failure}`,
        ...(debugTiming ? { _timing: { requestId, ...timer.summary() }, _debug: debugRef.info } : {}),
      });
    }

    const result = restoreResultIds(llmResult, bundle.idByShort);
    const reconciled = reconcileOrder(
      currentOrder?.items,
      result.order?.items,
      result.order?.removedItemIds,
      menu,
    );
    // Anything refused, restored or dropped means the model's wording can no
    // longer be trusted to describe the cart: say what actually happened.
    const diverged = reconciled.rejections.length > 0;
    let reply = diverged ? composeReconciledReply(reconciled) : (result.reply ?? FALLBACK_REPLY);
    if (!diverged) {
      const silent = unannouncedRemovals(reply, reconciled.removed);
      if (silent.length) reply = `${reply} Removed ${silent.join(" and ")}.`;
    }
    const mentionedItemIds = diverged ? [] : validateMentionedItemIds(result.mentionedItemIds, menu);
    timer.mark("validated");
    timer.log();

    return new Response(
      JSON.stringify({
        reply,
        needsClarification: Boolean(result.needsClarification),
        order: { items: reconciled.items, status: currentOrder.status ?? "draft" },
        mentionedItemIds,
        ...(diverged ? { rejections: reconciled.rejections } : {}),
        ...(debugTiming ? { _timing: { requestId, ...timer.summary() }, _usage: debugRef.usage } : {}),
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    console.error("order-agent error:", err);
    timer.log();
    return failureResponse(FALLBACK_REPLY, { errorCode: "internal_error" });
  }
}

// Guarded so tests can import this file without starting a server (same
// pattern as create-order and pos-square-order-submit). Supabase's runtime
// runs the file as the main module, so deployment is unaffected.
if (import.meta.main) {
  Deno.serve(handler);
}
