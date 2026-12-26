// Runs the real handler with the database and Square faked at fetch level.
// Run: deno test --allow-env --allow-net --no-lock supabase/functions/pos-square-order-pay/pending.test.ts
import { assertEquals } from "jsr:@std/assert@1";

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_ANON_KEY", "anon-test-key");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test-key");

const { handler } = await import("./index.ts");

async function pay(squareOrder: Record<string, unknown>) {
  const writes: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const reply = (body: unknown) => Promise.resolve(Response.json(body));
    if (url.hostname.includes("squareup")) {
      if (request.method !== "GET") writes.push(`square ${request.method}`);
      return reply({ order: squareOrder });
    }
    if (url.pathname.endsWith("/rpc/get_vault_secret")) return reply("square-token");
    if (request.method !== "GET") {
      writes.push(`db ${request.method}`);
      return reply([]);
    }
    if (url.pathname.endsWith("/orders")) {
      return reply([{
        id: "order-1", cafe_id: "cafe-1", status: "payment_pending", external_order_id: "sq-1",
        pos_provider: "square", pos_connection_id: "conn-1", idempotency_key: "key-1",
      }]);
    }
    return reply([{ id: "conn-1", status: "active", access_token_secret_id: "secret-1" }]);
  }) as typeof fetch;
  try {
    const response = await handler(
      new Request("http://fn.test", { method: "POST", body: JSON.stringify({ orderId: "order-1" }) }),
    );
    return { status: response.status, body: await response.json(), writes };
  } finally {
    globalThis.fetch = original;
  }
}

Deno.test("not paid yet is a 200 PENDING that changes nothing", async () => {
  const result = await pay({ state: "OPEN", tenders: [] });
  assertEquals(result.status, 200);
  assertEquals(result.body.paymentStatus, "PENDING");
  assertEquals(result.writes, []);
});

Deno.test("a completed Square order is reported paid and recorded", async () => {
  const result = await pay({ state: "COMPLETED", tenders: [] });
  assertEquals(result.body.paymentStatus, "COMPLETED");
  assertEquals(result.writes, ["db PATCH"]);
});

Deno.test("a cancelled Square order is still refused", async () => {
  const result = await pay({ state: "CANCELED" });
  assertEquals(result.status, 409);
});
