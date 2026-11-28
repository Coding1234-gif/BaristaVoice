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
