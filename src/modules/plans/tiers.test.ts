import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { JOBS } from "../../context.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { getAuthor, replaceAuthor, updateAuthor } from "../authors/authors.repository.ts";
import { PREMIUM_FEATURES, tierOf } from "./plans.access.ts";
import { forgetCurrentPlan, planName, planStyle, planTier, resetPlanCache } from "./plans.service.ts";
import { applyTierChange, type TierStep } from "./tiers.service.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const ADMIN = "admin-key-for-tests-123456";
const PASSWORD = "correct horse 42";

const plan = (id: string, title: string, level: number, amount = 9.97) => ({
  planId: id,
  title,
  description: `${title} plan`,
  trialPeriod: 14,
  planLevel: level,
  prices: [
    { id: `${id}-m`, billingInterval: "month", active: true, amount, currency: "USD", symbol: "$" },
    { id: `${id}-y`, billingInterval: "year", active: true, amount: amount * 12, currency: "USD", symbol: "$" },
  ],
});

describe("plan level from the GHL title", () => {
  it("only the word Momentum unlocks; every other title is Foundation", () => {
    assert.equal(planTier("Authorsarc Modern Template - Momentum"), "momentum");
    assert.equal(planTier("Authorsarc Minimalist Template Momentum"), "momentum");
    assert.equal(planTier("Momentum (Classic)"), "momentum");
    assert.equal(planTier("Authorsarc Modern Temp Updated - basic"), "foundation");
    assert.equal(planTier("Foundation (Bold)"), "foundation");
    assert.equal(planTier("Premium (Bold)"), "foundation", "an unknown tier word never unlocks");
    assert.equal(planTier("Momentums (Bold)"), "foundation");
    assert.equal(planTier(""), "foundation");
    assert.equal(planTier(undefined), "foundation");
  });

  it("names plans Foundation / Momentum with their style", () => {
    assert.equal(planName("Authorsarc Modern Temp Updated - basic"), "Foundation (Modern)");
    assert.equal(planName("Basic (Classic)"), "Foundation (Classic)");
    assert.equal(planName("Authorsarc Minimalist Template Momentum"), "Momentum (Minimalist)");
    assert.equal(planName("Authorsarc Creative Template - Momentum"), "Momentum (Creative)");
    assert.equal(planStyle("Authorsarc Minimalist Template Momentum"), "Minimalist");
    assert.equal(planName("WordPress Hosting"), "WordPress Hosting");
  });

  it("the server trusts only the exact stored value momentum", () => {
    assert.equal(tierOf({ planTier: "momentum" }), "momentum");
    for (const value of [null, "", "Momentum", "MOMENTUM", "premium", "momentum ", "foundation"]) {
      assert.equal(tierOf({ planTier: value }), "foundation", `stored ${JSON.stringify(value)}`);
    }
    assert.equal(tierOf(undefined), "foundation");
  });
});

