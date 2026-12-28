import { and, eq } from "drizzle-orm";
import { JOBS, pollUntil, type AppContext } from "../../context.ts";
import { books, type Author, type Book } from "../../db/schema.ts";
import { findAuthorByLocation, recordEvent } from "../authors/authors.repository.ts";
import { socialUrl } from "../../shared/links.ts";
import { aiPart } from "../../shared/text.ts";

/** The custom values the author's featured (highlighted) book controls: the hero and the About the Book page read these. */
export const FEATURED_LABELS = [
  "Book Title", "Book Subtitle", "Book Genre", "Isbn", "Book Cover Url", "Book Back Cover Url", "Amazon Affiliate Url", "Book Blurb Short", "Book Description Long",
];

/** True when the featured book is a different book than the one the author signed up with (whose values come from the signup). */
export const overridesSignupBook = (author: Author, featured: Book | undefined): featured is Book =>
  featured !== undefined && featured.title.trim().toLowerCase() !== (author.title ?? "").trim().toLowerCase();

/** GHL custom value label -> author value. These are the values the website template displays. A different featured book replaces the book fields. */
export function customValueMap(author: Author, featured?: Book): Array<{ label: string; value: string }> {
  const entries = baseValueMap(author);
  if (!overridesSignupBook(author, featured)) return entries;
  const own: Record<string, string> = {
    "Book Title": featured.title,
    "Book Subtitle": featured.subtitle ?? "",
    "Book Genre": featured.genre ?? "",
    "Isbn": featured.isbn ?? "",
    "Book Cover Url": featured.coverUrl ?? "",
    "Book Back Cover Url": featured.backCoverUrl ?? "",
    "Amazon Affiliate Url": featured.amazonUrl ?? "",
    "Book Blurb Short": featured.shortDescription || featured.description || "",
    "Book Description Long": featured.description || featured.shortDescription || "",
  };
  const out = entries.map((entry) => (entry.label in own ? { label: entry.label, value: own[entry.label] ?? "" } : entry));
  for (const [label, value] of Object.entries(own)) if (!out.some((entry) => entry.label === label)) out.push({ label, value });
  return out;
}

function baseValueMap(author: Author): Array<{ label: string; value: string }> {
  const ai = author.aiText;
  const pick = (part: number, fallback: string | null): string => aiPart(ai, part) || (fallback ?? "");
  return [
    { label: "Author Name", value: author.name ?? "" },
    { label: "Author Tagline", value: pick(1, author.tagline) },
    { label: "Author Bio Short", value: pick(2, author.bio) },
    { label: "Author Bio Long", value: pick(3, author.bio) },
    { label: "Author Photo Url", value: author.photoUrl ?? "" },
    { label: "Book Title", value: author.title ?? "" },
    { label: "Book Subtitle", value: author.subtitle ?? "" },
    { label: "Book Blurb Short", value: pick(4, author.description) },
    { label: "Book Description Long", value: pick(7, author.description) },
    { label: "Book Genre", value: author.genre ?? "" },
    { label: "Book Highlights", value: aiPart(ai, 5) },
    { label: "Book Cover Url", value: author.cover3d || author.coverFinal || "" },
    { label: "Isbn", value: author.isbn ?? "" },
    { label: "Amazon Affiliate Url", value: author.amazonLink ?? "" },
    { label: "Meta Description", value: pick(6, author.description) },
    { label: "Social Facebook", value: socialUrl("Social Facebook", author.facebook ?? "") },
    { label: "Social Instagram", value: socialUrl("Social Instagram", author.instagram ?? "") },
    { label: "Social X", value: socialUrl("Social X", author.twitter ?? "") },
    { label: "Social Website", value: socialUrl("Social Website", author.website ?? "") },
    { label: "Social TikTok", value: socialUrl("Social TikTok", author.tiktok ?? "") },
    { label: "Social YouTube", value: socialUrl("Social YouTube", author.youtube ?? "") },
    { label: "Social Goodreads", value: socialUrl("Social Goodreads", author.goodreads ?? "") },
    { label: "Site Logo Url", value: author.logoUrl ?? "" },
    // Derived from what the author filled in (SEO, social preview, favicon).
    { label: "Book Back Cover Url", value: String(author.signup?.["backCoverUrl"] ?? "") },
    { label: "Meta Title", value: [author.name, author.title].filter(Boolean).join(" | ") },
    { label: "Og Title", value: author.title && author.name ? `${author.title} by ${author.name}` : (author.title ?? author.name ?? "") },
    { label: "Og Description", value: pick(4, author.description) },
    { label: "Og Image Url", value: author.coverFinal || author.cover3d || "" },
    { label: "Site Favicon Url", value: author.logoUrl ?? "" },
  ];
}

