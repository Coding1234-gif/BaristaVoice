// Tests for order-agent. Run with:
//   deno test --allow-env --allow-read --node-modules-dir=auto supabase/functions/order-agent/index.test.ts
//
// Covers the compact-prompt/short-id mapping, the Groq call's throttling and
// optional-parameter handling (with an injected fetch), and the request
// handler end-to-end with Supabase and Groq both stubbed at the network
// boundary — no live project or API key needed.
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";

// Env must be set BEFORE the module under test is imported: it reads
// LLM_PROVIDER / LLM_API_KEY / SUPABASE_URL at load time.
Deno.env.set("LLM_PROVIDER", "groq");
Deno.env.set("LLM_API_KEY", "test-key");
Deno.env.set("LLM_MODEL", "openai/gpt-oss-120b");
Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
Deno.env.set("SUPABASE_ANON_KEY", "stub-anon");
// Debug output is operator-only (M4): the helper below authorises itself.
Deno.env.set("DEBUG_TIMING_TOKEN", "test-debug-token");

const mod = await import("./index.ts");
const {
  buildOpenAiTool,
  buildPromptMenu,
  buildSystemPrompt,
  callGroq,
  handler,
  restoreResultIds,
  retryAfterMs,
  shortenOrderIds,
  validateAndEnrich,
  validateMentionedItemIds,
  RequestTimer,
  trimHistory,
  recordUsage,
} = mod;

// A menu shaped like the real café's rows: full UUIDs, a long product-photo
// URL on every item, empty option lists.
function uuid(n: number): string {
  return `2e93cdf0-cdfb-4e16-8fe2-${String(n).padStart(12, "0")}`;
}

function makeMenu(count = 23) {
  return {
    cafeName: "Bean & Bloom Café",
    items: Array.from({ length: count }, (_, i) => ({
      id: uuid(i + 1),
      name: `Item ${i + 1}`,
      description: `Description of item ${i + 1}.`,
      category: i % 2 ? "Food" : "Coffee",
      basePrice: 3 + i / 10,
      popular: i === 0,
      imageUrl: `https://stub.supabase.test/storage/v1/object/public/product-images/2e93cdf0-cdfb-4e16-8fe2-${uuid(i + 1)}.jpg`,
      available: true,
      sizes: i % 2 ? [] : [{ name: "Regular", priceDelta: 0 }, { name: "Large", priceDelta: 0.4 }],
      milkOptions: i % 2 ? [] : [
        { name: "Dairy", priceDelta: 0 },
        { name: "Oat", priceDelta: 0.5 },
        { name: "Soy", priceDelta: 0.5 },
      ],
      temperatureOptions: i % 2 ? [] : ["hot"],
      decafAvailable: i % 2 === 0,
      modifiers: i % 2 ? [] : [{ name: "Extra shot", priceDelta: 0.6 }],
      allergens: i % 2 ? [] : ["milk"],
      dietaryTags: ["vegetarian"],
    })),
  };
}

// ---------------------------------------------------------------------------
// compact prompt + short ids
// ---------------------------------------------------------------------------

Deno.test("prompt menu drops photo URLs/availability and uses short ids", () => {
  const menu = makeMenu();
  const { promptMenu, shortIds } = buildPromptMenu(menu);
  const json = JSON.stringify(promptMenu);

  assertFalse(json.includes("imageUrl"));
  assertFalse(json.includes("storage/v1"));
  assertFalse(json.includes("available"));
  assertFalse(json.includes("2e93cdf0"), "no UUID should reach the model");
  assertEquals(shortIds.slice(0, 3), ["m1", "m2", "m3"]);
  assertEquals(shortIds.length, 23);
});

Deno.test("prompt menu keeps everything the model needs to answer and price", () => {
  const menu = makeMenu();
  const item = buildPromptMenu(menu).promptMenu.items[0] as Record<string, unknown>;

  assertEquals(item.name, "Item 1");
  assertEquals(item.basePrice, 3);
  assertEquals(item.popular, true);
  assert(item.description);
  // Option names only — the app prices, the model never needs the deltas.
  assertEquals(item.sizes, ["Regular", "Large"]);
  assertEquals(item.milkOptions, ["Dairy", "Oat", "Soy"]);
  assertEquals(item.temperatureOptions, ["hot"]);
  assertEquals(item.decafAvailable, true);
  assertEquals(item.modifiers, ["Extra shot"]);
  assertFalse(JSON.stringify(item).includes("priceDelta"));
  assertEquals(item.allergens, ["milk"]);

  // ...and omits empties/falsy flags instead of sending noise.
  const plain = buildPromptMenu(menu).promptMenu.items[1] as Record<string, unknown>;
  assertFalse("sizes" in plain);
  assertFalse("milkOptions" in plain);
  assertFalse("decafAvailable" in plain);
  assertFalse("popular" in plain);
});

Deno.test("token-budget guard: the menu+schema the model receives stays well under the untrimmed size", () => {
  const menu = makeMenu();
  const bundle = buildPromptMenu(menu);
  const order = { items: [], status: "draft" };
  const rules = buildSystemPrompt({ cafeName: "", items: [] }, order).length; // constant rules text

  const before = JSON.stringify(menu).length +
    JSON.stringify(buildOpenAiTool(menu.items.map((i) => i.id))).length;
  const after = buildSystemPrompt(bundle.promptMenu, order).length - rules +
    JSON.stringify(buildOpenAiTool(bundle.shortIds)).length;

  console.log(`  menu+schema chars: ${before} -> ${after}`);
  // Provider rate limits count tokens; a regression that re-adds photo URLs,
  // UUIDs or price deltas to the prompt would push this back up.
  assert(after < before * 0.6, `menu+schema is ${after} chars vs ${before} untrimmed`);
});

Deno.test("the tool schema only allows the short ids", () => {
  const { shortIds } = buildPromptMenu(makeMenu(3));
  const tool = buildOpenAiTool(shortIds) as {
    function: { parameters: { properties: Record<string, any> } };
  };
  const props = tool.function.parameters.properties;

  assertEquals(props.order.properties.items.items.properties.menuItemId.enum, ["m1", "m2", "m3"]);
  assertEquals(props.mentionedItemIds.items.enum, ["m1", "m2", "m3"]);
});

Deno.test("current-order ids are shortened for the model and unknown ids pass through", () => {
  const menu = makeMenu(3);
  const { shortById } = buildPromptMenu(menu);
  const out = shortenOrderIds(
    { status: "draft", items: [{ menuItemId: uuid(2), quantity: 1 }, { menuItemId: "stale-id", quantity: 1 }] },
    shortById,
  );

  assertEquals(out.items.map((i) => i.menuItemId), ["m2", "stale-id"]);
  assertEquals(out.status, "draft");
});

Deno.test("model ids are mapped back to real menu ids before validation", () => {
  const menu = makeMenu(3);
  const { idByShort } = buildPromptMenu(menu);

  const restored = restoreResultIds(
    {
      reply: "ok",
      needsClarification: false,
      order: { items: [{ menuItemId: "m3", quantity: 2 }] },
      mentionedItemIds: ["m1", "m3"],
    },
    idByShort,
  );

  assertEquals(restored.order.items[0].menuItemId, uuid(3));
  assertEquals(restored.mentionedItemIds, [uuid(1), uuid(3)]);
  assertEquals(validateMentionedItemIds(restored.mentionedItemIds, menu), [uuid(1), uuid(3)]);
  assertEquals(validateAndEnrich(restored.order.items, menu)[0].menuItemId, uuid(3));
});

Deno.test("a hallucinated short id is dropped by the existing validation, never trusted", () => {
  const menu = makeMenu(3);
  const { idByShort } = buildPromptMenu(menu);

  const restored = restoreResultIds(
    {
      reply: "ok",
      needsClarification: false,
      order: { items: [{ menuItemId: "m99", quantity: 1 }, { menuItemId: "m1", quantity: 1 }] },
      mentionedItemIds: ["m99", "m2"],
    },
    idByShort,
  );

  assertEquals(validateAndEnrich(restored.order.items, menu).map((i) => i.menuItemId), [uuid(1)]);
  assertEquals(validateMentionedItemIds(restored.mentionedItemIds, menu), [uuid(2)]);
});

