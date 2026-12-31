import { syncResourceContact } from "../modules/resources/resources.service.ts";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.ts";
import { amazonCover } from "../integrations/book-lookup.ts";
import { issueSetupToken } from "../modules/auth/auth.service.ts";
import { getAuthor, replaceAuthor, updateAuthor } from "../modules/authors/authors.repository.ts";
import { forgetCurrentPlan, resetPlanCache } from "../modules/plans/plans.service.ts";
import { createTestApp, hasDatabase, type TestApp } from "./support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const PASSWORD = "correct horse 42";

describe("amazon cover", () => {
  it("turns an ISBN-13 into Amazon's ISBN-10 image link", () => {
    assert.equal(amazonCover("9780143127741"), "https://m.media-amazon.com/images/P/0143127748.01.LZZZZZZZ.jpg");
    assert.equal(amazonCover("123"), "");
  });
});

describe("logins, author dashboard and admin area", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const json = { "content-type": "application/json" };
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const signup = (email: string) =>
    server.inject({
      method: "POST",
      url: "/api/get-started",
      headers: json,
      payload: { fullName: "Ann Author", email, bookTitle: "First Book", isbn: "9780143127741", style: "modern", bio: "b".repeat(50), phone: "+1 555 000 1111" },
    });

  before(async () => {
    t = await createTestApp({ config: { ADMIN_KEY: "admin-key-for-tests-123456", FRONTEND_URL: "https://site.example.com" } });
    server = await buildApp(t.app);
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  let authorToken = "";

  it("sign-up keeps the whole form and the first book; the newest sign-up token wins", async () => {
    const first = (await signup("ann@example.com")).json() as { token: string };
    const second = (await signup("ann@example.com")).json() as { token: string };
    assert.notEqual(first.token, second.token);
    const author = await getAuthor(t.app.db, "ann@example.com");
    assert.equal(author?.signup?.["phone"], "+1 555 000 1111");

    const old = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "ann@example.com", token: first.token, password: PASSWORD } });
    assert.equal(old.statusCode, 400);
    const weak = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "ann@example.com", token: second.token, password: "short" } });
    assert.equal(weak.statusCode, 400);
    const ok = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "ann@example.com", token: second.token, password: PASSWORD } });
    assert.equal(ok.statusCode, 200);
    authorToken = (ok.json() as { token: string }).token;
    // The token is single-use.
    const again = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "ann@example.com", token: second.token, password: PASSWORD } });
    assert.equal(again.statusCode, 400);
  });

  it("an email with a login cannot be signed up again (no take-over)", async () => {
    assert.equal((await signup("ann@example.com")).statusCode, 409);
  });

  it("login checks the password and locks after repeated failures", async () => {
    const bad = await server.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { email: "ann@example.com", password: "wrong password 1" } });
    assert.equal(bad.statusCode, 401);
    const good = await server.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { email: "ANN@example.com", password: PASSWORD } });
    assert.equal(good.statusCode, 200);
    assert.equal((good.json() as any).user.role, "author");

    await signup("lock@example.com");
    for (let i = 0; i < 5; i++) {
      await server.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { email: "lock@example.com", password: "nope nope 1" } });
    }
    const locked = await server.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { email: "lock@example.com", password: "nope nope 1" } });
    assert.equal(locked.statusCode, 429);
  });

  it("author dashboard only serves the signed-in author's own data", async () => {
    assert.equal((await server.inject({ method: "GET", url: "/api/me/overview" })).statusCode, 401);
    const overview = await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) });
    assert.equal(overview.statusCode, 200);
    const body = overview.json() as any;
    assert.equal(body.profile.email, "ann@example.com");
    assert.equal(body.books.length, 1);
    assert.equal((await server.inject({ method: "GET", url: "/api/admin/stats", headers: auth(authorToken) })).statusCode, 403);
    assert.equal((await server.inject({ method: "GET", url: "/admin/plans", headers: auth(authorToken) })).statusCode, 401);
  });

  it("site content: waits for the sub-account, then reads and writes only allowed values", async () => {
    assert.equal((await server.inject({ method: "GET", url: "/api/me/site", headers: auth(authorToken) })).statusCode, 409);
    await updateAuthor(t.app.db, "ann@example.com", { locationId: "locAnn123" });
    const read = await server.inject({ method: "GET", url: "/api/me/site", headers: auth(authorToken) });
    assert.equal(read.statusCode, 200);
    t.ghl.calls.length = 0;
    const save = await server.inject({
      method: "PUT",
      url: "/api/me/site",
      headers: auth(authorToken),
      payload: { values: { "Book Title": "New Title", "Site Active": "0" } },
    });
    assert.equal(save.statusCode, 200);
    assert.deepEqual((save.json() as any).written, ["Book Title"]);
    assert.ok(t.ghl.calls.every((c) => c.args[0] === "locAnn123" || c.op !== "updateCustomValue"));
  });

  it("SEO & sharing is Momentum: a Foundation author can't change SEO texts, other texts still save", async () => {
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "foundation" });
    const fields = ((await server.inject({ method: "GET", url: "/api/me/site", headers: auth(authorToken) })).json() as any).fields as Array<{ label: string; value: string }>;
    const metaNow = fields.find((f) => f.label === "Meta Title")?.value ?? "";
    const put = (values: Record<string, string>) => server.inject({ method: "PUT", url: "/api/me/site", headers: auth(authorToken), payload: { values } });
    for (const label of ["Meta Title", "Meta Description", "Og Title", "Og Description", "Og Image Url", "Site Favicon Url"]) {
      const res = await put({ [label]: "Changed by Foundation" });
      assert.equal(res.statusCode, 402, label);
      assert.equal((res.json() as any).feature, "seo");
    }
    const same = await put({ "Book Subtitle": "A new subtitle", "Meta Title": metaNow });
    assert.equal(same.statusCode, 200, "an unchanged SEO text next to a normal text is fine");
    assert.ok((same.json() as any).written.includes("Book Subtitle"));
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "momentum" });
    const ok = await put({ "Meta Title": "Ann Author | First Book, Momentum" });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual((ok.json() as any).written, ["Meta Title"]);
  });

  it("books CRUD is limited to the author's own books", async () => {
    const created = await server.inject({ method: "POST", url: "/api/me/books", headers: auth(authorToken), payload: { title: "Second", status: "draft" } });
    assert.equal(created.statusCode, 201);
    const id = (created.json() as any).book.id as number;
    const bad = await server.inject({ method: "POST", url: "/api/me/books", headers: auth(authorToken), payload: { title: "X", amazonUrl: "javascript:alert(1)" } });
    assert.equal(bad.statusCode, 400);
    const updated = await server.inject({ method: "PUT", url: `/api/me/books/${id}`, headers: auth(authorToken), payload: { title: "Second (2nd ed.)", status: "published" } });
    assert.equal((updated.json() as any).book.title, "Second (2nd ed.)");

    // Another author cannot touch it.
    const otherToken = await issueSetupToken(t.app.db, "lock@example.com", { role: "author", now: t.app.now() });
    const other = (await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "lock@example.com", token: otherToken, password: PASSWORD } })).json() as any;
    assert.equal((await server.inject({ method: "DELETE", url: `/api/me/books/${id}`, headers: auth(other.token) })).statusCode, 404);
    assert.equal((await server.inject({ method: "DELETE", url: `/api/me/books/${id}`, headers: auth(authorToken) })).statusCode, 200);
  });

  it("reviews CRUD is the author's own and shows on the public reviews list", async () => {
    // Reviews are a Momentum feature: on Foundation the dashboard is refused and the site list stays empty.
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "foundation" });
    const refused = await server.inject({ method: "POST", url: "/api/me/reviews", headers: auth(authorToken), payload: { quote: "Sneaky", name: "X", rating: 5 } });
    assert.equal(refused.statusCode, 402);
    assert.equal((refused.json() as any).feature, "reviews");
    assert.equal((await server.inject({ method: "GET", url: "/api/me/reviews", headers: auth(authorToken) })).statusCode, 402);
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "momentum" });
    const created = await server.inject({ method: "POST", url: "/api/me/reviews", headers: auth(authorToken), payload: { quote: "Could not put it down.", name: "Mara Ellis", source: "The Quiet Shelf", rating: 5 } });
    assert.equal(created.statusCode, 201);
    const id = (created.json() as any).review.id as number;
    assert.equal((await server.inject({ method: "POST", url: "/api/me/reviews", headers: auth(authorToken), payload: { quote: "", name: "X" } })).statusCode, 400);
    assert.equal((await server.inject({ method: "POST", url: "/api/me/reviews", headers: auth(authorToken), payload: { quote: "Hi", name: "X", rating: 9 } })).statusCode, 400);
    const updated = await server.inject({ method: "PUT", url: `/api/me/reviews/${id}`, headers: auth(authorToken), payload: { quote: "Could not put it down!", name: "Mara Ellis", rating: null } });
    assert.equal((updated.json() as any).review.rating, null);
    const list = (await server.inject({ method: "GET", url: "/api/me/reviews", headers: auth(authorToken) })).json() as any;
    assert.equal(list.reviews.length, 1);
    const pub = (await server.inject({ method: "GET", url: "/api/public/reviews/locAnn123" })).json() as any;
    assert.deepEqual(pub.reviews, [{ quote: "Could not put it down!", name: "Mara Ellis", source: "", rating: 0 }]);
    // Downgraded to Foundation: the live site shows no reviews (they are kept and come back on Momentum).
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "foundation" });
    assert.deepEqual(((await server.inject({ method: "GET", url: "/api/public/reviews/locAnn123" })).json() as any).reviews, []);
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "momentum" });
    assert.equal(((await server.inject({ method: "GET", url: "/api/public/reviews/locAnn123" })).json() as any).reviews.length, 1);

    // Another Momentum author still can't touch Ann's review.
    await replaceAuthor(t.app.db, "lock2@example.com", { name: "Other", status: "content_ready", billingStatus: "active" });
    await updateAuthor(t.app.db, "lock2@example.com", { planTier: "momentum" });
    const otherToken = await issueSetupToken(t.app.db, "lock2@example.com", { role: "author", now: t.app.now() });
    const other = (await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "lock2@example.com", token: otherToken, password: PASSWORD } })).json() as any;
    assert.equal((await server.inject({ method: "DELETE", url: `/api/me/reviews/${id}`, headers: auth(other.token) })).statusCode, 404);
    assert.equal((await server.inject({ method: "DELETE", url: `/api/me/reviews/${id}`, headers: auth(authorToken) })).statusCode, 200);
  });

  it("an author picks one featured book; only theirs, only one at a time, and it drives the site values", async () => {
    const a = (await server.inject({ method: "POST", url: "/api/me/books", headers: auth(authorToken), payload: { title: "Feature One", status: "published", description: "First story." } })).json() as any;
    const b = (await server.inject({ method: "POST", url: "/api/me/books", headers: auth(authorToken), payload: { title: "Feature Two", status: "published", shortDescription: "Second blurb.", description: "Second long story." } })).json() as any;
    const pick = await server.inject({ method: "PUT", url: `/api/me/books/${b.book.id}/feature`, headers: auth(authorToken) });
    assert.equal(pick.statusCode, 200);
    const pick2 = await server.inject({ method: "PUT", url: `/api/me/books/${a.book.id}/feature`, headers: auth(authorToken) });
    assert.equal(pick2.statusCode, 200);
    const mine = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    const flagged = (mine.books as Array<{ id: number; featured: boolean }>).filter((x) => x.featured);
    assert.deepEqual(flagged.map((x) => x.id), [a.book.id]);
    // Another author cannot feature it.
    const otherToken = await issueSetupToken(t.app.db, "lock@example.com", { role: "author", now: t.app.now() });
    const other = (await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "lock@example.com", token: otherToken, password: PASSWORD } })).json() as any;
    assert.equal((await server.inject({ method: "PUT", url: `/api/me/books/${b.book.id}/feature`, headers: auth(other.token) })).statusCode, 404);
    // Deleting the featured book promotes another, so something is always highlighted.
    assert.equal((await server.inject({ method: "DELETE", url: `/api/me/books/${a.book.id}`, headers: auth(authorToken) })).statusCode, 200);
    const after = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    assert.equal((after.books as Array<{ featured: boolean }>).filter((x) => x.featured).length, 1);
    await server.inject({ method: "DELETE", url: `/api/me/books/${b.book.id}`, headers: auth(authorToken) });
  });

  it("monthly plan allows 3 books, yearly unlimited; books are written to custom values", async () => {
    t.ghl.plans = [{ planId: "p1", title: "Basic", prices: [{ id: "pm", billingInterval: "month", amount: 9.97, currency: "USD" }, { id: "py", billingInterval: "year", amount: 99.7, currency: "USD" }] }];
    t.ghl.subscription = { priceId: "pm", status: "trialing" };
    resetPlanCache();
    forgetCurrentPlan();
    await updateAuthor(t.app.db, "ann@example.com", { planInterval: null });
    const add = (title: string) => server.inject({ method: "POST", url: "/api/me/books", headers: auth(authorToken), payload: { title, status: "published" } });
    const count = ((await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any).books.length as number;
    const ids: number[] = [];
    for (let i = count; i < 3; i += 1) ids.push(((await add(`Book ${i}`)).json() as any).book.id);
    const over = await add("One too many");
    assert.equal(over.statusCode, 403);
    assert.match((over.json() as any).error, /monthly plan/i);
    const created = t.ghl.calls.filter((c) => c.op === "createCustomValue").map((c) => c.args[1]);
    assert.ok(created.includes("Book 1 Title") && created.includes("Book 3 Title") && created.includes("Books Count"));

    t.ghl.subscription = { priceId: "py", status: "active" };
    forgetCurrentPlan();
    const yearly = await add("Fourth");
    assert.equal(yearly.statusCode, 201);
    assert.equal(((await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any).billing.interval, "year");
    const overview = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    assert.equal(overview.plan.label, "$99.70/year");
    assert.match(overview.upgradeUrl, /company-billing$/);
    ids.push((yearly.json() as any).book.id);
    for (const id of ids) await server.inject({ method: "DELETE", url: `/api/me/books/${id}`, headers: auth(authorToken) });
  });

  it("plan-changed webhook syncs plan and status; pre-order book goes live when an Amazon link is added", async () => {
    const hook = (payload: object) => server.inject({ method: "POST", url: "/hooks/plan-changed", headers: json, payload });
    t.ghl.plans = [{ planId: "p1", title: "Basic", prices: [{ id: "pm", billingInterval: "month", amount: 9.97, currency: "USD" }, { id: "py", billingInterval: "year", amount: 99.7, currency: "USD" }] }];
    await updateAuthor(t.app.db, "ann@example.com", { planInterval: "month", billingStatus: "trial" });
    t.ghl.subscription = { priceId: "py", status: "active" };
    assert.equal((await hook({ email: "ann@example.com" })).statusCode, 200);
    const author = await getAuthor(t.app.db, "ann@example.com");
    assert.equal(author?.planInterval, "year");
    assert.equal(author?.billingStatus, "active");
    assert.equal((await hook({ email: "nobody@example.com" })).statusCode, 200); // unknown author: accepted, recorded

    t.ghl.subscription = { priceId: "py", status: "canceled" };
    await hook({ email: "ann@example.com" });
    assert.equal((await getAuthor(t.app.db, "ann@example.com"))?.billingStatus, "cancelled");
    t.ghl.subscription = { priceId: "py", status: "active" };
    await hook({ email: "ann@example.com" });
    assert.equal((await getAuthor(t.app.db, "ann@example.com"))?.billingStatus, "active");

    const made = await server.inject({ method: "POST", url: "/api/me/books", headers: { ...auth(authorToken), ...json }, payload: { title: "Soon", status: "preorder", isbn: "9780743273565" } });
    assert.equal(made.statusCode, 201);
    const book = (made.json() as any).book;
    assert.equal(book.status, "preorder");
    assert.match(book.coverUrl, /m\.media-amazon\.com/);
    const live = await server.inject({ method: "PUT", url: `/api/me/books/${book.id}`, headers: { ...auth(authorToken), ...json }, payload: { title: "Soon", status: "preorder", isbn: "9780743273565", amazonUrl: "https://www.amazon.com/dp/0743273567" } });
    assert.equal((live.json() as any).book.status, "published");
    await server.inject({ method: "DELETE", url: `/api/me/books/${book.id}`, headers: auth(authorToken) });
  });

  it("conversations: lists the author's inbox, opens and replies only to their own conversations", async () => {
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "foundation" });
    for (const [method, url] of [["GET", "/api/me/conversations"], ["GET", "/api/me/conversations/convOwn01"], ["POST", "/api/me/conversations/convOwn01/read"], ["POST", "/api/me/conversations/convOwn01/reply"]] as const) {
      const res = await server.inject({ method, url, headers: auth(authorToken), ...(method === "POST" ? { payload: { message: "hi" } } : {}) });
      assert.equal(res.statusCode, 402, `${method} ${url} on Foundation`);
    }
    await updateAuthor(t.app.db, "ann@example.com", { planTier: "momentum" });
    t.ghl.conversations = [
      { id: "convOwn01", contactId: "fan1", name: "Fan One", email: "fan1@x.com", phone: "", lastMessage: "Loved it", lastMessageType: "TYPE_SMS", lastMessageAt: "", unread: 1 },
      { id: "convOther1", contactId: "fan2", name: "Stranger", email: "s@x.com", phone: "", lastMessage: "hi", lastMessageType: "TYPE_EMAIL", lastMessageAt: "", unread: 0 },
    ];
    t.ghl.conversationLocation = { convOther1: "someoneElse" };
    t.ghl.messages = { convOwn01: [{ id: "m1", direction: "inbound", body: "Loved it", type: "TYPE_SMS", at: "" }] };
    const list = await server.inject({ method: "GET", url: "/api/me/conversations", headers: auth(authorToken) });
    assert.equal(list.statusCode, 200);
    assert.deepEqual((list.json() as any).conversations.map((c: any) => c.id), ["convOwn01"]);
    const open = await server.inject({ method: "GET", url: "/api/me/conversations/convOwn01", headers: auth(authorToken) });
    assert.equal((open.json() as any).messages[0].body, "Loved it");
    // Someone else's conversation id: not found, and nothing is sent.
    assert.equal((await server.inject({ method: "GET", url: "/api/me/conversations/convOther1", headers: auth(authorToken) })).statusCode, 404);
    t.ghl.calls.length = 0;
    const stolen = await server.inject({ method: "POST", url: "/api/me/conversations/convOther1/reply", headers: { ...auth(authorToken), ...json }, payload: { message: "hi" } });
    assert.equal(stolen.statusCode, 404);
    assert.equal(t.ghl.calls.filter((c) => c.op === "sendMessage").length, 0);
    // Reply goes out the way the fan wrote (SMS here), from the author's own sub-account.
    assert.equal((await server.inject({ method: "POST", url: "/api/me/conversations/convOwn01/reply", headers: { ...auth(authorToken), ...json }, payload: { message: " " } })).statusCode, 400);
    const sent = await server.inject({ method: "POST", url: "/api/me/conversations/convOwn01/reply", headers: { ...auth(authorToken), ...json }, payload: { message: "Thank you!" } });
    assert.equal(sent.statusCode, 200);
    const call = t.ghl.calls.find((c) => c.op === "sendMessage");
    assert.equal(call?.args[0], "locAnn123");
    assert.deepEqual({ ...(call?.args[1] as any), subject: undefined }, { contactId: "fan1", type: "SMS", text: "Thank you!", subject: undefined });
    // Opening a conversation marks it read, only the author's own.
    assert.equal((await server.inject({ method: "POST", url: "/api/me/conversations/convOther1/read", headers: { ...auth(authorToken), ...json }, payload: {} })).statusCode, 404);
    assert.equal((await server.inject({ method: "POST", url: "/api/me/conversations/convOwn01/read", headers: { ...auth(authorToken), ...json }, payload: {} })).statusCode, 200);
    assert.deepEqual(t.ghl.calls.filter((c) => c.op === "markConversationRead").map((c) => c.args), [["locAnn123", "convOwn01"]]);
  });

  it("the GHL guard lets a conversation be marked read and nothing else changed on it", async () => {
    const { checkRequest } = await import("../integrations/ghl/guard.ts");
    const policy = { companyId: "co1", writes: "live", testEmails: [] } as any;
    assert.doesNotThrow(() => checkRequest({ method: "PUT", path: "/conversations/conv1", body: { locationId: "loc1", unreadCount: 0 } } as any, policy));
    assert.throws(() => checkRequest({ method: "PUT", path: "/conversations/conv1", body: { locationId: "loc1", unreadCount: 0, starred: true } } as any, policy));
    assert.throws(() => checkRequest({ method: "PUT", path: "/conversations/conv1", body: { unreadCount: 5 } } as any, policy));
  });

  it("a repeat purchase that made a second sub-account is flagged, never deleted", async () => {
    const { flagDuplicateSubAccounts } = await import("../modules/billing/checkout.service.ts");
    t.ghl.locationsByEmail = { "ann@example.com": ["locAnn123", "locDup999"] };
    t.ghl.calls.length = 0;
    assert.deepEqual(await flagDuplicateSubAccounts(t.app, "ann@example.com", "locAnn123", "contact-ann"), ["locDup999"]);
    assert.ok(t.ghl.tags().includes("duplicate-subaccount"));
    t.ghl.locationsByEmail = { "ann@example.com": ["locAnn123"] };
    assert.deepEqual(await flagDuplicateSubAccounts(t.app, "ann@example.com", "locAnn123", "contact-ann"), []);
  });

  it("newsletter signup adds a tagged contact and checks the input", async () => {
    const post = (payload: object) => server.inject({ method: "POST", url: "/api/newsletter", headers: json, payload });
    assert.equal((await post({ name: "Reader", email: "nope" })).statusCode, 400);
    assert.equal((await post({ name: "", email: "r@example.com" })).statusCode, 400);
    t.ghl.calls.length = 0;
    assert.equal((await post({ name: "Rita Reader", email: "Rita@Example.com" })).statusCode, 200);
    const upsert = t.ghl.calls.find((c) => c.op === "upsertContact")?.args[0] as any;
    assert.equal(upsert.email, "rita@example.com");
    assert.equal(upsert.lastName, "Reader");
    assert.ok(t.ghl.tags().includes("newsletter"));
    // The page they joined from is kept; anything that is no page of ours is ignored, and a missing field stops nobody.
    const fieldsFor = async (page: unknown) => {
      t.ghl.calls.length = 0;
      assert.equal((await post({ name: "Rita", email: "rita@example.com", page })).statusCode, 200);
      return t.ghl.calls.find((c) => c.op === "upsertContact")?.args[1];
    };
    assert.deepEqual(await fieldsFor("/pricing"), [{ id: "cf-joined_list_from", field_value: "/pricing" }]);
    assert.equal(await fieldsFor("https://evil.example"), undefined);
    t.ghl.failOn.add("locationContactFields");
    assert.equal(await fieldsFor("/pricing"), undefined);
    t.ghl.failOn.delete("locationContactFields");
  });

  it("the 6x9 template needs the form; the contact gets the tag and the number of downloads", async () => {
    const get = (pass = "") => server.inject({ method: "GET", url: `/api/resources/6x9-template?pass=${encodeURIComponent(pass)}` });
    const open = (payload: object, resource = "6x9-template") => server.inject({ method: "POST", url: `/api/resources/${resource}/open`, headers: json, payload });
    for (const pass of ["", "x", "a.b", "e30."]) {
      const refused = await get(pass);
      assert.equal(refused.statusCode, 303);
      assert.ok(refused.headers.location?.endsWith("/6x9temp"));
    }
    assert.equal((await open({ name: "", email: "tess@example.com" })).statusCode, 400);
    assert.equal((await open({ name: "Tess", email: "nope" })).statusCode, 400);
    assert.equal((await open({ name: "Tess", email: "tess@example.com" }, "constructor")).statusCode, 404);

    const { pass } = (await open({ name: "Tess Writer", email: "Tess@Example.com" })).json();
    const file = await get(pass);
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers["content-disposition"], 'attachment; filename="AuthorsARC-6x9-Book-Template.docx"');
    assert.equal(createHash("sha256").update(file.rawPayload).digest("hex"), "a5366838916a198569b4b1aed7951d4c850cdaa3f447d8f62227aae695070d29");
    assert.equal((await get(`${pass.slice(0, -2)}xx`)).statusCode, 303, "a changed pass is refused");
    const barcodePass = (await open({ name: "Tess", email: "tess@example.com" }, "isbn-barcode")).json().pass;
    assert.equal((await get(barcodePass)).statusCode, 303, "a barcode pass does not open the template");

    // A second download, with a new name: one contact, updated, count 2.
    await open({ name: "Tess Author", email: "tess@example.com" });
    t.ghl.calls.length = 0;
    await syncResourceContact(t.app, { email: "tess@example.com", resource: "6x9-template" });
    const upsert = t.ghl.calls.find((c) => c.op === "upsertContact")!;
    assert.equal((upsert.args[0] as any).lastName, "Author");
    assert.deepEqual(upsert.args[1], [{ id: "cf-6x9_template_downloads", field_value: "2" }]);
    assert.deepEqual(t.ghl.tags(), ["6x9-template"]);
  });

  it("a barcode download needs the form and is counted; a CRM problem is retried", async () => {
    const post = (path: string, payload: object) => server.inject({ method: "POST", url: `/api/resources/isbn-barcode/${path}`, headers: json, remoteAddress: "10.8.8.8", payload });
    assert.equal((await post("use", {})).statusCode, 401);
    const { pass } = (await post("open", { name: "Bo Coder", email: "bo@example.com" })).json();
    for (let i = 0; i < 3; i++) assert.equal((await post("use", { pass })).statusCode, 200);
    assert.ok(t.queued.some((job) => job.name === "resource-contact" && job.data["email"] === "bo@example.com"));

    // Without the custom field the contact and tag are saved, and the job fails so the queue tries again.
    t.ghl.calls.length = 0;
    t.ghl.failOn.add("locationContactFields");
    await assert.rejects(syncResourceContact(t.app, { email: "bo@example.com", resource: "isbn-barcode" }));
    t.ghl.failOn.delete("locationContactFields");
    assert.deepEqual(t.ghl.tags(), ["isbn-barcode"]);
    t.ghl.calls.length = 0;
    await syncResourceContact(t.app, { email: "bo@example.com", resource: "isbn-barcode" });
    assert.deepEqual(t.ghl.calls.find((c) => c.op === "upsertContact")?.args[1], [{ id: "cf-isbn_barcode_downloads", field_value: "3" }]);
  });

  it("the mockup maker saves the email answer and the book; an earlier yes stays", async () => {
    const post = (path: string, payload: object) => server.inject({ method: "POST", url: `/api/resources/${path}`, headers: json, remoteAddress: "10.7.7.7", payload });
    const lastJob = () => t.queued.filter((job) => job.name === "resource-contact").at(-1)!.data as any;
    const run = async () => {
      t.ghl.calls.length = 0;
      await syncResourceContact(t.app, lastJob());
      return Object.fromEntries((t.ghl.calls.find((c) => c.op === "upsertContact")!.args[1] as any[]).map((f) => [f.id, f.field_value]));
    };
    assert.equal((await post("6x9-template/use", {})).statusCode, 404);
    const who = { name: "Mo", email: "mo@example.com" };
    await post("isbn-barcode/open", { ...who, consent: "true" }); // only a real tick counts
    assert.deepEqual(await run(), { "cf-isbn_barcode_downloads": "0", "cf-email_marketing_consent": "No" });
    assert.deepEqual(t.ghl.tags(), ["isbn-barcode"]);

    const { pass } = (await post("3d-book-mockup/open", { ...who, consent: true, bookTitle: " Night  Ferry ", authorName: "" })).json();
    assert.deepEqual(await run(), { "cf-3d_mockup_downloads": "0", "cf-email_marketing_consent": "Yes", "cf-email_consent_date": t.app.now().toISOString().slice(0, 10), "cf-mockup_book_title": "Night Ferry" });
    assert.deepEqual(t.ghl.tags(), ["3d-book-mockup", "email-opt-in"]);

    // A download only counts: it never writes the consent again, so an unsubscribe in the CRM stays.
    assert.equal((await post("3d-book-mockup/use", { pass, authorName: "Mo Writer" })).statusCode, 200);
    assert.equal((await post("isbn-barcode/use", { pass })).statusCode, 401);
    assert.deepEqual(await run(), { "cf-3d_mockup_downloads": "1", "cf-mockup_author_name": "Mo Writer" });
    assert.deepEqual(t.ghl.tags(), ["3d-book-mockup"]);

    await post("6x9-template/open", { ...who, consent: false });
    assert.deepEqual(await run(), { "cf-6x9_template_downloads": "1" });
  });

  it("contact page message becomes a tagged contact with the message as a note", async () => {
    const post = (payload: object) => server.inject({ method: "POST", url: "/api/contact", headers: json, payload });
    assert.equal((await post({ email: "c@example.com", message: "Hello there" })).statusCode, 400); // no first name
    assert.equal((await post({ firstName: "Cara", email: "bad", message: "Hello there" })).statusCode, 400);
    assert.equal((await post({ firstName: "Cara", email: "c@example.com", phone: "abc", message: "Hello there" })).statusCode, 400);
    assert.equal((await post({ firstName: "Cara", email: "c@example.com", message: "" })).statusCode, 400);
    t.ghl.calls.length = 0;
    assert.equal((await post({ firstName: "Cara", lastName: "Writer", email: "Cara@Example.com", message: "I published my book. Now what?" })).statusCode, 200);
    const upsertCall = t.ghl.calls.find((c) => c.op === "upsertContact");
    const upsert = upsertCall?.args[0] as any;
    assert.equal(upsert.email, "cara@example.com");
    assert.deepEqual(upsertCall?.args[1], [{ id: "field-contact_us_message", field_value: "I published my book. Now what?" }]);
    // If the custom field can't be reached, the message is still accepted and kept in the note.
    t.ghl.failOn.add("contactFieldId");
    const other = await server.inject({ method: "POST", url: "/api/contact", headers: json, remoteAddress: "10.9.9.9", payload: { firstName: "Cara", email: "c@example.com", message: "Second message here" } });
    assert.equal(other.statusCode, 200);
    t.ghl.failOn.delete("contactFieldId");
    const note = t.ghl.calls.find((c) => c.op === "addNote")?.args[1] as string;
    assert.ok(note.includes("I published my book. Now what?"));
    assert.ok(t.ghl.tags().includes("contact-form"));
  });

  it("domain request is validated and saved; cancel tags the contact like Make did", async () => {
    const bad = await server.inject({ method: "PUT", url: "/api/me/domain", headers: { ...auth(authorToken), ...json }, payload: { domain: "not a domain" } });
    assert.equal(bad.statusCode, 400);
    const ok = await server.inject({ method: "PUT", url: "/api/me/domain", headers: { ...auth(authorToken), ...json }, payload: { domain: "https://Books.Example.com/x" } });
    assert.deepEqual(ok.json(), { name: "books.example.com", status: "requested" });
    assert.equal(((await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any).domain.name, "books.example.com");

    const cancelled = await server.inject({ method: "POST", url: "/api/me/cancel", headers: auth(authorToken) });
    assert.equal(cancelled.statusCode, 200);
    assert.equal((await getAuthor(t.app.db, "ann@example.com"))?.billingStatus, "cancelled");
  });

  it("after cancelling, the author can still log in but is locked: only the plan screen works", async () => {
    // Every dashboard route is refused by the server, not just hidden in the page.
    const attempts: Array<[string, string, object?]> = [
      ["GET", "/api/me/site"], ["PUT", "/api/me/site", { values: {} }], ["GET", "/api/me/fans"], ["GET", "/api/me/conversations"],
      ["POST", "/api/me/books", { title: "x" }], ["PUT", "/api/me/domain", { domain: "books.example.com" }], ["POST", "/api/me/cancel"],
    ];
    for (const [method, url, payload] of attempts) {
      const res = await server.inject({ method: method as "GET", url, headers: payload ? { ...auth(authorToken), ...json } : auth(authorToken), ...(payload ? { payload } : {}) });
      assert.equal(res.statusCode, 403, url);
      assert.equal((res.json() as any).locked, true, url);
      assert.equal((res.json() as any).reason, "cancelled", url);
    }
    // The plan screen works and shows only the way back: no books, no fans, no site data.
    const overview = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    assert.equal(overview.locked, true);
    assert.equal(overview.reason, "cancelled");
    assert.ok(overview.upgradeUrl.includes("locAnn123"));
    assert.equal(overview.books, undefined);
    assert.equal(overview.domain, undefined);
    const me = (await server.inject({ method: "GET", url: "/api/auth/me", headers: auth(authorToken) })).json() as any;
    assert.equal(me.access.locked, true);
    // Logging in still works (so they can reach the upgrade button).
    const login = await server.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { email: "ann@example.com", password: PASSWORD } });
    assert.equal(login.statusCode, 200);
    assert.ok((login.json() as any).token);

    // Paying again (plan-changed webhook says active) opens everything back up.
    t.ghl.subscription = { priceId: "py", status: "active" };
    forgetCurrentPlan("locAnn123");
    await server.inject({ method: "POST", url: "/hooks/plan-changed", headers: json, payload: { email: "ann@example.com" } });
    const back = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    assert.equal(back.locked, false);
    assert.ok(Array.isArray(back.books));
  });

  it("a trial that ran out locks the author the same way, until they pay", async () => {
    await updateAuthor(t.app.db, "ann@example.com", { billingStatus: "trial", trialEndAt: "2020-01-01", cancelledAt: null });
    const res = await server.inject({ method: "GET", url: "/api/me/fans", headers: auth(authorToken) });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as any).reason, "trial_ended");
    const overview = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    assert.equal(overview.locked, true);
    await updateAuthor(t.app.db, "ann@example.com", { billingStatus: "active", trialEndAt: null });
    assert.equal((await server.inject({ method: "GET", url: "/api/me/fans", headers: auth(authorToken) })).statusCode, 200);
  });

  it("admin area: stats, author list/detail, login links, disabling a login", async () => {
    const setup = await issueSetupToken(t.app.db, "owner@example.com", { role: "owner", now: t.app.now() });
    const owner = (await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: "owner@example.com", token: setup, password: PASSWORD } })).json() as any;
    assert.equal(owner.user.role, "owner");
    const ownerAuth = auth(owner.token);

    assert.equal((await server.inject({ method: "GET", url: "/api/me/overview", headers: ownerAuth })).statusCode, 403);
    const stats = (await server.inject({ method: "GET", url: "/api/admin/stats", headers: ownerAuth })).json() as any;
    assert.ok(stats.total >= 2);
    const list = (await server.inject({ method: "GET", url: "/api/admin/authors?q=ann%40", headers: ownerAuth })).json() as any;
    assert.equal(list.authors[0].email, "ann@example.com");
    assert.equal(list.authors[0].hasLogin, true);
    const detail = (await server.inject({ method: "GET", url: "/api/admin/authors/ann@example.com", headers: ownerAuth })).json() as any;
    assert.equal(detail.author.aiText, undefined);
    assert.equal(detail.login.hasPassword, true);

    const link = (await server.inject({ method: "POST", url: "/api/admin/authors/ann@example.com/login-link", headers: ownerAuth })).json() as any;
    assert.match(link.url, /^https:\/\/site\.example\.com\/set-password\?email=ann%40example\.com&t=/);

    // Owner actions: take an author away and back, set the plan period by hand, hand them back to GHL.
    const act = (path: string, payload?: object) => server.inject({ method: "POST", url: `/api/admin/authors/ann@example.com/${path}`, headers: payload ? { ...ownerAuth, ...json } : ownerAuth, ...(payload ? { payload } : {}) });
    assert.equal((await server.inject({ method: "POST", url: "/api/admin/authors/ann@example.com/reactivate", headers: { ...auth(authorToken), ...json }, payload: {} })).statusCode, 403, "authors cannot use owner actions");
    assert.equal((await act("deactivate")).statusCode, 200);
    assert.equal((await server.inject({ method: "GET", url: "/api/me/fans", headers: auth(authorToken) })).statusCode, 403);
    assert.equal((await act("reactivate", { interval: "weekly" })).statusCode, 200, "unknown period falls back to the current one");
    const reactivated = (await act("reactivate", { interval: "year" })).json() as any;
    assert.deepEqual([reactivated.billingStatus, reactivated.adminManaged, reactivated.planInterval], ["active", true, "year"]);
    const managed = (await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).json() as any;
    assert.equal(managed.locked, false);
    assert.equal(managed.bookLimit, 50, "yearly period set by hand");
    // GHL says cancelled, but the owner manages this author: nothing changes.
    t.ghl.subscription = { priceId: "py", status: "canceled" };
    forgetCurrentPlan("locAnn123");
    await server.inject({ method: "POST", url: "/hooks/plan-changed", headers: json, payload: { email: "ann@example.com" } });
    assert.equal((await getAuthor(t.app.db, "ann@example.com"))?.billingStatus, "active");
    assert.equal((await server.inject({ method: "GET", url: "/api/me/fans", headers: auth(authorToken) })).statusCode, 200);
    assert.equal((await act("access", { interval: "decade" })).statusCode, 400);
    assert.equal((await act("access", {})).statusCode, 400);
    // Handed back to GHL: GHL is right again (cancelled), so the author is locked.
    assert.equal((await act("access", { adminManaged: false })).statusCode, 200);
    assert.equal((await getAuthor(t.app.db, "ann@example.com"))?.billingStatus, "cancelled");
    assert.equal((await server.inject({ method: "GET", url: "/api/me/fans", headers: auth(authorToken) })).statusCode, 403);
    t.ghl.subscription = { priceId: "py", status: "active" };
    forgetCurrentPlan("locAnn123");
    assert.equal((await act("resync", { what: "plan" })).statusCode, 200);
    assert.equal((await act("resync", { what: "nope" })).statusCode, 400);
    assert.equal((await getAuthor(t.app.db, "ann@example.com"))?.billingStatus, "active");
    assert.ok([200, 409].includes((await act("retry-build")).statusCode));
    const events = ((await server.inject({ method: "GET", url: "/api/admin/authors/ann@example.com", headers: ownerAuth })).json() as any).events.map((e: any) => e.kind);
    assert.ok(events.includes("admin_reactivated") && events.includes("admin_deactivated") && events.includes("admin_access_changed"));
    assert.equal((await server.inject({ method: "GET", url: "/api/admin/attention", headers: ownerAuth })).statusCode, 200);
    const stats2 = (await server.inject({ method: "GET", url: "/api/admin/stats", headers: ownerAuth })).json() as any;
    assert.equal(typeof stats2.locked, "number");

    await server.inject({ method: "POST", url: "/api/admin/authors/ann@example.com/login", headers: ownerAuth, payload: { disabled: true } });
    assert.equal((await server.inject({ method: "GET", url: "/api/me/overview", headers: auth(authorToken) })).statusCode, 401);

    assert.equal((await server.inject({ method: "GET", url: "/admin/plans", headers: ownerAuth })).statusCode, 200);
  });

  it("logout ends the session", async () => {
    const login = (await server.inject({ method: "POST", url: "/api/auth/login", headers: json, payload: { email: "owner@example.com", password: PASSWORD } })).json() as any;
    assert.equal((await server.inject({ method: "GET", url: "/api/auth/me", headers: auth(login.token) })).statusCode, 200);
    await server.inject({ method: "POST", url: "/api/auth/logout", headers: auth(login.token) });
    assert.equal((await server.inject({ method: "GET", url: "/api/auth/me", headers: auth(login.token) })).statusCode, 401);
  });
});
