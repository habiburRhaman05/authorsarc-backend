import type { AppContext } from "../../context.ts";
import type { Author } from "../../db/schema.ts";
import { findAuthorByLocation } from "../authors/authors.repository.ts";
import { prepareSignupDelivery } from "../lead-magnet/downloads.service.ts";

/**
 * Forms on an author's own website (the template's "Join the reader list" and "Send a message" forms).
 * The visitor becomes a contact in that author's GHL sub-account, tagged by form; a message is kept as a note.
 * Only sub-accounts that belong to an AuthorsARC author are accepted, so the endpoint cannot write anywhere else.
 */
export type SiteFormResult = { status: number; body: { ok: true } | { error: string; field?: string } };

const TAGS: Record<string, string[]> = {
  fan: ["fan-club", "website-form"],
  contact: ["contact-form", "website-form"],
};

export async function submitSiteForm(app: AppContext, locationId: string, input: Record<string, unknown>): Promise<SiteFormResult> {
  const text = (key: string, max: number): string =>
    (typeof input[key] === "string" ? (input[key] as string) : "").trim().replace(/[ \t]+/g, " ").slice(0, max);
  const kind = text("form", 20) || "fan";
  if (!TAGS[kind]) return { status: 400, body: { error: "Unknown form." } };
  // Hidden field: answer bots as if it worked. Not "company": browsers autofill that, which lost real messages.
  if (text("aa_hp", 200)) return { status: 200, body: { ok: true } };
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId)) return { status: 404, body: { error: "This form is not connected yet." } };

  const firstName = text("firstName", 60);
  const lastName = text("lastName", 60);
  const email = text("email", 200).toLowerCase();
  const phone = text("phone", 30);
  const message = (typeof input["message"] === "string" ? (input["message"] as string) : "").trim().slice(0, 3000);
  if (!firstName) return { status: 400, body: { error: "Enter your first name.", field: "firstName" } };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { status: 400, body: { error: "Enter a valid email address.", field: "email" } };
  if (phone !== "" && !/^[+()\d\s.-]{7,20}$/.test(phone)) return { status: 400, body: { error: "Enter a valid phone number.", field: "phone" } };
  if (kind === "contact" && message.length < 5) return { status: 400, body: { error: "Write a short message.", field: "message" } };

  const author = await findAuthorByLocation(app.db, locationId);
  if (!author || author.cancelledAt) return { status: 404, body: { error: "This form is not connected yet." } };

  const source = kind === "fan" ? "Website: reader list" : "Website: contact form";
  // Free book (lead magnet): the fan's link and code go into the same save that adds the fan-club tag.
  // A problem here must never lose the signup: the fan is saved without the book, and the author can send it later.
  let delivery: Awaited<ReturnType<typeof prepareSignupDelivery>>;
  if (kind === "fan") {
    try {
      delivery = await prepareSignupDelivery(app, author as Author & { locationId: string }, { email, firstName });
    } catch (error) {
      app.log.error({ route: "site-form", locationId, message: error instanceof Error ? error.message : String(error) }, "lead magnet: code not issued");
    }
  }
  try {
    const saved = await app.ghl.addSiteLead(
      locationId,
      {
        firstName,
        lastName,
        email,
        phone,
        source,
        tags: TAGS[kind] as string[],
        note: kind === "contact" ? `Message from the website contact form:\n\n${message}` : "",
        ...(delivery ? { customFields: delivery.customFields } : {}),
      },
      { flow: "site-form", email: author.email },
    );
    if (delivery) {
      await delivery.afterSave(saved.id, saved.tagsBefore).catch((error: unknown) =>
        app.log.error({ route: "site-form", locationId, message: error instanceof Error ? error.message : String(error) }, "lead magnet: delivery after signup failed"),
      );
    }
    return { status: 200, body: { ok: true } };
  } catch (error) {
    app.log.error({ route: "site-form", locationId, message: error instanceof Error ? error.message : String(error) }, "site form failed");
    return { status: 503, body: { error: "We couldn't send this right now. Please try again in a moment." } };
  }
}
