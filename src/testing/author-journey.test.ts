import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { JOBS } from "../context.ts";
import { authorEvents } from "../db/schema.ts";
import { getAuthor, replaceAuthor } from "../modules/authors/authors.repository.ts";
import { handleCheckout } from "../modules/billing/checkout.service.ts";
import { accountView, cancelView, cleanupUnpaid, expireTrials, handleInvoicePaid, reactivateView } from "../modules/billing/lifecycle.service.ts";
import { makeCover3d } from "../modules/onboarding/cover-3d.service.ts";
import { handleIntake } from "../modules/onboarding/intake.service.ts";
import { parseOnboarding } from "../modules/onboarding/onboarding.input.ts";
import { runTrialBuild } from "../modules/onboarding/trial-build.service.ts";
import { writeAuthorValues } from "../modules/site/site-values.service.ts";
import { linkToken } from "../shared/links.ts";
import { createTestApp, hasDatabase, SEVEN_PARTS, type TestApp } from "./support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const EMAIL = "tester.one@example.com";
const token = (email = EMAIL): string => linkToken(email, "unit-test-secret-key-123456");

const FORM = {
  name: "Jane Doe",
  email: "  Tester.One@Example.com ",
  phone: "555-0100",
  bio: "I write novels.",
  isbn: "978-1-234",
  genre: "Thriller",
  book_title: "The Book",
  subtitle: "A Sub",
  tagline: "",
  x: "@jane",
  website: "https://jane.example",
  facebook: "fb",
  instagram: "ig",
  style: "Classic",
  publisher: "Pub",
  amazon_link: "https://www.amazon.com/dp/B0ABCDEFGH",
  status: "pre",
  description: "A thrilling book.",
  notes: "Some notes",
  release_date: "2027-01-01",
  pub_date: "",
  cover_data: "https://covers.example.com/cover.jpg",
  photo_data: "",
};

async function seed(t: TestApp, over: Record<string, unknown> = {}): Promise<void> {
  await replaceAuthor(t.app.db, EMAIL, {
    name: "Jane Doe",
    contactId: "contact-1",
    locationId: "loc-1",
    status: "content_ready",
    billingStatus: "trial",
    trialStartAt: "2026-11-20",
    trialEndAt: "2026-12-04",
    ...over,
  });
}

async function eventKinds(t: TestApp): Promise<string[]> {
  const rows = await t.app.db.select().from(authorEvents);
  return rows.map((row) => row.kind);
}

describe("AC-1 intake", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  it("creates the contact (with the signed account link) and stores the answers as pending checkout", async () => {
    const result = await handleIntake(t.app, FORM);
    assert.equal(result.handled, true);

    const contact = t.ghl.calls.find((call) => call.op === "upsertContact")?.args[0] as Record<string, string>;
    assert.equal(contact["email"], EMAIL);
    assert.equal(contact["firstName"], "Jane");
    assert.equal(contact["lastName"], "Doe");
    assert.equal(contact["source"], "AuthorsARC get-started form");
    assert.equal(contact["website"], `https://api.test.example/account?e=${encodeURIComponent(EMAIL)}&t=${token()}`);

    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.status, "pending_checkout");
    assert.equal(author?.billingStatus, "pending");
    assert.equal(author?.contactId, "contact-tester.one");
    assert.equal(author?.bookStatus, "Pre-published");
    assert.equal(author?.extra, "Some notes | Release date: 2027-01-01");
    assert.equal(author?.template, "Classic");
    assert.equal(author?.coverUrl, "https://covers.example.com/cover.jpg");
    assert.equal(author?.photoUrl, null);
    assert.equal(author?.locationId, null);
    assert.equal(author?.trialEndAt, null);
  });

  it("ignores submissions without an email or a name (no GHL calls)", async () => {
    const before = t.ghl.calls.length;
    assert.equal((await handleIntake(t.app, { name: "No Email" })).handled, false);
    assert.equal((await handleIntake(t.app, { email: "a@b.c" })).handled, false);
    assert.equal(t.ghl.calls.length, before);
  });

  it("replaces the answers while the author has not been built yet", async () => {
    await handleIntake(t.app, { ...FORM, book_title: "Second Title", status: "pub" });
    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.title, "Second Title");
    assert.equal(author?.bookStatus, "Published");
  });

  it("never overwrites an author whose site is already built", async () => {
    await seed(t, { title: "Built Title" });
    await handleIntake(t.app, { ...FORM, book_title: "Changed" });
    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.title, "Built Title");
    assert.equal(author?.status, "content_ready");
  });
});

