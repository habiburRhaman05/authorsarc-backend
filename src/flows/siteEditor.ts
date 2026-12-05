import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { getAuthor, recordEvent, updateAuthor } from "../db/authors.ts";
import { books, type Author } from "../db/schema.ts";
import { customValueMap } from "./installValues.ts";
import { cancelAuthor } from "./lifecycle.ts";
import { buildStatus } from "./signup.ts";
import { amazonCover } from "../services/books.ts";
import { currentPlanOf, type CurrentPlan } from "./plans.ts";
import { refreshDomainStatus } from "./domainCheck.ts";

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
  const [plan, domainStatus] = await Promise.all([planOf(app, author), refreshDomainStatus(app, author)]);
  const interval = plan?.interval ?? author.planInterval ?? undefined;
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
    billing: { status: author.billingStatus ?? "pending", trialEndsAt: author.trialEndAt, cancelledAt: author.cancelledAt, trialStartAt: author.trialStartAt, interval: interval ?? null },
    bookLimit: bookLimitFor(interval),
    plan: plan ?? null,
    /** GHL SaaS v2 has no plan-change API: authors upgrade in their sub-account's Company Billing page. */
    upgradeUrl: author.locationId ? `${app.config.GHL_APP_URL.replace(/\/$/, "")}/v2/location/${author.locationId}/settings/company-billing` : null,
    domain: { name: author.customDomain ?? "", status: domainStatus },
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
/** Monthly plan: up to 3 books. Yearly plan: no practical limit. */
export const MONTHLY_BOOK_LIMIT = 3;

/** "month" | "year" from the author's GHL SaaS subscription, cached on the author. Undefined if unknown. */
export async function planIntervalOf(app: AppContext, author: Author): Promise<string | undefined> {
  return (await planOf(app, author))?.interval ?? author.planInterval ?? undefined;
}

/** Live plan from GHL; keeps authors.plan_interval in step (it decides the book limit when GHL is unreachable). */
export async function planOf(app: AppContext, author: Author): Promise<CurrentPlan | undefined> {
  try {
    const plan = await currentPlanOf(app, author);
    if (plan && plan.interval !== author.planInterval) await updateAuthor(app.db, author.email, { planInterval: plan.interval });
    return plan;
  } catch (error) {
    app.log.warn({ email: author.email, message: String(error) }, "plan lookup failed");
    return undefined;
  }
}

export const bookLimitFor = (interval: string | undefined): number => (interval === "year" ? MAX_BOOKS : MONTHLY_BOOK_LIMIT);

/** Custom value names for book slot n (1-based). Map these in the GHL site templates. */
export const bookValueNames = (n: number) => ({
  title: `Book ${n} Title`,
  subtitle: `Book ${n} Subtitle`,
  description: `Book ${n} Description`,
  coverUrl: `Book ${n} Cover Url`,
  amazonUrl: `Book ${n} Amazon Url`,
  isbn: `Book ${n} Isbn`,
  genre: `Book ${n} Genre`,
  status: `Book ${n} Status`,
  releaseDate: `Book ${n} Release Date`,
});

const BOOKS_COUNT = "Books Count";

/**
 * Writes every book into the author's sub-account custom values ("Book 1 Title", ...), creating values
 * that don't exist yet and clearing slots of removed books. Never throws: the book is saved in our DB either way.
 */