/** Template values the sign-up form has no data for. A new site must not keep the template's sample text in them (the author can fill them later). */
export const TEMPLATE_ONLY_LABELS = ["Book Quote", "Book Praise", "Book Formats", "Book Rating", "Author Fun Fact", "Author Event Photo Url", "Logo Height", "Logo Width", "Logo Font Size", "Agency Name", "Agency Email", "Press Email", "Privacy Terms Text"];

/** Longer values (e.g. a base64 photo) are skipped, same limit Make used. */
const MAX_VALUE_LENGTH = 3000;

export interface InstallResult {
  written: string[];
  skippedEmpty: string[];
  missingInGhl: string[];
  siteActive: "created" | "existing";
}

/**
 * Writes the author's content into their sub-account's custom values (AC-3).
 * Waits (polling, not a fixed timer) until the site template has created the custom values.
 */
export async function writeAuthorValues(
  app: AppContext,
  author: Author,
  locationId: string,
  options: { newSite?: boolean } = {},
): Promise<InstallResult> {
  const ctx = { flow: "install-values", email: author.email };
  const [featured] = await app.db.select().from(books).where(and(eq(books.authorEmail, author.email), eq(books.featured, true))).limit(1);
  const entries = customValueMap(author, featured);

  const values = await pollUntil(
    async () => {
      const list = await app.ghl.listCustomValues(locationId, ctx);
      return list && list.some((entry) => entry.name === "Author Name") ? list : undefined;
    },
    { intervalMs: app.timing.pollMs, timeoutMs: app.timing.customValuesTimeoutMs },
  );
  if (!values) {
    throw new Error(`Custom values for ${locationId} are not ready (site template not installed yet)`);
  }

  // Names match case-insensitively ("Social Tiktok" and "Social TikTok" are the same value), so nothing is duplicated.
  const find = (label: string) => values.find((candidate) => candidate.name.toLowerCase() === label.toLowerCase());
  const result: InstallResult = { written: [], skippedEmpty: [], missingInGhl: [], siteActive: "existing" };
  for (const entry of entries) {
    const existing = find(entry.label);
    if (entry.value.length === 0 || entry.value.length >= MAX_VALUE_LENGTH) {
      // Nothing to write. On a brand-new site the value must still exist (an unknown value would show as raw text
      // in the page) and the template's sample text must not stay in it.
      if (options.newSite) {
        if (!existing) await app.ghl.createCustomValue(locationId, entry.label, "", ctx);
        else if ((existing.value ?? "") !== "") await app.ghl.updateCustomValue(locationId, existing.id, existing.name, "", ctx);
      }
      result.skippedEmpty.push(entry.label);
      continue;
    }
    // Exists: update it. Missing (the template was changed since): create it.
    if (existing) await app.ghl.updateCustomValue(locationId, existing.id, existing.name, entry.value, ctx);
    else await app.ghl.createCustomValue(locationId, entry.label, entry.value, ctx);
    result.written.push(entry.label);
  }
  if (options.newSite) {
    for (const label of TEMPLATE_ONLY_LABELS) {
      const existing = find(label);
      if (!existing) await app.ghl.createCustomValue(locationId, label, "", ctx);
      else if ((existing.value ?? "") !== "") await app.ghl.updateCustomValue(locationId, existing.id, existing.name, "", ctx);
    }
  }

  if (!values.some((candidate) => candidate.name === "Site Active")) {
    await app.ghl.createCustomValue(locationId, "Site Active", "1", ctx);
    result.siteActive = "created";
  }

  await recordEvent(app.db, author.email, "values_written", { ...result, locationId });
  return result;
}

/**
 * AC-3 install webhook (kept for compatibility): only acts on INSTALL events for a known
 * sub-account whose content is ready.
 */
export async function handleInstallHook(
  app: AppContext,
  body: Record<string, unknown>,
): Promise<{ queued: boolean }> {
  const locationId = typeof body["locationId"] === "string" ? body["locationId"] : "";
  if (body["type"] !== "INSTALL" || locationId === "") return { queued: false };
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author || author.status !== "content_ready") return { queued: false };
  await app.queue.enqueue(JOBS.installValues, { email: author.email, locationId });
  return { queued: true };
}