describe("AC-2 card saved", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  it("starts the build for an author waiting for checkout", async () => {
    await handleIntake(t.app, FORM);
    const result = await handleCheckout(t.app, { email: EMAIL, contact_id: "contact-from-ghl" });
    assert.deepEqual(result, { started: true, tagged: false });
    assert.equal((await getAuthor(t.app.db, EMAIL))?.status, "survey_received");
    assert.equal(t.queued.length, 1);
    assert.equal(t.queued[0]?.name, JOBS.trialBuild);
    const input = t.queued[0]?.data["input"] as Record<string, string>;
    assert.equal(input["email"], EMAIL);
    assert.equal(input["bookTitle"], "The Book");
    assert.equal(input["contactId"], "contact-tester.one");
    assert.equal(t.ghl.tags().length, 0);
  });

  it("a repeat webhook does not start a second build but tags payment-skipped (Make behaviour)", async () => {
    const result = await handleCheckout(t.app, { email: EMAIL, contact_id: "contact-from-ghl" });
    assert.deepEqual(result, { started: false, tagged: true });
    assert.deepEqual(t.ghl.tags(), ["payment-skipped"]);
    assert.equal(t.queued.length, 1);
  });

  it("does nothing without an email", async () => {
    const before = t.ghl.calls.length;
    assert.deepEqual(await handleCheckout(t.app, { contact_id: "c" }), { started: false, tagged: false });
    assert.equal(t.ghl.calls.length, before);
  });
});

function formBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contact_id: "contact-1",
    email: EMAIL,
    full_name: "Jane Doe",
    first_name: "Jane",
    last_name: "Doe",
    "Amazon Book URL": "https://www.amazon.com/dp/B0ABCDEFGH?tag=authorsarc-20",
    "Book Title": "The Book",
    "Book Subtitle": "A Sub",
    ISBN: "978-1-234",
    "Book Description": "A thrilling book.",
    "Author Biography": "I write novels.",
    "Tagline / Motto": "",
    "Book Genre/Category": "Thriller",
    "Publisher Name": "Pub",
    "Which website style do you want?": "Classic",
    "Book Status": "Pre-published",
    "Additional Information": "Some notes",
    "Book Cover Image": "",
    "Author Photo": "",
    website: "https://jane.example",
    "Facebook URL": "fb",
    "Instagram URL": "ig",
    X: "@jane",
    ...over,
  };
}

