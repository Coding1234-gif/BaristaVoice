// Supabase Edge Function: tts-speak
//
// Holds the ElevenLabs API key server-side and turns barista reply text into
// spoken audio. The client never talks to ElevenLabs directly and never sees
// the API key — it only ever calls this function.
//
// Streams the ElevenLabs response straight through to the caller (no
// buffering the whole clip in memory) so playback can start as soon as the
// first bytes arrive.
//
// Self-contained on purpose (no imports from ../_shared/*) so this file can
// be pasted directly into the Supabase Dashboard's Edge Function editor,
// which doesn't resolve cross-function relative imports the way
// `supabase functions deploy` does.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  // x-request-id: sent by the app so its logs and these match. Browsers only
  // allow custom request headers that are listed here, so this function must
  // be deployed BEFORE a web build that sends it.
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-request-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY");
const ELEVENLABS_VOICE_ID = Deno.env.get("ELEVENLABS_VOICE_ID");
const ELEVENLABS_MODEL_ID = Deno.env.get("ELEVENLABS_MODEL_ID") ?? "eleven_flash_v2_5";

/** Reports stage timing back as a standard `Server-Timing` header (visible
 * in browser devtools network panel and readable by curl) instead of a JSON
 * field, since a successful response body here is raw audio, not JSON. */
class RequestTimer {
  private readonly t0 = performance.now();
  private marks: { label: string; atMs: number }[] = [];

  mark(label: string) {
    this.marks.push({ label, atMs: Math.round(performance.now() - this.t0) });
  }

  serverTimingHeader(): string {
    return this.marks.map((m) => `${m.label};dur=${m.atMs}`).join(", ");
  }
}

// A single call covers one chunk of a reply (the client splits long replies
// at sentence boundaries before calling this function). This cap just
// guards against an oversized single request reaching ElevenLabs.
const MAX_TEXT_LENGTH = 2000;

interface RequestBody {
  text?: string;
}

function errorResponse(
  status: number,
  message: string,
  code?: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(code ? { error: message, code } : { error: message }), {
    status,
    headers: { ...corsHeaders, ...extraHeaders, "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Abuse protection (M4). This function is public (verify_jwt = false) and
// every call spends ElevenLabs credits, so it is rate limited per caller IP
// and across all callers (Postgres-backed, see supabase/endpoint_rate_limits.sql),
// and the request body is size-capped. Self-contained on purpose — see the
// note at the top of this file — so these helpers mirror order-agent's.
// ---------------------------------------------------------------------------

/** One chunk is at most MAX_TEXT_LENGTH characters (up to 4 bytes each in
 * UTF-8, or 6 as JSON \uXXXX escapes); this bounds the whole JSON body. */
export const MAX_BODY_CHARS = 16_000;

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
      "tts-speak: shared rate limiter unavailable — using this instance's own counters:",
      err instanceof Error ? err.message : err,
    );
    return localRateLimit(buckets, windowSeconds);
  }
}

/** How long ElevenLabs gets to START answering (response headers). Only the
 * wait for headers is bounded: once audio is streaming, a long clip must not
 * be cut off mid-playback. The app gives up on this function at 12s
 * (ElevenLabsTtsService.requestTimeout), so this sits below that. */
export const ELEVENLABS_HEADERS_TIMEOUT_MS = 9_000;

