import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { downloadCodes, downloads, leadMagnets } from "../../db/schema.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { replaceAuthor, updateAuthor } from "../authors/authors.repository.ts";
import { boxHtml, BOX_NAME, REMINDER_NAME, sniffBookFile } from "./lead-magnet.service.ts";
import { applyTierChange } from "../plans/tiers.service.ts";
import { diskStore, FileTooLarge } from "../../shared/file-store.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";
const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(2000, 65)]);
const EPUB = (() => {
  const head = Buffer.alloc(30);
  head.writeUInt32LE(0x04034b50, 0);
  return Buffer.concat([head, Buffer.from("mimetypeapplication/epub+zip"), Buffer.alloc(100, 1)]);
})();

describe("lead magnet: file checks and email box", () => {
  it("recognises PDF and EPUB by their content, nothing else", () => {
    assert.equal(sniffBookFile(PDF), "pdf");
    assert.equal(sniffBookFile(EPUB), "epub");
    assert.equal(sniffBookFile(Buffer.from("<html><script>")), undefined);
    assert.equal(sniffBookFile(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0])), undefined, "a plain zip is not an EPUB");
  });

  it("the box carries the fan's own link and code, and escapes the author's text", () => {
    const html = boxHtml({ title: 'Free <b>"book"</b>', subtitle: "A & B", coverUrl: "javascript:alert(1)" }, { url: "https://api.example.com/d/for/loc/{{contact.id}}", code: "ABCD-2345" });
    assert.match(html, /href="https:\/\/api\.example\.com\/d\/for\/loc\/\{\{contact\.id\}\}"/);
    assert.match(html, /Your code: .*ABCD-2345/);
    assert.match(html, /Free &lt;b&gt;&quot;book&quot;&lt;\/b&gt;/);
    assert.match(html, /A &amp; B/);
    assert.equal(html.includes("javascript:"), false, "only https covers");
  });

  it("the file store stops a file over the limit and keeps nothing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aa-store-"));
    try {
      const store = diskStore(dir);
      await assert.rejects(store.save(Readable.from([Buffer.alloc(30)]), "pdf", 10), FileTooLarge);
      const ok = await store.save(Readable.from([PDF]), "pdf", 10_000);
      assert.equal(ok.size, PDF.length);
      assert.equal((await store.head(ok.key, 5)).toString(), "%PDF-");
      assert.throws(() => store.open("../../etc/passwd"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lead magnet: setup, signup delivery and one-time download", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  let storage = "";
  const json = { "content-type": "application/json" };
  const EMAIL = "lm@example.com";
  const LOC = "locLead1234";
  let headers: Record<string, string> = {};

  const call = (method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
    server.inject({ method, url, headers: payload === undefined ? headers : { ...headers, ...json }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const upload = (name: string, data: Buffer) => {
    const boundary = "----aatest";
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return server.inject({ method: "POST", url: "/api/me/lead-magnet/file", headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload: body });
  };
  let visitor = 0; // the form allows 10 tries an hour per visitor
  const signup = (email: string, firstName = "Fay") =>
    server.inject({ method: "POST", url: `/api/public/forms/${LOC}`, headers: { ...json, "x-forwarded-for": `198.51.100.${++visitor}` }, payload: { form: "fan", firstName, email } });
  const lead = (email: string) => `lead-${email.split("@")[0]}`;
  /** A fan without a code opens the link and presses "Email me my code". */
  const claim = async (email: string, firstName = "Fay") => {
    t.ghl.locationContacts[lead(email)] = { email, firstName, tags: ["fan-club"] };
    return server.inject({ method: "POST", url: `/d/for/${LOC}/${lead(email)}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "" });
  };
  /** The link and code saved on the fan's contact. */
  const issuedFor = (email: string) => {
    const call = [...t.ghl.calls].reverse().find((c) => (c.op === "updateLocationContact" && c.args[1] === lead(email)) || (c.op === "addSiteLead" && (c.args[1] as any).email === email));
    const fields = ((call?.args[call.op === "addSiteLead" ? 1 : 2] as any)?.customFields ?? []) as Array<{ id: string; field_value: string }>;
    const get = (key: string) => fields.find((f) => f.id === `cf-${key}`)?.field_value ?? "";
    const url = get("aa_download_url");
    return { url, code: get("aa_download_code"), token: url.split("/d/")[1] ?? "", title: get("aa_lead_magnet"), status: get("aa_download_status") };
  };
  const switchOn = async () => {
    assert.equal((await upload("chapter-one.pdf", PDF)).statusCode, 200);
    const res = await call("PUT", "/api/me/lead-magnet", { title: "Chapter One", subtitle: "The opening", message: "Join and read it free", active: true });
    assert.equal(res.statusCode, 200, res.body);
  };

  before(async () => {
    storage = mkdtempSync(path.join(tmpdir(), "aa-lm-"));
    t = await createTestApp({ config: { STORAGE_DIR: storage, PUBLIC_BASE_URL: "https://api.example.com" } });
    server = await buildApp(t.app);
    await replaceAuthor(t.app.db, EMAIL, { name: "Lena Moore", locationId: LOC, contactId: "c-lm", status: "content_ready", billingStatus: "active", template: "modern", title: "Stored Title" });
    const setup = await issueSetupToken(t.app.db, EMAIL, { role: "author", now: t.app.now() });
    const res = await server.inject({ method: "POST", url: "/api/auth/set-password", headers: json, payload: { email: EMAIL, token: setup, password: "correct horse 42" } });
    headers = { authorization: `Bearer ${(res.json() as { token: string }).token}` };
  });
  after(async () => {
    await server.close();
    await t.cleanup();
    rmSync(storage, { recursive: true, force: true });
  });
  beforeEach(async () => {
    t.ghl.calls.length = 0;
    t.ghl.customValueData = {};
    t.ghl.contactTags = {};
    t.ghl.locationContacts = {};
    await t.app.db.delete(downloads);
    await t.app.db.delete(downloadCodes);
    await t.app.db.delete(leadMagnets);
    await updateAuthor(t.app.db, EMAIL, { planTier: "momentum", seriesEnabled: true, cancelledAt: null, billingStatus: "active" });
    t.setNow(new Date("2026-12-02T15:00:00Z"));
  });

  it("Foundation is refused on every lead magnet route; signups get no code", async () => {
    await updateAuthor(t.app.db, EMAIL, { planTier: "foundation" });
    for (const [method, url, payload] of [["GET", "/api/me/lead-magnet"], ["PUT", "/api/me/lead-magnet", { title: "x" }], ["GET", "/api/me/lead-magnet/stats"], ["POST", "/api/me/fans/abc123/free-book", {}]] as const) {
      assert.equal((await call(method, url, payload)).statusCode, 402, url);
    }
    assert.equal((await upload("a.pdf", PDF)).statusCode, 402);
    assert.equal((await signup("f1@example.com")).statusCode, 200);
    assert.equal(issuedFor("f1@example.com").code, "");
  });

  it("upload checks the real file type; switching on needs a file and a title", async () => {
    const fake = await upload("virus.pdf", Buffer.from("MZ not a pdf at all"));
    assert.equal(fake.statusCode, 400);
    assert.equal((await upload("book.epub", PDF)).statusCode, 400, "a PDF named .epub is refused");
    assert.equal((await call("PUT", "/api/me/lead-magnet", { title: "Chapter One", active: true })).statusCode, 400, "no file yet");
    const ok = await upload("Chapter One.epub", EPUB);
    assert.equal(ok.statusCode, 200);
    assert.deepEqual((ok.json() as any).leadMagnet.file, { name: "Chapter One.epub", size: EPUB.length, type: "epub" });
    assert.equal((await call("PUT", "/api/me/lead-magnet", { title: "", active: true })).statusCode, 400, "needs a title");
    assert.equal((await call("PUT", "/api/me/lead-magnet", { title: "x".repeat(81) })).statusCode, 400);
  });

  it("on: the website card shows (never the file), the email boxes fill; off: both empty again", async () => {
    await switchOn();
    assert.match(t.ghl.customValueData[BOX_NAME]!, /Chapter One/);
    assert.ok(t.ghl.customValueData[BOX_NAME]!.includes(`https://api.example.com/d/for/${LOC}/{{contact.id}}`));
    assert.ok(t.ghl.customValueData[BOX_NAME]!.includes("{{contact.aa_download_code}}"));
    assert.ok(t.ghl.customValueData[REMINDER_NAME]!.includes("{{contact.aa_download_code}}"));
    assert.ok(t.ghl.customValueData[REMINDER_NAME]!.includes(`/d/for/${LOC}/{{contact.id}}`));
    assert.match(t.ghl.customValueData[REMINDER_NAME]!, /In case you missed it/);
    const card = (await server.inject({ method: "GET", url: `/api/public/lead-magnet/${LOC}` })).json() as any;
    assert.deepEqual(card, { active: true, title: "Chapter One", subtitle: "The opening", message: "Join and read it free", coverUrl: "" });
    assert.equal(JSON.stringify(card).includes("pdf"), false);

    await call("PUT", "/api/me/lead-magnet", { title: "Chapter One", active: false });
    assert.equal(t.ghl.customValueData[BOX_NAME], "");
    assert.equal(t.ghl.customValueData[REMINDER_NAME], "");
    assert.deepEqual((await server.inject({ method: "GET", url: `/api/public/lead-magnet/${LOC}` })).json(), { active: false });
  });

  it("signup: the link and code are saved with the contact, so the one welcome email carries both", async () => {
    await switchOn();
    t.ghl.calls.length = 0;
    assert.equal((await signup("fan1@example.com")).statusCode, 200);
    const sends = () => t.ghl.calls.filter((c) => c.op === "sendMessage");
    assert.deepEqual((t.ghl.calls.find((c) => c.op === "addSiteLead")!.args[1] as any).tags, ["fan-club", "website-form"]);
    const issued = issuedFor("fan1@example.com");
    assert.match(issued.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(issued.title, "Chapter One");
    assert.equal(issued.status, "sent");
    assert.equal(sends().length, 0, "the workflow sends Email 01, no second email");
    const [row] = await t.app.db.select().from(downloadCodes);
    assert.equal(row!.contactId, "lead-fan1");
    assert.notEqual(row!.codeHash, issued.code, "the code is stored hashed");

    const open = await server.inject({ method: "GET", url: `/d/for/${LOC}/lead-fan1` });
    assert.deepEqual([open.statusCode, open.headers.location], [303, `/d/${issued.token}`], "the email's link goes straight to the code page");
    assert.match((await server.inject({ method: "GET", url: `/d/${issued.token}` })).body, /Enter the code/);

    await signup("fan1@example.com");
    const codes = await t.app.db.select().from(downloadCodes);
    assert.deepEqual(codes.map((c) => c.status), ["new"], "the form sent twice keeps the code from the email");
  });

  it("a fan without a code (tag added by hand) gets one by email from the link, once", async () => {
    await switchOn();
    t.ghl.calls.length = 0;
    const sends = () => t.ghl.calls.filter((c) => c.op === "sendMessage");
    const ask = await server.inject({ method: "GET", url: `/d/for/${LOC}/lead-hand1` });
    assert.match(ask.body, /Email me my code/);
    assert.equal((await t.app.db.select().from(downloadCodes)).length, 0, "opening the link sends nothing");
    const [a, b] = await Promise.all([claim("hand1@example.com"), claim("hand1@example.com")]);
    assert.deepEqual([a!.statusCode, b!.statusCode], [303, 303]);
    assert.equal(sends().length, 1, "a double click sends one email");
    const issued = issuedFor("hand1@example.com");
    assert.equal(a!.headers.location, `/d/${issued.token}`);
    assert.ok((sends()[0]!.args[1] as any).html.includes(issued.code));
    assert.equal((await claim("hand1@example.com")).statusCode, 303);
    assert.equal(sends().length, 1);
  });

  it("a free book problem never loses the reader", async () => {
    await switchOn();
    t.ghl.failOn.add("locationContactFields");
    try {
      assert.equal((await signup("safe@example.com")).statusCode, 200);
      assert.ok(t.ghl.calls.some((c) => c.op === "addSiteLead" && (c.args[1] as any).email === "safe@example.com"));
    } finally {
      t.ghl.failOn.delete("locationContactFields");
    }
  });

  it("the email link refuses unknown contacts and sites, and closes when the book is off", async () => {
    await switchOn();
    const post = (url: string) => server.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.20" }, payload: "" });
    assert.equal((await post(`/d/for/${LOC}/nobody123`)).statusCode, 404);
    assert.equal((await post("/d/for/locNobody999/lead-fan1")).statusCode, 404);
    await call("PUT", "/api/me/lead-magnet", { title: "Chapter One", active: false });
    assert.equal((await server.inject({ method: "GET", url: `/d/for/${LOC}/lead-fan1` })).statusCode, 410);
  });

  it("a returning fan, or a paused series, gets the book by a direct email", async () => {
    await switchOn();
    t.ghl.contactTags["old@example.com"] = ["fan-club"];
    await signup("old@example.com", "Olive");
    let sent = t.ghl.calls.find((c) => c.op === "sendMessage")?.args[1] as any;
    assert.equal(sent?.subject, "Your free book: Chapter One");
    assert.ok(sent.html.includes(issuedFor("old@example.com").code));
    assert.match(sent.html, /Hi Olive/);

    t.ghl.calls.length = 0;
    await updateAuthor(t.app.db, EMAIL, { seriesEnabled: false });
    await signup("new@example.com");
    sent = t.ghl.calls.find((c) => c.op === "sendMessage")?.args[1] as any;
    assert.ok(sent?.html.includes(issuedFor("new@example.com").code));
  });

  it("download: opening the link uses nothing; a correct code downloads once; then 'used'", async () => {
    await switchOn();
    await signup("dl@example.com");
    const { token, code } = issuedFor("dl@example.com");
    const page = await server.inject({ method: "GET", url: `/d/${token}` });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Enter the code/);
    assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");
    assert.equal((await t.app.db.select().from(downloadCodes))[0]!.status, "new", "GET never uses the code");
    assert.equal((await server.inject({ method: "GET", url: `/d/${token}/file` })).statusCode, 403, "no file without the code");

    const ok = await server.inject({ method: "POST", url: `/d/${token}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: `code=${code.toLowerCase().replace("-", " ")}` });
    assert.equal(ok.statusCode, 200);
    assert.match(ok.body, /Your book is downloading/);
    assert.equal(/Download again/.test(ok.body), false);
    const cookie = String(ok.headers["set-cookie"]).split(";")[0]!;
    const file = await server.inject({ method: "GET", url: `/d/${token}/file`, headers: { cookie } });
    assert.equal(file.statusCode, 200);
    assert.equal(file.rawPayload.equals(PDF), true);
    assert.match(String(file.headers["content-disposition"]), /attachment; filename="Chapter One\.pdf"/);
    assert.equal((await server.inject({ method: "GET", url: `/d/${token}/file`, headers: { cookie } })).statusCode, 403, "one code, one download");
    const reload = await server.inject({ method: "GET", url: `/d/${token}`, headers: { cookie } });
    assert.match(reload.body, /already been used/);
    assert.equal(/http-equiv="refresh"/.test(reload.body), false, "reloading starts nothing");
    const resent = await server.inject({ method: "POST", url: `/d/${token}`, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: `code=${code}` });
    assert.match(resent.body, /already been used/, "reloading the page after the code sends the form again");

    const again = await server.inject({ method: "POST", url: `/d/${token}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: `code=${code}` });
    assert.match(again.body, /already been used/);
    assert.equal((await server.inject({ method: "GET", url: `/d/${token}/file` })).statusCode, 403, "another browser can't use it");

    await new Promise((resolve) => setTimeout(resolve, 50));
    const crm = t.ghl.calls.filter((c) => c.op === "updateLocationContact").at(-1)?.args[2] as any;
    const field = (key: string) => crm.customFields.find((f: any) => f.id === `cf-${key}`)?.field_value;
    assert.equal(field("aa_download_status"), "downloaded");
    assert.equal(field("aa_download_count"), "1");
    assert.equal(field("aa_last_downloaded"), "2026-12-02");
    const stats = (await call("GET", "/api/me/lead-magnet/stats")).json() as any;
    assert.deepEqual([stats.issued, stats.used, stats.downloads, stats.fansDownloaded], [1, 1, 1, 1]);
  });

  it("a download that breaks off can be tried again within 10 minutes; two at once get one file", async () => {
    const big = Buffer.concat([PDF, Buffer.alloc(30 * 1024 * 1024, 66)]);
    assert.equal((await upload("big.pdf", big)).statusCode, 200);
    assert.equal((await call("PUT", "/api/me/lead-magnet", { title: "Big", active: true })).statusCode, 200);
    await signup("cut@example.com");
    const { token, code } = issuedFor("cut@example.com");
    const ok = await server.inject({ method: "POST", url: `/d/${token}`, headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.31" }, payload: `code=${code}` });
    const headers = { cookie: String(ok.headers["set-cookie"]).split(";")[0]! };
    const fileUrl = `/d/${token}/file`;
    const windowOf = async () => (await t.app.db.select().from(downloadCodes))[0]!.windowUntil;
    const base = await server.listen({ port: 0, host: "127.0.0.1" });
    const cut = () => new Promise<void>((resolve, reject) => {
      get(`${base}${fileUrl}`, { headers }, (res) => res.once("data", () => { res.destroy(); resolve(); })).on("error", reject);
    });
    const reopened = async () => {
      for (let i = 0; i < 100 && !(await windowOf()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.ok(await windowOf(), "a broken download opens again");
    };
    await cut();
    await reopened();
    const whole = await fetch(`${base}${fileUrl}`, { headers });
    assert.equal((await whole.arrayBuffer()).byteLength, big.length);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await windowOf(), null, "over a real connection too");
    await t.app.db.update(downloadCodes).set({ windowUntil: new Date("2026-12-02T15:10:00Z") });
    assert.equal((await server.inject({ method: "HEAD", url: fileUrl, headers })).statusCode, 404);
    const both = await Promise.all([server.inject({ method: "GET", url: fileUrl, headers }), server.inject({ method: "GET", url: fileUrl, headers })]);
    assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 403]);
    assert.equal(both.find((r) => r.statusCode === 200)!.rawPayload.length, big.length);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await windowOf(), null, "a finished download stays finished");
  });

  it("after a broken download, the 10 minutes still end", async () => {
    await switchOn();
    await signup("slow@example.com");
    const { token, code } = issuedFor("slow@example.com");
    const ok = await server.inject({ method: "POST", url: `/d/${token}`, headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.32" }, payload: `code=${code}` });
    t.setNow(new Date("2026-12-02T15:11:00Z"));
    assert.equal((await server.inject({ method: "GET", url: `/d/${token}/file`, headers: { cookie: String(ok.headers["set-cookie"]).split(";")[0]! } })).statusCode, 403);
  });

  it("five wrong codes lock the link for an hour", async () => {
    await switchOn();
    await signup("wrong@example.com");
    const { token, code } = issuedFor("wrong@example.com");
    const post = (c: string) => server.inject({ method: "POST", url: `/d/${token}`, headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.9" }, payload: `code=${c}` });
    for (let i = 0; i < 4; i++) assert.match((await post("AAAA-AAAA")).body, /isn&#39;t right/);
    assert.match((await post("AAAA-AAAA")).body, /Too many wrong codes/);
    assert.match((await post(code)).body, /Too many wrong codes/, "even the right code waits");
    t.setNow(new Date("2026-12-02T16:01:00Z"));
    assert.match((await post(code)).body, /Your book is downloading/);
  });

  it("new code by email: not twice a day; the old code stops working", async () => {
    await switchOn();
    await signup("again@example.com", "Ann");
    const first = issuedFor("again@example.com");
    t.ghl.locationContacts["lead-again"] = { email: "again@example.com", firstName: "Ann", tags: ["fan-club"] };
    await server.inject({ method: "POST", url: `/d/${first.token}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: `code=${first.code}` });
    let res = await server.inject({ method: "POST", url: `/d/${first.token}/resend` });
    assert.match(res.body, /already sent you a code today/);
    t.setNow(new Date("2026-12-03T16:00:00Z"));
    t.ghl.calls.length = 0;
    res = await server.inject({ method: "POST", url: `/d/${first.token}/resend` });
    assert.match(res.body, /emailed you a new code/);
    const sent = t.ghl.calls.find((c) => c.op === "sendMessage")?.args[1] as any;
    const newCode = /([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})/.exec(sent.html)?.[1];
    assert.ok(newCode && newCode !== first.code);
    assert.ok(t.ghl.calls.some((c) => c.op === "updateLocationContact"), "the CRM gets the new link and code");
  });

  it("a downgrade empties the boxes and closes the download page; the file is kept", async () => {
    await switchOn();
    await signup("late@example.com");
    const { token } = issuedFor("late@example.com");
    await updateAuthor(t.app.db, EMAIL, { planTier: "foundation" });
    await applyTierChange(t.app, EMAIL, "foundation");
    assert.equal(t.ghl.customValueData[BOX_NAME], "");
    assert.equal((await server.inject({ method: "GET", url: `/d/${token}` })).statusCode, 410);
    await updateAuthor(t.app.db, EMAIL, { planTier: "momentum" });
    await applyTierChange(t.app, EMAIL, "momentum");
    assert.match(t.ghl.customValueData[BOX_NAME]!, /Chapter One/, "back on after the upgrade");
    assert.equal((await server.inject({ method: "GET", url: `/d/${token}` })).statusCode, 200);
  });

  it("the author can send the book to an earlier fan", async () => {
    await switchOn();
    t.ghl.locationContacts["oldfan123"] = { email: "early@example.com", firstName: "Eve", tags: ["fan-club"] };
    const res = await call("POST", "/api/me/fans/oldfan123/free-book", {});
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { sentTo: "early@example.com" });
    assert.ok(t.ghl.calls.some((c) => c.op === "sendMessage"));
    assert.equal((await call("POST", "/api/me/fans/unknown99/free-book", {})).statusCode, 404);
  });

  it("an unknown or malformed link shows a clear page", async () => {
    assert.equal((await server.inject({ method: "GET", url: "/d/notarealtokenatallxxxxxx" })).statusCode, 404);
    assert.equal((await server.inject({ method: "GET", url: "/d/%3Cscript%3E" })).statusCode, 404);
  });
});
