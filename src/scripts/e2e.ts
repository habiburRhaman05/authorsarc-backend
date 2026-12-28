// End-to-end test against REAL GHL for ONE test author. Needs GHL_WRITES=test and the email in GHL_TEST_EMAILS.
// Usage: npm run e2e -- --email=<test author email> [--build]
// Runs cancel -> reactivate page -> invoice paid -> write values (and, with --build, a full rebuild),
// reads every result back from GHL, prints PASS/FAIL and restores the author's database row.
// Note: GHL tags can not be removed (DELETE is blocked), so the tags added during the test stay on the contact.
import { eq } from "drizzle-orm";
import { DEFAULT_TIMING, type AppContext, type JobName } from "../context.ts";
import { authors } from "../db/schema.ts";
import { createAiService } from "../integrations/ai.ts";
import { createBookService } from "../integrations/book-lookup.ts";
import { createLogger } from "../logger.ts";
import { getAuthor, replaceAuthor, updateAuthor } from "../modules/authors/authors.repository.ts";
import { applySiteActive, cancelView, handleInvoicePaid, reactivateView } from "../modules/billing/lifecycle.service.ts";
import { makeCover3d } from "../modules/onboarding/cover-3d.service.ts";
import { onboardingFromRecord } from "../modules/onboarding/onboarding.input.ts";
import { runTrialBuild } from "../modules/onboarding/trial-build.service.ts";
import { writeAuthorValues } from "../modules/site/site-values.service.ts";
import { scriptContext } from "./context.ts";
import { linkToken } from "../shared/links.ts";

const email = process.argv.find((arg) => arg.startsWith("--email="))?.slice(8).trim().toLowerCase() ?? "";
const withBuild = process.argv.includes("--build");
const { config, pool, db, ghl } = scriptContext();

if (email === "") throw new Error("Usage: npm run e2e -- --email=<test author email> [--build]");
if (config.GHL_WRITES !== "test" || config.GHL_TEST_EMAILS.length !== 1 || config.GHL_TEST_EMAILS[0] !== email) {
  throw new Error("Refusing to run: set GHL_WRITES=test and GHL_TEST_EMAILS to exactly this one test email.");
}

const pending: Array<{ name: JobName; data: Record<string, unknown> }> = [];
const app: AppContext = {
  config,
  db,
  ghl,
  ai: createAiService(config),
  books: createBookService(),
  feed: { send: async () => false }, // never touch the real data feed from a test
  queue: { enqueue: async (name, data) => void pending.push({ name, data }) },
  log: createLogger(),
  timing: DEFAULT_TIMING,
  now: () => new Date(),
  fetch,
};

let failed = 0;
const check = (label: string, ok: boolean, detail = ""): void => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const ctx = { flow: "e2e", email };
const drain = async (): Promise<void> => {
  while (pending.length > 0) {
    const job = pending.shift();
    if (job?.name === "site-active") await applySiteActive(app, String(job.data["email"]), Boolean(job.data["active"]));
  }
};

const original = await getAuthor(db, email);
if (!original?.contactId || !original.locationId) throw new Error("Test author needs a contact and a sub-account in the database.");
const { email: _email, createdAt: _created, updatedAt: _updated, ...snapshot } = original;
const contactId = original.contactId;
const locationId = original.locationId;
const siteActive = async (): Promise<string | undefined> =>
  (await ghl.listCustomValues(locationId, ctx))?.find((v) => v.name === "Site Active")?.value;
const tags = async (): Promise<string[]> => (await ghl.getContact(contactId, ctx))?.tags ?? [];
const token = linkToken(email, config.LINK_SECRET);
const originalSiteActive = await siteActive();

try {
  console.log(`Test author ${email} (status ${original.status}, billing ${original.billingStatus})`);

  const contact = await ghl.getContact(contactId, ctx);
  check("GHL contact is readable with the PIT", contact !== undefined);
  const existingToken = /[?&]t=([0-9a-f]{32})/.exec(contact?.website ?? "")?.[1];
  if (existingToken) check("link signature matches the one Make put on the contact", existingToken === token);
  check("sub-account custom values are readable with the PIT", (await ghl.listCustomValues(locationId, ctx)) !== undefined);

  // Cancel
  const cancelPage = await cancelView(app, { e: email, t: token, c: "1" });
  check("cancel page shown", cancelPage.html.includes("Your subscription is cancelled"));
  check("author is cancelled in the database", (await getAuthor(db, email))?.billingStatus === "cancelled");
  await drain();
  check('contact has the "cancelled" tag in GHL', (await tags()).includes("cancelled"));
  check('"Site Active" is 0 in GHL', (await siteActive()) === "0", `value ${await siteActive()}`);

  // Reactivate page
  check("reactivate sends the author to checkout", (await reactivateView(app, { e: email })).html.includes("Welcome back!"));

  // Paid
  check("invoice paid activates the author", (await handleInvoicePaid(app, { email })).activated);
  await drain();
  const afterPaid = await tags();
  check('contact has "reactivated" and "active-customer" tags', afterPaid.includes("reactivated") && afterPaid.includes("active-customer"));
  check('"Site Active" is 1 in GHL', (await siteActive()) === "1", `value ${await siteActive()}`);

  // Values
  const fresh = await getAuthor(db, email);
  if (fresh) {
    const result = await writeAuthorValues(app, fresh, locationId);
    const values = await ghl.listCustomValues(locationId, ctx);
    const name = values?.find((v) => v.name === "Author Name")?.value;
    check("custom values written to the author's site", result.written.length > 0, `${result.written.length} written, ${result.missingInGhl.length} missing in template`);
    check('"Author Name" in GHL equals the database name', name === fresh.name);
  }

  if (withBuild) {
    await updateAuthor(db, email, { status: "survey_received" });
    const outcome = await runTrialBuild(app, `e2e-${Date.now()}`, onboardingFromRecord((await getAuthor(db, email)) ?? original));
    check("full trial build finished", outcome.status === "built", JSON.stringify(outcome));
    check('"website-ready" tag in GHL', (await tags()).includes("website-ready"));
    const built = await getAuthor(db, email);
    check("AI copy generated", Boolean(built?.aiText), config.OPENAI_API_KEY ? "" : "no OPENAI_API_KEY, fallback text used");
    if (config.OPENAI_API_KEY) {
      const cover = await makeCover3d(app, email);
      check("3D cover made and uploaded", cover.ok, cover.message);
    }
  }
} finally {
  // Put the database row back and reset the site switch.
  await replaceAuthor(db, email, snapshot);
  if (originalSiteActive !== undefined) {
    await ghl.setSiteActive(locationId, originalSiteActive === "1", ctx).catch(() => undefined);
  }
  const back = (await db.select().from(authors).where(eq(authors.email, email)))[0];
  console.log(`Restored database row (status ${back?.status}, billing ${back?.billingStatus}).`);
  await pool.end();
}
console.log(failed === 0 ? "\nALL CHECKS PASSED" : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
