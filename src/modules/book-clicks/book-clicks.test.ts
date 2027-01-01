import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";
import { replaceAuthor } from "../authors/authors.repository.ts";
import { syncBookClick, syncBookClickTotals } from "./book-clicks.service.ts";

const LINK = "https://www.amazon.com/dp/B0TEST?tag=authorsarc-20";

describe("buy button pop-up", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  let visitor = 0;
  const post = (payload: object, loc = "locWriter123", ip = `10.1.0.${++visitor}`) =>
    server.inject({ method: "POST", url: `/api/public/book-click/${loc}`, payload, remoteAddress: ip });
  const jobs = () => t.queued.filter((job) => job.name === "book-click").map((job) => job.data["id"] as number);
  const op = (name: string) => t.ghl.calls.filter((call) => call.op === name);
  const fields = (list: any) => Object.fromEntries(list.map((f: any) => [f.id, f.field_value]));

  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
    await replaceAuthor(t.app.db, "writer@example.com", { name: "Ann Writer", title: "Night Ferry", locationId: "locWriter123", contactId: "contactAnn" });
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });
  beforeEach(() => {
    t.ghl.calls.length = 0;
  });

  it("a reader joins the author's list with the book they clicked; later clicks only update the book", async () => {
    assert.equal((await post({ firstName: " Sam ", email: "Sam@Example.com", bookTitle: "Night Ferry", link: LINK })).statusCode, 200);
    await syncBookClick(t.app, jobs().at(-1)!);
    const today = t.app.now().toISOString().slice(0, 10);
    let [loc, lead] = op("addSiteLead")[0]!.args as [string, any];
    assert.equal(loc, "locWriter123");
    assert.equal(lead.email, "sam@example.com");
    assert.equal(lead.firstName, "Sam");
    assert.deepEqual(lead.tags, ["amazon-click", "fan-club", "website-form"]);
    assert.deepEqual(fields(lead.customFields), { "cf-book_clicked": "Night Ferry", "cf-amazon_link_clicked": LINK, "cf-book_clicks": "1", "cf-last_book_click": today });

    t.ghl.calls.length = 0;
    await post({ firstName: "Sam", email: "sam@example.com", bookTitle: "Second Book", link: "https://evil.example/x" });
    const id = jobs().at(-1)!;
    await syncBookClick(t.app, id);
    lead = op("addSiteLead")[0]!.args[1];
    assert.deepEqual(lead.tags, ["amazon-click"]);
    assert.deepEqual(fields(lead.customFields), { "cf-book_clicked": "Second Book", "cf-book_clicks": "2", "cf-last_book_click": today }, "a link that is not Amazon is not kept");
    await syncBookClick(t.app, id);
    assert.equal(op("addSiteLead").length, 1, "running the job again changes nothing");
    assert.equal(op("upsertContact").length, 0, "readers never reach the AuthorsARC CRM");
  });

  it("a GHL problem is retried and the reader still joins", async () => {
    await post({ firstName: "Lee", email: "lee@example.com", bookTitle: "Night Ferry", link: LINK });
    const id = jobs().at(-1)!;
    t.ghl.failOn.add("addSiteLead");
    await assert.rejects(syncBookClick(t.app, id));
    t.ghl.failOn.delete("addSiteLead");
    await syncBookClick(t.app, id);
    assert.ok((op("addSiteLead").at(-1)!.args[1] as any).tags.includes("fan-club"));
  });

  it("no thanks is only counted; bad input, other sites and bots save nothing", async () => {
    const before = jobs().length;
    assert.equal((await post({ link: LINK })).statusCode, 200);
    assert.equal((await post({ email: "a@example.com" })).statusCode, 400);
    assert.equal((await post({ firstName: "A", email: "nope" })).statusCode, 400);
    assert.equal((await post({ firstName: "A", email: "a@example.com" }, "locNobody999")).statusCode, 404);
    assert.equal((await post({ firstName: "A", email: "a@example.com", company: "Spam" })).statusCode, 200);
    assert.equal(jobs().length, before);
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await post({ company: "x" }, "locWriter123", "10.1.1.1")).statusCode);
    assert.deepEqual([codes[29], codes[30]], [200, 429]);
  });

  it("AuthorsARC gets totals per author, no reader details", async () => {
    assert.deepEqual(await syncBookClickTotals(t.app), { updated: 1, failed: 0 });
    const [contactId, body] = op("updateContact")[0]!.args as [string, any];
    assert.equal(contactId, "contactAnn");
    assert.deepEqual(fields(body.customFields), { "cf-amazon_clicks": "4", "cf-readers_from_buy_button": "2", "cf-most_clicked_book": "Night Ferry", "cf-last_amazon_click": t.app.now().toISOString().slice(0, 10) });
    assert.doesNotMatch(JSON.stringify(t.ghl.calls), /sam@|lee@/);
  });
});
