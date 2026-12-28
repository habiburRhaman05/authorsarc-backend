import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.ts";
import { JOBS } from "../context.ts";
import { getAuthor, replaceAuthor } from "../modules/authors/authors.repository.ts";
import { linkToken } from "../shared/links.ts";
import { createTestApp, hasDatabase, type TestApp } from "./support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const EMAIL = "tester.http@example.com";
const token = linkToken(EMAIL, "unit-test-secret-key-123456");

describe("HTTP routes", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("GET /health", async () => {
    const res = await server.inject({ method: "GET", url: "/health" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: "ok" });
  });

  it("intake accepts a urlencoded form and answers 'Accepted' like Make", async () => {
    const res = await server.inject({
      method: "POST",
      url: "/hooks/intake",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: `name=Jane+Doe&email=${encodeURIComponent(EMAIL)}&book_title=T&status=pub`,
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "Accepted");
    assert.equal((await getAuthor(t.app.db, EMAIL))?.status, "pending_checkout");
  });

  it("checkout accepts JSON and queues the build", async () => {
    const res = await server.inject({ method: "POST", url: "/hooks/checkout", payload: { email: EMAIL } });
    assert.equal(res.statusCode, 200);
    assert.equal(t.queued.at(-1)?.name, JOBS.trialBuild);
  });

  it("onboarding webhook queues a build for a valid payload and ignores an empty one", async () => {
    const before = t.queued.length;
    await server.inject({ method: "POST", url: "/hooks/onboarding", payload: { contact_id: "c1", email: EMAIL, full_name: "Jane Doe" } });
    await server.inject({ method: "POST", url: "/hooks/onboarding", payload: {} });
    assert.equal(t.queued.length, before + 1);
  });

  it("a failing handler answers 500 (so the sender can retry) instead of silently succeeding", async () => {
    t.ghl.failOn.add("upsertContact");
    const res = await server.inject({ method: "POST", url: "/hooks/intake", payload: { name: "A B", email: "tester.fail@example.com" } });
    assert.equal(res.statusCode, 500);
    t.ghl.failOn.clear();
  });

  it("pages: account, cancel confirm, cancel, reactivate", async () => {
    await replaceAuthor(t.app.db, EMAIL, { name: "Jane Doe", contactId: "c1", locationId: "l1", billingStatus: "trial", trialEndAt: "2026-12-16", status: "content_ready" });
    const q = `e=${encodeURIComponent(EMAIL)}&t=${token}`;

    const account = await server.inject({ method: "GET", url: `/account?${q}` });
    assert.match(account.headers["content-type"] as string, /text\/html/);
    assert.match(account.body, /Free trial/);

    const confirm = await server.inject({ method: "GET", url: `/cancel?${q}` });
    assert.match(confirm.body, /Cancel your subscription\?/);
    assert.equal(confirm.headers["cache-control"], "no-store");
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "trial");

    const bad = await server.inject({ method: "GET", url: `/cancel?e=${encodeURIComponent(EMAIL)}&t=${"0".repeat(32)}&c=1` });
    assert.match(bad.body, /This link is not valid/);

    const done = await server.inject({ method: "GET", url: `/cancel?${q}&c=1` });
    assert.match(done.body, /Your subscription is cancelled/);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "cancelled");

    const back = await server.inject({ method: "GET", url: `/reactivate?e=${encodeURIComponent(EMAIL)}` });
    assert.match(back.body, /Welcome back!/);
  });

  it("invoice-paid and 3D cover endpoints answer", async () => {
    const paid = await server.inject({ method: "POST", url: "/hooks/invoice-paid", payload: { email: EMAIL } });
    assert.equal(paid.statusCode, 200);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "active");
    const cover = await server.inject({ method: "GET", url: `/hooks/cover-3d?e=${encodeURIComponent(EMAIL)}` });
    assert.equal(cover.statusCode, 200);
    assert.match(cover.body, /^skipped|^status=/);
  });

  it("unknown paths are 404 and webhooks answer CORS preflight", async () => {
    assert.equal((await server.inject({ method: "GET", url: "/nope" })).statusCode, 404);
    const pre = await server.inject({ method: "OPTIONS", url: "/hooks/intake" });
    assert.equal(pre.statusCode, 204);
    assert.equal(pre.headers["access-control-allow-origin"], "*");
  });
});

describe("HTTP routes with WEBHOOK_KEY", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  before(async () => {
    t = await createTestApp({ config: { WEBHOOK_KEY: "secret-key-abc" } });
    server = await buildApp(t.app);
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("rejects webhooks without the key, accepts the key as a header or query, and leaves pages open", async () => {
    const payload = { email: "tester.key@example.com" };
    assert.equal((await server.inject({ method: "POST", url: "/hooks/checkout", payload })).statusCode, 401);
    assert.equal((await server.inject({ method: "POST", url: "/hooks/checkout?key=wrong", payload })).statusCode, 401);
    assert.equal((await server.inject({ method: "POST", url: "/hooks/checkout?key=secret-key-abc", payload })).statusCode, 200);
    assert.equal((await server.inject({ method: "POST", url: "/hooks/checkout", payload, headers: { "x-webhook-key": "secret-key-abc" } })).statusCode, 200);
    assert.equal((await server.inject({ method: "GET", url: "/account" })).statusCode, 200);
  });
});
