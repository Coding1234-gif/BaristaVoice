// Checks the probe script itself against an imitation Square (not real behaviour).
// Run: deno test --allow-env --allow-net --no-lock supabase/sandbox/square_probe.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { probe } from "./square_probe.ts";

Deno.test("probe runs every scenario and reports our code's answer", async () => {
  const hosts = new Set<string>();
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    hosts.add(url.hostname);
    const p = url.pathname;
    if (p === "/v2/locations") return Response.json({ locations: [{ id: "L", status: "ACTIVE", currency: "GBP" }] });
    if (p === "/v2/orders") return Response.json({ order: { id: "O" } });
    if (p.startsWith("/v2/orders/")) return Response.json({ order: { state: "COMPLETED", tenders: [] } });
    if (p.startsWith("/v2/terminals/checkouts")) return Response.json({ checkout: { id: "C", status: "COMPLETED" } });
    return Response.json({});
  }) as typeof fetch;

  const report = await probe("fake-token", { fetchImpl: fake, waitMs: 0 });

  assertEquals(report.results.length, 6);
  const first = report.results[0] as any;
  assertEquals(first.ourAnswer, { http: 200, paymentStatus: "COMPLETED", error: null, savedStatus: ["paid"] });
  assertEquals(first.retrySameKey.sameCheckout, true);
  assertEquals([...hosts], ["connect.squareupsandbox.com"]);
});
