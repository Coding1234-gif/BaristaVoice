// Records how the Square SANDBOX actually behaves, and what BaristaVoice's real
// confirmation code answers for each case. No database and no real money: the
// host is fixed to the sandbox, which rejects production tokens.
//
// Run from the repo root (the token is read into memory only):
//   read -rs "SQUARE_SANDBOX_TOKEN?Sandbox token: " && export SQUARE_SANDBOX_TOKEN
//   deno run --allow-env --allow-net=connect.squareupsandbox.com,jsr.io --allow-write=supabase/sandbox supabase/sandbox/square_probe.ts
import { call, setFakeEnv } from "../functions/_payment_tests/fake_backend.ts";

const BASE = "https://connect.squareupsandbox.com";
const VERSION = "2026-08-19";
const DEVICE = {
  success: "9fa747a2-25ff-48ee-b078-04381f7c828f",
  buyerCancels: "841100b9-ee60-4537-9bcf-e30b2ba5e215",
  timesOut: "0a956d49-619a-4530-8e5e-8eac603ffc5e",
  notPickedUp: "da40d603-c2ea-4a65-8cfd-f42e36dab0c7",
};
const FINAL = ["COMPLETED", "CANCELED"];

type Json = Record<string, any>;

export async function probe(token: string, options: { fetchImpl?: typeof fetch; waitMs?: number } = {}) {
  const realFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const waitMs = options.waitMs ?? 2000;
  const sleep = () => new Promise((resolve) => setTimeout(resolve, waitMs));

  async function square(method: string, path: string, body?: Json): Promise<Json> {
    const response = await realFetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Square-Version": VERSION, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await response.json().catch(() => ({}));
    return response.ok ? json : { httpStatus: response.status, errors: json.errors ?? json };
  }

  const locations = (await square("GET", "/v2/locations")).locations as Json[] | undefined;
  const location = locations?.find((l) => l.status === "ACTIVE");
  if (!location) throw new Error("No active sandbox location (is this a sandbox access token?)");
  const currency = location.currency as string;

  setFakeEnv();
  const { handler: confirm } = await import("../functions/pos-square-order-pay/index.ts");
  const { handler: startCheckout, buildTerminalCheckoutPayload } = await import(
    "../functions/pos-square-terminal-checkout/index.ts"
  );

  /** What the real order-pay code answers for this Square order, with a fake database. */
  async function ourAnswer(squareOrderId: string) {
    return await withFakeDatabase({ squareOrderId, handler: confirm, total: 4.2, key: crypto.randomUUID() });
  }

  /** Runs a real handler: fake database, real sandbox. Only the checkout
   * function may write to Square, and only to create a checkout. */
  async function withFakeDatabase(run: {
    squareOrderId: string;
    handler: (r: Request) => Promise<Response>;
    total: number;
    key: string;
    body?: Json;
  }) {
    const writes: Json[] = [];
    const previous = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname === "connect.squareupsandbox.com") {
        // Reads only: the probe never lets the handler capture anything.
        const startsCheckout = run.handler === startCheckout && url.pathname === "/v2/terminals/checkouts";
        const cancels = run.body?.cancelCheckout === true && url.pathname.endsWith("/cancel");
        if (request.method !== "GET" && !startsCheckout && !cancels) {
          return Response.json({ errors: "blocked by probe" }, { status: 400 });
        }
        return await realFetch(request);
      }
      if (url.pathname.endsWith("/rpc/get_vault_secret")) return Response.json(token);
      const row = {
        id: "order-1", cafe_id: "cafe-1", status: "payment_pending", currency, total: run.total,
        external_order_id: run.squareOrderId, pos_provider: "square", pos_connection_id: "conn-1",
        idempotency_key: run.key,
      };
      if (url.pathname.endsWith("/orders")) {
        if (request.method !== "GET") writes.push(await request.json());
        return Response.json([row]);
      }
      return Response.json([
        { id: "conn-1", status: "active", location_id: location!.id, access_token_secret_id: "secret-1" },
      ]);
    }) as typeof fetch;
    try {
      const reply = await call(run.handler, { orderId: "order-1", ...run.body });
      const savedStatus = writes.map((w) => w.status);
      if (run.handler === startCheckout) {
        const { checkoutId, status, alreadyPaid, error } = reply.body;
        return { http: reply.status, checkoutId, status, alreadyPaid: alreadyPaid ?? false, error: error ?? null, savedStatus };
      }
      return { http: reply.status, paymentStatus: reply.body.paymentStatus ?? null, error: reply.body.error ?? null, savedStatus };
    } finally {
      globalThis.fetch = previous;
    }
  }

  async function snapshot(squareOrderId: string, checkoutId: string) {
    const checkout = (await square("GET", `/v2/terminals/checkouts/${checkoutId}`)).checkout ?? {};
    const sqOrder = (await square("GET", `/v2/orders/${squareOrderId}`)).order ?? {};
    const payments: Json[] = [];
    for (const id of checkout.payment_ids ?? []) {
      const payment = (await square("GET", `/v2/payments/${id}`)).payment ?? {};
      payments.push({ status: payment.status, amount: payment.amount_money?.amount });
    }
    return {
      checkout: checkout.status, cancelReason: checkout.cancel_reason ?? null,
      deadline: checkout.deadline_duration ?? null, payments,
      order: sqOrder.state, netDue: sqOrder.net_amount_due_money?.amount ?? null,
      tenders: (sqOrder.tenders ?? []).map((t: Json) => t.card_details?.status ?? t.type),
    };
  }

  async function scenario(name: string, deviceId: string, orderAmount: number, checkoutAmount = orderAmount) {
    console.log(`\n=== ${name}`);
    const created = await square("POST", "/v2/orders", {
      idempotency_key: crypto.randomUUID(),
      order: {
        location_id: location!.id,
        line_items: [{ name: "Probe item", quantity: "1", base_price_money: { amount: orderAmount, currency } }],
      },
    });
    const squareOrderId = created.order?.id as string;
    if (!squareOrderId) return { name, failed: "create order", detail: created };

    // Built as the checkout function builds it, so its retry finds this checkout.
    const key = crypto.randomUUID();
    const request = buildTerminalCheckoutPayload({
      idempotencyKey: `${key}-terminal`,
      amountCents: checkoutAmount,
      currency,
      squareOrderId,
      orderId: "order-1",
      deviceId,
    });
    const first = await square("POST", "/v2/terminals/checkouts", request);
    const checkoutId = first.checkout?.id as string;
    if (!checkoutId) return { name, failed: "create checkout", detail: first };

    let status = first.checkout.status as string;
    for (let i = 0; i < 20 && !FINAL.includes(status); i++) {
      await sleep();
      status = (await square("GET", `/v2/terminals/checkouts/${checkoutId}`)).checkout?.status ?? status;
    }
    const atEnd = await snapshot(squareOrderId, checkoutId);
    // The order can change a little after the checkout does.
    for (let i = 0; i < 5; i++) await sleep();
    const later = await snapshot(squareOrderId, checkoutId);
    const answer = await ourAnswer(squareOrderId);

    // What "Try Again" does today: the identical request with the identical key.
    const replay = await square("POST", "/v2/terminals/checkouts", request);
    const retry = {
      sameCheckout: replay.checkout?.id === checkoutId,
      replayStatus: replay.checkout?.status ?? replay,
    };

    // What the kiosk does when it stops waiting.
    let ourCancel: Json | null = null;
    if (!FINAL.includes(later.checkout)) {
      ourCancel = await withFakeDatabase({
        squareOrderId,
        handler: confirm,
        total: orderAmount / 100,
        key,
        body: { checkoutId, cancelCheckout: true },
      }) as Json;
      ourCancel.checkoutNow = (await square("GET", `/v2/terminals/checkouts/${checkoutId}`)).checkout?.status;
    }

    // The fixed "Try Again", run for real. A new checkout goes to the success
    // device, so give it time and see whether it pays the order.
    const ran = await withFakeDatabase({ squareOrderId, handler: startCheckout, total: orderAmount / 100, key }) as Json;
    const ourRetry: Json = { ...ran, newCheckout: !!ran.checkoutId && ran.checkoutId !== checkoutId };
    if (ourRetry.newCheckout && orderAmount <= 2500) {
      let retryStatus = ran.status as string;
      for (let i = 0; i < 20 && !FINAL.includes(retryStatus); i++) {
        await sleep();
        retryStatus = (await square("GET", `/v2/terminals/checkouts/${ran.checkoutId}`)).checkout?.status ?? retryStatus;
      }
      ourRetry.finishedAs = retryStatus;
      ourRetry.thenOurAnswer = await ourAnswer(squareOrderId);
    }

    // Leave nothing waiting on a sandbox device.
    for (const id of new Set([checkoutId, ran.checkoutId].filter(Boolean))) {
      const state = (await square("GET", `/v2/terminals/checkouts/${id}`)).checkout?.status;
      if (state && !FINAL.includes(state)) await square("POST", `/v2/terminals/checkouts/${id}/cancel`);
    }
    const result = { name, atEnd, later, ourAnswer: answer, retrySameKey: retry, ourCancel, ourRetry };
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  return {
    ranAt: new Date().toISOString(),
    currency,
    results: [
      await scenario("successful immediate capture", DEVICE.success, 420),
      await scenario("buyer cancels", DEVICE.buyerCancels, 420),
      await scenario("checkout times out", DEVICE.timesOut, 420),
      await scenario("checkout not picked up", DEVICE.notPickedUp, 420),
      await scenario("over the sandbox limit (never completes)", DEVICE.success, 2600),
      await scenario("checkout amount below order total", DEVICE.success, 420, 300),
    ],
  };
}

if (import.meta.main) {
  const token = Deno.env.get("SQUARE_SANDBOX_TOKEN");
  if (!token) {
    console.error("Set SQUARE_SANDBOX_TOKEN first (see the top of this file).");
    Deno.exit(1);
  }
  const report = await probe(token);
  const out = new URL("./probe_results.json", import.meta.url);
  await Deno.writeTextFile(out, JSON.stringify(report, null, 2));
  console.log(`\nSaved to supabase/sandbox/probe_results.json (no token inside).`);
}