Deno.test("a reply with no mentionedItemIds stays undefined (missing field == no cards)", () => {
  const restored = restoreResultIds(
    { reply: "ok", needsClarification: false, order: { items: [] } },
    new Map(),
  );
  assertEquals(restored.mentionedItemIds, undefined);
  assertEquals(validateMentionedItemIds(restored.mentionedItemIds, makeMenu(2)), []);
});

Deno.test("retryAfterMs", () => {
  assertEquals(retryAfterMs("2"), 2000);
  assertEquals(retryAfterMs("0"), 0);
  assertEquals(retryAfterMs("37.5"), 37500);
  assertEquals(retryAfterMs(null), null);
  assertEquals(retryAfterMs("soon"), null);
  assertEquals(retryAfterMs("-3"), null);
});

// ---------------------------------------------------------------------------
// callGroq: optional params, 400 fallback, short 429 retry
// ---------------------------------------------------------------------------

const toolArgs = { reply: "Sure.", needsClarification: false, order: { items: [] } };
const okResponse = () =>
  new Response(
    JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify(toolArgs) } }] } }] }),
    { status: 200 },
  );

function promptInputs() {
  const bundle = buildPromptMenu(makeMenu(3));
  return { menu: bundle.promptMenu, shortIds: bundle.shortIds, order: { items: [] } };
}

function scripted(responses: Response[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(init!.body as string));
    return Promise.resolve(responses.shift()!);
  }) as typeof fetch;
  return { bodies, fetchImpl };
}

Deno.test("callGroq asks for low reasoning and a capped output", async () => {
  const { bodies, fetchImpl } = scripted([okResponse()]);
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl);

  assertEquals(result?.reply, "Sure.");
  assertEquals(bodies.length, 1);
  assertEquals(bodies[0].reasoning_effort, "low");
  assertEquals(bodies[0].max_completion_tokens, 1024);
});

Deno.test("callGroq retries WITHOUT the optional params if the provider rejects them", async () => {
  const { bodies, fetchImpl } = scripted([
    new Response('{"error":{"message":"unknown parameter"}}', { status: 400 }),
    okResponse(),
  ]);
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl);

  assertEquals(result?.reply, "Sure.");
  assertEquals(bodies.length, 2);
  assertFalse("reasoning_effort" in bodies[1]);
  assertFalse("max_completion_tokens" in bodies[1]);
  assertEquals(bodies[1].model, bodies[0].model);
});

Deno.test("callGroq waits out a short 429 and retries once", async () => {
  const { bodies, fetchImpl } = scripted([
    new Response("{}", { status: 429, headers: { "retry-after": "0" } }),
    okResponse(),
  ]);
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl);

  assertEquals(result?.reply, "Sure.");
  assertEquals(bodies.length, 2);
});

Deno.test("callGroq does NOT block a customer on a long 429: flags it and returns null", async () => {
  const { bodies, fetchImpl } = scripted([
    new Response('{"error":{"message":"Rate limit reached"}}', { status: 429, headers: { "retry-after": "38" } }),
  ]);
  const debug: { rateLimited?: boolean; info?: unknown } = {};
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), debug, fetchImpl);

  assertEquals(result, null);
  assertEquals(bodies.length, 1);
  assertEquals(debug.rateLimited, true);
});

// ---------------------------------------------------------------------------
// handler end-to-end, with Supabase + Groq stubbed at the network boundary
// ---------------------------------------------------------------------------

function withStubbedNetwork(groq: () => Response | Promise<Response>, menu = makeMenu(3)) {
  const original = globalThis.fetch;
  const groqBodies: Record<string, any>[] = [];

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/rest/v1/cafes")) {
      return Promise.resolve(new Response(JSON.stringify({ name: menu.cafeName }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    }
    if (url.includes("/rest/v1/menu_items")) {
      return Promise.resolve(new Response(JSON.stringify(menu.items.map((data) => ({ data }))), {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    }
    if (url.includes("api.groq.com")) {
      groqBodies.push(JSON.parse(init!.body as string));
      return Promise.resolve(groq());
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;

  return { groqBodies, restore: () => (globalThis.fetch = original) };
}

function request(body: unknown) {
  return new Request("https://stub.supabase.test/functions/v1/order-agent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-debug-timing": "1", "x-debug-token": "test-debug-token" },
    body: JSON.stringify(body),
  });
}

const cart = {
  status: "draft",
  items: [{ id: "line-1", menuItemId: uuid(1), name: "Item 1", quantity: 1, size: null, milk: null, temperature: null, decaf: false, modifiers: [] }],
};

Deno.test("handler: model sees short ids only, real ids come back, cards get real ids", async () => {
  const reply = { reply: "Item 2 is lovely.", needsClarification: false, order: { items: [{ menuItemId: "m1", quantity: 1 }] }, mentionedItemIds: ["m2", "m99"] };
  const net = withStubbedNetwork(() =>
    new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify(reply) } }] } }] }), { status: 200 })
  );
  try {
    const res = await handler(request({ cafeId: "cafe-1", transcript: "tell me about item 2", currentOrder: cart, history: [] }));
    const json = await res.json();

    // What the model was shown:
    const sent = JSON.stringify(net.groqBodies[0]);
    assertFalse(sent.includes("2e93cdf0"), "no UUID may reach the LLM (menu, schema or current order)");
    assertFalse(sent.includes("imageUrl"));
    assert(sent.includes('"m1"'));

    // What the app gets back:
    assertEquals(json.reply, "Item 2 is lovely.");
    assertEquals(json.order.items[0].menuItemId, uuid(1));
    assertEquals(json.mentionedItemIds, [uuid(2)], "hallucinated m99 dropped, m2 mapped to the real id");
    assertEquals(json.retryable, undefined);
  } finally {
    net.restore();
  }
});

Deno.test("handler: a 429 gives the 'busy' reply, keeps the customer's cart, and is retryable", async () => {
  const net = withStubbedNetwork(() =>
    new Response('{"error":{"message":"Rate limit reached ... TPM"}}', { status: 429, headers: { "retry-after": "38" } })
  );
  try {
    const res = await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }));
    const json = await res.json();

    assertEquals(json.reply, "I'm a little busy right now — give me a few seconds and try that again.");
    assertEquals(json.order, cart, "a failed turn must hand back the customer's own cart");
    assertEquals(json.retryable, true);
    assertEquals(json.needsClarification, true);
    assertEquals(json._debug.status, 429);
  } finally {
    net.restore();
  }
});

Deno.test("handler: a provider outage gets its own wording, keeps the cart, and is retryable", async () => {
  const net = withStubbedNetwork(() => new Response("upstream exploded", { status: 500 }));
  try {
    const res = await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }));
    const json = await res.json();

    // H2: a provider outage is no longer reported as "didn't catch that".
    assertEquals(json.reply, "I'm having trouble reaching my ordering service. Please try again in a moment.");
    assertEquals(json.errorCode, "llm_upstream");
    assertEquals(json.order, cart);
    assertEquals(json.retryable, true);
  } finally {
    net.restore();
  }
});

Deno.test("handler: an unparseable model answer no longer blanks the cart", async () => {
  const net = withStubbedNetwork(() =>
    new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: "{not json" } }] } }] }), { status: 200 })
  );
  try {
    const res = await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }));
    const json = await res.json();

    assertEquals(json.order, cart);
    assertEquals(json.retryable, true);
  } finally {
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// timeouts (H3): a hung provider must end the turn, classified, not hang it
// ---------------------------------------------------------------------------

/** A fetch that never answers on its own and only ends when its AbortSignal
 * fires — what a hung provider looks like to the caller. */
function hangingFetch(): typeof fetch {
  return ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    })) as typeof fetch;
}

Deno.test("callGroq: a request that never answers is aborted at the deadline with a TimeoutError", async () => {
  const started = performance.now();
  let caught: unknown;
  try {
    await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, hangingFetch(), 40);
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof DOMException && caught.name === "TimeoutError", `got ${caught}`);
  assert(performance.now() - started < 2000, "must fail at the deadline, not hang");
});

