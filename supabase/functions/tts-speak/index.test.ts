// Tests for tts-speak's ElevenLabs timeout. Run with:
//   deno test --allow-env supabase/functions/tts-speak/index.test.ts
// ElevenLabs is replaced by an injected fetch — no live call, no real key.
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";

Deno.env.set("ELEVENLABS_API_KEY", "xi-secret-key");
Deno.env.set("ELEVENLABS_VOICE_ID", "voice-1");

const { handler } = await import("./index.ts");

function req(body: unknown = { text: "Hello there" }) {
  return new Request("https://stub.supabase.test/functions/v1/tts-speak", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Never answers on its own; ends only when the handler aborts it. */
const hangingFetch = ((_u: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_res, rej) => {
    init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason));
  })) as typeof fetch;

Deno.test("a hung ElevenLabs request ends in a structured 504 tts_timeout, with no secret or upstream text", async () => {
  const started = performance.now();
  const res = await handler(req(), hangingFetch, 40);
  const json = await res.json();

  assertEquals(res.status, 504);
  assertEquals(json.code, "tts_timeout");
  assert(performance.now() - started < 2000);
  const text = JSON.stringify(json);
  assertFalse(text.includes("xi-secret-key"));
  assertFalse(text.includes("voice-1"));
});

Deno.test("a normal response streams through untouched and the timer is cleared", async () => {
  const audio = new Uint8Array([1, 2, 3, 4]);
  const fetchImpl = (() => Promise.resolve(new Response(audio, { status: 200 }))) as typeof fetch;
  const res = await handler(req(), fetchImpl, 40);

  assertEquals(res.status, 200);
  assertEquals(new Uint8Array(await res.arrayBuffer()), audio);
  // If the timer were not cleared, Deno's leak sanitizer fails this test.
  await new Promise((r) => setTimeout(r, 80));
});

Deno.test("rate limit, auth and generic network failures are still told apart from a timeout", async () => {
  const mk = (r: () => Promise<Response>) => (() => r()) as typeof fetch;

  const limited = await handler(req(), mk(() => Promise.resolve(new Response("x", { status: 429 }))), 1000);
  assertEquals(limited.status, 429);

  const auth = await handler(req(), mk(() => Promise.resolve(new Response("sk-LEAK", { status: 401 }))), 1000);
  assertEquals(auth.status, 500);
  assertFalse(JSON.stringify(await auth.json()).includes("sk-LEAK"));

  const down = await handler(req(), mk(() => Promise.reject(new TypeError("dns"))), 1000);
  const json = await down.json();
  assertEquals(down.status, 502);
  assertEquals(json.code, undefined, "a connection failure is not reported as a timeout");
});

// ---------------------------------------------------------------------------
// M4: rate limiting and body cap
// ---------------------------------------------------------------------------
const { MAX_BODY_CHARS } = await import("./index.ts");

const audioFetch = (() => Promise.resolve(new Response(new Uint8Array([1, 2]), { status: 200 }))) as typeof fetch;
const limiter = (verdict: () => Response | Promise<Response>, calls: any[] = []) =>
  ((input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(init!.body as string), headers: init!.headers });
    return Promise.resolve(verdict());
  }) as typeof fetch;

Deno.test("M4: an over-limit caller gets 429 rate_limited with Retry-After, and ElevenLabs is never called", async () => {
  Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  try {
    let elevenCalls = 0;
    const eleven = (() => { elevenCalls++; return Promise.resolve(new Response("x")); }) as typeof fetch;
    const block = () => new Response(JSON.stringify([{ allowed: false, blocked_bucket: "tts-speak:ip:1.2.3.4", retry_after_seconds: 12 }]), { status: 200 });
    const res = await handler(req(), eleven, 9000, limiter(block));
    const json = await res.json();
    assertEquals(res.status, 429);
    assertEquals(json.code, "rate_limited");
    assertEquals(res.headers.get("Retry-After"), "12");
    assertEquals(elevenCalls, 0);
  } finally {
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  }
});

Deno.test("M4: an allowed request charges the caller's IP and the global bucket, then streams audio", async () => {
  Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  try {
    const calls: any[] = [];
    const allow = () => new Response(JSON.stringify([{ allowed: true }]), { status: 200 });
    const request = new Request("https://stub.supabase.test/functions/v1/tts-speak", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "8.8.8.8" },
      body: JSON.stringify({ text: "Hello there" }),
    });
    const res = await handler(request, audioFetch, 9000, limiter(allow, calls));
    assertEquals(res.status, 200);
    assertEquals(calls[0].body.p_buckets, ["tts-speak:ip:8.8.8.8", "tts-speak:all"]);
  } finally {
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  }
});