describe("Trial build", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  const prepare = async (): Promise<void> => {
    await replaceAuthor(t.app.db, EMAIL, { name: "Jane Doe", contactId: "contact-1", status: "survey_received", billingStatus: "pending" });
  };

  it("builds the site: trial dates, sub-account, AI copy, values, 3D cover, login, feed, tags - in order", async () => {
    await prepare();
    t.ghl.locationAfterPolls = 2;
    t.ghl.pagesAfterPolls = 1;
    const outcome = await runTrialBuild(t.app, "job-1", parseOnboarding(formBody()));
    assert.deepEqual(outcome, { status: "built" });

    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.status, "content_ready");
    assert.equal(author?.billingStatus, "trial");
    assert.equal(author?.trialStartAt, "2026-12-02");
    assert.equal(author?.trialEndAt, "2026-12-16");
    assert.equal(author?.locationId, "loc-tester.one");
    assert.equal(author?.asin, "B0ABCDEFGH");
    assert.equal(author?.bookStatus, "prepublished");
    assert.equal(author?.amazonLink, "https://www.amazon.com/dp/B0ABCDEFGH?tag=authorsarc-20");
    assert.equal(author?.aiText, SEVEN_PARTS);
    assert.equal(author?.error, null);
    assert.equal(author?.cover3d, "https://media.example.com/cover3d.png");
    assert.equal(author?.coverFinal, "https://m.media-amazon.com/images/P/B0ABCDEFGH.01.LZZZZZZZ.jpg");
    assert.ok(t.ghl.locationPolls >= 3, "polled until the sub-account existed");

    const ops = t.ghl.calls.map((call) => call.op);
    const at = (op: string, nth = 0): number => ops.flatMap((o, i) => (o === op ? [i] : []))[nth] ?? -1;
    assert.deepEqual(t.ghl.tags(), ["trial-started", "website-ready"]);
    assert.ok(at("findLocationByEmail") < at("addTags", 0), "sub-account found before trial-started tag");
    assert.ok(at("addTags", 0) < at("updateCustomValue"), "trial-started before values");
    assert.ok(at("updateCustomValue") < at("uploadMedia"), "values before the 3D cover");
    assert.ok(at("uploadMedia") < at("createLocationAdminUser"), "cover before login");
    assert.ok(at("createLocationAdminUser") < at("addTags", 1), "login before website-ready");
    assert.equal(at("addTags", 1), ops.length - 1, "website-ready tag is the very last call");

    const written = t.ghl.calls.filter((call) => call.op === "updateCustomValue");
    const byName = new Map(written.map((call) => [call.args[2] as string, call.args[3] as string]));
    assert.equal(byName.get("Author Name"), "Jane Doe");
    assert.equal(byName.get("Author Tagline"), "A tagline");
    assert.equal(byName.get("Book Highlights"), "One|Two|Three|Four");
    assert.equal(byName.get("Book Description Long"), "Rewritten description.<br><br>Second paragraph.");
    assert.equal(byName.get("Amazon Affiliate Url"), "https://www.amazon.com/dp/B0ABCDEFGH?tag=authorsarc-20");
    assert.equal(byName.has("Author Photo Url"), false, "empty values are not written");
    assert.equal(t.ghl.calls.some((call) => call.op === "createCustomValue" && call.args[1] === "Site Active"), true);

    const contactUpdates = t.ghl.calls.filter((call) => call.op === "updateContact");
    assert.deepEqual(contactUpdates[0]?.args[1], { companyName: "https://sites.leadconnectorhq.com/preview/page-1" });
    const pw = (contactUpdates[1]?.args[1] as { customFields: Array<{ key: string; field_value: string }> }).customFields[0];
    assert.equal(pw?.key, "temp_password");
    assert.match(pw?.field_value ?? "", /^Aa1![0-9a-f]{14}$/);

    const put = t.feed.sent.find((sent) => sent["mode"] === "put");
    assert.equal(put?.["page_ids"], "page-1,page-2");
    assert.equal(put?.["author_tagline"], "A tagline");
    assert.equal(t.feed.sent.some((sent) => sent["mode"] === "merge" && sent["book_cover_3d"] !== undefined), true);
    assert.ok((await eventKinds(t)).includes("build_finished"));
  });

  it("does not rebuild an author whose site is already built", async () => {
    const outcome = await runTrialBuild(t.app, "job-2", parseOnboarding(formBody()));
    assert.equal(outcome.status, "skipped");
  });

  it("skips submissions without a contact id or email", async () => {
    assert.equal((await runTrialBuild(t.app, "job-x", parseOnboarding(formBody({ contact_id: "" })))).status, "skipped");
    assert.equal((await runTrialBuild(t.app, "job-x", parseOnboarding(formBody({ email: "" })))).status, "skipped");
  });

  it("resumes after a failure without redoing finished steps (trial dates stay put)", async () => {
    const t2 = await createTestApp();
    try {
      await replaceAuthor(t2.app.db, EMAIL, { name: "Jane Doe", contactId: "contact-1", status: "survey_received" });
      t2.ghl.failOn.add("updateCustomValue");
      await assert.rejects(() => runTrialBuild(t2.app, "job-A", parseOnboarding(formBody())), /fake GHL failure/);

      let author = await getAuthor(t2.app.db, EMAIL);
      assert.equal(author?.trialStartAt, "2026-12-02");
      assert.deepEqual(author?.buildState.done, ["record", "locate-sub-account", "content", "tag-trial-started"]);

      t2.setNow(new Date("2026-12-05T15:00:00Z")); // three days later
      t2.ghl.failOn.clear();
      const locatePollsBefore = t2.ghl.locationPolls;
      assert.deepEqual(await runTrialBuild(t2.app, "job-A", parseOnboarding(formBody())), { status: "built" });

      author = await getAuthor(t2.app.db, EMAIL);
      assert.equal(author?.trialStartAt, "2026-12-02", "the record step did not run again");
      assert.equal(t2.ghl.locationPolls, locatePollsBefore, "did not look for the sub-account again");
      assert.deepEqual(t2.ghl.tags(), ["trial-started", "website-ready"], "trial-started was not applied twice");
      assert.equal(t2.ai.prompts.length, 1, "AI copy was not generated twice");
    } finally {
      await t2.cleanup();
    }
  });

  it("fails (so the queue retries) when the sub-account never appears", async () => {
    const t2 = await createTestApp();
    try {
      await replaceAuthor(t2.app.db, EMAIL, { name: "Jane Doe", contactId: "contact-1", status: "survey_received" });
      t2.ghl.locationAfterPolls = 10_000;
      await assert.rejects(() => runTrialBuild(t2.app, "job-B", parseOnboarding(formBody())), /sub-account was not found/);
      assert.equal(t2.ghl.tags().length, 0, "no tags before the site exists");
    } finally {
      await t2.cleanup();
    }
  });

  it("falls back to the author's own text when the AI answer is unusable", async () => {
    const t2 = await createTestApp();
    try {
      await replaceAuthor(t2.app.db, EMAIL, { name: "Jane Doe", contactId: "contact-1", status: "survey_received" });
      t2.ai.copy = "only one part";
      assert.deepEqual(await runTrialBuild(t2.app, "job-C", parseOnboarding(formBody({ "Tagline / Motto": "My motto" }))), { status: "built" });
      const author = await getAuthor(t2.app.db, EMAIL);
      assert.equal(author?.error, "ai-fallback");
      assert.equal(author?.aiText, null);
      assert.equal(author?.status, "content_ready");
      const byName = new Map(t2.ghl.calls.filter((c) => c.op === "updateCustomValue").map((c) => [c.args[2] as string, c.args[3] as string]));
      assert.equal(byName.get("Author Tagline"), "My motto");
      assert.equal(byName.get("Author Bio Short"), "I write novels.");
    } finally {
      await t2.cleanup();
    }
  });

  it("a failing 3D cover or login never blocks the site (warnings only) and is retried on the next attempt", async () => {
    const t2 = await createTestApp();
    try {
      await replaceAuthor(t2.app.db, EMAIL, { name: "Jane Doe", contactId: "contact-1", status: "survey_received" });
      t2.ai.failCover = true;
      t2.ghl.failOn.add("createLocationAdminUser");
      assert.deepEqual(await runTrialBuild(t2.app, "job-D", parseOnboarding(formBody())), { status: "built" });
      assert.deepEqual(t2.ghl.tags(), ["trial-started", "website-ready"]);
      const author = await getAuthor(t2.app.db, EMAIL);
      assert.ok(author?.buildState.warnings?.some((w) => w.startsWith("cover-3d")));
      assert.ok(author?.buildState.warnings?.some((w) => w.startsWith("author-login")));
      assert.equal(author?.buildState.done?.includes("cover-3d"), false);
    } finally {
      await t2.cleanup();
    }
  });
});