describe("Foundation / Momentum: plan list and the premium lock", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const json = { "content-type": "application/json" };
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const EMAIL = "tier@example.com";
  let token = "";
  let ownerAuth: Record<string, string> = {};

  const login = async (email: string, role: "author" | "owner") => {
    const setup = await issueSetupToken(t.app.db, email, { role, now: t.app.now() });
    const res = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email, token: setup, password: PASSWORD } });
    assert.equal(res.statusCode, 200);
    return (res.json() as { token: string }).token;
  };
  const premium = (feature: string, headers: Record<string, string> = auth(token)) =>
    server.inject({ method: "GET", url: `/api/me/premium/${feature}`, headers });
  const onPlan = (priceId: string | undefined) => {
    t.ghl.subscription = priceId ? { priceId, status: "active" } : undefined;
    forgetCurrentPlan();
  };

  before(async () => {
    t = await createTestApp({ config: { ADMIN_KEY: ADMIN, MOMENTUM_PUBLIC: "on" } });
    server = await buildApp(t.app);
    await replaceAuthor(t.app.db, EMAIL, { name: "Tia Tier", locationId: "locTier123", contactId: "c-tier", status: "content_ready", billingStatus: "active", template: "modern" });
    token = await login(EMAIL, "author");
    ownerAuth = auth(await login("boss@example.com", "owner"));
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });
  beforeEach(() => {
    resetPlanCache();
    t.ghl.plans = [
      plan("6aaaaaaaa1", "Authorsarc Modern Temp Updated - basic", 0),
      plan("6aaaaaaaa2", "Authorsarc Modern Template - Momentum", 1, 29.97),
      plan("6aaaaaaaa3", "Authorsarc Classic Temp Updated - Basic", 0),
      plan("6aaaaaaaa4", "Authorsarc Classic Template - Momentum", 1, 29.97),
    ];
  });

  it("lists Foundation and Momentum of the same style, Foundation first", async () => {
    for (const id of ["6aaaaaaaa1", "6aaaaaaaa2", "6aaaaaaaa3", "6aaaaaaaa4"]) {
      const res = await server.inject({ method: "PUT", url: `/admin/plan-links/${id}`, headers: { ...json, "x-admin-key": ADMIN }, payload: { interval: "month", paymentUrl: `https://pay.example.com/${id}` } });
      assert.equal(res.statusCode, 200);
    }
    const { plans } = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    assert.deepEqual(plans.map((p: any) => `${p.tier}:${p.style}`), ["foundation:Modern", "foundation:Classic", "momentum:Modern", "momentum:Classic"]);
    assert.deepEqual(plans.map((p: any) => p.name), ["Foundation (Modern)", "Foundation (Classic)", "Momentum (Modern)", "Momentum (Classic)"]);
    assert.equal(plans[2].prices[0].label, "$29.97/month");

    (t.app.config as { MOMENTUM_PUBLIC: string }).MOMENTUM_PUBLIC = "off";
    const hidden = (await server.inject({ method: "GET", url: "/api/plans" })).json() as any;
    assert.deepEqual(hidden.plans.map((p: any) => p.tier), ["foundation", "foundation"], "Momentum is not sold until switched on");
    const admin = (await server.inject({ method: "GET", url: "/admin/plans", headers: { "x-admin-key": ADMIN } })).json() as any;
    assert.equal(admin.plans.length, 4, "the owner still sees every plan");
    (t.app.config as { MOMENTUM_PUBLIC: string }).MOMENTUM_PUBLIC = "on";
  });

  it("a Foundation author is refused on every premium route by the server", async () => {
    onPlan("6aaaaaaaa1-m");
    const me = (await server.inject({ method: "GET", url: "/api/auth/me", headers: auth(token) })).json() as any;
    assert.equal(me.tier, "foundation");
    const overview = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(token) })).json() as any;
    assert.equal(overview.tier, "foundation");
    assert.deepEqual(overview.premiumFeatures, [...PREMIUM_FEATURES]);
    for (const feature of PREMIUM_FEATURES) {
      const res = await premium(feature);
      assert.equal(res.statusCode, 402, feature);
      assert.equal((res.json() as any).code, "premium_required");
      assert.equal((res.json() as any).feature, feature);
    }
  });

  it("no login, a wrong role or an unknown feature never reaches a premium route", async () => {
    assert.equal((await premium("emails", {})).statusCode, 401);
    assert.equal((await premium("emails", auth("not-a-real-token"))).statusCode, 401);
    assert.equal((await premium("emails", ownerAuth)).statusCode, 403);
    assert.equal((await premium("everything")).statusCode, 404);
  });

  it("a stored value that only looks like Momentum does not unlock", async () => {
    for (const value of ["Momentum", "premium", "momentum "]) {
      await updateAuthor(t.app.db, EMAIL, { planTier: value });
      assert.equal((await premium("emails")).statusCode, 402, value);
    }
  });

  it("an upgrade in GHL unlocks after a dashboard load or Refresh; a downgrade locks again", async () => {
    await updateAuthor(t.app.db, EMAIL, { planTier: "foundation" });
    onPlan("6aaaaaaaa2-m");
    const overview = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(token) })).json() as any;
    assert.equal(overview.tier, "momentum", "the dashboard load reads the live plan");
    assert.equal(overview.plan.tier, "momentum");
    const ok = await premium("products");
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { feature: "products", unlocked: true, ready: false });
    assert.deepEqual((await premium("emails")).json(), { feature: "emails", unlocked: true, ready: true });

    onPlan("6aaaaaaaa1-y");
    const refreshed = await server.inject({ method: "POST", url: "/api/me/plan/refresh", headers: auth(token) });
    assert.equal(refreshed.statusCode, 200);
    assert.equal((refreshed.json() as any).tier, "foundation");
    assert.equal((await premium("emails")).statusCode, 402);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.planTier, "foundation");
  });

  it("the plan-changed webhook updates the level (the webhook itself can't set it: it only triggers a GHL read)", async () => {
    onPlan("6aaaaaaaa2-y");
    const res = await server.inject({ method: "POST", url: `/hooks/plan-changed?key=${t.app.config.WEBHOOK_KEY}`, headers: json, payload: { email: EMAIL, tier: "foundation", planTier: "foundation" } });
    assert.ok(res.statusCode < 300, `webhook answered ${res.statusCode}`);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.planTier, "momentum");
    assert.equal((await premium("analytics")).statusCode, 200);
  });

  it("a cancelled author is locked out of premium routes even on Momentum", async () => {
    await updateAuthor(t.app.db, EMAIL, { billingStatus: "cancelled", planTier: "momentum" });
    const res = await premium("emails");
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as any).locked, true);
    await updateAuthor(t.app.db, EMAIL, { billingStatus: "active", cancelledAt: null });
  });

  it("the owner sets the level by hand only for an author managed by hand; Refresh keeps it", async () => {
    onPlan("6aaaaaaaa1-m");
    await updateAuthor(t.app.db, EMAIL, { planTier: "foundation", adminManaged: false });
    const url = `/api/owner/authors/${EMAIL}/access`;
    const refused = await server.inject({ method: "POST", url, headers: { ...ownerAuth, ...json }, payload: { tier: "momentum" } });
    assert.equal(refused.statusCode, 400);
    const bad = await server.inject({ method: "POST", url, headers: { ...ownerAuth, ...json }, payload: { adminManaged: true, tier: "gold" } });
    assert.equal(bad.statusCode, 400);
    const byAuthor = await server.inject({ method: "POST", url, headers: { ...auth(token), ...json }, payload: { adminManaged: true, tier: "momentum" } });
    assert.equal(byAuthor.statusCode, 403, "an author can't call the owner route");

    const set = await server.inject({ method: "POST", url, headers: { ...ownerAuth, ...json }, payload: { adminManaged: true, tier: "momentum" } });
    assert.equal(set.statusCode, 200);
    assert.equal((set.json() as any).tier, "momentum");
    assert.equal((await premium("products")).statusCode, 200);
    const refreshed = (await server.inject({ method: "POST", url: "/api/me/plan/refresh", headers: auth(token) })).json() as any;
    assert.equal(refreshed.tier, "momentum", "GHL says Foundation, but the owner's hand-set level holds");
    const list = (await server.inject({ method: "GET", url: "/api/owner/authors?q=tier%40", headers: ownerAuth })).json() as any;
    assert.equal(list.authors[0].tier, "momentum");

    const back = await server.inject({ method: "POST", url, headers: { ...ownerAuth, ...json }, payload: { adminManaged: false } });
    assert.equal((back.json() as any).tier, "foundation", "handed back to GHL: GHL's plan decides again");
    assert.equal((await premium("products")).statusCode, 402);
  });

  it("a plan level change queues the pause / resume job; the job runs the steps, skips stale changes, retries failures", async () => {
    await updateAuthor(t.app.db, EMAIL, { planTier: "momentum", adminManaged: false });
    t.queued.length = 0;
    onPlan("6aaaaaaaa1-m");
    forgetCurrentPlan();
    await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(token) });
    const jobs = t.queued.filter((j) => j.name === JOBS.tierChanged);
    assert.deepEqual(jobs.map((j) => j.data), [{ email: EMAIL, from: "momentum", to: "foundation" }]);

    const calls: string[] = [];
    const steps: TierStep[] = [
      { feature: "series", pause: async () => { calls.push("pause series"); return "2 sends paused"; }, resume: async () => { calls.push("resume series"); } },
      { feature: "shop", pause: async () => { calls.push("pause shop"); }, resume: async () => { calls.push("resume shop"); } },
    ];
    assert.deepEqual(await applyTierChange(t.app, EMAIL, "foundation", steps), { ran: ["series", "shop"] });
    assert.deepEqual(calls, ["pause series", "pause shop"]);
    assert.deepEqual(await applyTierChange(t.app, EMAIL, "momentum", steps), { ran: [], skipped: "plan changed again" }, "the author is on Foundation now");

    const broken: TierStep[] = [{ feature: "series", pause: async () => { throw new Error("GHL down"); }, resume: async () => undefined }];
    await assert.rejects(applyTierChange(t.app, EMAIL, "foundation", broken), /series/);

    // Same level again: no new job.
    t.queued.length = 0;
    forgetCurrentPlan();
    await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(token) });
    assert.equal(t.queued.filter((j) => j.name === JOBS.tierChanged).length, 0);
  });

  it("the site status tells the website whether to show its Reviews links", async () => {
    const status = async () => (await server.inject({ method: "GET", url: "/api/public/site-status/locTier123" })).json() as any;
    await updateAuthor(t.app.db, EMAIL, { planTier: "foundation" });
    assert.equal((await status()).reviews, false);
    await updateAuthor(t.app.db, EMAIL, { planTier: "momentum" });
    assert.equal((await status()).reviews, true);
    const unknown = (await server.inject({ method: "GET", url: "/api/public/site-status/unknownSite123" })).json() as any;
    assert.equal(unknown.reviews, true, "our template and showcase sites show everything");
  });

  it("Refresh is rate limited", async () => {
    let last = 200;
    for (let i = 0; i < 8; i++) last = (await server.inject({ method: "POST", url: "/api/me/plan/refresh", headers: auth(token) })).statusCode;
    assert.equal(last, 429);
  });
});
