import type { AppContext } from "../../context.ts";
import { authorOf, siteOf } from "../authors/authors.lookup.ts";
import { recordEvent } from "../authors/authors.repository.ts";
import { EMAIL_FIELD_LABELS, queueEmailRefresh } from "../emails/emails.service.ts";
import { tierOf, SEO_LABELS, PremiumError } from "../plans/plans.access.ts";
import { customValueMap } from "./site-values.service.ts";
import { affiliateLink } from "../../shared/amazon.ts";
import { AppError } from "../../shared/errors.ts";
import { socialUrl } from "../../shared/links.ts";

/** Custom values the author may edit from the dashboard (same set the build writes). */
export const EDITABLE_LABELS = [
  "Author Name", "Author Tagline", "Author Bio Short", "Author Bio Long", "Author Photo Url",
  "Book Title", "Book Subtitle", "Book Blurb Short", "Book Description Long", "Book Genre", "Book Highlights",
  "Book Cover Url", "Isbn", "Amazon Affiliate Url", "Meta Description",
  "Social Facebook", "Social Instagram", "Social X", "Social Website", "Social TikTok", "Social YouTube", "Social Goodreads",
  "Site Logo Url",
  "Book Quote", "Book Praise", "Book Formats", "Book Rating", "Author Fun Fact", "Author Event Photo Url",
  "Meta Title", "Og Title", "Og Description", "Og Image Url", "Site Favicon Url", "Book Back Cover Url",
  "Logo Height", "Logo Width", "Logo Font Size",
  "Agency Name", "Agency Email", "Press Email",
] as const;

const EDITABLE = new Set<string>(EDITABLE_LABELS);

const MAX_VALUE_LENGTH = 3000;

/** The privacy policy and terms page is one long text the author pastes in at once. */
const LONG_VALUE_LIMITS: Record<string, number> = { "Privacy Terms Text": 60000 };

export async function getSiteValues(app: AppContext, email: string) {
  const author = await authorOf(app, email);
  const locationId = siteOf(author);
  const stored = new Map(customValueMap(author).map((entry) => [entry.label, entry.value]));
  let live: Map<string, string> | undefined;
  try {
    const list = await app.ghl.listCustomValues(locationId, { flow: "site-editor", email });
    if (list) live = new Map(list.map((entry) => [entry.name, entry.value ?? ""]));
  } catch (error) {
    app.log.warn({ message: String(error), email }, "site editor: live read failed, using stored values");
  }
  return {
    previewUrl: author.buildState.previewUrl,
    fields: EDITABLE_LABELS.map((label) => ({ label, value: live?.get(label) ?? stored.get(label) ?? "" })),
  };
}

export async function saveSiteValues(app: AppContext, email: string, values: Record<string, unknown>) {
  const author = await authorOf(app, email);
  const locationId = siteOf(author);
  const ctx = { flow: "site-editor", email };
  const wanted = Object.entries(values).filter(
    (entry): entry is [string, string] => EDITABLE.has(entry[0]) && typeof entry[1] === "string",
  );
  if (wanted.some(([label, value]) => value.length >= (LONG_VALUE_LIMITS[label] ?? MAX_VALUE_LENGTH))) throw new AppError(400, "A value is too long.");

  const list = await app.ghl.listCustomValues(locationId, ctx);
  if (!list) throw new AppError(409, "Your website is still being built.");
  // SEO & sharing is a Momentum area: a Foundation author may resend an SEO text unchanged, never change it.
  if (tierOf(author) !== "momentum") {
    // "Current" is what the dashboard showed: the live GHL value, or our stored copy when GHL has none (as getSiteValues).
    const stored = new Map(customValueMap(author).map((entry) => [entry.label, entry.value]));
    const current = (label: string) => list.find((entry) => entry.name.toLowerCase() === label.toLowerCase())?.value ?? stored.get(label) ?? "";
    if (wanted.some(([label, value]) => SEO_LABELS.has(label) && value.trim() !== current(label))) throw new PremiumError("seo");
  }
  const result = { written: [] as string[], missingInGhl: [] as string[] };
  for (const [label, raw] of wanted) {
    let value = raw.trim();
    // Every Amazon link carries our affiliate tag, however the author typed it.
    if (/^social /i.test(label)) value = socialUrl(label, value);
    if (label === "Amazon Affiliate Url" && value !== "") value = await affiliateLink(value, { title: author.title, isbn: author.isbn }, app.config.AFFILIATE_TAG);
    const existing = list.find((entry) => entry.name.toLowerCase() === label.toLowerCase());
    if (!existing) {
      // A new field (e.g. TikTok) that this site doesn't have yet: create it as a custom value.
      if (value !== "") {
        await app.ghl.createCustomValue(locationId, label, value, ctx);
        result.written.push(label);
      }
      continue;
    }
    if ((existing.value ?? "") === value) continue;
    await app.ghl.updateCustomValue(locationId, existing.id, label, value, ctx);
    result.written.push(label);
  }
  await recordEvent(app.db, email, "site_edited", { ...result, locationId });
  // The series emails carry the author name, book title and buy link: refill them.
  if (result.written.some((label) => EMAIL_FIELD_LABELS.has(label)) && tierOf(author) === "momentum") await queueEmailRefresh(app, email);
  return result;
}