describe("AC-3 write values", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  it("skips empty and oversized values, and creates Site Active when it is missing", async () => {
    await seed(t, { tagline: "Tag", photoUrl: "x".repeat(3000), title: "T", bio: "Bio", description: "Desc" });
    const author = await getAuthor(t.app.db, EMAIL);
    assert.ok(author);
    const result = await writeAuthorValues(t.app, author, "loc-1");
    assert.ok(result.written.includes("Author Tagline"));
    assert.equal(result.written.includes("Author Photo Url"), false);
    assert.ok(result.skippedEmpty.includes("Author Photo Url"));
    assert.equal(result.siteActive, "created");
  });

  it("leaves Site Active alone when it already exists", async () => {
    t.ghl.customValueNames = [...t.ghl.customValueNames, "Site Active"];
    const author = await getAuthor(t.app.db, EMAIL);
    assert.ok(author);
    const before = t.ghl.calls.filter((c) => c.op === "createCustomValue").length;
    const result = await writeAuthorValues(t.app, author, "loc-1");
    assert.equal(result.siteActive, "existing");
    assert.equal(t.ghl.calls.filter((c) => c.op === "createCustomValue").length, before);
  });

  it("updates the values the template has and creates the ones it is missing (no duplicates, names match case-insensitively)", async () => {
    t.ghl.customValueNames = ["Author Name", "book title"];
    const author = await getAuthor(t.app.db, EMAIL);
    assert.ok(author);
    const updatesBefore = t.ghl.calls.filter((c) => c.op === "updateCustomValue").length;
    const createsBefore = t.ghl.calls.filter((c) => c.op === "createCustomValue").length;
    const result = await writeAuthorValues(t.app, author, "loc-1");
    assert.ok(result.written.includes("Author Name") && result.written.includes("Book Title") && result.written.includes("Author Tagline"));
    assert.equal(result.missingInGhl.length, 0);
    // Only the two that exist are updated (the lower-case "book title" is the same value); the rest are created.
    assert.equal(t.ghl.calls.filter((c) => c.op === "updateCustomValue").length - updatesBefore, 2);
    assert.ok(t.ghl.calls.filter((c) => c.op === "createCustomValue").length - createsBefore >= result.written.length - 2);
  });

  it("fails (to be retried) while the site template has not created its custom values yet", async () => {
    t.ghl.customValueNames = [];
    const author = await getAuthor(t.app.db, EMAIL);
    assert.ok(author);
    await assert.rejects(() => writeAuthorValues(t.app, author, "loc-1"), /not ready/);
  });
});