Deno.test("callGroq: the deadline covers ALL attempts together, not each one", async () => {
  // First attempt 400s, the retry (without optional params) then hangs.
  let calls = 0;
  const fetchImpl = ((_u: string | URL | Request, init?: RequestInit) => {
    calls++;
    if (calls === 1) return Promise.resolve(new Response("bad param", { status: 400 }));
    return new Promise<Response>((_r, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
  }) as typeof fetch;
  let caught: unknown;
  try {
    await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl, 40);
  } catch (err) {
    caught = err;
  }
  assertEquals(calls, 2);
  assert(caught instanceof DOMException && caught.name === "TimeoutError");
});

Deno.test("callGroq: a normal answer is unaffected by the deadline", async () => {
  const { fetchImpl } = scripted([okResponse()]);
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl, 5000);
  assertEquals(result?.reply, "Sure.");
});

Deno.test("handler: a Groq timeout returns a structured, retryable llm_timeout with the cart intact", async () => {
  const net = withStubbedNetwork(() => Promise.reject(new DOMException("The signal timed out.", "TimeoutError")));
  try {
    const res = await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }));
    const json = await res.json();

    assertEquals(res.status, 200);
    assertEquals(json.errorCode, "llm_timeout");
    assertEquals(json.retryable, true);
    assertEquals(json.order, cart);
    assertEquals(json.reply, "Sorry, that took too long on my side. Could you try that again?");
    const text = JSON.stringify(json);
    assertFalse(text.includes("test-key"), "no secret in the response");
    assertFalse(text.includes("signal timed out"), "no raw upstream/internal error text in the response");
  } finally {
    net.restore();
  }
});

Deno.test("handler: timeout, auth, rate-limit and malformed failures are told apart and leak no upstream text", async () => {
  const cases: { name: string; groq: () => Response | Promise<Response>; code: string }[] = [
    { name: "timeout", groq: () => Promise.reject(new DOMException("x", "TimeoutError")), code: "llm_timeout" },
    { name: "auth", groq: () => new Response('{"error":"invalid api key sk-LEAK"}', { status: 401 }), code: "llm_auth" },
    { name: "rate limit", groq: () => new Response("TPM sk-LEAK", { status: 429, headers: { "retry-after": "38" } }), code: "llm_rate_limited" },
    { name: "malformed", groq: () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: "{no" } }] } }] }), { status: 200 }), code: "llm_malformed" },
    { name: "no tool call", groq: () => new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 }), code: "llm_malformed" },
    { name: "5xx", groq: () => new Response("boom sk-LEAK", { status: 500 }), code: "llm_upstream" },
  ];
  for (const c of cases) {
    const net = withStubbedNetwork(c.groq);
    try {
      // No x-debug-timing header: this is what a real client sees.
      const res = await handler(new Request("https://stub.supabase.test/functions/v1/order-agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }),
      }));
      const json = await res.json();
      assertEquals(json.errorCode, c.code, c.name);
      assertEquals(json.retryable, true, c.name);
      assertEquals(json.order, cart, c.name);
      assertFalse(JSON.stringify(json).includes("sk-LEAK"), `${c.name}: upstream text must not reach the client`);
      assertEquals(json._debug, undefined, c.name);
    } finally {
      net.restore();
    }
  }
});

Deno.test("handler: every failure kind gets its OWN customer-facing reply, and none is 'didn't catch that'", async () => {
  const cases: { groq: () => Response | Promise<Response>; code: string }[] = [
    { groq: () => Promise.reject(new DOMException("x", "TimeoutError")), code: "llm_timeout" },
    { groq: () => new Response("x", { status: 401 }), code: "llm_auth" },
    { groq: () => new Response("x", { status: 429, headers: { "retry-after": "38" } }), code: "llm_rate_limited" },
    { groq: () => new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 }), code: "llm_malformed" },
    { groq: () => new Response("x", { status: 503 }), code: "llm_upstream" },
  ];
  const replies = new Map<string, string>();
  for (const c of cases) {
    const net = withStubbedNetwork(c.groq);
    try {
      const json = await (await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }))).json();
      assertEquals(json.errorCode, c.code);
      assertFalse(json.reply.includes("didn't quite catch"), `${c.code} must not blame the customer's speech`);
      replies.set(c.code, json.reply);
    } finally {
      net.restore();
    }
  }
  assertEquals(new Set(replies.values()).size, cases.length, "each failure has a distinct message");
});

// ---------------------------------------------------------------------------
// H4: output-budget truncation, token accounting, input caps
// ---------------------------------------------------------------------------

const truncatedResponse = (content = "") =>
  new Response(
    JSON.stringify({
      choices: [{ finish_reason: "length", message: { content, tool_calls: undefined } }],
      usage: { prompt_tokens: 3000, completion_tokens: 1024, total_tokens: 4024, completion_tokens_details: { reasoning_tokens: 1024 } },
    }),
    { status: 200 },
  );

const okWithUsage = () =>
  new Response(
    JSON.stringify({
      choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: { arguments: JSON.stringify(toolArgs) } }] } }],
      usage: { prompt_tokens: 3000, completion_tokens: 200, total_tokens: 3200, completion_tokens_details: { reasoning_tokens: 90 } },
    }),
    { status: 200 },
  );

Deno.test("callGroq: an answer cut off by the output cap is retried ONCE with a larger budget", async () => {
  const { bodies, fetchImpl } = scripted([truncatedResponse(), okWithUsage()]);
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl);

  assertEquals(result?.reply, "Sure.");
  assertEquals(bodies.length, 2);
  assertEquals(bodies[0].max_completion_tokens, 1024);
  assertEquals(bodies[1].max_completion_tokens, 2048, "the retry gets more room");
  assertEquals(bodies[1].reasoning_effort, "low", "…without turning reasoning up");
});

Deno.test("callGroq: still cut off after the retry -> a 'truncated' failure, and no third attempt", async () => {
  const { bodies, fetchImpl } = scripted([truncatedResponse(), truncatedResponse()]);
  const debug: Record<string, unknown> = {};
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), debug, fetchImpl);

  assertEquals(result, null);
  assertEquals(bodies.length, 2);
  assertEquals(debug.failure, "truncated");
});

Deno.test("callGroq: a tool call whose JSON was cut off mid-way is treated as truncation, not a crash", async () => {
  const cutOff = new Response(
    JSON.stringify({ choices: [{ finish_reason: "length", message: { tool_calls: [{ function: { arguments: '{"reply":"Sure' } }] } }] }),
    { status: 200 },
  );
  const { fetchImpl } = scripted([cutOff, okWithUsage()]);
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), {}, fetchImpl);
  assertEquals(result?.reply, "Sure.");
});

Deno.test("callGroq: no truncation retry when the optional cap was never applied", async () => {
  // First attempt is rejected (400) so the call falls back to the plain body.
  const { bodies, fetchImpl } = scripted([new Response("bad param", { status: 400 }), truncatedResponse()]);
  const debug: Record<string, unknown> = {};
  const result = await callGroq(promptInputs(), "hi", [], new RequestTimer("t"), debug, fetchImpl);

  assertEquals(result, null);
  assertEquals(bodies.length, 2, "no pointless third request");
  assertEquals(debug.failure, "truncated");
});

Deno.test("recordUsage sums tokens across attempts and reports counts only", () => {
  const debug: Record<string, any> = {};
  recordUsage({ usage: { prompt_tokens: 3000, completion_tokens: 1024, total_tokens: 4024, completion_tokens_details: { reasoning_tokens: 1000 } } }, debug, new RequestTimer("t"));
  recordUsage({ usage: { prompt_tokens: 3000, completion_tokens: 200, total_tokens: 3200 } }, debug, new RequestTimer("t"));

  assertEquals(debug.usage, { promptTokens: 6000, completionTokens: 1224, reasoningTokens: 1000, totalTokens: 7224 });
  recordUsage({}, debug, new RequestTimer("t")); // no usage field: no change, no throw
  assertEquals(debug.usage.totalTokens, 7224);
});

Deno.test("trimHistory keeps the most recent turns, caps each turn's length, and drops malformed entries", () => {
  const long = "x".repeat(5000);
  const history = [
    ...Array.from({ length: 12 }, (_, i) => ({ role: "customer" as const, text: `turn ${i}` })),
    { role: "assistant" as const, text: long },
    { role: "robot", text: "bad role" } as never,
    { role: "customer", text: 42 } as never,
    null as never,
  ];
  const out = trimHistory(history);

  assertEquals(out.length, 8);
  assertEquals(out.at(-1)!.text.length, 400);
  assertEquals(out[0].text, "turn 5", "oldest turns are the ones dropped");
  assertEquals(trimHistory(undefined), []);
  assertEquals(trimHistory("nope" as never), []);
});