export async function handler(
  req: Request,
  fetchImpl: typeof fetch = fetch,
  headersTimeoutMs: number = ELEVENLABS_HEADERS_TIMEOUT_MS,
  limiterFetch: typeof fetch = fetch,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return errorResponse(405, "Method not allowed.");
  }

  if (!ELEVENLABS_API_KEY) {
    return errorResponse(500, "ELEVENLABS_API_KEY is not configured on the server.");
  }

  // Caller-controlled and written to logs, so reduced to id-like characters.
  const requestId =
    (req.headers.get("x-request-id") ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) ||
    crypto.randomUUID().slice(0, 8);
  const timer = new RequestTimer();
  timer.mark("request_received");

  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_CHARS * 4) {
    return errorResponse(413, "Request is too large.");
  }
  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY_CHARS) return errorResponse(413, "Request is too large.");
  let body: RequestBody;
  try {
    body = JSON.parse(rawBody) as RequestBody;
  } catch {
    return errorResponse(400, "Request body must be valid JSON.");
  }

  if (typeof body?.text !== "string" && body?.text !== undefined) {
    return errorResponse(400, "text must be a string.");
  }
  const text = (body?.text ?? "").trim();
  if (!text) {
    return errorResponse(400, "text is required.");
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return errorResponse(
      400,
      `text is too long for a single request (max ${MAX_TEXT_LENGTH} characters) — split it into smaller chunks.`
    );
  }

  // Always the configured café voice — a client-supplied voice id is never
  // trusted, so nobody can make this function speak in an arbitrary voice.
  const voiceId = ELEVENLABS_VOICE_ID;
  if (!voiceId) {
    return errorResponse(500, "ELEVENLABS_VOICE_ID is not configured on the server.");
  }

  timer.mark("body_parsed");

  // Charged only for well-formed requests that would really reach ElevenLabs.
  const ip = clientIp(req);
  if (ip === "unknown") console.warn("tts-speak: no trusted client IP header on this request");
  const limit = await checkRateLimits(
    [
      {
        key: `tts-speak:ip:${ip}`,
        limit: ip === "unknown" ? intEnv("TTS_UNKNOWN_IP_PER_MIN", 600) : intEnv("TTS_IP_PER_MIN", 90),
      },
      { key: "tts-speak:all", limit: intEnv("TTS_ALL_PER_MIN", 400) },
    ],
    60,
    limiterFetch,
  );
  if (!limit.allowed) {
    return errorResponse(429, "Too many speech requests. Try again shortly.", "rate_limited", {
      "Retry-After": String(limit.retryAfter),
    });
  }

  let upstream: Response;
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(new DOMException("ElevenLabs did not respond in time.", "TimeoutError")),
    headersTimeoutMs,
  );
  try {
    timer.mark("elevenlabs_request_start");
    upstream = await fetchImpl(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=mp3_44100_128`,
      {
        method: "POST",
        signal: controller.signal,
        headers: {
          "xi-api-key": ELEVENLABS_API_KEY,
          "content-type": "application/json",
          accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text,
          model_id: ELEVENLABS_MODEL_ID,
        }),
      }
    );
    timer.mark("elevenlabs_response_headers_received");
  } catch (err) {
    if (controller.signal.aborted) {
      console.error("tts-speak: ElevenLabs timed out waiting for response headers");
      return errorResponse(504, "The speech provider took too long to respond. Try again shortly.", "tts_timeout");
    }
    console.error("tts-speak: network error calling ElevenLabs:", err);
    return errorResponse(502, "Could not reach the speech provider. Check your connection and try again.");
  }

  clearTimeout(timeoutId);

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    console.error("tts-speak: ElevenLabs API error:", upstream.status, detail);

    if (upstream.status === 401 || upstream.status === 403) {
      return errorResponse(500, "The speech provider rejected the request. Check server configuration.");
    }
    if (upstream.status === 429) {
      return errorResponse(429, "Rate limited by the speech provider. Try again shortly.");
    }
    return errorResponse(502, `The speech provider returned an error (status ${upstream.status}).`);
  }

  console.log(`[tts-speak ${requestId}]`, timer.serverTimingHeader());

  return new Response(upstream.body, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/octet-stream",
      "Server-Timing": timer.serverTimingHeader(),
      "X-Request-Id": requestId,
    },
  });
}

// Guarded so tests can import this file without starting a server.
if (import.meta.main) {
  Deno.serve((req) => handler(req));
}