describe("3D cover", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  it("downloads a web cover, makes the 3D image, uploads it, stores it and feeds it", async () => {
    await seed(t, { coverFinal: "https://covers.example.com/book.jpg" });
    const result = await makeCover3d(t.app, "  Tester.One@Example.com ");
    assert.equal(result.ok, true);
    assert.equal(result.message, "status=200 url=https://media.example.com/cover3d.png msg=");
    assert.deepEqual(t.fetchCalls, ["https://covers.example.com/book.jpg"]);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.cover3d, "https://media.example.com/cover3d.png");
    assert.deepEqual(t.feed.sent.at(-1), { mode: "merge", email: EMAIL, book_cover_3d: "https://media.example.com/cover3d.png" });
  });

  it("handles a cover the author uploaded (data URL)", async () => {
    const t2 = await createTestApp();
    try {
      await seed(t2, { coverFinal: null, coverUrl: `data:image/png;base64,${Buffer.from("png").toString("base64")}` });
      assert.equal((await makeCover3d(t2.app, EMAIL)).ok, true);
      assert.equal(t2.fetchCalls.length, 0, "no download for an uploaded cover");
    } finally {
      await t2.cleanup();
    }
  });

  it("skips GIFs, placeholders, missing covers and unknown authors", async () => {
    for (const cover of [
      "https://covers.example.com/anim.gif",
      "https://placehold.co/600x900/e9eeeb/7d8a84?text=Book+Cover",
      "data:image/gif;base64,R0lGOD",
      "",
    ]) {
      await seed(t, { coverFinal: cover || null, coverUrl: null });
      const result = await makeCover3d(t.app, EMAIL);
      assert.equal(result.ok, false, cover);
    }
    assert.equal((await makeCover3d(t.app, "nobody@example.com")).ok, false);
  });
});