Deno.test("handler: an oversized transcript and history never reach the model at full size", async () => {
  const net = withStubbedNetwork(() => okWithUsage());
  try {
    const history = Array.from({ length: 12 }, (_, i) => ({ role: "customer", text: "y".repeat(2000) + i }));
    await handler(request({ cafeId: "cafe-1", transcript: "z".repeat(10_000), currentOrder: cart, history }));

    const msgs = net.groqBodies[0].messages as { role: string; content: string }[];
    const user = msgs.at(-1)!;
    assertEquals(user.content.length, 600);
    // system + <=8 history + current utterance
    assert(msgs.length <= 10, `sent ${msgs.length} messages`);
    assert(msgs.slice(1, -1).every((m) => m.content.length <= 400));
  } finally {
    net.restore();
  }
});

Deno.test("handler: a truncated answer gets its own reply and errorCode, with the cart kept", async () => {
  const net = withStubbedNetwork(() => truncatedResponse());
  try {
    const json = await (await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }))).json();
    assertEquals(json.errorCode, "llm_truncated");
    assertEquals(json.retryable, true);
    assertEquals(json.order, cart);
    assertFalse(json.reply.includes("didn't quite catch"));
  } finally {
    net.restore();
  }
});

Deno.test("handler: token usage is reported in the debug payload on success", async () => {
  const net = withStubbedNetwork(() => okWithUsage());
  try {
    const json = await (await handler(request({ cafeId: "cafe-1", transcript: "a latte", currentOrder: cart, history: [] }))).json();
    assertEquals(json._usage.totalTokens, 3200);
  } finally {
    net.restore();
  }
});

// ---------------------------------------------------------------------------
// H5: the validated cart is authoritative, and the reply must agree with it
// ---------------------------------------------------------------------------

const { reconcileOrder, composeReconciledReply, checkProposedLine } = mod;

function line(id: string, n: number, extra: Record<string, unknown> = {}) {
  return { id, menuItemId: uuid(n), name: `Item ${n}`, quantity: 1, size: null, milk: null, temperature: null, decaf: false, modifiers: [], ...extra };
}

/** Runs one handler turn with the model's tool call stubbed. */
async function turnWith(model: Record<string, unknown>, currentItems: unknown[]) {
  const net = withStubbedNetwork(() =>
    new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify(model) } }] } }] }), { status: 200 })
  );
  try {
    const res = await handler(request({ cafeId: "cafe-1", transcript: "x", currentOrder: { status: "draft", items: currentItems }, history: [] }));
    return await res.json();
  } finally {
    net.restore();
  }
}

const names = (json: any) => json.order.items.map((i: any) => i.name);

Deno.test("H5: a valid new item is added, the model's own reply is kept, existing lines are preserved", async () => {
  const json = await turnWith(
    { reply: "Got it, one Item 2.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }, { menuItemId: "m2", quantity: 1 }], removedItemIds: [] } },
    [line("line-1", 1)],
  );
  assertEquals(json.reply, "Got it, one Item 2.");
  assertEquals(names(json), ["Item 1", "Item 2"]);
  assertEquals(json.order.items[0].id, "line-1", "existing line keeps its id");
  assertEquals(json.rejections, undefined);
});

Deno.test("H5: an unknown item is rejected and explained; the reply never claims it was added", async () => {
  const json = await turnWith(
    { reply: "Added a unicorn frappe for you!", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }, { menuItemId: "m99", quantity: 1, name: "Unicorn Frappe" }], removedItemIds: [] } },
    [line("line-1", 1)],
  );
  assertEquals(names(json), ["Item 1"]);
  assertFalse(json.reply.includes("Added a unicorn"));
  assert(json.reply.includes("couldn't add Unicorn Frappe"));
  assert(json.reply.includes("isn't on our menu"));
  assertEquals(json.rejections[0].action, "add");
});

Deno.test("H5: a cart line whose product is no longer available is removed WITH an explanation; other lines stay", async () => {
  const json = await turnWith(
    { reply: "Anything else?", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }, { id: "line-9", menuItemId: uuid(9), quantity: 1 }], removedItemIds: [] } },
    [line("line-1", 1), line("line-9", 9)],
  );
  assertEquals(names(json), ["Item 1"]);
  assert(json.reply.includes("Item 9 is no longer available"));
});

Deno.test("H5: an invalid modifier rejects the new line (not half-added) and lists the real options", async () => {
  const json = await turnWith(
    { reply: "One Item 1 with glitter, coming up.", needsClarification: false, order: { items: [{ menuItemId: "m1", quantity: 1, modifiers: ["Glitter"] }], removedItemIds: [] } },
    [],
  );
  assertEquals(json.order.items, []);
  assert(json.reply.includes('doesn\'t have "Glitter"'));
  assert(json.reply.includes("Extra shot"));
  assertFalse(json.reply.includes("coming up"));
});

Deno.test("H5: invalid milk / size / decaf / temperature are each refused with a reason, never nulled quietly", () => {
  const menu = makeMenu(3);
  const item1 = menu.items[0];
  const item2 = menu.items[1]; // no options at all
  assert(checkProposedLine({ menuItemId: item1.id, quantity: 1, milk: "Almond" }, item1)[0].includes("can't be made with Almond"));
  assert(checkProposedLine({ menuItemId: item1.id, quantity: 1, size: "Huge" }, item1)[0].includes("comes in Regular, Large"));
  assert(checkProposedLine({ menuItemId: item1.id, quantity: 1, temperature: "iced" }, item1)[0].includes("can't be served iced"));
  assert(checkProposedLine({ menuItemId: item2.id, quantity: 1, decaf: true }, item2)[0].includes("isn't available decaf"));
  assert(checkProposedLine({ menuItemId: item2.id, quantity: 1, milk: "Oat" }, item2)[0].includes("doesn't have milk options"));
  assertEquals(checkProposedLine({ menuItemId: item1.id, quantity: 2, milk: "Oat", size: "Large", decaf: true, modifiers: ["Extra shot"] }, item1), []);
  assertEquals(checkProposedLine({ menuItemId: item1.id, quantity: 0 }, item1).length, 1);
  assertEquals(checkProposedLine({ menuItemId: item1.id, quantity: NaN }, item1).length, 1);
});

Deno.test("H5: valid + invalid in one request = partial success, and the reply matches the cart exactly", async () => {
  const json = await turnWith(
    { reply: "Added an Item 3 and a unicorn frappe!", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }, { menuItemId: "m3", quantity: 2 }, { menuItemId: "m99", quantity: 1 }], removedItemIds: [] } },
    [line("line-1", 1)],
  );
  assertEquals(names(json), ["Item 1", "Item 3"]);
  assertEquals(json.order.items[1].quantity, 2);
  assert(json.reply.startsWith("Added 2 Item 3."));
  assert(json.reply.includes("couldn't add that item"));
  assertFalse(json.reply.includes("unicorn"));
  assertEquals(json.mentionedItemIds, [], "cards belonged to the model's reply, which was replaced");
});

Deno.test("H5: a line the model silently omitted is restored and the customer is told", async () => {
  const json = await turnWith(
    { reply: "Removed it!", needsClarification: false, order: { items: [{ id: "line-2", menuItemId: "m2", quantity: 1 }], removedItemIds: [] } },
    [line("line-1", 1), line("line-2", 2)],
  );
  assertEquals(names(json).sort(), ["Item 1", "Item 2"]);
  assert(json.reply.includes("kept Item 1"));
  assertFalse(json.reply.includes("Removed it"));
});

Deno.test("H5: explicit removal removes only that line and leaves the model's reply alone", async () => {
  const json = await turnWith(
    { reply: "Removed Item 1.", needsClarification: false, order: { items: [{ id: "line-2", menuItemId: "m2", quantity: 3 }], removedItemIds: ["line-1"] } },
    [line("line-1", 1), line("line-2", 2, { quantity: 3 })],
  );
  assertEquals(names(json), ["Item 2"]);
  assertEquals(json.order.items[0].quantity, 3, "unrelated line untouched");
  assertEquals(json.order.items[0].id, "line-2");
  assertEquals(json.reply, "Removed Item 1.");
});

