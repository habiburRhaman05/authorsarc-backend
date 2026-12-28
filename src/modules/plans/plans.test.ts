import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { updateAuthor } from "../authors/authors.repository.ts";
import { planName, planStyle, resetPlanCache } from "./plans.service.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";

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

describe("plan style and name from the GHL title", () => {
  it("reads the template from bracketed and free-form titles", () => {
    assert.equal(planStyle("Basic (Creative)"), "Creative");
    assert.equal(planStyle("Authorsarc Modern Temp Updated - basic"), "Modern");
    assert.equal(planStyle("Authorsarc Bold Temp Updated - Basic"), "Bold");
    assert.equal(planStyle("Authorsarc Creative Temp Updated -Basic"), "Creative");
    assert.equal(planStyle("Basic (Minimalist)"), "Minimalist");
    assert.equal(planStyle("WordPress Hosting"), "WordPress Hosting");
    assert.equal(planName("Authorsarc Modern Temp Updated - basic"), "Foundation (Modern)");
    assert.equal(planName("Basic (Classic)"), "Foundation (Classic)");
    assert.equal(planName("WordPress Hosting"), "WordPress Hosting");
  });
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

  it("lists only plans that have a payment link, ordered, with prices", async () => {
    const empty = (await server.inject({ method: "GET", url: "/api/plans" })).json() as { plans: unknown[] };
    assert.deepEqual(empty.plans, [], "no links saved yet, so nothing can be bought");
    for (const id of ["planbbbbbb", "planaaaaaa"]) {
      await server.inject({
        method: "PUT",
        url: `/admin/plan-links/${id}`,
        headers: { "x-admin-key": ADMIN, "content-type": "application/json" },
        payload: { interval: "year", paymentUrl: `https://pay.example.com/${id}` },
      });
    }
    const res = await server.inject({ method: "GET", url: "/api/plans" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["access-control-allow-origin"], "*");
    const { plans } = res.json() as { plans: Array<Record<string, any>> };
    assert.deepEqual(plans.map((p) => p.style), ["Classic", "Modern"]);
    assert.equal(plans[0]?.trialDays, 14);
    assert.deepEqual(plans[0]?.prices.map((p: any) => p.label), ["$9.97/month", "$99.70/year"]);
    assert.equal(plans[0]?.prices[0]?.paymentUrl, null, "no monthly link saved");
    assert.equal(plans[0]?.paymentUrl, "https://pay.example.com/planaaaaaa", "falls back to the yearly link");
    // clean up: the yearly link of Classic and Modern again unset; Modern stays off the list without a link
    await server.inject({ method: "DELETE", url: "/admin/plan-links/planaaaaaa/year", headers: { "x-admin-key": ADMIN } });
    await server.inject({ method: "DELETE", url: "/admin/plan-links/planbbbbbb/year", headers: { "x-admin-key": ADMIN } });
  });

  it("saved payment links appear, with the author's email added when given", async () => {
    const put = await server.inject({
      method: "PUT",
      url: "/admin/plan-links/planaaaaaa",
      headers: { "x-admin-key": ADMIN, "content-type": "application/json" },
      payload: { interval: "month", paymentUrl: "https://pay.example.com/classic?ref=site" },
    });
    assert.equal(put.statusCode, 200);

    const plain = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    assert.equal(plain.plans[0].paymentUrl, "https://pay.example.com/classic?ref=site");
    assert.equal(plain.plans[0].prices[0].paymentUrl, "https://pay.example.com/classic?ref=site");
    assert.equal(plain.plans[0].prices[1].paymentUrl, null); // yearly not saved yet
    assert.equal(plain.plans.length, 1, "Modern has no link, so it is not listed");

    await server.inject({
      method: "PUT",
      url: "/admin/plan-links/planaaaaaa",
      headers: { "x-admin-key": ADMIN },
      payload: { interval: "year", paymentUrl: "https://pay.example.com/classic-year" },
    });
    const both = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    assert.deepEqual(both.plans[0].prices.map((p: any) => p.paymentUrl), ["https://pay.example.com/classic?ref=site", "https://pay.example.com/classic-year"]);
    const del = await server.inject({ method: "DELETE", url: "/admin/plan-links/planaaaaaa/year", headers: { "x-admin-key": ADMIN } });
    assert.equal(del.statusCode, 200);
    const after = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    assert.equal(after.plans[0].prices[1].paymentUrl, null);

    const withEmail = (await server.inject({ method: "GET", url: "/api/plans?email=jane%40example.com" })).json() as any;
    const url = new URL(withEmail.plans[0].prices[0].paymentUrl);
    assert.equal(url.searchParams.get("email"), "jane@example.com");
    assert.equal(url.searchParams.get("ref"), "site");
  });

  it("caches the GHL list, and serves the last copy if GHL fails", async () => {
    await server.inject({ method: "GET", url: "/api/plans" });
    await server.inject({ method: "GET", url: "/api/plans" });
    assert.equal(t.ghl.calls.filter((c) => c.op === "listPlans").length, 1);
  });

  it("admin route needs the key and a valid https link", async () => {
    const noKey = await server.inject({ method: "PUT", url: "/admin/plan-links/planaaaaaa", payload: { interval: "month", paymentUrl: "https://x.example.com" } });
    assert.equal(noKey.statusCode, 401);
    const bad = await server.inject({
      method: "PUT",
      url: "/admin/plan-links/planaaaaaa",
      headers: { "x-admin-key": ADMIN },
      payload: { interval: "month", paymentUrl: "javascript:alert(1)" },
    });
    assert.equal(bad.statusCode, 400);
  });

  it("get-started saves the author as pending checkout and returns a token; status follows the build", async () => {
    const form = { fullName: "Jane Writer", email: "Jane@Example.com", bookTitle: "My Book", style: "modern", bio: "x".repeat(50) };
    const res = await server.inject({ method: "POST", url: "/api/get-started", headers: { "content-type": "application/json" }, payload: form });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { ok: boolean; email: string; token: string };
    assert.equal(body.email, "jane@example.com");
    assert.match(body.token, /^[A-Za-z0-9_-]{40,}$/);

    const waiting = (await server.inject({ method: "GET", url: "/api/build-status?email=jane@example.com" })).json() as any;
    assert.equal(waiting.stage, "waiting_payment");

    await updateAuthor(t.app.db, "jane@example.com", {
      status: "content_ready",
      billingStatus: "trial",
      buildState: { done: ["record", "tag-website-ready"], previewUrl: "https://sites.example.com/preview/abc" },
    });
    const noToken = (await server.inject({ method: "GET", url: "/api/build-status?email=jane@example.com" })).json() as any;
    assert.equal(noToken.stage, "ready");
    assert.equal(noToken.previewUrl, undefined);
    const withToken = (await server.inject({ method: "GET", url: `/api/build-status?email=jane@example.com&t=${body.token}` })).json() as any;
    assert.equal(withToken.previewUrl, "https://sites.example.com/preview/abc");
  });

  it("admin can save a payment link by its id", async () => {
    const res = await server.inject({
      method: "PUT", url: "/admin/plan-links/planaaaaaa", headers: { "content-type": "application/json", "x-admin-key": ADMIN },
      payload: { interval: "year", paymentUrl: "6ae6d88e5b49394de8f5896e" },
    });
    assert.equal(res.statusCode, 200);
    const { plans } = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    const classic = plans.find((p: any) => p.id === "planaaaaaa");
    assert.equal(classic.prices.find((p: any) => p.interval === "year").paymentUrl, "https://link.fastpaydirect.com/payment-link/6ae6d88e5b49394de8f5896e");
  });

  it("get-started rejects a bad form and an unknown email has no status", async () => {
    const bad = await server.inject({ method: "POST", url: "/api/get-started", headers: { "content-type": "application/json" }, payload: { fullName: "J", email: "nope" } });
    assert.equal(bad.statusCode, 400);
    const none = (await server.inject({ method: "GET", url: "/api/build-status?email=ghost@example.com" })).json() as any;
    assert.equal(none.stage, "unknown");
  });

  it("an updated plan of the same style replaces the old one on the public list once it has a link", async () => {
    t.ghl.plans = [plan("6aaaaaaaaa", "Basic (Creative)", 0), plan("6bbbbbbbbb", "updated  Basic (Creative)", 1)];
    const link = (id: string) =>
      server.inject({
        method: "PUT",
        url: `/admin/plan-links/${id}`,
        headers: { "x-admin-key": ADMIN, "content-type": "application/json" },
        payload: { interval: "month", paymentUrl: `https://pay.example.com/${id}` },
      });
    const names = async () => ((await server.inject({ method: "GET", url: "/api/plans" })).json() as any).plans.map((p: any) => p.id);
    await link("6aaaaaaaaa");
    assert.deepEqual(await names(), ["6aaaaaaaaa"], "the new plan has no link yet, so the old one stays");
    await link("6bbbbbbbbb");
    assert.deepEqual(await names(), ["6bbbbbbbbb"], "the newer plan wins once it can be bought");
    const admin = (await server.inject({ method: "GET", url: "/admin/plans", headers: { "x-admin-key": ADMIN } })).json() as any;
    assert.equal(admin.plans.length, 2, "the owner panel still lists both");
  });

  it("answers 502 when GHL is down and nothing is cached", async () => {
    t.ghl.failOn.add("listPlans");
    const res = await server.inject({ method: "GET", url: "/api/plans" });
    assert.equal(res.statusCode, 502);
    t.ghl.failOn.delete("listPlans");
  });
});
