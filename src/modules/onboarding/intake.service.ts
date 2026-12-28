import type { AppContext } from "../../context.ts";
import { getAuthor, recordEvent, replaceAuthor } from "../authors/authors.repository.ts";
import { accountUrl, normEmail } from "../../shared/links.ts";
import { clean, firstOf, splitName } from "../../shared/text.ts";

type Body = Record<string, unknown>;

const nz = (value: string): string | null => (value === "" ? null : value);

/** Statuses that mean "not built yet", so a new form submission may replace the stored answers. */
const NOT_BUILT = new Set(["pending_checkout", "survey_received", "error"]);

/**
 * AC-1 Intake. The get-started form posts here: create or update the GHL contact, then store the
 * author's answers as "pending checkout" until the card is saved.
 */
export async function handleIntake(app: AppContext, body: Body): Promise<{ handled: boolean }> {
  const email = normEmail(body["email"]);
  const fullName = clean(body["name"]);
  if (email === "" || fullName === "") return { handled: false };

  const ctx = { flow: "intake", email };
  const name = splitName(fullName);
  const contactId = await app.ghl.upsertContact(
    {
      name: fullName,
      firstName: name.first,
      lastName: name.last,
      email,
      phone: clean(body["phone"]),
      source: "AuthorsARC get-started form",
      website: accountUrl(app.config.PUBLIC_BASE_URL, email, app.config.LINK_SECRET),
    },
    ctx,
  );

  const existing = await getAuthor(app.db, email);
  if (existing?.status && !NOT_BUILT.has(existing.status)) {
    await recordEvent(app.db, email, "intake_ignored", { reason: "already built", status: existing.status });
    return { handled: true };
  }

  const releaseDate = clean(body["release_date"]);
  const pubDate = clean(body["pub_date"]);
  const extra =
    clean(body["notes"]) +
    (releaseDate !== "" ? ` | Release date: ${releaseDate}` : "") +
    (pubDate !== "" ? ` | Publication date: ${pubDate}` : "");

  await replaceAuthor(app.db, email, {
    name: nz(clean(body["name"])),
    contactId,
    status: "pending_checkout",
    billingStatus: "pending",
    bio: nz(firstOf(body["bio"])),
    isbn: nz(clean(body["isbn"])),
    extra: nz(extra),
    genre: nz(clean(body["genre"])),
    title: nz(clean(body["book_title"])),
    tagline: nz(clean(body["tagline"])),
    twitter: nz(clean(body["x"])),
    website: nz(clean(body["website"])),
    coverUrl: nz(firstOf(body["cover_data"]).trim()),
    facebook: nz(clean(body["facebook"])),
    photoUrl: nz(firstOf(body["photo_data"]).trim()),
    subtitle: nz(clean(body["subtitle"])),
    template: nz(clean(body["style"])),
    instagram: nz(clean(body["instagram"])),
    publisher: nz(clean(body["publisher"])),
    amazonLink: nz(clean(body["amazon_link"])),
    bookStatus: clean(body["status"]) === "pre" ? "Pre-published" : "Published",
    description: nz(firstOf(body["description"])),
  });
  await recordEvent(app.db, email, "intake", { contactId });
  return { handled: true };
}
