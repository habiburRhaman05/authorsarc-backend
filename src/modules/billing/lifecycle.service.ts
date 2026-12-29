import { JOBS, type AppContext } from "../../context.ts";
import { findAuthorByContact, findAuthorByLocation, getAuthor, listTrialAuthorsWithContact, listUnpaidAuthorsWithContact, recordEvent, updateAuthor } from "../authors/authors.repository.ts";
import { authorForPayment } from "./payment-match.service.ts";
import { currentPlanOf, forgetCurrentPlan } from "../plans/plans.service.ts";
import { changeTier } from "../plans/tiers.service.ts";
import { addDays, todayIn } from "../../shared/dates.ts";
import { normEmail, verifyLinkToken } from "../../shared/links.ts";
import { accountPage, cancelConfirmPage, cancelledPage, invalidLinkPage, nothingToReactivatePage, reactivateRedirectPage } from "../../shared/pages.ts";
import { clean } from "../../shared/text.ts";

type Query = Record<string, unknown>;

export interface HtmlResult {
  status: number;
  html: string;
  noStore?: boolean;
}

const ok = (html: string, noStore = false): HtmlResult => ({ status: 200, html, noStore });

/** My Account page (signed link). */
export async function accountView(app: AppContext, query: Query): Promise<HtmlResult> {
  const email = normEmail(query["e"]);
  const token = clean(query["t"]);
  const options = { supportEmail: app.config.SUPPORT_EMAIL };
  const author = email === "" ? undefined : await getAuthor(app.db, email);
  if (!verifyLinkToken(email, token, app.config.LINK_SECRET) || !author) return ok(invalidLinkPage(options));
  return ok(
    accountPage(
      {
        name: author.name,
        billingStatus: author.billingStatus,
        trialEndAt: author.trialEndAt,
        email,
        token,
        baseUrl: app.config.PUBLIC_BASE_URL,
      },
      options,
    ),
  );
}

/** Same as Make's AC-Cancel: mark cancelled, tag the contact, switch the site off. False if there is no such author. */
export async function cancelAuthor(app: AppContext, email: string): Promise<boolean> {
  const author = await getAuthor(app.db, email);
  if (!author) return false;
  if (author.billingStatus !== "cancelled") {
    await updateAuthor(app.db, email, {
      cancelledAt: todayIn(app.config.TIMEZONE, app.now()),
      billingStatus: "cancelled",
      adminManaged: false,
    });
    if (author.contactId) await app.ghl.addTags(author.contactId, ["cancelled"], { flow: "cancel", email });
    await recordEvent(app.db, email, "cancelled");
    if (author.locationId) {
      await app.queue.enqueue(JOBS.siteActive, { email, active: false });
      await app.queue.enqueue(JOBS.emailSync, { email, rerender: false });
    }
  }
  return true;
}

/**
 * Cancel (signed link, two steps so email scanners that open links can't cancel by accident):
 * first visit asks to confirm; the confirm link (c=1) cancels.
 */
export async function cancelView(app: AppContext, query: Query): Promise<HtmlResult> {
  const email = normEmail(query["e"]);
  const token = clean(query["t"]);
  const options = { supportEmail: app.config.SUPPORT_EMAIL };
  if (!verifyLinkToken(email, token, app.config.LINK_SECRET)) return ok(invalidLinkPage({ ...options, mentionAccount: true }), true);

  const base = app.config.PUBLIC_BASE_URL;
  if (clean(query["c"]) !== "1") return ok(cancelConfirmPage({ email, token, baseUrl: base }, options), true);

  if (!(await cancelAuthor(app, email))) return ok(invalidLinkPage({ ...options, mentionAccount: true }), true);
  return ok(cancelledPage({ email, baseUrl: base }, options), true);
}

/** Reactivate: sends cancelled/expired authors to checkout. */
export async function reactivateView(app: AppContext, query: Query): Promise<HtmlResult> {
  const email = normEmail(query["e"]);
  const author = email === "" ? undefined : await getAuthor(app.db, email);
  const billing = author?.billingStatus ?? "";
  const eligible = author !== undefined && billing !== "active" && billing !== "trial" && billing !== "pending";
  return ok(eligible ? reactivateRedirectPage(app.config.CHECKOUT_URL, author.email) : nothingToReactivatePage());
}

/**
 * Invoice paid (GHL payment webhook): first payment after the trial, or a reactivation payment.
 * Marks the author active, tags the contact and switches the site back on.
 */
export async function handleInvoicePaid(app: AppContext, body: Query): Promise<{ activated: boolean }> {
  const author = await authorForPayment(app.db, normEmail(body["email"]));
  if (!author) return { activated: false };
  const { email } = author;

  const billing = author.billingStatus ?? "";
  const today = todayIn(app.config.TIMEZONE, app.now());
  const reactivation = billing !== "active" && billing !== "trial" && billing !== "pending";
  const firstPaymentAfterTrial = billing === "trial" && author.trialEndAt !== null && author.trialEndAt <= today;
  if (!reactivation && !firstPaymentAfterTrial) return { activated: false };

  await updateAuthor(app.db, email, { cancelledAt: null, billingStatus: "active" });
  await recordEvent(app.db, email, "payment_received", { was: billing });
  if (author.contactId) {
    await app.ghl.addTags(author.contactId, ["reactivated", "active-customer"], { flow: "invoice-paid", email });
  }
  if (author.locationId) await app.queue.enqueue(JOBS.siteActive, { email, active: true });
  return { activated: true };
}