Deno.test("H5: replacing a line = remove the old one, add the new one", async () => {
  const json = await turnWith(
    { reply: "Swapped for Item 3.", needsClarification: false, order: { items: [{ menuItemId: "m3", quantity: 1 }], removedItemIds: ["line-1"] } },
    [line("line-1", 1)],
  );
  assertEquals(names(json), ["Item 3"]);
  assertEquals(json.reply, "Swapped for Item 3.");
});

Deno.test("H5: quantity update by id changes only that line; a bad quantity leaves the old one", async () => {
  const ok = await turnWith(
    { reply: "Two Item 1.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 2 }, { id: "line-2", menuItemId: "m2", quantity: 1 }], removedItemIds: [] } },
    [line("line-1", 1), line("line-2", 2)],
  );
  assertEquals(ok.order.items.map((i: any) => [i.id, i.quantity]), [["line-1", 2], ["line-2", 1]]);
  assertEquals(ok.reply, "Two Item 1.");

  const bad = await turnWith(
    { reply: "Done.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 0 }], removedItemIds: [] } },
    [line("line-1", 1, { quantity: 4 })],
  );
  assertEquals(bad.order.items[0].quantity, 4);
  assert(bad.reply.includes("couldn't change Item 1"));
});

Deno.test("H5: an invalid edit to an existing line leaves that line exactly as it was", async () => {
  const json = await turnWith(
    { reply: "Made it huge.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1, size: "Huge" }], removedItemIds: [] } },
    [line("line-1", 1, { size: "Regular" })],
  );
  assertEquals(json.order.items[0].size, "Regular");
  assertFalse(json.reply.includes("huge"));
  assert(json.reply.includes("It's unchanged"));
});

Deno.test("H5: an option change by id is applied when valid", async () => {
  const json = await turnWith(
    { reply: "Large it is.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1, size: "Large", milk: "Oat" }], removedItemIds: [] } },
    [line("line-1", 1, { size: "Regular" })],
  );
  assertEquals([json.order.items[0].id, json.order.items[0].size, json.order.items[0].milk], ["line-1", "Large", "Oat"]);
  assertEquals(json.reply, "Large it is.");
});

Deno.test("H5: a response with no items never blanks the cart", async () => {
  const json = await turnWith({ reply: "Hmm.", needsClarification: true, order: {} }, [line("line-1", 1)]);
  assertEquals(names(json), ["Item 1"]);
});

Deno.test("H5: an empty item list with no removals keeps every line (and says so)", async () => {
  const json = await turnWith({ reply: "Cleared!", needsClarification: false, order: { items: [], removedItemIds: [] } }, [line("line-1", 1)]);
  assertEquals(names(json), ["Item 1"]);
  assertFalse(json.reply.includes("Cleared"));
});

Deno.test("H5: model-supplied ids can't collide: a repeated id becomes a new line, an invented id is dropped", () => {
  const menu = makeMenu(3);
  const r = reconcileOrder([line("line-1", 1)] as any, [
    { id: "line-1", menuItemId: menu.items[0].id, quantity: 1 },
    { id: "line-1", menuItemId: menu.items[2].id, quantity: 1 },
    { id: "made-up", menuItemId: menu.items[1].id, quantity: 1 },
  ], [], menu as any);
  assertEquals(r.items.length, 3);
  assertEquals(r.items.map((i: any) => i.id), ["line-1", undefined, undefined]);
  assertEquals(r.rejections, []);
});

Deno.test("H5: the composed reply only describes what is really in the result", () => {
  const menu = makeMenu(3);
  const r = reconcileOrder([line("line-1", 1)] as any, [
    { id: "line-1", menuItemId: menu.items[0].id, quantity: 1 },
    { menuItemId: menu.items[2].id, quantity: 1, milk: "Almond" },
  ], [], menu as any);
  const reply = composeReconciledReply(r);
  assertEquals(r.items.length, 1);
  assertFalse(reply.startsWith("Added"));
  assert(reply.includes("couldn't add Item 3"));
});

Deno.test("H5: the tool schema carries line ids and the explicit removal list", () => {
  const tool = buildOpenAiTool(["m1"]) as any;
  const order = tool.function.parameters.properties.order;
  assertEquals(order.required, ["items", "removedItemIds"]);
  assert("id" in order.properties.items.items.properties);
  assert(buildSystemPrompt({ cafeName: "x", items: [] }, { items: [] }).includes("removedItemIds"));
});

// ---------------------------------------------------------------------------
// H5 second pass: ids, removal safety, quantities, announcements, cards
// ---------------------------------------------------------------------------

const { MAX_LINE_QUANTITY, unannouncedRemovals } = mod;

Deno.test("H5b: existing line ids are actually shown to the model and the schema lets it return them", async () => {
  const net = withStubbedNetwork(() =>
    new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify({ reply: "ok", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }], removedItemIds: [] } }) } }] } }] }), { status: 200 })
  );
  try {
    await handler(request({ cafeId: "cafe-1", transcript: "x", currentOrder: { status: "draft", items: [line("line-1", 1)] }, history: [] }));
    const sent = JSON.stringify(net.groqBodies[0]);
    assert(sent.includes("line-1"), "the CURRENT ORDER json the model sees carries the line id");
    const props = net.groqBodies[0].tools[0].function.parameters.properties.order.properties;
    assert("id" in props.items.items.properties);
    assert("removedItemIds" in props);
  } finally {
    net.restore();
  }
});

Deno.test("H5b: two lines of the same product with different options are told apart (by id, and by content without ids)", async () => {
  const cartTwo = [line("a", 1), line("b", 1, { modifiers: ["Extra shot"] })];
  // By id: edit only the Extra-shot line.
  const byId = await turnWith(
    { reply: "Two of those.", needsClarification: false, order: { items: [{ id: "a", menuItemId: "m1", quantity: 1 }, { id: "b", menuItemId: "m1", quantity: 2, modifiers: ["Extra shot"] }], removedItemIds: [] } },
    cartTwo,
  );
  assertEquals(byId.order.items.map((i: any) => [i.id, i.quantity, i.modifiers.length]), [["a", 1, 0], ["b", 2, 1]]);

  // Without ids, even listed in the opposite order: still matched by content.
  const byContent = await turnWith(
    { reply: "Two of those.", needsClarification: false, order: { items: [{ menuItemId: "m1", quantity: 2, modifiers: ["Extra shot"] }, { menuItemId: "m1", quantity: 1 }], removedItemIds: [] } },
    cartTwo,
  );
  assertEquals(byContent.order.items.map((i: any) => [i.id, i.quantity]), [["b", 2], ["a", 1]]);
  assertEquals(byContent.rejections, undefined);

  // Removing one of them removes exactly that one.
  const removeOne = await turnWith(
    { reply: "Dropped the extra shot one.", needsClarification: false, order: { items: [{ id: "a", menuItemId: "m1", quantity: 1 }], removedItemIds: ["b"] } },
    cartTwo,
  );
  assertEquals(removeOne.order.items.map((i: any) => i.id), ["a"]);
});

Deno.test("H5b: a wrong, duplicate or foreign removal id can't remove anything else", async () => {
  // Typo'd id while the real line is also omitted: the real line stays, customer told.
  const typo = await turnWith(
    { reply: "Removed it.", needsClarification: false, order: { items: [{ id: "line-2", menuItemId: "m2", quantity: 1 }], removedItemIds: ["line-11"] } },
    [line("line-1", 1), line("line-2", 2)],
  );
  assertEquals(names(typo).sort(), ["Item 1", "Item 2"]);
  assert(typo.reply.includes("kept Item 1"));

  // Duplicates and non-strings are harmless and affect only the named line.
  const dup = await turnWith(
    { reply: "Removed Item 1.", needsClarification: false, order: { items: [{ id: "line-2", menuItemId: "m2", quantity: 1 }], removedItemIds: ["line-1", "line-1", 7, null] } },
    [line("line-1", 1), line("line-2", 2)],
  );
  assertEquals(names(dup), ["Item 2"]);

  // An id that isn't in the cart (e.g. invented) removes nothing.
  const foreign = await turnWith(
    { reply: "Anything else?", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }], removedItemIds: ["not-in-cart"] } },
    [line("line-1", 1)],
  );
  assertEquals(names(foreign), ["Item 1"]);
  assertEquals(foreign.reply, "Anything else?");
});

