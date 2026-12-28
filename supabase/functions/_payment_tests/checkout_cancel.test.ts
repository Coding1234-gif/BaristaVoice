// pos-square-order-pay: reporting and cancelling the kiosk's Terminal checkout.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { call, setFakeEnv, withFakes } from "./fake_backend.ts";

setFakeEnv();
const { handler } = await import("../pos-square-order-pay/index.ts");

/** A Square holding one checkout, which a cancel moves to [afterCancel]. */
async function run(options: {
  body: Record<string, unknown>;
  status?: string;
  afterCancel?: string;
  orderId?: string;
}) {
  let status = options.status ?? "PENDING";
  let orderState = "OPEN";
  return await withFakes(
    {
      order: { status: "payment_pending" },
      square: (path) => {
        if (path.startsWith("/v2/orders/")) return { body: { order: { state: orderState } } };
        if (path.endsWith("/cancel")) {
          status = options.afterCancel ?? "CANCELED";
          if (status === "COMPLETED") {
            orderState = "COMPLETED";
            return { status: 400, body: { errors: [] } };
          }
        }
        return { body: { checkout: { id: "chk-1", order_id: options.orderId ?? "sq-1", status } } };
      },
    },
    async (recorded) => ({ ...(await call(handler, options.body)), ...recorded }),
  );
}

Deno.test("a cancelled checkout is reported at once", async () => {
  const r = await run({ body: { checkoutId: "chk-1" }, status: "CANCELED" });
  assertEquals(r.body.paymentStatus, "CANCELED");
  assertEquals(r.squareWrites, []);
});

Deno.test("an ordinary poll never cancels", async () => {
  const r = await run({ body: { checkoutId: "chk-1" } });
  assertEquals(r.body.paymentStatus, "PENDING");
  assertEquals(r.squareWrites, []);
});

Deno.test("giving up cancels the waiting checkout", async () => {
  const r = await run({ body: { checkoutId: "chk-1", cancelCheckout: true } });
  assertEquals(r.body.paymentStatus, "CANCELED");
  assertEquals(r.squareWrites.map((w) => `${w.method} ${w.path}`), ["POST /v2/terminals/checkouts/chk-1/cancel"]);
});

Deno.test("a payment that beats the cancel is recorded as paid", async () => {
  const r = await run({ body: { checkoutId: "chk-1", cancelCheckout: true }, afterCancel: "COMPLETED" });
  assertEquals(r.body.paymentStatus, "COMPLETED");
  assertEquals(r.dbWrites.map((w) => w.status), ["paid"]);
});

Deno.test("a cancel the buyer can still beat is not reported as cancelled", async () => {
  const r = await run({ body: { checkoutId: "chk-1", cancelCheckout: true }, afterCancel: "CANCEL_REQUESTED" });
  assertEquals(r.body.paymentStatus, "PENDING");
});

Deno.test("another order's checkout is neither cancelled nor reported", async () => {
  const r = await run({ body: { checkoutId: "chk-1", cancelCheckout: true }, orderId: "sq-other" });
  assertEquals(r.body.paymentStatus, "PENDING");
  assertEquals(r.squareWrites, []);
});

Deno.test("a malformed checkout id never reaches Square's terminal API", async () => {
  const r = await run({ body: { checkoutId: "../orders/x", cancelCheckout: true } });
  assertEquals(r.body.paymentStatus, "PENDING");
  assertEquals(r.squareWrites, []);
});
