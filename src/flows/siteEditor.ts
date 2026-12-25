import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { getAuthor, recordEvent, updateAuthor } from "../db/authors.ts";
import { books, reviews, type Author } from "../db/schema.ts";
import { customValueMap, FEATURED_LABELS, overridesSignupBook } from "./installValues.ts";
import { affiliateLink, isAmazonUrl } from "../lib/amazon.ts";
import { cancelAuthor, syncPlanState } from "./lifecycle.ts";
import { buildStatus } from "./signup.ts";
import { amazonCover } from "../services/books.ts";
import { currentPlanOf, forgetCurrentPlan, type CurrentPlan } from "./plans.ts";
import { refreshDomainStatus } from "./domainCheck.ts";
import { changeTier } from "./tiers.ts";
import { EMAIL_FIELD_LABELS, queueEmailRefresh } from "./emails.ts";
import { fanDownloadCounts } from "./downloads.ts";
import { accessOf, PREMIUM_FEATURES, PREMIUM_MESSAGE, SEO_LABELS, tierOf } from "./access.ts";
import { todayIn } from "../lib/dates.ts";
import { socialUrl } from "../lib/links.ts";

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

export class DashboardError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A Momentum feature asked for by a Foundation author (answered 402 "premium_required"). */
export class PremiumError extends DashboardError {
  readonly feature: string;
  constructor(feature: string) {
    super(402, PREMIUM_MESSAGE);
    this.feature = feature;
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
  const access = accessOf(author, todayIn(app.config.TIMEZONE, app.now()));
  /** GHL SaaS v2 has no plan-change API: authors upgrade in their sub-account's Company Billing page. */
  const upgradeUrl = author.locationId ? `${app.config.GHL_APP_URL.replace(/\/$/, "")}/v2/location/${author.locationId}/settings/company-billing` : null;
  const profile = { name: author.name ?? "", email: author.email, photoUrl: author.photoUrl ?? "", tagline: author.tagline ?? "", style: author.template ?? "" };
  if (access.locked) {
    // Locked: only the plan and the way back. No books, fans, site or domain data leaves the server.
    const plan = await planOf(app, author);
    return {
      locked: true,
      reason: access.reason,
      message: access.message,
      profile,
      billing: { status: author.billingStatus ?? "pending", trialEndsAt: author.trialEndAt, cancelledAt: author.cancelledAt, trialStartAt: author.trialStartAt, interval: plan?.interval ?? author.planInterval ?? null },
      plan: plan ?? null,
      tier: tierOf(author),
      upgradeUrl,
      supportEmail: app.config.SUPPORT_EMAIL,
    };
  }
  const [plan, domainStatus] = await Promise.all([planOf(app, author), refreshDomainStatus(app, author)]);
  const interval = plan?.interval ?? author.planInterval ?? undefined;
  const [status, list] = await Promise.all([
    buildStatus(app, email, undefined, { sessionEmail: email }),
    app.db.select().from(books).where(eq(books.authorEmail, email)).orderBy(asc(books.sortOrder), asc(books.id)),
  ]);
  return {
    locked: false,
    profile,
    billing: { status: author.billingStatus ?? "pending", trialEndsAt: author.trialEndAt, cancelledAt: author.cancelledAt, trialStartAt: author.trialStartAt, interval: interval ?? null },
    bookLimit: bookLimitFor(interval),
    plan: plan ?? null,
    /** Set from the live GHL plan by planOf above. The server checks the same value on every premium route. */
    tier: tierOf(author),
    premiumFeatures: PREMIUM_FEATURES,
    upgradeUrl,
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
  const author = await authorOf(app, email);
  const locationId = siteOf(author);
  const ctx = { flow: "site-editor", email };
  const wanted = Object.entries(values).filter(
    (entry): entry is [string, string] => EDITABLE.has(entry[0]) && typeof entry[1] === "string",
  );
  if (wanted.some(([label, value]) => value.length >= (LONG_VALUE_LIMITS[label] ?? MAX_VALUE_LENGTH))) throw new DashboardError(400, "A value is too long.");

  const list = await app.ghl.listCustomValues(locationId, ctx);
  if (!list) throw new DashboardError(409, "Your website is still being built.");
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

// ---- Books ----

const optional = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : null));
export const bookSchema = z.object({
  title: z.string().trim().min(1).max(160),
  subtitle: optional(200),
  isbn: optional(20),
  amazonUrl: optional(500).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  coverUrl: optional(1000).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  backCoverUrl: optional(1000).refine((v) => v === null || /^https:\/\//.test(v), "must be an https link"),
  description: optional(2500),
  shortDescription: optional(400),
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
  // Managed by hand by the owner: the plan period is whatever the owner set, GHL is not asked.
  if (author.adminManaged) return undefined;
  try {
    const plan = await currentPlanOf(app, author);
    if (plan && plan.interval !== author.planInterval) await updateAuthor(app.db, author.email, { planInterval: plan.interval });
    // An upgrade or downgrade in GHL shows up here within the 2-minute plan memo, even if the webhook was missed.
    if (plan) await changeTier(app, author, plan.tier, { plan: plan.name, via: "dashboard" });
    return plan;
  } catch (error) {
    app.log.warn({ email: author.email, message: String(error) }, "plan lookup failed");
    return undefined;
  }
}

/** "Already upgraded? Refresh": reads the plan from GHL now instead of waiting for the webhook or the 2-minute memo. */
export async function refreshMyPlan(app: AppContext, email: string): Promise<{ tier: "foundation" | "momentum"; plan: string | null }> {
  const author = await authorOf(app, email);
  if (author.locationId) forgetCurrentPlan(author.locationId);
  // An author the owner manages by hand keeps the tier the owner set; syncPlanState leaves them alone.
  const result = author.adminManaged ? {} : await syncPlanState(app, email);
  const fresh = (await getAuthor(app.db, email)) ?? author;
  return { tier: tierOf(fresh), plan: result.plan ?? null };
}

export const bookLimitFor = (interval: string | undefined): number => (interval === "year" ? MAX_BOOKS : MONTHLY_BOOK_LIMIT);

/** Custom value names for book slot n (1-based). Map these in the GHL site templates. */
export const bookValueNames = (n: number) => ({
  title: `Book ${n} Title`,
  subtitle: `Book ${n} Subtitle`,
  description: `Book ${n} Description`,
  coverUrl: `Book ${n} Cover Url`,
  backCoverUrl: `Book ${n} Back Cover Url`,
  shortDescription: `Book ${n} Short Description`,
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
export async function syncBookValues(
  app: AppContext,
  email: string,
  options: { applyFeatured?: boolean } = {},
): Promise<{ written: number; error?: string }> {
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) return { written: 0, error: "no sub-account yet" };
  const locationId = author.locationId;
  const ctx = { flow: "books", email };
  try {
    const list = await app.db.select().from(books).where(eq(books.authorEmail, email)).orderBy(asc(books.sortOrder), asc(books.id));
    const featured = list.find((book) => book.featured);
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
        [names.backCoverUrl, book?.backCoverUrl ?? ""],
        [names.shortDescription, book?.shortDescription ?? ""],
        [names.amazonUrl, book?.amazonUrl ?? ""],
        [names.isbn, book?.isbn ?? ""],
        [names.genre, book?.genre ?? ""],
        [names.status, book ? book.status : ""],
        [names.releaseDate, book?.releaseDate ?? ""],
      );
    }

    // The featured book drives the hero and the About the Book page (their template values). A different book than the
    // signup one replaces them whenever books change; picking one explicitly (applyFeatured) also restores the signup book's.
    if (featured && (options.applyFeatured || overridesSignupBook(author, featured))) {
      for (const entry of customValueMap(author, featured)) if (FEATURED_LABELS.includes(entry.label)) wanted.push([entry.label, entry.value.slice(0, 3000)]);
    }
    wanted.push(["Featured Book Number", featured ? String(list.indexOf(featured) + 1) : ""]);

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

/** A pre-order book that newly gets an Amazon link is live; a book with an ISBN but no cover gets Amazon's cover image. */
async function normalizeBook(app: AppContext, input: z.infer<typeof bookSchema>, hadAmazonLink = true): Promise<z.infer<typeof bookSchema>> {
  const out = { ...input };
  if (out.amazonUrl) out.amazonUrl = await affiliateLink(out.amazonUrl, { title: out.title, isbn: out.isbn }, app.config.AFFILIATE_TAG);
  if (out.status === "preorder" && !hadAmazonLink && out.amazonUrl && isAmazonUrl(out.amazonUrl)) out.status = "published";
  if (!out.coverUrl && out.isbn) out.coverUrl = amazonCover(out.isbn.replace(/[\s-]/g, "")) || null;
  return out;
}

export async function createBook(app: AppContext, email: string, rawInput: z.infer<typeof bookSchema>) {
  const input = await normalizeBook(app, rawInput);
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
  const input = await normalizeBook(app, rawInput, Boolean(before?.amazonUrl));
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
  const rows = await app.db.delete(books).where(and(eq(books.id, id), eq(books.authorEmail, email))).returning({ id: books.id, featured: books.featured });
  if (rows.length === 0) throw new DashboardError(404, "Book not found.");
  await recordEvent(app.db, email, "book_deleted", { id });
  // The highlighted book was removed: the first remaining one takes its place so the site always highlights something.
  if (rows[0]?.featured) {
    const [next] = await app.db.select({ id: books.id }).from(books).where(eq(books.authorEmail, email)).orderBy(asc(books.sortOrder), asc(books.id)).limit(1);
    if (next) {
      await setFeaturedBook(app, email, next.id);
      return;
    }
  }
  await syncBookValues(app, email);
}

/** Makes one book the author's highlighted book (hero + About the Book on the site). Only one at a time. */
export async function setFeaturedBook(app: AppContext, email: string, id: number) {
  const [target] = await app.db.select({ id: books.id }).from(books).where(and(eq(books.id, id), eq(books.authorEmail, email)));
  if (!target) throw new DashboardError(404, "Book not found.");
  await app.db.update(books).set({ featured: false }).where(and(eq(books.authorEmail, email), eq(books.featured, true)));
  const [row] = await app.db.update(books).set({ featured: true, updatedAt: app.now() }).where(and(eq(books.id, id), eq(books.authorEmail, email))).returning();
  await recordEvent(app.db, email, "book_featured", { id });
  const sync = await syncBookValues(app, email, { applyFeatured: true });
  return { book: row, synced: !sync.error };
}

// ---- Reviews (praise shown on the site, rendered from /api/public/reviews like the book list) ----

export const reviewSchema = z.object({
  quote: z.string().trim().min(1).max(1200),
  name: z.string().trim().min(1).max(120),
  source: optional(160),
  rating: z.number().int().min(1).max(5).nullish().transform((v) => v ?? null),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});
export const MAX_REVIEWS = 30;

export async function listReviews(app: AppContext, email: string) {
  return app.db.select().from(reviews).where(eq(reviews.authorEmail, email)).orderBy(asc(reviews.sortOrder), asc(reviews.id));
}

export async function createReview(app: AppContext, email: string, input: z.infer<typeof reviewSchema>) {
  await authorOf(app, email);
  const existing = await app.db.select({ id: reviews.id }).from(reviews).where(eq(reviews.authorEmail, email));
  if (existing.length >= MAX_REVIEWS) throw new DashboardError(403, `You can have up to ${MAX_REVIEWS} reviews.`);
  const [row] = await app.db.insert(reviews).values({ ...input, authorEmail: email, sortOrder: input.sortOrder ?? existing.length }).returning();
  await recordEvent(app.db, email, "review_added", { id: row?.id });
  return row;
}

export async function updateReview(app: AppContext, email: string, id: number, input: z.infer<typeof reviewSchema>) {
  const [row] = await app.db
    .update(reviews)
    .set({ ...input, updatedAt: app.now() })
    .where(and(eq(reviews.id, id), eq(reviews.authorEmail, email)))
    .returning();
  if (!row) throw new DashboardError(404, "Review not found.");
  return row;
}

export async function deleteReview(app: AppContext, email: string, id: number): Promise<void> {
  const rows = await app.db.delete(reviews).where(and(eq(reviews.id, id), eq(reviews.authorEmail, email))).returning({ id: reviews.id });
  if (rows.length === 0) throw new DashboardError(404, "Review not found.");
  await recordEvent(app.db, email, "review_deleted", { id });
}

// ---- Fans (contacts in the author's own sub-account, read-only) ----

export async function listFans(app: AppContext, email: string, options: { page: number; query?: string | undefined }) {
  const author = await authorOf(app, email);
  if (!author.locationId) return { fans: [], total: 0, page: 1 };
  const page = Math.max(1, Math.min(500, options.page));
  const result = await app.ghl.listFans(author.locationId, { page, limit: 25, query: options.query?.slice(0, 100) }, { flow: "fans", email });
  // Free-book downloads per fan (Momentum): from our own records, no extra GHL calls.
  const counts = tierOf(author) === "momentum" ? await fanDownloadCounts(app, email, result.fans.map((fan) => fan.id)) : {};
  return { ...result, fans: result.fans.map((fan) => ({ ...fan, downloads: counts[fan.id] ?? 0 })), page };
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

// ---- Image uploads from the dashboard (cover, back cover, photo, logo) ----

const UPLOAD_TYPES = new Map([["image/jpeg", "jpg"], ["image/png", "png"], ["image/webp", "webp"]]);
export const UPLOAD_KINDS = new Set(["cover", "backCover", "photo", "logo", "favicon", "ogImage", "leadMagnetCover"]);
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** Stores an image in the media library and returns its public link; the dashboard then saves it on the book or the site. */
export async function uploadAuthorImage(app: AppContext, email: string, kind: string, file: { data: Uint8Array; contentType: string }): Promise<{ url: string }> {
  await authorOf(app, email);
  if (!UPLOAD_KINDS.has(kind)) throw new DashboardError(400, "Unknown image type.");
  const extension = UPLOAD_TYPES.get(file.contentType);
  if (!extension) throw new DashboardError(400, "Please upload a JPG, PNG or WebP image.");
  if (file.data.length === 0) throw new DashboardError(400, "That file is empty.");
  if (file.data.length > MAX_UPLOAD_BYTES) throw new DashboardError(400, "That image is too large (8 MB at most).");
  const name = `${kind}-${Date.now()}.${extension}`;
  const result = await app.ghl.uploadMedia({ data: file.data, fileName: name, name, contentType: file.contentType }, { flow: "dashboard-upload", email });
  if (!result.url) throw new DashboardError(503, "We couldn't store that image right now. Please try again in a minute.");
  await recordEvent(app.db, email, "image_uploaded", { kind });
  return { url: result.url };
}