Deno.test("H5b: a line that is both returned AND listed for removal is kept, and the customer is told", async () => {
  const json = await turnWith(
    { reply: "Removed Item 1.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }], removedItemIds: ["line-1"] } },
    [line("line-1", 1)],
  );
  assertEquals(names(json), ["Item 1"]);
  assertFalse(json.reply.startsWith("Removed"));
  assert(json.reply.includes("kept Item 1"));
});

Deno.test("H5b: a real removal the model's reply doesn't mention is announced; one it does mention isn't repeated", async () => {
  const silent = await turnWith(
    { reply: "Anything else?", needsClarification: false, order: { items: [{ id: "line-2", menuItemId: "m2", quantity: 1 }], removedItemIds: ["line-1"] } },
    [line("line-1", 1, { name: "Flat White" }), line("line-2", 2)],
  );
  assertEquals(silent.reply, "Anything else? Removed Flat White.");

  const said = await turnWith(
    { reply: "Okay, no flat white.", needsClarification: false, order: { items: [{ id: "line-2", menuItemId: "m2", quantity: 1 }], removedItemIds: ["line-1"] } },
    [line("line-1", 1, { name: "Flat White" }), line("line-2", 2)],
  );
  assertEquals(said.reply, "Okay, no flat white.");
  assertEquals(unannouncedRemovals("Dropped the latte.", [{ menuItemId: "x", quantity: 1, name: "Oat Latte" }]), []);
});

Deno.test("H5b: quantities — NaN, Infinity, zero, negative, fractional, huge, missing and non-numeric are refused, never made 1", () => {
  const menu = makeMenu(3);
  const item = menu.items[0];
  for (const bad of [NaN, Infinity, -Infinity, 0, -2, 1.5, 2.9, MAX_LINE_QUANTITY + 1, 1000, "3", null, undefined]) {
    assertEquals(
      checkProposedLine({ menuItemId: item.id, quantity: bad as any }, item).length,
      1,
      `quantity ${String(bad)} must be refused`,
    );
  }
  assertEquals(checkProposedLine({ menuItemId: item.id, quantity: 1 }, item), []);
  assertEquals(checkProposedLine({ menuItemId: item.id, quantity: MAX_LINE_QUANTITY }, item), []);
});

Deno.test("H5b: an invalid quantity on a new line adds nothing; on an existing line it changes nothing; both are explained", async () => {
  const fractional = await turnWith(
    { reply: "Added 2 Item 2.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }, { menuItemId: "m2", quantity: 2.5 }], removedItemIds: [] } },
    [line("line-1", 1)],
  );
  assertEquals(names(fractional), ["Item 1"]);
  assert(fractional.reply.includes("whole number from 1 to 20"));
  assertFalse(fractional.reply.includes("Added 2 Item 2"));

  const huge = await turnWith(
    { reply: "Fifty!", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 50 }], removedItemIds: [] } },
    [line("line-1", 1, { quantity: 2 })],
  );
  assertEquals(huge.order.items[0].quantity, 2);
  assert(huge.reply.includes("couldn't change Item 1"));
});

// Groq validates tool calls against this schema and rejects the whole call on
// any mismatch, so it must accept what the server can handle by itself.
Deno.test("the tool schema leaves quantity limits to the server and accepts null lists", () => {
  const params = (buildOpenAiTool(["m1"]) as any).function.parameters.properties;
  const line = params.order.properties.items.items.properties;
  assertEquals(line.quantity, { type: "integer" });
  for (const list of [line.modifiers, params.order.properties.removedItemIds, params.mentionedItemIds]) {
    assertEquals(list.type, ["array", "null"]);
  }
});

Deno.test("fifty lattes with null modifiers is refused with the limit, not a generic failure", async () => {
  const body = await turnWith(
    {
      reply: "Fifty coming up.",
      needsClarification: false,
      order: { items: [{ menuItemId: "m1", quantity: MAX_LINE_QUANTITY + 30, modifiers: null }], removedItemIds: null },
      mentionedItemIds: null,
    },
    [],
  );
  assertEquals(body.order.items, []);
  assert(body.reply.includes(`from 1 to ${MAX_LINE_QUANTITY}`), body.reply);
});

Deno.test("H5b: cards — a rejected item gets no card; a normal turn keeps the model's cards; cards never alter the cart", async () => {
  const rejected = await turnWith(
    { reply: "Added.", needsClarification: false, order: { items: [{ menuItemId: "m99", quantity: 1 }], removedItemIds: [] }, mentionedItemIds: ["m99", "m3"] },
    [line("line-1", 1)],
  );
  assertEquals(rejected.mentionedItemIds, []);
  assertEquals(names(rejected), ["Item 1"]);

  const normal = await turnWith(
    { reply: "Item 3 is lovely.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1 }], removedItemIds: [] }, mentionedItemIds: ["m3"] },
    [line("line-1", 1)],
  );
  assertEquals(normal.mentionedItemIds, [uuid(3)]);
  assertEquals(names(normal), ["Item 1"], "a card for an item not in the cart doesn't add it, and the cart line stays");
});

// ---------------------------------------------------------------------------
// M4: public-endpoint protection — size caps, rate limits, operator-only debug
// ---------------------------------------------------------------------------

const { MAX_BODY_CHARS, MAX_ORDER_LINES, clientIp, checkRateLimits, debugAllowed } = mod;

function rawRequest(body: string, headers: Record<string, string> = {}, method = "POST") {
  return new Request("https://stub.supabase.test/functions/v1/order-agent", {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "GET" ? undefined : body,
  });
}

const okModel = { reply: "ok", needsClarification: false, order: { items: [], removedItemIds: [] } };
const groqOk = () =>
  new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify(okModel) } }] } }] }), { status: 200 });

/** Network stub that also answers the rate-limit RPC. */
function withLimiter(verdict: () => Response | Promise<Response>) {
  const calls: Record<string, any>[] = [];
  const original = globalThis.fetch;
  const inner = withStubbedNetwork(groqOk);
  const stubbed = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/rest/v1/rpc/check_rate_limits")) {
      calls.push({ headers: init!.headers, body: JSON.parse(init!.body as string) });
      return Promise.resolve(verdict());
    }
    return stubbed(input as any, init);
  }) as typeof fetch;
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  return {
    calls,
    groqBodies: inner.groqBodies,
    restore: () => {
      Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
      inner.restore();
      globalThis.fetch = original;
    },
  };
}

const allowRow = () => new Response(JSON.stringify([{ allowed: true, blocked_bucket: null, retry_after_seconds: 0 }]), { status: 200 });
const blockRow = () => new Response(JSON.stringify([{ allowed: false, blocked_bucket: "order-agent:ip:1.2.3.4", retry_after_seconds: 17 }]), { status: 200 });
const validBody = () => JSON.stringify({ cafeId: "cafe-1", transcript: "a latte", currentOrder: { status: "draft", items: [] }, history: [] });

Deno.test("M4: an over-limit caller is refused BEFORE the model is called, keeps their cart, and is told to wait", async () => {
  const net = withLimiter(blockRow);
  try {
    const cartBody = JSON.stringify({ cafeId: "cafe-1", transcript: "x", currentOrder: { status: "draft", items: [line("line-1", 1)] }, history: [] });
    const res = await handler(rawRequest(cartBody, { "cf-connecting-ip": "1.2.3.4" }));
    const json = await res.json();
    assertEquals(net.groqBodies.length, 0, "no Groq call for a rate-limited request");
    assertEquals(json.errorCode, "rate_limited");
    assertEquals(json.retryable, true);
    assertEquals(json.retryAfterSeconds, 17);
    assertEquals(json.order.items.length, 1, "the customer's cart is handed back untouched");
    assertFalse(json.reply.toLowerCase().includes("didn't quite catch"));
  } finally {
    net.restore();
  }
});

