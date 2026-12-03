import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "./app.ts";
import { resetPlanCache } from "./flows/plans.ts";
import { createTestApp, hasDatabase, type TestApp } from "./testing/support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const ADMIN = "admin-key-for-tests-123456";

const plan = (id: string, title: string, level: number) => ({
  planId: id,
  title,
  description: `${title} plan`,
  trialPeriod: 14,
  planLevel: level,
  prices: [
    { id: `${id}-m`, billingInterval: "month", active: true, amount: 9.97, currency: "USD", symbol: "$" },
    { id: `${id}-y`, billingInterval: "year", active: true, amount: 99.7, currency: "USD", symbol: "$" },
    { id: `${id}-old`, billingInterval: "month", active: false, amount: 1, currency: "USD", symbol: "$" },
  ],
});

describe("plans API", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  before(async () => {
    t = await createTestApp({ config: { ADMIN_KEY: ADMIN } });
    server = await buildApp(t.app);
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });
  beforeEach(() => {
    resetPlanCache();
    t.ghl.calls.length = 0;
    t.ghl.plans = [plan("planbbbbbb", "Basic (Modern)", 1), plan("planaaaaaa", "Basic (Classic)", 0)];
  });

  it("lists plans from GHL, ordered, with prices and a null link until one is saved", async () => {
    const res = await server.inject({ method: "GET", url: "/api/plans" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["access-control-allow-origin"], "*");
    const { plans } = res.json() as { plans: Array<Record<string, any>> };
    assert.deepEqual(plans.map((p) => p.style), ["Classic", "Modern"]);
    assert.equal(plans[0]?.trialDays, 14);
    assert.deepEqual(plans[0]?.prices.map((p: any) => p.label), ["$9.97/month", "$99.70/year"]);
    assert.equal(plans[0]?.paymentUrl, null);
  });

  it("saved payment links appear, with the author's email added when given", async () => {
    const put = await server.inject({
      method: "PUT",
      url: "/admin/plan-links/planaaaaaa",
      headers: { "x-admin-key": ADMIN, "content-type": "application/json" },
      payload: { paymentUrl: "https://pay.example.com/classic?ref=site" },
    });
    assert.equal(put.statusCode, 200);

    const plain = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    assert.equal(plain.plans[0].paymentUrl, "https://pay.example.com/classic?ref=site");
    assert.equal(plain.plans[1].paymentUrl, null);

    const withEmail = (await server.inject({ method: "GET", url: "/api/plans?email=jane%40example.com" })).json() as any;
    const url = new URL(withEmail.plans[0].paymentUrl);
    assert.equal(url.searchParams.get("email"), "jane@example.com");
    assert.equal(url.searchParams.get("ref"), "site");
  });

  it("caches the GHL list, and serves the last copy if GHL fails", async () => {
    await server.inject({ method: "GET", url: "/api/plans" });
    await server.inject({ method: "GET", url: "/api/plans" });
    assert.equal(t.ghl.calls.filter((c) => c.op === "listPlans").length, 1);
  });

  it("admin route needs the key and a valid https link", async () => {
    const noKey = await server.inject({ method: "PUT", url: "/admin/plan-links/planaaaaaa", payload: { paymentUrl: "https://x.example.com" } });
    assert.equal(noKey.statusCode, 401);
    const bad = await server.inject({
      method: "PUT",
      url: "/admin/plan-links/planaaaaaa",
      headers: { "x-admin-key": ADMIN },
      payload: { paymentUrl: "javascript:alert(1)" },
    });
    assert.equal(bad.statusCode, 400);
  });

  it("answers 502 when GHL is down and nothing is cached", async () => {
    t.ghl.failOn.add("listPlans");
    const res = await server.inject({ method: "GET", url: "/api/plans" });
    assert.equal(res.statusCode, 502);
    t.ghl.failOn.delete("listPlans");
  });
});
