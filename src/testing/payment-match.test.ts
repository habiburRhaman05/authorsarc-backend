import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { issueSetupToken } from "../modules/auth/auth.service.ts";
import { getAuthor, replaceAuthor } from "../modules/authors/authors.repository.ts";
import { handleCheckout } from "../modules/billing/checkout.service.ts";
import { handleInvoicePaid } from "../modules/billing/lifecycle.service.ts";
import { linkPayment, reportedPayment, reportPaidEmail } from "../modules/billing/payment-match.service.ts";
import { createTestApp, hasDatabase, type TestApp } from "./support.ts";

const EMAIL = "signup@example.com";
const PAID = "paid@example.com";
const status = (code: number) => (error: unknown) => (error as { status?: number; statusCode?: number }).status === code || (error as { statusCode?: number }).statusCode === code;

describe("payment made with another email", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let token: string;
  const wait = (email: string) => replaceAuthor(t.app.db, email, { name: "Jane Doe", contactId: `contact-${email}`, status: "pending_checkout", billingStatus: "pending", title: "The Book", template: "bold" });
  before(async () => {
    t = await createTestApp();
    t.ghl.locationAfterPolls = 0;
    await wait(EMAIL);
    token = await issueSetupToken(t.app.db, EMAIL, { role: "author", name: "Jane Doe", now: t.app.now() });
  });
  after(async () => t.cleanup());

  it("only the person who signed up can name the other email", async () => {
    await assert.rejects(reportPaidEmail(t.app, { email: EMAIL, token: "wrong", paidEmail: PAID }), status(403));
    await assert.rejects(reportPaidEmail(t.app, { email: EMAIL, token, paidEmail: "nope" }), status(400));
    await assert.rejects(reportPaidEmail(t.app, { email: EMAIL, token, paidEmail: EMAIL }), status(400));
    await reportPaidEmail(t.app, { email: EMAIL, token, paidEmail: " Paid@Example.com " });
    assert.equal(await reportedPayment(t.app.db, EMAIL), PAID);
    assert.equal((await getAuthor(t.app.db, EMAIL))?.status, "pending_checkout", "naming an email starts nothing");
  });

  it("refuses an email no payment came from", async () => {
    await assert.rejects(linkPayment(t.app, EMAIL, PAID, "owner@example.com"), status(404));
  });

  it("connects the payment, keeps its sub-account and starts the build once", async () => {
    await handleCheckout(t.app, { email: PAID, contact_id: "contact-paid" });
    assert.equal(t.queued.length, 0);
    await linkPayment(t.app, EMAIL, PAID, "owner@example.com");
    const author = await getAuthor(t.app.db, EMAIL);
    assert.equal(author?.status, "survey_received");
    assert.equal(author?.locationId, "loc-paid");
    assert.equal(t.queued.length, 1);
    assert.equal((t.queued[0]?.data["input"] as Record<string, string>)["email"], EMAIL);
    await assert.rejects(linkPayment(t.app, EMAIL, PAID, "owner@example.com"), status(409));
  });

  it("the same payment cannot be given to a second author", async () => {
    await wait("second@example.com");
    await assert.rejects(linkPayment(t.app, "second@example.com", PAID, "owner@example.com"), status(409));
  });

  it("later payments under the other email still reach the author", async () => {
    await replaceAuthor(t.app.db, EMAIL, { contactId: "c", locationId: "loc-paid", status: "content_ready", billingStatus: "cancelled" });
    assert.deepEqual(await handleInvoicePaid(t.app, { email: PAID }), { activated: true });
    assert.equal((await getAuthor(t.app.db, EMAIL))?.billingStatus, "active");
  });
});