Deno.test("M4: an allowed request charges the caller's IP first, then the café, in one limiter call, with the service key", async () => {
  const net = withLimiter(allowRow);
  try {
    const res = await handler(rawRequest(validBody(), { "cf-connecting-ip": "9.9.9.9" }));
    assertEquals((await res.json()).errorCode, undefined);
    assertEquals(net.calls.length, 1);
    assertEquals(net.calls[0].body.p_buckets, ["order-agent:ip:9.9.9.9", "order-agent:cafe:cafe-1"]);
    assertEquals(net.calls[0].body.p_window_seconds, 60);
    assertEquals((net.calls[0].headers as any).authorization, "Bearer service-key");
    assertEquals(net.groqBodies.length, 1);
  } finally {
    net.restore();
  }
});

Deno.test("M4: the limiter fails OPEN — an error, a missing function or a timeout never stops ordering", async () => {
  for (const verdict of [
    () => new Response(JSON.stringify({ message: "function check_rate_limits not found" }), { status: 404 }),
    () => new Response("boom", { status: 500 }),
    () => { throw new Error("network down"); },
  ]) {
    const net = withLimiter(verdict as any);
    try {
      const res = await handler(rawRequest(validBody()));
      const json = await res.json();
      assertEquals(json.errorCode, undefined);
      assertEquals(net.groqBodies.length, 1, "the order still reached the model");
    } finally {
      net.restore();
    }
  }
});

Deno.test("M4: without a service key (e.g. limiter not set up yet) requests are simply allowed and no RPC is attempted", async () => {
  const net = withStubbedNetwork(groqOk);
  try {
    const res = await handler(rawRequest(validBody()));
    assertEquals((await res.json()).errorCode, undefined);
  } finally {
    net.restore();
  }
});

Deno.test("M4: checkRateLimits reports the retry delay and never throws", async () => {
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "k");
  try {
    assertEquals(await checkRateLimits([{ key: "a", limit: 1 }], 60, (() => Promise.resolve(blockRow())) as any), { allowed: false, retryAfter: 17 });
    assertEquals(await checkRateLimits([{ key: "a", limit: 1 }], 60, (() => Promise.reject(new Error("x"))) as any), { allowed: true });
  } finally {
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  }
});

Deno.test("M4: oversized or malformed requests are refused cheaply, before any menu lookup or model call", async () => {
  const net = withStubbedNetwork(groqOk);
  try {
    const big = JSON.stringify({ cafeId: "cafe-1", transcript: "x".repeat(MAX_BODY_CHARS), currentOrder: { items: [] }, history: [] });
    assertEquals((await handler(rawRequest(big))).status, 413);
    assertEquals((await handler(rawRequest("{not json"))).status, 400);
    assertEquals((await handler(rawRequest("null"))).status, 400);
    assertEquals((await handler(rawRequest(JSON.stringify({ cafeId: "c".repeat(200), currentOrder: { items: [] } })))).status, 400);
    assertEquals((await handler(rawRequest(JSON.stringify({ cafeId: 5, currentOrder: { items: [] } })))).status, 400);
    assertEquals((await handler(rawRequest(JSON.stringify({ cafeId: "cafe-1" })))).status, 400);
    const tooMany = JSON.stringify({ cafeId: "cafe-1", transcript: "x", currentOrder: { items: Array.from({ length: MAX_ORDER_LINES + 1 }, (_, i) => line(`l${i}`, 1)) }, history: [] });
    assertEquals((await handler(rawRequest(tooMany))).status, 400);
    assertEquals((await handler(rawRequest("", {}, "GET"))).status, 405);
    assertEquals(net.groqBodies.length, 0);
  } finally {
    net.restore();
  }
});

Deno.test("M4: a normal-sized order at the line cap is still accepted", async () => {
  const net = withStubbedNetwork(groqOk);
  try {
    const items = Array.from({ length: MAX_ORDER_LINES }, (_, i) => line(`l${i}`, 1, { modifiers: [`m${i}`] }));
    const res = await handler(rawRequest(JSON.stringify({ cafeId: "cafe-1", transcript: "x", currentOrder: { status: "draft", items }, history: [] })));
    assertEquals(res.status, 200);
  } finally {
    net.restore();
  }
});

Deno.test("M4: debug output (_timing/_usage/_debug) needs the operator token; the public header alone gets nothing", async () => {
  const net = withStubbedNetwork(groqOk);
  try {
    const call = async (headers: Record<string, string>) => await (await handler(rawRequest(validBody(), headers))).json();

    const publicCaller = await call({ "x-debug-timing": "1" });
    const wrongToken = await call({ "x-debug-timing": "1", "x-debug-token": "guess" });
    const operator = await call({ "x-debug-timing": "1", "x-debug-token": "test-debug-token" });
    const tokenOnly = await call({ "x-debug-token": "test-debug-token" });
    for (const j of [publicCaller, wrongToken, tokenOnly]) {
      assertEquals(j._timing, undefined);
      assertEquals(j._usage, undefined);
      assertEquals(j._debug, undefined);
    }
    assert(operator._timing !== undefined);

    // With no secret configured on the server, debug is off for everyone.
    Deno.env.delete("DEBUG_TIMING_TOKEN");
    try {
      const noSecret = await call({ "x-debug-timing": "1", "x-debug-token": "" });
      assertEquals(noSecret._timing, undefined);
      assertFalse(debugAllowed(rawRequest("{}", { "x-debug-timing": "1", "x-debug-token": "" })));
    } finally {
      Deno.env.set("DEBUG_TIMING_TOKEN", "test-debug-token");
    }
  } finally {
    net.restore();
  }
});

// ---- M4 security review fixes -------------------------------------------

const { normaliseIp, resetLocalRateLimits } = mod;

Deno.test("M4 review: only Cloudflare's header is trusted; client-settable headers can't pick a bucket", () => {
  assertEquals(clientIp(rawRequest("", { "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" })), "1.1.1.1");
  // Spoofable headers are IGNORED, so a caller can't evade their own bucket or name a victim's.
  assertEquals(clientIp(rawRequest("", { "x-forwarded-for": "3.3.3.3, 4.4.4.4" })), "unknown");
  assertEquals(clientIp(rawRequest("", { "x-forwarded-for": "3.3.3.3" })), "unknown", "a well-formed spoofed XFF must not be believed");
  assertEquals(clientIp(rawRequest("", { "x-real-ip": "5.5.5.5" })), "unknown");
  assertEquals(clientIp(rawRequest("", {})), "unknown");
  // Garbage in the trusted header can't put arbitrary text in a bucket key.
  assertEquals(clientIp(rawRequest("", { "cf-connecting-ip": "evil'; drop table x;--" })), "unknown");
  assertEquals(clientIp(rawRequest("", { "cf-connecting-ip": "z".repeat(500) })), "unknown");
  assertEquals(clientIp(rawRequest("", { "cf-connecting-ip": "999.1.1.1" })), "unknown");
});

