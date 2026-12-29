import { and, desc, eq } from "drizzle-orm";
import { JOBS, type AppContext } from "../../context.ts";
import type { Db } from "../../db/client.ts";
import { authorEvents, type Author } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";
import { normEmail } from "../../shared/links.ts";
import { findUser, setupTokenValid } from "../auth/auth.service.ts";
import { findAuthorByLocation, getAuthor, recordEvent, updateAuthor } from "../authors/authors.repository.ts";
import { onboardingFromRecord } from "../onboarding/onboarding.input.ts";

/*
 * An author can pay with another email than the one they signed up with. GHL then reports a payment we know no author
 * for, and the author waits forever. The author tells us the other email, a staff member checks it and connects the two.
 * It is never connected on the author's word alone: whoever names a stranger's email would get that person's sub-account.
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** The author a payment belongs to: by their own email, or by the other email it was connected from. */
export async function authorForPayment(db: Db, email: string): Promise<Author | undefined> {
  if (email === "") return undefined;
  const own = await getAuthor(db, email);
  if (own) return own;
  const [link] = await db.select().from(authorEvents).where(and(eq(authorEvents.email, email), eq(authorEvents.kind, "payment_linked"))).orderBy(desc(authorEvents.id)).limit(1);
  const author = (link?.detail as { author?: unknown } | null | undefined)?.author;
  return typeof author === "string" ? getAuthor(db, author) : undefined;
}

/** The waiting page: "I paid with another email". Only for the person who signed up (one-time token). */
export async function reportPaidEmail(app: AppContext, input: { email: unknown; token: unknown; paidEmail: unknown }): Promise<void> {
  const email = normEmail(input.email);
  const paidEmail = normEmail(input.paidEmail);
  const token = typeof input.token === "string" ? input.token : undefined;
  if (!EMAIL.test(paidEmail) || paidEmail.length > 200) throw new AppError(400, "Enter a valid email address.");
  if (!setupTokenValid(await findUser(app.db, email), token, app.now())) throw new AppError(403, "Please open this page on the device you signed up with.");
  if (paidEmail === email) throw new AppError(400, "That is the email you signed up with. Enter the one you paid with.");
  const author = await getAuthor(app.db, email);
  if (author?.status !== "pending_checkout") throw new AppError(409, "Your payment has already arrived.");
  if ((await reportedPayment(app.db, email)) === paidEmail) return;
  await recordEvent(app.db, email, "payment_email_reported", { paidEmail });
}

/** The other email an author named last, for the admin area. */
export async function reportedPayment(db: Db, email: string): Promise<string | null> {
  const [event] = await db.select().from(authorEvents).where(and(eq(authorEvents.email, email), eq(authorEvents.kind, "payment_email_reported"))).orderBy(desc(authorEvents.id)).limit(1);
  const paid = (event?.detail as { paidEmail?: unknown } | null | undefined)?.paidEmail;
  return typeof paid === "string" ? paid : null;
}

/** Staff: connects a payment made with another email to a waiting author and starts the website build. */
export async function linkPayment(app: AppContext, emailRaw: string, paidRaw: unknown, by: string): Promise<{ queued: true }> {
  const email = normEmail(emailRaw);
  const paidEmail = normEmail(paidRaw);
  const author = await getAuthor(app.db, email);
  if (!author) throw new AppError(404, "Author not found.");
  if (author.status !== "pending_checkout") throw new AppError(409, "This author is not waiting for a payment.");
  if (!author.contactId) throw new AppError(409, "This author has no contact yet, so there is nothing to build from.");
  if (!EMAIL.test(paidEmail) || paidEmail === email) throw new AppError(400, "Enter the other email the author paid with.");
  if (await authorForPayment(app.db, paidEmail)) throw new AppError(409, "This payment already belongs to another author.");
  const [payment] = await app.db.select({ id: authorEvents.id }).from(authorEvents).where(and(eq(authorEvents.email, paidEmail), eq(authorEvents.kind, "payment_skipped"))).limit(1);
  if (!payment) throw new AppError(404, "No payment has arrived for this email.");
  const locationId = await app.ghl.findLocationByEmail(paidEmail, { flow: "link-payment", email });
  if (!locationId) throw new AppError(409, "GHL has not created the sub-account for this payment yet. Please try again in a few minutes.");
  if (await findAuthorByLocation(app.db, locationId)) throw new AppError(409, "This payment already belongs to another author.");

  await updateAuthor(app.db, email, { status: "survey_received", locationId, error: null });
  await recordEvent(app.db, paidEmail, "payment_linked", { author: email, by });
  await recordEvent(app.db, email, "card_saved", { paidEmail, by });
  await app.queue.enqueue(JOBS.trialBuild, { input: onboardingFromRecord({ ...author, locationId }) });
  return { queued: true };
}
