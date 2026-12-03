import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { getAuthor, recordEvent, updateAuthor } from "../db/authors.ts";
import { books, type Author } from "../db/schema.ts";
import { customValueMap } from "./installValues.ts";
import { cancelAuthor } from "./lifecycle.ts";
import { buildStatus } from "./signup.ts";

/** Custom values the author may edit from the dashboard (same set the build writes). */
export const EDITABLE_LABELS = [
  "Author Name", "Author Tagline", "Author Bio Short", "Author Bio Long", "Author Photo Url",
  "Book Title", "Book Subtitle", "Book Blurb Short", "Book Description Long", "Book Genre", "Book Highlights",
  "Book Cover Url", "Isbn", "Amazon Affiliate Url", "Meta Description",
  "Social Facebook", "Social Instagram", "Social X", "Social Website",
] as const;
const EDITABLE = new Set<string>(EDITABLE_LABELS);
const MAX_VALUE_LENGTH = 3000;

export class DashboardError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function authorOf(app: AppContext, email: string): Promise<Author> {
  const author = await getAuthor(app.db, email);
  if (!author) throw new DashboardError(404, "No author profile for this login.");
  return author;
}
function siteOf(author: Author): string {
  if (!author.locationId) throw new DashboardError(409, "Your website is still being built.");
  return author.locationId;
}

/** Everything the author dashboard's first screen needs. */
export async function authorOverview(app: AppContext, email: string) {
  const author = await authorOf(app, email);
  const [status, list] = await Promise.all([
    buildStatus(app, email, undefined, { sessionEmail: email }),
    app.db.select().from(books).where(eq(books.authorEmail, email)).orderBy(asc(books.sortOrder), asc(books.id)),
  ]);
  return {
    profile: {
      name: author.name ?? "",
      email: author.email,
      photoUrl: author.photoUrl ?? "",
      tagline: author.tagline ?? "",
      style: author.template ?? "",
    },
    billing: { status: author.billingStatus ?? "pending", trialEndsAt: author.trialEndAt, cancelledAt: author.cancelledAt, trialStartAt: author.trialStartAt },
    domain: { name: author.customDomain ?? "", status: author.domainStatus ?? "" },
    site: { ready: status.stage === "ready", stage: status.stage, percent: status.percent, previewUrl: status.previewUrl ?? null, hasSubAccount: Boolean(author.locationId) },
    books: list,
  };
}

// ---- Website content (custom values in the author's own sub-account) ----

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
  const locationId = siteOf(await authorOf(app, email));
  const ctx = { flow: "site-editor", email };
  const wanted = Object.entries(values).filter(
    (entry): entry is [string, string] => EDITABLE.has(entry[0]) && typeof entry[1] === "string",
  );
  if (wanted.some(([, value]) => value.length >= MAX_VALUE_LENGTH)) throw new DashboardError(400, "A value is too long.");

  const list = await app.ghl.listCustomValues(locationId, ctx);
  if (!list) throw new DashboardError(409, "Your website is still being built.");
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

// ---- Books ----

const optional = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : null));
export const bookSchema = z.object({
  title: z.string().trim().min(1).max(160),
  subtitle: optional(200),
  isbn: optional(20),
  amazonUrl: optional(500).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  coverUrl: optional(1000).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  description: optional(2500),
  genre: optional(80),
  status: z.enum(["published", "preorder", "draft"]).default("published"),
  releaseDate: optional(20),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});
const MAX_BOOKS = 50;

export async function createBook(app: AppContext, email: string, input: z.infer<typeof bookSchema>) {
  await authorOf(app, email);
  const existing = await app.db.select({ id: books.id }).from(books).where(eq(books.authorEmail, email));
  if (existing.length >= MAX_BOOKS) throw new DashboardError(400, `You can have up to ${MAX_BOOKS} books.`);
  const [row] = await app.db
    .insert(books)
    .values({ ...input, authorEmail: email, sortOrder: input.sortOrder ?? existing.length })
    .returning();
  await recordEvent(app.db, email, "book_added", { id: row?.id, title: input.title });
  return row;
}

export async function updateBook(app: AppContext, email: string, id: number, input: z.infer<typeof bookSchema>) {
  const [row] = await app.db
    .update(books)
    .set({ ...input, updatedAt: app.now() })
    .where(and(eq(books.id, id), eq(books.authorEmail, email)))
    .returning();
  if (!row) throw new DashboardError(404, "Book not found.");
  return row;
}

export async function deleteBook(app: AppContext, email: string, id: number): Promise<void> {
  const rows = await app.db.delete(books).where(and(eq(books.id, id), eq(books.authorEmail, email))).returning({ id: books.id });
  if (rows.length === 0) throw new DashboardError(404, "Book not found.");
  await recordEvent(app.db, email, "book_deleted", { id });
}

// ---- Fans (contacts in the author's own sub-account, read-only) ----

export async function listFans(app: AppContext, email: string, options: { page: number; query?: string | undefined }) {
  const author = await authorOf(app, email);
  if (!author.locationId) return { fans: [], total: 0, page: 1 };
  const page = Math.max(1, Math.min(500, options.page));
  const result = await app.ghl.listFans(author.locationId, { page, limit: 25, query: options.query?.slice(0, 100) }, { flow: "fans", email });
  return { ...result, page };
}

// ---- Subscription and domain ----

export async function cancelMySubscription(app: AppContext, email: string) {
  await authorOf(app, email);
  await cancelAuthor(app, email);
  return { billingStatus: "cancelled" };
}

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/** The author asks for a custom domain; connecting it to the GHL site is a manual step for the owner. */
export async function requestDomain(app: AppContext, email: string, raw: unknown) {
  await authorOf(app, email);
  const text = typeof raw === "string" ? raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : "";
  if (text === "") {
    await updateAuthor(app.db, email, { customDomain: null, domainStatus: null });
    return { name: "", status: "" };
  }
  if (!DOMAIN.test(text)) throw new DashboardError(400, "Enter a domain like books.yourname.com");
  await updateAuthor(app.db, email, { customDomain: text, domainStatus: "requested" });
  await recordEvent(app.db, email, "domain_requested", { domain: text });
  return { name: text, status: "requested" };
}