describe("Account, cancel and reactivate pages", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  it("My Account shows the trial end date for a signed link, and rejects bad links", async () => {
    await seed(t);
    const good = await accountView(t.app, { e: EMAIL, t: token() });
    assert.match(good.html, /Free trial/);
    assert.match(good.html, /Your trial runs until December 4, 2026/);
    assert.match(good.html, /Hi Jane/);
    assert.match(good.html, /Cancel my subscription/);
    assert.doesNotMatch(good.html, /Reactivate my website/);

    for (const query of [{ e: EMAIL, t: "0".repeat(32) }, { e: EMAIL }, { t: token() }, { e: "nobody@example.com", t: token("nobody@example.com") }]) {
      assert.match((await accountView(t.app, query)).html, /This link is not valid/);
    }
  });

  it("cancel: first visit only asks to confirm (email scanners can not cancel by opening the link)", async () => {
    const result = await cancelView(t.app, { e: EMAIL, t: token() });
    assert.match(result.html, /Cancel your subscription\?/);
    assert.equal(result.noStore, true);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "trial");
    assert.equal(t.ghl.tags().length, 0);
  });

  it("cancel: rejects an invalid token and changes nothing", async () => {
    const result = await cancelView(t.app, { e: EMAIL, t: "f".repeat(32), c: "1" });
    assert.match(result.html, /This link is not valid/);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "trial");
  });

  it("cancel: confirmed cancel updates the record, tags the contact and queues the site switch-off", async () => {
    const result = await cancelView(t.app, { e: EMAIL, t: token(), c: "1" });
    assert.match(result.html, /Your subscription is cancelled/);
    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.billingStatus, "cancelled");
    assert.equal(author?.cancelledAt, "2026-12-02");
    assert.deepEqual(t.ghl.tags(), ["cancelled"]);
    assert.deepEqual(t.queued.at(-2), { name: JOBS.siteActive, data: { email: EMAIL, active: false } });
    assert.deepEqual(t.queued.at(-1), { name: JOBS.emailSync, data: { email: EMAIL, rerender: false } }, "and the email series gate goes off");
  });

  it("cancel: clicking confirm again does not tag or queue twice", async () => {
    const tagsBefore = t.ghl.tags().length;
    const queuedBefore = t.queued.length;
    const result = await cancelView(t.app, { e: EMAIL, t: token(), c: "1" });
    assert.match(result.html, /Your subscription is cancelled/);
    assert.equal(t.ghl.tags().length, tagsBefore);
    assert.equal(t.queued.length, queuedBefore);
  });

  it("My Account for a cancelled author offers reactivation", async () => {
    const page = (await accountView(t.app, { e: EMAIL, t: token() })).html;
    assert.match(page, /Your website is switched off/);
    assert.match(page, /Reactivate my website/);
    assert.doesNotMatch(page, /Cancel my subscription/);
  });

  it("reactivate: sends cancelled authors to checkout, tells everyone else there is nothing to do", async () => {
    const cancelled = (await reactivateView(t.app, { e: EMAIL })).html;
    assert.match(cancelled, /Welcome back!/);
    assert.match(cancelled, /https:\/\/authorsarc\.com\/authorarc-foundation-base\?email=tester\.one%40example\.com/);

    await seed(t);
    assert.match((await reactivateView(t.app, { e: EMAIL })).html, /No action needed/);
    assert.match((await reactivateView(t.app, { e: "nobody@example.com" })).html, /No action needed/);
    assert.match((await reactivateView(t.app, {})).html, /No action needed/);
  });
});