Deno.test("M4 review: IP normalisation — IPv4 canonical, IPv6 collapsed to its /64, mapped IPv4 unwrapped", () => {
  assertEquals(normaliseIp(" 8.8.8.8 "), "8.8.8.8");
  assertEquals(normaliseIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:0db8:0001:0002/64");
  assertEquals(normaliseIp("2001:DB8:1:2::1"), "2001:0db8:0001:0002/64");
  assertEquals(normaliseIp("2001:db8:1:2:ffff::9"), "2001:0db8:0001:0002/64", "same /64, different host bits = same bucket");
  assertEquals(normaliseIp("::ffff:1.2.3.4"), "1.2.3.4");
  assertEquals(normaliseIp("::1"), "0000:0000:0000:0000/64");
  for (const bad of ["", null, undefined, "1.2.3", "1.2.3.4.5", ":::", "1::2::3", "gggg::1", "1:2:3:4:5:6:7:8:9", "12345::1"]) {
    assertEquals(normaliseIp(bad as any), null, `${String(bad)} must be rejected`);
  }
});

Deno.test("M4 review: a caller with no trusted IP shares one 'unknown' bucket with its own larger limit", async () => {
  const net = withLimiter(allowRow);
  try {
    await handler(rawRequest(validBody()));
    assertEquals(net.calls[0].body.p_buckets[0], "order-agent:ip:unknown");
    assertEquals(net.calls[0].body.p_limits[0], 300);
    await handler(rawRequest(validBody(), { "cf-connecting-ip": "7.7.7.7" }));
    assertEquals(net.calls[1].body.p_limits[0], 30);
  } finally {
    net.restore();
  }
});

Deno.test("M4 review: the café bucket uses the database's canonical id, so alternative UUID spellings share ONE bucket", async () => {
  const canonical = "2e93cdf0-cdfb-4e16-8fe2-f01ff9877605";
  const net = withLimiter(allowRow);
  const underlying = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/rest/v1/cafes")) {
      return Promise.resolve(new Response(JSON.stringify({ id: canonical, name: "Bean & Bloom Café" }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return underlying(input as any, init);
  }) as typeof fetch;
  try {
    for (const spelling of [canonical.toUpperCase(), canonical.replaceAll("-", ""), `{${canonical}}`]) {
      const body = JSON.stringify({ cafeId: spelling, transcript: "x", currentOrder: { items: [] }, history: [] });
      await handler(rawRequest(body, { "cf-connecting-ip": "6.6.6.6" }));
    }
    const cafeKeys = new Set(net.calls.map((c) => c.body.p_buckets[1]));
    assertEquals([...cafeKeys], [`order-agent:cafe:${canonical}`]);
  } finally {
    globalThis.fetch = underlying;
    net.restore();
  }
});

Deno.test("M4 review: if the shared limiter is unavailable, per-instance counters still cap a flood — and normal use is unaffected", async () => {
  resetLocalRateLimits();
  const outages: (() => Response)[] = [
    () => new Response(JSON.stringify({ message: "function not found" }), { status: 404 }), // SQL not run yet
    () => new Response("[]", { status: 200 }), // malformed answer
  ];
  for (const outage of outages) {
    resetLocalRateLimits();
    Deno.env.set("ORDER_AGENT_IP_PER_MIN", "3");
    const net = withLimiter(outage);
    try {
      const statuses: (string | undefined)[] = [];
      for (let i = 0; i < 5; i++) {
        const j = await (await handler(rawRequest(validBody(), { "cf-connecting-ip": "4.4.4.4" }))).json();
        statuses.push(j.errorCode);
      }
      assertEquals(statuses, [undefined, undefined, undefined, "rate_limited", "rate_limited"]);
      assertEquals(net.groqBodies.length, 3, "the flood never reached the model beyond the cap");
      // A different caller is unaffected by that caller's flood.
      const other = await (await handler(rawRequest(validBody(), { "cf-connecting-ip": "4.4.4.9" }))).json();
      assertEquals(other.errorCode, undefined);
    } finally {
      Deno.env.delete("ORDER_AGENT_IP_PER_MIN");
      net.restore();
      resetLocalRateLimits();
    }
  }
});

Deno.test("M4 review: the SQL cleanup is bounded, can't touch a live window, and keeps the function service-role only", async () => {
  for (const file of ["../../endpoint_rate_limits.sql", "../../schema.sql"]) {
    const sql = await Deno.readTextFile(new URL(file, import.meta.url));
    assert(sql.includes("limit 500"), `${file}: cleanup must be batch-limited`);
    assert(sql.includes("window_start < now() - interval '1 hour'"), `${file}: cleanup only removes finished windows`);
    assertFalse(sql.includes("interval '1 day'"));
    assert(sql.includes("revoke all on function public.check_rate_limits(text[], integer[], integer) from public, anon, authenticated;"));
    assert(sql.includes("grant execute on function public.check_rate_limits(text[], integer[], integer) to service_role;"));
    assert(sql.includes("alter table public.rate_limit_hits enable row level security;"));
  }
});

// ---------------------------------------------------------------------------
// Loose option spelling + request ids
// ---------------------------------------------------------------------------

const { canonicaliseOptions, safeRequestId } = mod;

Deno.test("options: loosely spelled options are mapped to the menu's own spelling and the line is added", async () => {
  const json = await turnWith(
    { reply: "One large oat latte.", needsClarification: false, order: { items: [{ menuItemId: "m1", quantity: 1, size: " LARGE ", milk: "oat", temperature: "HOT", modifiers: ["extra  shot"] }], removedItemIds: [] } },
    [],
  );
  assertEquals(json.rejections, undefined, "nothing was refused");
  assertEquals(json.reply, "One large oat latte.", "the model's own reply is kept");
  const l = json.order.items[0];
  assertEquals([l.size, l.milk, l.temperature, l.modifiers], ["Large", "Oat", "hot", ["Extra shot"]]);
});

Deno.test("options: an exact match always wins over a loose one", () => {
  const item = { ...makeMenu(1).items[0], sizes: [{ name: "small", priceDelta: 0 }, { name: "Small", priceDelta: 1 }] };
  assertEquals(canonicaliseOptions({ menuItemId: item.id, quantity: 1, size: "Small" }, item).size, "Small");
  assertEquals(canonicaliseOptions({ menuItemId: item.id, quantity: 1, size: "small" }, item).size, "small");
});

Deno.test("options: an ambiguous loose match is NOT guessed — it is refused and explained", async () => {
  const menu = makeMenu(3);
  menu.items[0].sizes = [{ name: "small", priceDelta: 0 }, { name: "Small", priceDelta: 1 }] as any;
  const net = withStubbedNetwork(
    () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify({ reply: "Small!", needsClarification: false, order: { items: [{ menuItemId: "m1", quantity: 1, size: "SMALL" }], removedItemIds: [] } }) } }] } }] }), { status: 200 }),
    menu,
  );
  try {
    const json = await (await handler(request({ cafeId: "cafe-1", transcript: "x", currentOrder: { status: "draft", items: [] }, history: [] }))).json();
    assertEquals(json.order.items, []);
    assert(json.reply.includes("comes in small, Small"));
  } finally {
    net.restore();
  }
});

Deno.test("options: a genuinely invalid option is still refused (loosening is spelling only)", async () => {
  const json = await turnWith(
    { reply: "Almond latte.", needsClarification: false, order: { items: [{ menuItemId: "m1", quantity: 1, milk: "Almond" }], removedItemIds: [] } },
    [],
  );
  assertEquals(json.order.items, []);
  assert(json.reply.includes("can't be made with Almond"));
});

Deno.test("options: an existing line echoed back in different case is unchanged — no spurious change, no rejection", async () => {
  const json = await turnWith(
    { reply: "Anything else?", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1, size: "large", milk: "OAT" }], removedItemIds: [] } },
    [line("line-1", 1, { size: "Large", milk: "Oat" })],
  );
  assertEquals(json.rejections, undefined);
  assertEquals(json.reply, "Anything else?");
  assertEquals([json.order.items[0].size, json.order.items[0].milk], ["Large", "Oat"]);
});

Deno.test("options: changing an existing line's option in loose case is applied as a proper change", async () => {
  const json = await turnWith(
    { reply: "Soy it is.", needsClarification: false, order: { items: [{ id: "line-1", menuItemId: "m1", quantity: 1, milk: "soy" }], removedItemIds: [] } },
    [line("line-1", 1, { milk: "Oat" })],
  );
  assertEquals([json.order.items[0].id, json.order.items[0].milk], ["line-1", "Soy"]);
  assertEquals(json.reply, "Soy it is.");
});

Deno.test("request id: caller-supplied ids are made log-safe; missing or junk ones get a server id", () => {
  assertEquals(safeRequestId("abc12345"), "abc12345");
  assertEquals(safeRequestId("a b\nc\r[evil]"), "abcevil", "no whitespace, newlines or brackets reach the logs");
  assertEquals(safeRequestId("x".repeat(200)).length, 32);
  assertEquals(safeRequestId(null).length, 8);
  assertEquals(safeRequestId("!!!!").length, 8, "nothing usable left -> generated");
});

Deno.test("request id: the id the app sends is the one in the server's timing, and CORS lets browsers send it", async () => {
  const net = withStubbedNetwork(groqOk);
  try {
    const res = await handler(new Request("https://stub.supabase.test/functions/v1/order-agent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "app-7f3a9c21", "x-debug-timing": "1", "x-debug-token": "test-debug-token" },
      body: validBody(),
    }));
    assertEquals((await res.json())._timing.requestId, "app-7f3a9c21");

    const preflight = await handler(new Request("https://stub.supabase.test/functions/v1/order-agent", { method: "OPTIONS" }));
    assert(preflight.headers.get("Access-Control-Allow-Headers")!.includes("x-request-id"),
      "without this, a browser blocks every request that carries x-request-id");
  } finally {
    net.restore();
  }
});
