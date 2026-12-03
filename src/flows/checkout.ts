import { JOBS, type AppContext } from "../context.ts";
import { getAuthor, recordEvent, updateAuthor } from "../db/authors.ts";
import { normEmail } from "../lib/links.ts";
import { clean } from "../lib/text.ts";
import { onboardingFromRecord } from "./onboarding.ts";

type Body = Record<string, unknown>;

/**
 * AC-2 Card saved. GHL tells us a card was saved:
 *  - author is waiting for checkout  -> start the site build
 *  - anything else (with a contact)  -> tag the contact "payment-skipped" (same as Make)
 */
export async function handleCheckout(app: AppContext, body: Body): Promise<{ started: boolean; tagged: boolean }> {
  const email = normEmail(body["email"]);
  if (email === "") return { started: false, tagged: false };

  const author = await getAuthor(app.db, email);
  const waiting = author?.status === "pending_checkout";
  let started = false;
  let tagged = false;

  if (author && waiting) {
    await updateAuthor(app.db, email, { status: "survey_received", error: null });
    await recordEvent(app.db, email, "card_saved");
    await app.queue.enqueue(JOBS.trialBuild, { input: onboardingFromRecord(author) });
    started = true;
  }

  const contactId = clean(body["contact_id"]);
  if (contactId !== "" && !waiting) {
    await app.ghl.addTags(contactId, ["payment-skipped"], { flow: "checkout", email });
    await recordEvent(app.db, email, "payment_skipped", { contactId });
    tagged = true;
  }
  return { started, tagged };
}