describe("Invoice paid", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  it("reactivation payment: cancelled author becomes active, is tagged and the site is switched on", async () => {
    await seed(t, { billingStatus: "cancelled", cancelledAt: "2026-12-01" });
    assert.deepEqual(await handleInvoicePaid(t.app, { email: EMAIL }), { activated: true });
    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.billingStatus, "active");
    assert.equal(author?.cancelledAt, null);
    assert.deepEqual(t.ghl.tags(), ["reactivated", "active-customer"]);
    assert.deepEqual(t.queued.at(-1), { name: JOBS.siteActive, data: { email: EMAIL, active: true } });
  });

  it("an invoice during the trial changes nothing", async () => {
    await seed(t, { trialEndAt: "2026-12-10" });
    const tagsBefore = t.ghl.tags().length;
    assert.deepEqual(await handleInvoicePaid(t.app, { email: EMAIL }), { activated: false });
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "trial");
    assert.equal(t.ghl.tags().length, tagsBefore);
  });

  it("first payment on or after the trial end date activates the author", async () => {
    await seed(t, { trialEndAt: "2026-12-02" });
    assert.deepEqual(await handleInvoicePaid(t.app, { email: EMAIL }), { activated: true });
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "active");
  });

  it("ignores unknown authors, missing emails and already active authors", async () => {
    assert.deepEqual(await handleInvoicePaid(t.app, { email: "nobody@example.com" }), { activated: false });
    assert.deepEqual(await handleInvoicePaid(t.app, {}), { activated: false });
    assert.deepEqual(await handleInvoicePaid(t.app, { email: EMAIL }), { activated: false });
  });
});

describe("Daily jobs", { skip }, () => {
  let t: TestApp;
  before(async () => void (t = await createTestApp()));
  after(async () => t.cleanup());

  const author = (email: string, over: Record<string, unknown>) =>
    replaceAuthor(t.app.db, email, { name: "X", contactId: `c-${email}`, locationId: `l-${email}`, status: "content_ready", ...over });

  it("trial expiry: tags and queues a site switch-off only for ended trials of allowed emails", async () => {
    await author("tester.ended@example.com", { billingStatus: "trial", trialEndAt: "2026-12-01" });
    await author("tester.future@example.com", { billingStatus: "trial", trialEndAt: "2026-12-02" });
    await author("tester.done@example.com", { billingStatus: "trial", trialEndAt: "2026-11-01", cancelledAt: "2026-11-30" });
    await author("real.author@example.com", { billingStatus: "trial", trialEndAt: "2026-11-01" });
    await author("tester.paid@example.com", { billingStatus: "active", trialEndAt: "2026-11-01" });

    const { expired } = await expireTrials(t.app);
    assert.deepEqual(expired, ["tester.ended@example.com"]);
    assert.deepEqual(t.ghl.tags(), ["trial-expired"]);
    assert.equal((await getAuthor(t.app.db, "tester.ended@example.com"))?.cancelledAt, "2026-12-02");
    assert.equal((await getAuthor(t.app.db, "real.author@example.com"))?.cancelledAt, null, "not on the allowed list");
    assert.deepEqual(t.queued.at(-1), { name: JOBS.siteActive, data: { email: "tester.ended@example.com", active: false } });

    assert.deepEqual((await expireTrials(t.app)).expired, [], "running again does nothing");
  });

  it("trial expiry for everyone once the email prefix restriction is removed", async () => {
    const all = await createTestApp({ config: { EXPIRE_EMAIL_PREFIX: "" } });
    try {
      await replaceAuthor(all.app.db, "real.author@example.com", { contactId: "c1", billingStatus: "trial", trialEndAt: "2026-11-01" });
      assert.deepEqual((await expireTrials(all.app)).expired, ["real.author@example.com"]);
    } finally {
      await all.cleanup();
    }
  });

  it("90-day cleanup: tags only unpaid authors whose trial ended more than 90 days ago", async () => {
    const c = await createTestApp();
    try {
      const put = (email: string, over: Record<string, unknown>) =>
        replaceAuthor(c.app.db, email, { contactId: `c-${email}`, ...over });
      await put("tester.old@example.com", { billingStatus: "cancelled", trialEndAt: "2026-08-01" });
      await put("tester.recent@example.com", { billingStatus: "cancelled", trialEndAt: "2026-10-01" });
      await put("tester.active@example.com", { billingStatus: "active", trialEndAt: "2026-01-01" });
      await put("tester.pending@example.com", { billingStatus: "pending", trialEndAt: "2026-01-01" });
      await put("real.old@example.com", { billingStatus: "cancelled", trialEndAt: "2026-01-01" });
      assert.deepEqual((await cleanupUnpaid(c.app)).tagged, ["tester.old@example.com"]);
      assert.deepEqual(c.ghl.tags(), ["deletion-due"]);
    } finally {
      await c.cleanup();
    }
  });
});