/**
 * Re-reads the author's plan from GHL and brings our copy in step: plan interval (book limit), and
 * status (GHL "active" -> active, "canceled" -> site switched off like our own cancel). Never throws.
 * Called by /hooks/plan-changed and when a payment webhook arrives for an author who already exists (upgrades).
 */
export async function syncPlanState(app: AppContext, email: string): Promise<{ plan?: string; interval?: string; status?: string; tier?: string }> {
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) return {};
  if (author.adminManaged) {
    await recordEvent(app.db, email, "plan_sync_skipped", { reason: "managed by admin" });
    return {};
  }
  try {
    forgetCurrentPlan(author.locationId);
    const plan = await currentPlanOf(app, author);
    if (!plan) return {};
    if (plan.interval !== author.planInterval) await updateAuthor(app.db, email, { planInterval: plan.interval });
    await changeTier(app, author, plan.tier, { plan: plan.name });
    const status = plan.status.toLowerCase();
    const billing = author.billingStatus ?? "";
    if ((status === "canceled" || status === "cancelled") && billing !== "cancelled") {
      await cancelAuthor(app, email);
    } else if (status === "active" && billing !== "active") {
      await updateAuthor(app.db, email, { billingStatus: "active", cancelledAt: null });
      if (billing === "cancelled" || author.cancelledAt) await app.queue.enqueue(JOBS.siteActive, { email, active: true });
    }
    await recordEvent(app.db, email, "plan_synced", { plan: plan.name, interval: plan.interval, status: plan.status, tier: plan.tier });
    return { plan: plan.name, interval: plan.interval, status: plan.status, tier: plan.tier };
  } catch (error) {
    app.log.warn({ email, message: String(error) }, "plan sync failed");
    return {};
  }
}

/** GHL "subscription changed" workflow -> our backend. Finds the author by email, contact id or sub-account id. */
export async function handlePlanChanged(app: AppContext, body: Query): Promise<{ matched: boolean }> {
  const nested = (key: string): unknown => (typeof body["contact"] === "object" && body["contact"] !== null ? (body["contact"] as Record<string, unknown>)[key] : undefined);
  const email = normEmail(body["email"] ?? nested("email"));
  const contactId = clean(body["contact_id"] ?? body["contactId"] ?? nested("id"));
  const locationId = clean(body["location_id"] ?? body["locationId"] ?? (typeof body["location"] === "object" && body["location"] !== null ? (body["location"] as Record<string, unknown>)["id"] : undefined));
  let author = await authorForPayment(app.db, email);
  if (!author && contactId !== "") author = await findAuthorByContact(app.db, contactId);
  if (!author && locationId !== "") author = await findAuthorByLocation(app.db, locationId);
  if (!author) {
    await recordEvent(app.db, email || "unknown", "plan_change_unmatched", { fields: Object.keys(body).slice(0, 30) }).catch(() => {});
    return { matched: false };
  }
  await syncPlanState(app, author.email);
  return { matched: true };
}

/** Job: switch the author's site on or off ("Site Active" custom value in their sub-account). */
export async function applySiteActive(app: AppContext, email: string, active: boolean): Promise<void> {
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) return;
  const outcome = await app.ghl.setSiteActive(author.locationId, active, { flow: "site-active", email });
  await recordEvent(app.db, email, "site_active", { active, outcome });
}

const startsWithPrefix = (email: string, prefix: string): boolean =>
  prefix === "" || email.toLowerCase().startsWith(prefix.toLowerCase());

/** Daily 09:00: trials that ended get the "trial-expired" tag and their site is switched off. */
export async function expireTrials(app: AppContext): Promise<{ expired: string[] }> {
  const today = todayIn(app.config.TIMEZONE, app.now());
  const expired: string[] = [];
  for (const author of await listTrialAuthorsWithContact(app.db)) {
    const due =
      author.trialEndAt !== null &&
      author.trialEndAt < today &&
      author.cancelledAt === null &&
      startsWithPrefix(author.email, app.config.EXPIRE_EMAIL_PREFIX);
    if (!due || !author.contactId) continue;
    try {
      await app.ghl.addTags(author.contactId, ["trial-expired"], { flow: "expire", email: author.email });
      await updateAuthor(app.db, author.email, { cancelledAt: today });
      await recordEvent(app.db, author.email, "trial_expired");
      if (author.locationId) await app.queue.enqueue(JOBS.siteActive, { email: author.email, active: false });
      expired.push(author.email);
    } catch (error) {
      app.log.error({ email: author.email, error: String(error) }, "trial expiry failed for author");
    }
  }
  return { expired };
}

/** Daily 09:30: authors unpaid for 90+ days are tagged "deletion-due" for review (nothing is deleted). */
export async function cleanupUnpaid(app: AppContext): Promise<{ tagged: string[] }> {
  const cutoff = addDays(todayIn(app.config.TIMEZONE, app.now()), -90);
  const tagged: string[] = [];
  for (const author of await listUnpaidAuthorsWithContact(app.db)) {
    const due =
      author.trialEndAt !== null &&
      author.trialEndAt < cutoff &&
      startsWithPrefix(author.email, app.config.EXPIRE_EMAIL_PREFIX);
    if (!due || !author.contactId) continue;
    try {
      await app.ghl.addTags(author.contactId, ["deletion-due"], { flow: "cleanup", email: author.email });
      await recordEvent(app.db, author.email, "deletion_due");
      tagged.push(author.email);
    } catch (error) {
      app.log.error({ email: author.email, error: String(error) }, "cleanup tag failed for author");
    }
  }
  return { tagged };
}