export async function syncBookValues(app: AppContext, email: string): Promise<{ written: number; error?: string }> {
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) return { written: 0, error: "no sub-account yet" };
  const locationId = author.locationId;
  const ctx = { flow: "books", email };
  try {
    const list = await app.db.select().from(books).where(eq(books.authorEmail, email)).orderBy(asc(books.sortOrder), asc(books.id));
    const existing = (await app.ghl.listCustomValues(locationId, ctx)) ?? [];
    const byName = new Map(existing.map((entry) => [entry.name, entry]));
    const previous = Number.parseInt(byName.get(BOOKS_COUNT)?.value ?? "", 10);
    const slots = Math.max(list.length, Number.isFinite(previous) ? previous : 0);

    const wanted: Array<[string, string]> = [[BOOKS_COUNT, String(list.length)]];
    for (let i = 0; i < slots; i += 1) {
      const book = list[i];
      const names = bookValueNames(i + 1);
      wanted.push(
        [names.title, book?.title ?? ""],
        [names.subtitle, book?.subtitle ?? ""],
        [names.description, (book?.description ?? "").slice(0, 3000)],
        [names.coverUrl, book?.coverUrl ?? ""],
        [names.amazonUrl, book?.amazonUrl ?? ""],
        [names.isbn, book?.isbn ?? ""],
        [names.genre, book?.genre ?? ""],
        [names.status, book ? book.status : ""],
        [names.releaseDate, book?.releaseDate ?? ""],
      );
    }

    let written = 0;
    for (const [name, value] of wanted) {
      const entry = byName.get(name);
      if (entry) {
        if ((entry.value ?? "") === value) continue;
        await app.ghl.updateCustomValue(locationId, entry.id, name, value, ctx);
      } else {
        if (value === "" && name !== BOOKS_COUNT) continue;
        await app.ghl.createCustomValue(locationId, name, value, ctx);
      }
      written += 1;
    }
    return { written };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    app.log.warn({ email, message }, "book custom values sync failed");
    await recordEvent(app.db, email, "books_sync_failed", { message }).catch(() => {});
    return { written: 0, error: message };
  }
}

const AMAZON_LINK = /^https:\/\/([a-z0-9-]+\.)*(amazon\.[a-z.]+|amzn\.[a-z]+|a\.co)\//i;

/** A pre-order book that newly gets an Amazon link is live; a book with an ISBN but no cover gets Amazon's cover image. */
function normalizeBook(input: z.infer<typeof bookSchema>, hadAmazonLink = true): z.infer<typeof bookSchema> {
  const out = { ...input };
  if (out.status === "preorder" && !hadAmazonLink && out.amazonUrl && AMAZON_LINK.test(out.amazonUrl)) out.status = "published";
  if (!out.coverUrl && out.isbn) out.coverUrl = amazonCover(out.isbn.replace(/[\s-]/g, "")) || null;
  return out;
}

export async function createBook(app: AppContext, email: string, rawInput: z.infer<typeof bookSchema>) {
  const input = normalizeBook(rawInput);
  const author = await authorOf(app, email);
  const existing = await app.db.select({ id: books.id }).from(books).where(eq(books.authorEmail, email));
  const interval = await planIntervalOf(app, author);
  const limit = bookLimitFor(interval);
  if (existing.length >= limit) {
    throw new DashboardError(
      403,
      limit === MONTHLY_BOOK_LIMIT
        ? `The monthly plan includes up to ${MONTHLY_BOOK_LIMIT} books. Switch to a yearly plan for unlimited books.`
        : `You can have up to ${limit} books.`,
    );
  }
  const [row] = await app.db
    .insert(books)
    .values({ ...input, authorEmail: email, sortOrder: input.sortOrder ?? existing.length })
    .returning();
  await recordEvent(app.db, email, "book_added", { id: row?.id, title: input.title });
  await syncBookValues(app, email);
  return row;
}

export async function updateBook(app: AppContext, email: string, id: number, rawInput: z.infer<typeof bookSchema>) {
  const [before] = await app.db.select({ amazonUrl: books.amazonUrl }).from(books).where(and(eq(books.id, id), eq(books.authorEmail, email)));
  const input = normalizeBook(rawInput, Boolean(before?.amazonUrl));
  const [row] = await app.db
    .update(books)
    .set({ ...input, updatedAt: app.now() })
    .where(and(eq(books.id, id), eq(books.authorEmail, email)))
    .returning();
  if (!row) throw new DashboardError(404, "Book not found.");
  await syncBookValues(app, email);
  return row;
}

export async function deleteBook(app: AppContext, email: string, id: number): Promise<void> {
  const rows = await app.db.delete(books).where(and(eq(books.id, id), eq(books.authorEmail, email))).returning({ id: books.id });
  if (rows.length === 0) throw new DashboardError(404, "Book not found.");
  await recordEvent(app.db, email, "book_deleted", { id });
  await syncBookValues(app, email);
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
