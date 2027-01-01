import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { replaceAuthor } from "../authors/authors.repository.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";

const skip = hasDatabase ? false : "DATABASE_URL is not set";

describe("website forms (reader list and contact)", { skip }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const post = (loc: string, payload: Record<string, unknown>, ip = "10.0.0.1") =>
    server.inject({ method: "POST", url: `/api/public/forms/${loc}`, payload, remoteAddress: ip });
  const leads = () => t.ghl.calls.filter((c) => c.op === "addSiteLead");

  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
    await replaceAuthor(t.app.db, "writer@example.com", { name: "Ann Writer", locationId: "locWriter123" });
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });
  beforeEach(() => {
    t.ghl.calls.length = 0;
  });

  it("a reader-list signup becomes a tagged contact in the author's own sub-account", async () => {
    const res = await post("locWriter123", { form: "fan", firstName: " Sam ", lastName: "Reader", email: "Sam@Example.com" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["access-control-allow-origin"], "*");
    const [call] = leads();
    assert.equal(call?.args[0], "locWriter123");
    const lead = call?.args[1] as Record<string, unknown>;
    assert.equal(lead["email"], "sam@example.com");
    assert.equal(lead["firstName"], "Sam");
    assert.deepEqual(lead["tags"], ["fan-club", "website-form"]);
    assert.equal(lead["note"], "");
  });

  it("a contact message is kept as a note; a message is required", async () => {
    const short = await post("locWriter123", { form: "contact", firstName: "Lee", email: "lee@example.com", message: "hi" }, "10.0.0.2");
    assert.equal(short.statusCode, 400);
    assert.equal(short.json().field, "message");
    const res = await post("locWriter123", { form: "contact", firstName: "Lee", email: "lee@example.com", phone: "+1 555 010 2000", message: "Loved the book, will you visit Leeds?" }, "10.0.0.2");
    assert.equal(res.statusCode, 200);
    const lead = leads()[0]?.args[1] as Record<string, unknown>;
    assert.deepEqual(lead["tags"], ["contact-form", "website-form"]);
    assert.match(String(lead["note"]), /visit Leeds/);
    assert.equal(lead["phone"], "+1 555 010 2000");
  });

  it("rejects bad input, unknown sites and unknown forms; bots get a quiet ok", async () => {
    assert.equal((await post("locWriter123", { form: "fan", firstName: "A", email: "not-an-email" }, "10.0.0.3")).json().field, "email");
    assert.equal((await post("locWriter123", { form: "fan", email: "a@example.com" }, "10.0.0.3")).json().field, "firstName");
    assert.equal((await post("locNobody999", { form: "fan", firstName: "A", email: "a@example.com" }, "10.0.0.3")).statusCode, 404);
    assert.equal((await post("locWriter123", { form: "order", firstName: "A", email: "a@example.com" }, "10.0.0.3")).statusCode, 400);
    const bot = await post("locWriter123", { form: "fan", firstName: "A", email: "a@example.com", aa_hp: "Spam Inc" }, "10.0.0.3");
    assert.equal(bot.statusCode, 200);
    assert.equal(leads().length, 0, "nothing reached GHL");
    // A browser that autofills "company" is still a real person.
    await post("locWriter123", { form: "fan", firstName: "A", email: "a@example.com", company: "Real Inc" }, "10.0.0.3");
    assert.equal(leads().length, 1);
  });

  it("answers 503 when GHL fails, and limits one visitor to 10 tries an hour", async () => {
    t.ghl.failOn.add("addSiteLead");
    assert.equal((await post("locWriter123", { form: "fan", firstName: "A", email: "a@example.com" }, "10.0.0.4")).statusCode, 503);
    t.ghl.failOn.delete("addSiteLead");
    for (let i = 0; i < 9; i++) await post("locWriter123", { form: "fan", firstName: "A", email: "a@example.com" }, "10.0.0.4");
    assert.equal((await post("locWriter123", { form: "fan", firstName: "A", email: "a@example.com" }, "10.0.0.4")).statusCode, 429);
  });
});
