import type { AppContext } from "../context.ts";
import { getAuthor, recordEvent } from "../db/authors.ts";
import { normEmail, verifyLinkToken } from "../lib/links.ts";
import { customValueMap } from "./installValues.ts";

/** Custom values the author may edit from the site editor (same set the build writes). */
export const EDITABLE_LABELS = [
  "Author Name", "Author Tagline", "Author Bio Short", "Author Bio Long", "Author Photo Url",
  "Book Title", "Book Subtitle", "Book Blurb Short", "Book Description Long", "Book Genre", "Book Highlights",
  "Book Cover Url", "Isbn", "Amazon Affiliate Url", "Meta Description",
  "Social Facebook", "Social Instagram", "Social X", "Social Website",
] as const;
const EDITABLE = new Set<string>(EDITABLE_LABELS);
const MAX_VALUE_LENGTH = 3000;

export class SiteEditorError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function ownedAuthor(app: AppContext, emailRaw: string, token: string | undefined) {
  const email = normEmail(emailRaw);
  if (email === "" || !token || !verifyLinkToken(email, token, app.config.LINK_SECRET)) throw new SiteEditorError(401, "unauthorized");
  const author = await getAuthor(app.db, email);
  if (!author) throw new SiteEditorError(404, "author not found");
  if (!author.locationId) throw new SiteEditorError(409, "your website is not ready yet");
  return { email, author, locationId: author.locationId };
}

export interface SiteValues {
  previewUrl?: string | undefined;
  fields: Array<{ label: string; value: string }>;
}

/** Current values, read live from the author's sub-account (falls back to what we stored). */
export async function getSiteValues(app: AppContext, emailRaw: string, token: string | undefined): Promise<SiteValues> {
  const { email, author, locationId } = await ownedAuthor(app, emailRaw, token);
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

/** Writes the changed values into the author's sub-account. Unknown labels are ignored. */
export async function saveSiteValues(
  app: AppContext,
  emailRaw: string,
  token: string | undefined,
  values: Record<string, unknown>,
): Promise<{ written: string[]; missingInGhl: string[] }> {
  const { email, locationId } = await ownedAuthor(app, emailRaw, token);
  const ctx = { flow: "site-editor", email };
  const wanted = Object.entries(values).filter(
    (entry): entry is [string, string] => EDITABLE.has(entry[0]) && typeof entry[1] === "string",
  );
  if (wanted.some(([, value]) => value.length >= MAX_VALUE_LENGTH)) throw new SiteEditorError(400, "a value is too long");

  const list = await app.ghl.listCustomValues(locationId, ctx);
  if (!list) throw new SiteEditorError(409, "your website is not ready yet");
  const result = { written: [] as string[], missingInGhl: [] as string[] };
  for (const [label, raw] of wanted) {
    const value = raw.trim();
    const existing = list.find((entry) => entry.name === label);
    if (!existing) {
      result.missingInGhl.push(label);
      continue;
    }
    if ((existing.value ?? "") === value) continue;
    await app.ghl.updateCustomValue(locationId, existing.id, label, value, ctx);
    result.written.push(label);
  }
  await recordEvent(app.db, email, "site_edited", { ...result, locationId });
  return result;
}
