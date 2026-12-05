import { JOBS, type AppContext } from "../context.ts";
import { findAuthorByContact, getAuthor, recordEvent, updateAuthor } from "../db/authors.ts";
import { normEmail } from "../lib/links.ts";
import { clean } from "../lib/text.ts";
import { syncPlanState } from "./lifecycle.ts";
import { onboardingFromRecord } from "./onboarding.ts";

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
  let author = email === "" ? undefined : await getAuthor(app.db, email);
  if (!author) {
    author = await findAuthorByContact(app.db, contactId);
    if (author) email = author.email;
  }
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
  }
  return { started, tagged };
}
