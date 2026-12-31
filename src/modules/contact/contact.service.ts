import type { AppContext } from "../../context.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { str } from "../../shared/http/request.ts";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Homepage "Join the ARC" newsletter: the reader becomes a contact in the main AuthorsARC account. */
export async function joinNewsletter(app: AppContext, input: Record<string, unknown>): Promise<void> {
  const name = str(input["name"]).trim().replace(/\s+/g, " ").slice(0, 80);
  const email = str(input["email"]).trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 200) throw new AppError(400, "Enter a valid email address.");
  if (!/\p{L}/u.test(name)) throw new AppError(400, "Enter your name.");
  const [firstName = "", ...rest] = name.split(" ");
  const ctx = { flow: "newsletter", email };
  // Where they joined, for the CRM: a page of our website, like /pricing.
  const page = /^\/[a-z0-9/-]{0,100}$/i.exec(str(input["page"]))?.[0];
  try {
    const field = { key: "joined_list_from", name: "Joined List From", dataType: "TEXT" } as const;
    const ids = page && await app.ghl.locationContactFields(app.ghl.mainLocationId, [field], ctx).catch((error: unknown) => {
      app.log.warn({ route: "newsletter", message: errorMessage(error) }, "joined-from field unavailable");
      return undefined;
    });
    const contactId = await app.ghl.upsertContact(
      { name, firstName, lastName: rest.join(" "), email, phone: "", source: "AuthorsARC newsletter (Join the ARC)", website: "" },
      ctx,
      page && ids ? [{ id: ids[field.key]!, field_value: page === "/" ? "Home page" : page }] : undefined,
    );
    await app.ghl.addTags(contactId, ["newsletter", "join-the-arc"], ctx);
  } catch (error) {
    app.log.error({ route: "newsletter", message: errorMessage(error) }, "newsletter signup failed");
    throw new AppError(503, "We couldn't sign you up right now. Please try again in a minute.");
  }
}

/** Contact page: the sender becomes a contact in the main AuthorsARC account, with the message as a note. */
export async function sendContactMessage(app: AppContext, input: Record<string, unknown>): Promise<void> {
  const text = (key: string, max: number): string => str(input[key]).trim().replace(/[ \t]+/g, " ").slice(0, max);
  const refuse = (field: string, message: string) => new AppError(400, message, { details: { field } });
  const firstName = text("firstName", 60);
  const lastName = text("lastName", 60);
  const email = text("email", 200).toLowerCase();
  const phone = text("phone", 30);
  const message = text("message", 2000);
  if (!/\p{L}/u.test(firstName)) throw refuse("firstName", "Enter your first name.");
  if (!EMAIL.test(email)) throw refuse("email", "Enter a valid email address.");
  if (phone !== "" && !/^[+()\d\s.-]{7,20}$/.test(phone)) throw refuse("phone", "Enter a valid phone number.");
  if (message.length < 5) throw refuse("message", "Write a short message.");
  const name = `${firstName} ${lastName}`.trim();
  const ctx = { flow: "contact", email };
  try {
    // The message also goes into the "Contact Us Message" custom field, for workflows and emails. If that field can't be reached, the note still carries it.
    const fieldId = await app.ghl.contactFieldId("contact_us_message", "Contact Us Message", ctx).catch((error: unknown) => {
      app.log.warn({ route: "contact", message: errorMessage(error) }, "contact message field unavailable");
      return undefined;
    });
    const contactId = await app.ghl.upsertContact(
      { name, firstName, lastName, email, phone, source: "AuthorsARC contact page", website: "" },
      ctx,
      fieldId ? [{ id: fieldId, field_value: message }] : undefined,
    );
    await app.ghl.addNote(contactId, `Message from the AuthorsARC contact page:\n\n${message}`, ctx);
    await app.ghl.addTags(contactId, ["contact-form"], ctx);
  } catch (error) {
    app.log.error({ route: "contact", message: errorMessage(error) }, "contact message failed");
    throw new AppError(503, "We couldn't send your message right now. Please email plottwist@authorsarc.com.");
  }
}