Deno.test("M4: the limiter failing never silences speech (fails open)", async () => {
  Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  try {
    const down = (() => Promise.reject(new Error("db down"))) as typeof fetch;
    const res = await handler(req(), audioFetch, 9000, down);
    assertEquals(res.status, 200);
    const notFound = limiter(() => new Response("{}", { status: 404 }));
    assertEquals((await handler(req(), audioFetch, 9000, notFound)).status, 200);
  } finally {
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  }
});

Deno.test("M4: an oversized or malformed body is refused before any limiter or ElevenLabs call", async () => {
  Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  try {
    const calls: any[] = [];
    const eleven = (() => { calls.push("eleven"); return Promise.resolve(new Response("x")); }) as typeof fetch;
    const lim = limiter(() => new Response("[]", { status: 200 }), calls);
    const big = new Request("https://stub.supabase.test/x", { method: "POST", body: JSON.stringify({ text: "a".repeat(MAX_BODY_CHARS) }) });
    assertEquals((await handler(big, eleven, 9000, lim)).status, 413);
    const notString = new Request("https://stub.supabase.test/x", { method: "POST", body: JSON.stringify({ text: { a: 1 } }) });
    assertEquals((await handler(notString, eleven, 9000, lim)).status, 400);
    const garbage = new Request("https://stub.supabase.test/x", { method: "POST", body: "{nope" });
    assertEquals((await handler(garbage, eleven, 9000, lim)).status, 400);
    assertEquals(calls, []);
  } finally {
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  }
});

// ---- M4 security review fixes -------------------------------------------
const { clientIp, normaliseIp, resetLocalRateLimits } = await import("./index.ts");

Deno.test("M4 review: tts-speak trusts only Cloudflare's header and normalises it", () => {
  const r = (h: Record<string, string>) => new Request("https://stub.supabase.test/x", { method: "POST", headers: h });
  assertEquals(clientIp(r({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" })), "1.1.1.1");
  assertEquals(clientIp(r({ "x-forwarded-for": "3.3.3.3" })), "unknown");
  assertEquals(clientIp(r({ "cf-connecting-ip": "not an ip" })), "unknown");
  assertEquals(normaliseIp("2001:db8:1:2::77"), "2001:0db8:0001:0002/64");
});

Deno.test("M4 review: tts-speak — unknown-IP callers get their own larger limit; a limiter outage is capped per instance", async () => {
  Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  Deno.env.set("TTS_IP_PER_MIN", "2");
  resetLocalRateLimits();
  try {
    const calls: any[] = [];
    const nope = limiter(() => new Response("{}", { status: 404 }), calls);
    const mk = (ip?: string) => new Request("https://stub.supabase.test/x", {
      method: "POST",
      headers: ip ? { "content-type": "application/json", "cf-connecting-ip": ip } : { "content-type": "application/json" },
      body: JSON.stringify({ text: "Hello there" }),
    });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await handler(mk("5.5.5.5"), audioFetch, 9000, nope)).status);
    assertEquals(codes, [200, 200, 429, 429]);
    assertEquals(calls[0].body.p_limits[0], 2);
    await handler(mk(), audioFetch, 9000, nope);
    assertEquals(calls.at(-1).body.p_buckets[0], "tts-speak:ip:unknown");
    assertEquals(calls.at(-1).body.p_limits[0], 600);
  } finally {
    Deno.env.delete("TTS_IP_PER_MIN");
    Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
    resetLocalRateLimits();
  }
});

Deno.test("request id: tts-speak echoes a log-safe id and lets browsers send the header", async () => {
  const res = await handler(
    new Request("https://stub.supabase.test/x", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": "app 7f[#]3a9c21" },
      body: JSON.stringify({ text: "Hello there" }),
    }),
    audioFetch,
  );
  assertEquals(res.headers.get("X-Request-Id"), "app7f3a9c21");

  const preflight = await handler(new Request("https://stub.supabase.test/x", { method: "OPTIONS" }));
  assert(preflight.headers.get("Access-Control-Allow-Headers")!.includes("x-request-id"));
});
