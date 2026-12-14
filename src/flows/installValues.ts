import { JOBS, pollUntil, type AppContext } from "../context.ts";
import { findAuthorByLocation, recordEvent } from "../db/authors.ts";
import type { Author } from "../db/schema.ts";
import { aiPart } from "../lib/text.ts";

/** GHL custom value label -> author value. These are the values the website template displays. */
export function customValueMap(author: Author): Array<{ label: string; value: string }> {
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
    { label: "Social Facebook", value: author.facebook ?? "" },
    { label: "Social Instagram", value: author.instagram ?? "" },
    { label: "Social X", value: author.twitter ?? "" },
    { label: "Social Website", value: author.website ?? "" },
    { label: "Social TikTok", value: author.tiktok ?? "" },
    { label: "Social YouTube", value: author.youtube ?? "" },
    { label: "Social Goodreads", value: author.goodreads ?? "" },
    { label: "Site Logo Url", value: author.logoUrl ?? "" },
  ];
}

/**
 * Values added after the first site template. Older templates don't have them, so they are created in the author's
 * sub-account the first time there is something to put in them (the template then shows them when it uses the name).
 */
export const NEW_LABELS = new Set(["Social TikTok", "Social YouTube", "Social Goodreads", "Site Logo Url"]);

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
export async function writeAuthorValues(app: AppContext, author: Author, locationId: string): Promise<InstallResult> {
  const ctx = { flow: "install-values", email: author.email };
  const entries = customValueMap(author);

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

  const result: InstallResult = { written: [], skippedEmpty: [], missingInGhl: [], siteActive: "existing" };
  for (const entry of entries) {
    if (entry.value.length === 0 || entry.value.length >= MAX_VALUE_LENGTH) {
      result.skippedEmpty.push(entry.label);
      continue;
    }
    const existing = values.find((candidate) => candidate.name === entry.label);
    if (!existing) {
      if (NEW_LABELS.has(entry.label)) {
        await app.ghl.createCustomValue(locationId, entry.label, entry.value, ctx);
        result.written.push(entry.label);
        continue;
      }
      result.missingInGhl.push(entry.label);
      continue;
    }
    await app.ghl.updateCustomValue(locationId, existing.id, entry.label, entry.value, ctx);
    result.written.push(entry.label);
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
