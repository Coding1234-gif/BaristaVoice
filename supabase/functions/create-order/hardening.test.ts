// Hardening tests for create-order (public endpoint that feeds the café's POS):
// bounds, option validation against the menu, and rate limiting. Run with:
//   deno test --allow-env --allow-read supabase/functions/create-order
//
// Env is set BEFORE the module is imported (it reads it at load), and Supabase
// plus the POS relay are stubbed at the network boundary — no live project.
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";

Deno.env.set("SUPABASE_URL", "https://stub.supabase.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-key");

const mod = await import("./index.ts");
const {
  handler,
  validateRequestShape,
  findInvalidSelection,
  clientIp,
  normaliseIp,
  resetLocalRateLimits,
  MAX_ORDER_LINES,
  MAX_LINE_QUANTITY,
  MAX_BODY_CHARS,
} = mod;

const LATTE = "2e93cdf0-cdfb-4e16-8fe2-000000000001";
const menuRow = {
  id: LATTE,
  data: {
    name: "Latte",
    basePrice: 3,
    sizes: [{ name: "Regular", priceDelta: 0 }, { name: "Large", priceDelta: 0.4 }],
    milkOptions: [{ name: "Dairy", priceDelta: 0 }, { name: "Oat", priceDelta: 0.5 }],
    temperatureOptions: ["hot"],
    decafAvailable: true,
    modifiers: [{ name: "Extra shot", priceDelta: 0.6 }],
  },
};

const item = (extra: Record<string, unknown> = {}) => ({ menuItemId: LATTE, name: "Latte", quantity: 1, ...extra });
const order = (items: unknown[] = [item()], extra: Record<string, unknown> = {}) => ({
  cafeId: "2e93cdf0-cdfb-4e16-8fe2-f01ff9877605",
  idempotencyKey: "key-1",
  items,
  ...extra,
});

// --------------------------------------------------------------------------
// shape bounds
// --------------------------------------------------------------------------

Deno.test("shape: quantity, line count and text lengths are bounded", () => {
  const ok = (body: unknown) => validateRequestShape(body as any).ok;
  assert(ok(order([item({ quantity: MAX_LINE_QUANTITY })])));
  assertFalse(ok(order([item({ quantity: MAX_LINE_QUANTITY + 1 })])));
  assertFalse(ok(order([item({ quantity: 1_000_000 })])));
  assertFalse(ok(order([item({ quantity: 1.5 })])));
  assertFalse(ok(order([item({ quantity: 0 })])));
  assert(ok(order(Array.from({ length: MAX_ORDER_LINES }, () => item()))));
  assertFalse(ok(order(Array.from({ length: MAX_ORDER_LINES + 1 }, () => item()))));
  assertFalse(ok(order([item({ specialRequest: "x".repeat(141) })])));
  assert(ok(order([item({ specialRequest: "x".repeat(140) })])));
  assertFalse(ok(order([item({ name: "n".repeat(121) })])));
  assertFalse(ok(order([item({ modifiers: Array.from({ length: 11 }, () => "m") })])));
  assertFalse(ok(order([item({ modifiers: [42] })])));
  assertFalse(ok(order([item({ size: { evil: true } })])));
  assertFalse(ok(order([item({ decaf: "yes" })])));
  assertFalse(ok(order([item()], { idempotencyKey: "k".repeat(101) })));
  assertFalse(ok(order([item()], { cafeId: "c".repeat(101) })));
});

// --------------------------------------------------------------------------
// option validation
// --------------------------------------------------------------------------

Deno.test("selection: every option must be one the menu item offers", () => {
  const rows = [menuRow as any];
  assertEquals(findInvalidSelection([item({ size: "Large", milk: "Oat", temperature: "hot", decaf: true, modifiers: ["Extra shot"] })], rows), null);
  assertEquals(findInvalidSelection([item()], rows), null, "plain item is fine");
  assert(findInvalidSelection([item({ size: "Huge" })], rows)!.includes('"Huge" isn\'t an available size for Latte'));
  assert(findInvalidSelection([item({ milk: "Almond" })], rows)!.includes("milk"));
  assert(findInvalidSelection([item({ temperature: "iced" })], rows)!.includes("temperature"));
  assert(findInvalidSelection([item({ modifiers: ["Free upgrade"] })], rows)!.includes("Free upgrade"));
  const noDecaf = [{ ...menuRow, data: { ...menuRow.data, decafAvailable: false } } as any];
  assert(findInvalidSelection([item({ decaf: true })], noDecaf)!.includes("decaf"));
  // An item the menu fetch didn't return is left for create_canonical_order() to reject.
  assertEquals(findInvalidSelection([{ menuItemId: "unknown-id", name: "x", quantity: 1, size: "Huge" }], rows), null);
});

// --------------------------------------------------------------------------
// handler end to end (network stubbed)
// --------------------------------------------------------------------------

