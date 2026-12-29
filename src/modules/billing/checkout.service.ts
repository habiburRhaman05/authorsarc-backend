import { JOBS, type AppContext } from "../../context.ts";
import { findAuthorByContact, recordEvent, updateAuthor } from "../authors/authors.repository.ts";
import { syncPlanState } from "./lifecycle.service.ts";
import { authorForPayment } from "./payment-match.service.ts";
import { onboardingFromRecord } from "../onboarding/onboarding.input.ts";
import { normEmail } from "../../shared/links.ts";
import { clean } from "../../shared/text.ts";

type Body = Record<string, unknown>;

/**
 * AC-2 Card saved. GHL tells us a card was saved:
 *  - author is waiting for checkout  -> start the site build
 *  - anything else (with a contact)  -> tag the contact "payment-skipped" (same as Make)
 */
export async function handleCheckout(app: AppContext, body: Body): Promise<{ started: boolean; tagged: boolean }> {
  const nested = (key: string): unknown => {
    const c = body["contact"];
    return c !== null && typeof c === "object" ? (c as Body)[key] : undefined;
  };
  const contactId = clean(body["contact_id"] ?? body["contactId"] ?? nested("id"));
  let email = normEmail(body["email"] ?? nested("email"));
  // The email on the card/order can differ from the sign-up email, so fall back to the GHL contact id.
  const author = (await authorForPayment(app.db, email)) ?? (await findAuthorByContact(app.db, contactId));
  if (author) email = author.email;
  if (email === "") {
    await recordEvent(app.db, "unknown", "checkout_unmatched", { fields: Object.keys(body).slice(0, 40) }).catch(() => {});
    return { started: false, tagged: false };
  }

  const waiting = author?.status === "pending_checkout";
  let started = false;
  let tagged = false;

  if (author && waiting) {
    await updateAuthor(app.db, email, { status: "survey_received", error: null });
    await recordEvent(app.db, email, "card_saved");
    await app.queue.enqueue(JOBS.trialBuild, { input: onboardingFromRecord(author) });
    started = true;
  }

  if (contactId !== "" && !waiting) {
    await app.ghl.addTags(contactId, ["payment-skipped"], { flow: "checkout", email });
    await recordEvent(app.db, email, "payment_skipped", { contactId });
    tagged = true;
    // An existing author paying again is usually a plan change: refresh their plan and book limit.
    await syncPlanState(app, email);
    await flagDuplicateSubAccounts(app, email, author?.locationId ?? null, contactId);
  }
  return { started, tagged };
}

/**
 * GHL SaaS makes a brand-new sub-account for every payment-link purchase, so an existing author who
 * buys again ends up with two. We never delete sub-accounts; we flag the extra ones so the owner can
 * cancel them (tag "duplicate-subaccount" on the contact + an event with the ids to cancel).
 */
export async function flagDuplicateSubAccounts(app: AppContext, email: string, keep: string | null, contactId: string): Promise<string[]> {
  try {
    const ids = await app.ghl.listLocationIdsByEmail(email, { flow: "checkout", email });
    const extra = ids.filter((id) => id !== keep);
    if (keep === null || extra.length === 0) return [];
    await recordEvent(app.db, email, "duplicate_subaccount", { keep, cancel: extra });
    if (contactId !== "") await app.ghl.addTags(contactId, ["duplicate-subaccount"], { flow: "checkout", email });
    app.log.warn({ email, keep, cancel: extra }, "duplicate sub-account after a repeat purchase");
    return extra;
  } catch (error) {
    app.log.warn({ email, message: String(error) }, "duplicate sub-account check failed");
    return [];
  }
}
