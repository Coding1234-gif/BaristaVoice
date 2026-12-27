// What the payment handlers do TODAY in each scenario. Tests named "GAP" record
// behaviour that is wrong or risky; change them deliberately when it is fixed.
// Run: deno test --allow-env --allow-net --no-lock supabase/functions/_payment_tests/
import { assertEquals } from "jsr:@std/assert@1";
import { call, type Json, setFakeEnv, withFakes } from "./fake_backend.ts";

setFakeEnv();
const { handler: confirm } = await import("../pos-square-order-pay/index.ts");
const { handler: checkout } = await import("../pos-square-terminal-checkout/index.ts");

const tender = (status: string) => ({ payment_id: "pay-1", card_details: { status } });

async function confirmWith(squareOrder: Json, row: Json = {}) {
  return await withFakes(
    { order: row, square: () => ({ body: { order: squareOrder } }) },
    async (recorded) => ({ ...(await call(confirm)), ...recorded }),
  );
}

Deno.test("immediate capture that completes the Square order is recorded as paid", async () => {
  const r = await confirmWith({ state: "COMPLETED", tenders: [tender("CAPTURED")] });
  assertEquals(r.body.paymentStatus, "COMPLETED");
  assertEquals(r.dbWrites.map((w) => w.status), ["paid"]);
  assertEquals(r.dbWrites[0].external_payment_id, "pay-1");
  assertEquals(r.squareWrites, []);
});

Deno.test("GAP: captured money on a Square order left OPEN is never recognised", async () => {
  const r = await confirmWith({ state: "OPEN", tenders: [tender("CAPTURED")], net_amount_due_money: { amount: 0 } });
  assertEquals(r.body.paymentStatus, "PENDING");
  assertEquals(r.dbWrites, []);
});

Deno.test("GAP: a COMPLETED Square order is paid without checking any payment or amount", async () => {
  const r = await confirmWith({ state: "COMPLETED", tenders: [] });
  assertEquals(r.body.paymentStatus, "COMPLETED");
  assertEquals(r.dbWrites.map((w) => w.status), ["paid"]);
});

Deno.test("GAP: a locally cancelled order is still marked paid", async () => {
  const r = await confirmWith({ state: "COMPLETED", tenders: [tender("CAPTURED")] }, { status: "cancelled" });
  assertEquals(r.dbWrites.map((w) => w.status), ["paid"]);
});

Deno.test("GAP: cancelled, timed-out and declined checkouts all look like 'not paid yet'", async () => {
  // The Square order stays OPEN with no captured tender, and the checkout is never read.
  for (const tenders of [[], [tender("FAILED")], [tender("VOIDED")]]) {
    const r = await confirmWith({ state: "OPEN", tenders });
    assertEquals(r.body.paymentStatus, "PENDING");
    assertEquals(r.dbWrites, []);
  }
});

Deno.test("the older authorise-then-capture path still calls PayOrder", async () => {
  const r = await confirmWith({ state: "OPEN", version: 3, tenders: [tender("AUTHORIZED")] });
  assertEquals(r.squareWrites[0].path, "/v2/orders/sq-1/pay");
});

Deno.test("checkout asks for immediate capture by leaving autocomplete at Square's default", async () => {
  await withFakes(
    { order: { status: "sent_to_pos" }, square: () => ({ body: { checkout: { id: "chk-1", status: "PENDING" } } }) },
    async (recorded) => {
      await call(checkout);
      const sent = recorded.squareWrites[0].body!.checkout as Json;
      assertEquals(sent.payment_options, undefined);
      assertEquals(sent.amount_money, { amount: 420, currency: "GBP" });
      assertEquals(sent.order_id, "sq-1");
    },
  );
});

/** A Square that replays the checkout already made for a repeated key. */
function sandboxLike(options: { orderState?: string; statuses?: Record<string, string>; refuse?: boolean } = {}) {
  const keys: string[] = [];
  return {
    keys,
    square: (path: string, _request: Request, body: Json | null) => {
      if (path.startsWith("/v2/orders/")) return { body: { order: { state: options.orderState ?? "OPEN" } } };
      if (options.refuse) return { status: 400, body: { errors: [{ detail: "The order must be OPEN" }] } };
      const key = body!.idempotency_key as string;
      keys.push(key);
      return { body: { checkout: { id: `chk ${key}`, status: options.statuses?.[key] ?? "PENDING" } } };
    },
  };
}

async function startWith(fake: ReturnType<typeof sandboxLike>, status = "payment_failed") {
  return await withFakes(
    { order: { status }, square: fake.square },
    async (recorded) => ({ ...(await call(checkout)), ...recorded }),
  );
}

Deno.test("a live checkout is reused, so a double tap cannot start two", async () => {
  const fake = sandboxLike();
  await startWith(fake, "sent_to_pos");
  const second = await startWith(fake, "payment_pending");
  assertEquals(fake.keys, ["key-1-terminal", "key-1-terminal"]);
  assertEquals(second.body.checkoutId, "chk key-1-terminal");
});

Deno.test("Try Again replaces cancelled and timed-out checkouts with a new one", async () => {
  const fake = sandboxLike({ statuses: { "key-1-terminal": "CANCELED", "key-1-terminal-2": "CANCELED" } });
  const r = await startWith(fake);
  assertEquals(fake.keys, ["key-1-terminal", "key-1-terminal-2", "key-1-terminal-3"]);
  assertEquals(r.body.checkoutId, "chk key-1-terminal-3");
  assertEquals(r.body.status, "PENDING");
});

Deno.test("a checkout being cancelled is not replaced: the buyer may still finish it", async () => {
  const fake = sandboxLike({ statuses: { "key-1-terminal": "CANCEL_REQUESTED" } });
  await startWith(fake);
  assertEquals(fake.keys, ["key-1-terminal"]);
});

Deno.test("replacing checkouts stops after a limit", async () => {
  const keys = Array.from({ length: 10 }, (_, i) => i === 0 ? "key-1-terminal" : `key-1-terminal-${i + 1}`);
  const fake = sandboxLike({ statuses: Object.fromEntries(keys.map((k) => [k, "CANCELED"])) });
  const r = await startWith(fake);
  assertEquals(fake.keys, keys);
  assertEquals(r.status, 502);
});

Deno.test("Try Again after an unnoticed payment reports success, not failure", async () => {
  const fake = sandboxLike({ orderState: "COMPLETED", refuse: true });
  const r = await startWith(fake, "payment_pending");
  assertEquals(r.status, 200);
  assertEquals(r.body.alreadyPaid, true);
  assertEquals(typeof r.body.checkoutId, "string");
  assertEquals(r.squareWrites, []);
  assertEquals(r.dbWrites.map((w) => w.status), ["payment_pending"]);
});

Deno.test("an order already marked paid is left alone", async () => {
  const r = await startWith(sandboxLike(), "paid");
  assertEquals(r.body.alreadyPaid, true);
  assertEquals(r.dbWrites, []);
  assertEquals(r.squareWrites, []);
});

Deno.test("a payment that lands while the checkout is being created is not recorded as failed", async () => {
  let lookups = 0;
  const r = await withFakes(
    {
      order: { status: "payment_failed" },
      square: (path) =>
        path.startsWith("/v2/orders/")
          ? { body: { order: { state: ++lookups === 1 ? "OPEN" : "COMPLETED" } } }
          : { status: 400, body: { errors: [] } },
    },
    async (recorded) => ({ ...(await call(checkout)), ...recorded }),
  );
  assertEquals(r.body.alreadyPaid, true);
  assertEquals(r.dbWrites.map((w) => w.status), ["payment_pending"]);
});