function stubNetwork(opts: { limiter?: () => Response } = {}) {
  const original = globalThis.fetch;
  const seen = { rpc: 0, limiter: [] as Record<string, any>[], pos: 0 };
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const json = (b: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } }));
    if (url.includes("/rpc/check_rate_limits")) {
      seen.limiter.push(JSON.parse(init!.body as string));
      return Promise.resolve(opts.limiter ? opts.limiter() : new Response(JSON.stringify([{ allowed: true }]), { status: 200 }));
    }
    if (url.includes("/rest/v1/menu_items")) return json([menuRow]);
    if (url.includes("/rpc/create_canonical_order")) {
      seen.rpc++;
      return json({ id: "order-1", status: "pending", total: 3 });
    }
    if (url.includes("pos-square-order-submit")) {
      seen.pos++;
      return json({ status: "sent_to_pos", externalOrderId: "sq-1" });
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = original) };
}

const post = (body: unknown, headers: Record<string, string> = {}, raw?: string) =>
  new Request("https://stub.supabase.test/functions/v1/create-order", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw ?? JSON.stringify(body),
  });

Deno.test("handler: a valid order is created, priced and relayed to the POS (unchanged behaviour)", async () => {
  resetLocalRateLimits();
  const net = stubNetwork();
  try {
    const res = await handler(post(order([item({ size: "Large", milk: "Oat" })])));
    const json = await res.json();
    assertEquals(res.status, 200);
    assertEquals(json.orderId, "order-1");
    assertEquals(net.seen.rpc, 1);
    assertEquals(net.seen.pos, 1);
  } finally {
    net.restore();
  }
});

Deno.test("handler: an unknown option is refused with a clear message BEFORE any order is created", async () => {
  resetLocalRateLimits();
  const net = stubNetwork();
  try {
    const res = await handler(post(order([item({ size: "Huge" })])));
    assertEquals(res.status, 400);
    assert((await res.json()).error.includes("isn't an available size"));
    assertEquals(net.seen.rpc, 0, "nothing written");
    assertEquals(net.seen.pos, 0, "nothing sent to the POS");
  } finally {
    net.restore();
  }
});

Deno.test("handler: oversized, malformed and wrong-method requests never reach the database or POS", async () => {
  resetLocalRateLimits();
  const net = stubNetwork();
  try {
    assertEquals((await handler(post(null, {}, "x".repeat(MAX_BODY_CHARS + 1)))).status, 413);
    assertEquals((await handler(post(null, {}, "{nope"))).status, 400);
    assertEquals((await handler(post(null, {}, "null"))).status, 400);
    assertEquals((await handler(post(order([item({ quantity: 500 })])))).status, 400);
    assertEquals((await handler(new Request("https://stub.supabase.test/x", { method: "GET" }))).status, 405);
    assertEquals(net.seen.rpc, 0);
    assertEquals(net.seen.pos, 0);
  } finally {
    net.restore();
  }
});

Deno.test("handler: an over-limit caller gets 429 + Retry-After and creates NOTHING", async () => {
  resetLocalRateLimits();
  const net = stubNetwork({
    limiter: () => new Response(JSON.stringify([{ allowed: false, blocked_bucket: "x", retry_after_seconds: 23 }]), { status: 200 }),
  });
  try {
    const res = await handler(post(order(), { "cf-connecting-ip": "1.2.3.4" }));
    assertEquals(res.status, 429);
    assertEquals(res.headers.get("Retry-After"), "23");
    assertEquals(net.seen.rpc, 0);
    assertEquals(net.seen.pos, 0);
  } finally {
    net.restore();
  }
});

Deno.test("handler: IP is charged first; café key is spelling-independent; spoofable headers ignored", async () => {
  resetLocalRateLimits();
  const net = stubNetwork();
  try {
    const cafe = "2e93cdf0-cdfb-4e16-8fe2-f01ff9877605";
    for (const spelling of [cafe, cafe.toUpperCase(), cafe.replaceAll("-", "")]) {
      await handler(post(order([item()], { cafeId: spelling }), { "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": "6.6.6.6" }));
    }
    const buckets = net.seen.limiter.map((l) => l.p_buckets);
    assertEquals(new Set(buckets.map((b) => b[0])), new Set(["create-order:ip:9.9.9.9"]));
    assertEquals(new Set(buckets.map((b) => b[1])).size, 1, "all spellings share ONE café bucket");
  } finally {
    net.restore();
  }
});

Deno.test("handler: if the shared limiter is down, per-instance counters still cap a flood", async () => {
  resetLocalRateLimits();
  Deno.env.set("CREATE_ORDER_IP_PER_MIN", "3");
  const net = stubNetwork({ limiter: () => new Response("down", { status: 500 }) });
  try {
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await handler(post(order(), { "cf-connecting-ip": "4.4.4.4" }))).status);
    assertEquals(codes, [200, 200, 200, 429, 429]);
    assertEquals(net.seen.rpc, 3);
    assertEquals((await handler(post(order(), { "cf-connecting-ip": "4.4.4.9" }))).status, 200, "other callers unaffected");
  } finally {
    Deno.env.delete("CREATE_ORDER_IP_PER_MIN");
    net.restore();
    resetLocalRateLimits();
  }
});

Deno.test("ip: only Cloudflare's header is trusted and values are normalised", () => {
  const r = (h: Record<string, string>) => new Request("https://x.test", { headers: h });
  assertEquals(clientIp(r({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2" })), "1.1.1.1");
  assertEquals(clientIp(r({ "x-forwarded-for": "3.3.3.3" })), "unknown");
  assertEquals(clientIp(r({ "cf-connecting-ip": "junk'; --" })), "unknown");
  assertEquals(normaliseIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:0db8:0001:0002/64");
});
