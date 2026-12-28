import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { JOBS } from "../../context.ts";
import { authorEmails } from "../../db/schema.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { replaceAuthor, updateAuthor } from "../authors/authors.repository.ts";
import { cleanEmailHtml, toEmailHtml, toEmailSubject } from "./email-html.ts";
import { EMAIL_KEYS, GATE_NAME, runEmailSync, STARTERS, bodyName, subjectName } from "./emails.service.ts";
import { applyTierChange } from "../plans/tiers.service.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const FIELDS = { author_name: "Jane Doe", book_title: "Night & Day", buy_link: "https://www.amazon.com/dp/B0TEST?tag=x&y=1", website: "https://jane.example" };

describe("email HTML: cleaner and renderer", () => {
  it("removes scripts, iframes, handlers, unsafe links and hand-typed merge tags", () => {
    const html = toEmailHtml(
      `<p onclick="x()">Hi<script>alert(1)</script><img src=x onerror=alert(1)><iframe src="//evil">no</iframe>` +
        `<a href="javascript:alert(1)">bad</a> <a href="data:text/html,x">bad2</a> {{custom_values.secret}} {{contact.phone}}</p><style>p{}</style>`,
      FIELDS,
    );
    for (const banned of ["<script", "alert(1)", "<img", "<iframe", "onclick", "onerror", "javascript:", "data:text", "custom_values", "contact.phone", "<style", "no<"]) {
      assert.equal(html.includes(banned), false, banned);
    }
    assert.match(html, /Hi/);
    assert.match(html, /bad/); // link text kept, link dropped
  });

  it("fills fields: fan fields as GHL merge tags, author fields as escaped text", () => {
    const html = toEmailHtml("<p>Hi {first_name} {last_name}, {book_title} by {author_name}. {unknown}</p>", { ...FIELDS, author_name: "Jane <b>Doe</b>" });
    assert.match(html, /Hi \{\{contact\.first_name\}\} \{\{contact\.last_name\}\}/);
    assert.match(html, /Night &amp; Day by Jane &lt;b&gt;Doe&lt;\/b&gt;/);
    assert.match(html, /\{unknown\}/);
    assert.equal(toEmailSubject("How {book_title} began, {first_name} <b>!</b> {{x}}", FIELDS), "How Night & Day began, {{contact.first_name}} !");
  });

  it("makes alignment, buttons, lists and fonts email-safe", () => {
    const html = toEmailHtml(
      `<div style="text-align:center">Centred</div><p><a data-button href="{buy_link}">Get it</a></p>` +
        `<ul><li>One</li></ul><p><font face="Georgia" size="5">Big</font> <span style="color:rgb(255,0,0);position:fixed">Red</span></p>`,
      FIELDS,
    );
    assert.match(html, /<table role="presentation" width="100%"[^>]*><tr><td align="center" style="text-align:center;"><p style="margin:0 0 16px;">Centred<\/p>/);
    assert.match(html, /<td bgcolor="#e8735a"[^>]*><a href="https:\/\/www\.amazon\.com\/dp\/B0TEST\?tag=x&amp;y=1"[^>]*>Get it<\/a>/);
    assert.equal(/<p[^>]*>\s*<table/.test(html), false, "no table inside a paragraph");
    assert.match(html, /<ul style="margin:0 0 16px;padding-left:22px;"><li style="margin:0 0 6px;">One<\/li><\/ul>/);
    assert.match(html, /font-family:Georgia,'Times New Roman',serif;font-size:24px/);
    assert.match(html, /color:#ff0000/);
    assert.equal(html.includes("position"), false);
  });

  it("a button typed in the middle of a paragraph gets its own line", () => {
    const html = toEmailHtml(`<p>Hello <b>you</b><a data-button="" href="{buy_link}">Read</a> after</p>`, FIELDS);
    assert.equal(/<p[^>]*>(?:(?!<\/p>)[\s\S])*<table/.test(html), false, "no table inside a paragraph");
    assert.match(html, /Hello <strong>you<\/strong><\/p><table/);
    assert.match(html, /<\/table><p style="margin:0 0 16px;"> after<\/p>/);
  });

  it("a button with no usable link keeps only its text", () => {
    const html = toEmailHtml(`<p><a data-button href="{buy_link}">Buy</a></p>`, { ...FIELDS, buy_link: "" });
    assert.equal(html.includes("<a "), false);
    assert.match(html, /Buy/);
  });

  it("every starter email renders with no unfilled field left", () => {
    for (const key of EMAIL_KEYS) {
      const out = toEmailSubject(STARTERS[key].subject, FIELDS) + toEmailHtml(STARTERS[key].body, FIELDS);
      assert.equal(/\{(book_title|buy_link|website|author_name|first_name)\}/.test(out), false, key);
    }
    assert.equal(cleanEmailHtml("<p>a</p><p> </p>"), "<p>a</p>");
  });
});

describe("fan-club email series: API and GHL values", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const json = { "content-type": "application/json" };
  const EMAIL = "mail@example.com";
  let headers: Record<string, string> = {};
  let baseNames: string[] = [];
  const ghl = (name: string) => t.ghl.customValueData[name];

  const call = (method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
    server.inject({ method, url, headers: payload === undefined ? headers : { ...headers, ...json }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const setTier = (planTier: string | null) => updateAuthor(t.app.db, EMAIL, { planTier, seriesEnabled: true, cancelledAt: null, billingStatus: "active" });

  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
    await replaceAuthor(t.app.db, EMAIL, { name: "Jane Doe", locationId: "locMail1234", contactId: "c-mail", status: "content_ready", billingStatus: "active", template: "modern", title: "Stored Title" });
    const setup = await issueSetupToken(t.app.db, EMAIL, { role: "author", now: t.app.now() });
    const res = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: EMAIL, token: setup, password: "correct horse 42" } });
    headers = { authorization: `Bearer ${(res.json() as { token: string }).token}` };
    baseNames = [...t.ghl.customValueNames];
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });
  beforeEach(async () => {
    t.ghl.customValueNames = [...baseNames];
    t.ghl.customValueData = { "Book Title": "Night & Day", "Author Name": "Jane Doe", "Amazon Affiliate Url": "https://www.amazon.com/dp/B0TEST?tag=x" };
    t.ghl.calls.length = 0;
    t.queued.length = 0;
    await t.app.db.delete(authorEmails);
    await setTier("momentum");
  });

  it("a Foundation author is refused on every email route by the server", async () => {
    await setTier("foundation");
    const routes: Array<["GET" | "PUT" | "POST", string, unknown?]> = [
      ["GET", "/api/me/emails"],
      ["PUT", "/api/me/emails/settings", { seriesEnabled: true }],
      ["PUT", "/api/me/emails/01", { subject: "x", body: "<p>y</p>" }],
      ["POST", "/api/me/emails/01/reset", {}],
      ["POST", "/api/me/emails/01/test", {}],
    ];
    for (const [method, url, payload] of routes) {
      const res = await call(method, url, payload);
      assert.equal(res.statusCode, 402, `${method} ${url}`);
      assert.equal((res.json() as any).feature, "emails");
    }
    assert.equal(t.ghl.calls.filter((c) => c.op === "updateCustomValue" || c.op === "createCustomValue").length, 0);
  });

  it("first visit: creates the 22 email values filled in, and turns the gate on", async () => {
    const res = await call("GET", "/api/me/emails");
    assert.equal(res.statusCode, 200);
    const body = res.json() as any;
    assert.equal(body.emails.length, 11);
    assert.equal(body.running, true);
    assert.equal(body.emails[1].day, 2);
    assert.match(body.emails[0].preview, /Welcome to the fan club, Sarah!/);
    assert.equal(ghl(GATE_NAME), "yes");
    for (const key of EMAIL_KEYS) {
      assert.ok(ghl(subjectName(key)), subjectName(key));
      assert.equal(/\{(book_title|buy_link|website|first_name)\}/.test(ghl(subjectName(key))! + ghl(bodyName(key))), false, key);
    }
    assert.equal(ghl(subjectName("02")), "How Night & Day began");
    assert.match(ghl(bodyName("08"))!, /href="https:\/\/www\.amazon\.com\/dp\/B0TEST\?tag=x"/);
    // Second visit writes nothing new.
    t.ghl.calls.length = 0;
    await call("GET", "/api/me/emails");
    assert.equal(t.ghl.calls.filter((c) => c.op === "updateCustomValue" || c.op === "createCustomValue").length, 0);
  });

  it("snapshot starter text with unfilled {fields} is replaced; other text already in GHL is left alone", async () => {
    t.ghl.customValueNames.push(subjectName("02"), bodyName("02"), subjectName("03"), bodyName("03"));
    t.ghl.customValueData[subjectName("02")] = "How {book_title} began";
    t.ghl.customValueData[bodyName("02")] = "<p>Hi {{contact.first_name}}, {book_title}</p>";
    t.ghl.customValueData[subjectName("03")] = "My own subject";
    t.ghl.customValueData[bodyName("03")] = "<p>My own body</p>";
    await call("GET", "/api/me/emails");
    assert.equal(ghl(subjectName("02")), "How Night & Day began");
    assert.equal(ghl(subjectName("03")), "My own subject");
    assert.equal(ghl(bodyName("03")), "<p>My own body</p>");
  });

  it("saving an email writes the cleaned, filled-in copy to GHL and keeps the author's text", async () => {
    const res = await call("PUT", "/api/me/emails/04", { subject: "News about {book_title}", body: "<p>Hi {first_name}<script>x</script></p><p><a data-button href=\"{website}\">Visit</a></p>" });
    assert.equal(res.statusCode, 200);
    const saved = (res.json() as any).email;
    assert.equal(saved.customized, true);
    assert.equal(saved.subject, "News about {book_title}");
    assert.equal(ghl(subjectName("04")), "News about Night & Day");
    assert.match(ghl(bodyName("04"))!, /Hi \{\{contact\.first_name\}\}/);
    assert.equal(ghl(bodyName("04"))!.includes("script"), false);
    const list = (await call("GET", "/api/me/emails")).json() as any;
    assert.equal(list.emails[3].customized, true);
    assert.equal(list.emails[3].subject, "News about {book_title}");

    assert.equal((await call("PUT", "/api/me/emails/04", { subject: " ", body: "<p>x</p>" })).statusCode, 400);
    assert.equal((await call("PUT", "/api/me/emails/04", { subject: "x", body: "<p> </p>" })).statusCode, 400);
    assert.equal((await call("PUT", "/api/me/emails/12", { subject: "x", body: "<p>x</p>" })).statusCode, 404);
    assert.equal((await call("PUT", "/api/me/emails/04", { subject: "x".repeat(201), body: "<p>x</p>" })).statusCode, 400);
  });

  it("reset puts the starter text back", async () => {
    await call("PUT", "/api/me/emails/05", { subject: "Custom", body: "<p>Custom</p>" });
    const res = await call("POST", "/api/me/emails/05/reset", {});
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as any).email.customized, false);
    assert.equal(ghl(subjectName("05")), "A few pages, just for you");
  });

  it("a test email goes to the author through their own sub-account, never tagged as a fan", async () => {
    const res = await call("POST", "/api/me/emails/01/test", { subject: "Hello {first_name}", body: "<p>Test body for {book_title}</p>" });
    assert.equal(res.statusCode, 200);
    const lead = t.ghl.calls.find((c) => c.op === "addSiteLead");
    assert.equal(lead?.args[0], "locMail1234");
    assert.deepEqual((lead?.args[1] as any).tags, ["aa-test-email"]);
    const sent = t.ghl.calls.find((c) => c.op === "sendMessage")?.args[1] as any;
    assert.equal(sent.subject, "[Test] Hello Jane");
    assert.match(sent.html, /Test body for Night &amp; Day/);
    assert.equal(/\{\{contact\./.test(sent.html), false);
  });

  it("the series switch sets the gate; a downgrade turns it off, an upgrade on again; a cancel turns it off", async () => {
    await call("GET", "/api/me/emails");
    assert.equal((await call("PUT", "/api/me/emails/settings", { seriesEnabled: false })).statusCode, 200);
    assert.equal(ghl(GATE_NAME), "no");
    assert.equal((await call("PUT", "/api/me/emails/settings", { seriesEnabled: "yes" })).statusCode, 400);
    await call("PUT", "/api/me/emails/settings", { seriesEnabled: true });
    assert.equal(ghl(GATE_NAME), "yes");

    await updateAuthor(t.app.db, EMAIL, { planTier: "foundation" });
    await applyTierChange(t.app, EMAIL, "foundation");
    assert.equal(ghl(GATE_NAME), "no");
    await updateAuthor(t.app.db, EMAIL, { planTier: "momentum" });
    await applyTierChange(t.app, EMAIL, "momentum");
    assert.equal(ghl(GATE_NAME), "yes");

    await updateAuthor(t.app.db, EMAIL, { cancelledAt: "2026-12-01", billingStatus: "cancelled" });
    await runEmailSync(t.app, EMAIL, false);
    assert.equal(ghl(GATE_NAME), "no");
  });

  it("a new book title in the site editor refills the saved emails", async () => {
    await call("PUT", "/api/me/emails/02", { subject: "All about {book_title}", body: "<p>{book_title}</p>" });
    const res = await call("PUT", "/api/me/site", { values: { "Book Title": "Second Dawn" } });
    assert.equal(res.statusCode, 200);
    const job = t.queued.find((q) => q.name === JOBS.emailSync);
    assert.deepEqual(job?.data, { email: EMAIL, rerender: true });
    await runEmailSync(t.app, EMAIL, true);
    assert.equal(ghl(subjectName("02")), "All about Second Dawn");
    assert.match(ghl(subjectName("08"))!, /Second Dawn/, "starter emails are refilled too");
  });
});
