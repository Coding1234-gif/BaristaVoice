// Fakes the database and Square at fetch level so the real payment handlers run.
// Nothing leaves the machine.
export type Json = Record<string, unknown>;

export const order: Json = {
  id: "order-1", cafe_id: "cafe-1", status: "payment_pending", currency: "GBP", total: 4.2,
  external_order_id: "sq-1", external_payment_id: null, pos_provider: "square",
  pos_connection_id: "conn-1", idempotency_key: "key-1",
};

export interface Recorded {
  dbWrites: Json[];
  squareWrites: { method: string; path: string; body: Json | null }[];
}

export async function withFakes<T>(
  options: { order?: Json; square: (path: string, request: Request, body: Json | null) => { status?: number; body: unknown } },
  run: (recorded: Recorded) => Promise<T>,
): Promise<T> {
  const recorded: Recorded = { dbWrites: [], squareWrites: [] };
  const row = { ...order, ...options.order };
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = request.method === "GET" ? "" : await request.clone().text();
    const body = text ? JSON.parse(text) : null;
    if (url.hostname.includes("squareup")) {
      if (request.method !== "GET") recorded.squareWrites.push({ method: request.method, path: url.pathname, body });
      const reply = options.square(url.pathname, request, body);
      return Response.json(reply.body, { status: reply.status ?? 200 });
    }
    if (url.pathname.endsWith("/rpc/get_vault_secret")) return Response.json("square-token");
    if (url.pathname.endsWith("/orders")) {
      if (request.method === "GET") return Response.json([row]);
      recorded.dbWrites.push(body);
      return Response.json([row]);
    }
    return Response.json([{
      id: "conn-1", status: "active", location_id: "loc-1", access_token_secret_id: "secret-1",
    }]);
  }) as typeof fetch;
  try {
    return await run(recorded);
  } finally {
    globalThis.fetch = original;
  }
}

export function setFakeEnv() {
  Deno.env.set("SUPABASE_URL", "http://db.test");
  Deno.env.set("SUPABASE_ANON_KEY", "anon-test-key");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test-key");
  Deno.env.set("SQUARE_ENVIRONMENT", "sandbox");
}

export async function call(handler: (r: Request) => Promise<Response>, extra: Json = {}) {
  const response = await handler(
    new Request("http://fn.test", { method: "POST", body: JSON.stringify({ orderId: "order-1", ...extra }) }),
  );
  return { status: response.status, body: await response.json() };
}
