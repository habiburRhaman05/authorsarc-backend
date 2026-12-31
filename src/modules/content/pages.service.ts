import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { siteContent, siteContentVersions, sitePages, type SitePage } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";
import { logActivity } from "../activity/activity.service.ts";
import { can } from "../auth/auth.roles.ts";
import { cleanContent, permissionFor, type ContentData, type ContentKey, type PageId } from "./content.input.ts";

/*
 * Pages the team made themselves: create, take offline, trash, restore. Their texts, drafts and versions are ordinary
 * website content under the id of the page (content.service.ts).
 */

const MAX_PAGES = 100;
const TRASH_DAYS = 30;
/** What was removed after this can still be brought back. */
export const trashStart = (app: AppContext): Date => new Date(app.now().getTime() - TRASH_DAYS * 86_400_000);

/** Addresses the website already uses. */
const TAKEN = new Set([
  "3d-book-mockup", "6x9temp", "admin", "api", "aria", "assets", "books", "builder", "building", "choose-plan", "contact", "dashboard", "edit-site", "faq", "fonts", "free-resources", "get-started", "home",
  "how-it-works", "index", "isbn-barcode", "login", "logout", "our-story", "owner", "preview", "pricing", "privacy-policy", "reviews", "set-password", "sneak-peek", "templates", "testimonials",
]);

const detailsOf = (data: ContentData | null | undefined): { title: string; slug: string; inMenu: boolean } => {
  const page = (data?.["page"] ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return { title: text(page["title"]), slug: text(page["slug"]), inMenu: page["inMenu"] === true };
};

const pageRow = async (app: AppContext, id: PageId): Promise<SitePage | undefined> => (await app.db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1))[0];

export async function requirePage(app: AppContext, id: PageId): Promise<void> {
  const row = await pageRow(app, id);
  if (!row) throw new AppError(404, "This page does not exist any more.");
  if (row.deletedAt) throw new AppError(404, "This page is in the trash. Bring it back to edit it.");
}

/** Every page needs a name and an address nobody else has. */
async function checkDetails(app: AppContext, id: PageId | null, data: ContentData): Promise<void> {
  const { title, slug } = detailsOf(data);
  if (!title) throw new AppError(400, "Please give the page a name.");
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 60) throw new AppError(400, "The address can only have small letters, numbers and dashes.");
  if (TAKEN.has(slug)) throw new AppError(409, "Your website already uses this address. Please choose another one.", { code: "address_taken" });
  const others = await app.db.select({ id: sitePages.id, draft: siteContent.draft, published: siteContent.published })
    .from(sitePages).innerJoin(siteContent, eq(siteContent.key, sitePages.id)).where(isNull(sitePages.deletedAt));
  if (others.some((other) => other.id !== id && [other.draft, other.published].some((version) => detailsOf(version).slug === slug))) {
    throw new AppError(409, "Another page already has this address. Please choose another one.", { code: "address_taken" });
  }
}

export async function checkPage(app: AppContext, id: PageId, data: ContentData): Promise<void> {
  await requirePage(app, id);
  await checkDetails(app, id, data);
}

/** A new page starts as a draft with the sections it was sent with. */
export async function createPage(app: AppContext, input: Record<string, unknown>, by: string) {
  const data = cleanContent(input["data"]);
  await checkDetails(app, null, data);
  if ((await app.db.$count(sitePages, isNull(sitePages.deletedAt))) >= MAX_PAGES) throw new AppError(400, `A website can have ${MAX_PAGES} pages of your own.`);
  const id: PageId = `page-${randomBytes(4).toString("hex")}`;
  await app.db.transaction(async (tx) => {
    await tx.insert(sitePages).values({ id, createdBy: by, createdAt: app.now() });
    await tx.insert(siteContent).values({ key: id, draft: data, revision: 1, updatedBy: by, updatedAt: app.now() });
  });
  await logActivity(app, { by, area: "website", action: "page.created", target: detailsOf(data).title });
  return { id };
}

const contentOf = async (app: AppContext, id: PageId) => (await app.db.select().from(siteContent).where(eq(siteContent.key, id)).limit(1))[0];

/** Visitors no longer see the page; what they saw stays as its draft. */
export async function takeOffline(app: AppContext, id: PageId, by: string) {
  await requirePage(app, id);
  const row = await contentOf(app, id);
  if (!row?.published) throw new AppError(400, "This page is not on the website.");
  const changed = await app.db.update(siteContent)
    .set({ published: null, draft: row.draft ?? row.published, revision: row.revision + 1, updatedBy: by, updatedAt: app.now() })
    .where(and(eq(siteContent.key, id), eq(siteContent.revision, row.revision))).returning({ key: siteContent.key });
  if (changed.length === 0) throw new AppError(409, "Someone else changed this page in the meantime. Please try again.", { code: "content_changed" });
  await logActivity(app, { by, area: "website", action: "page.offline", target: detailsOf(row.published).title });
  return { ok: true };
}

export async function trashPage(app: AppContext, id: PageId, by: string) {
  await requirePage(app, id);
  await app.db.update(sitePages).set({ deletedAt: app.now(), deletedBy: by }).where(eq(sitePages.id, id));
  const row = await contentOf(app, id);
  await logActivity(app, { by, area: "website", action: "page.trashed", target: detailsOf(row?.draft ?? row?.published).title });
  return { ok: true };
}

/** Back as it was: a page that was live is live again. */
export async function untrashPage(app: AppContext, id: PageId, by: string) {
  const page = await pageRow(app, id);
  if (!page?.deletedAt || page.deletedAt < trashStart(app)) throw new AppError(404, "This page is no longer in the trash.");
  const row = await contentOf(app, id);
  for (const version of [row?.published, row?.draft]) if (version) await checkDetails(app, id, version);
  await app.db.update(sitePages).set({ deletedAt: null, deletedBy: null }).where(eq(sitePages.id, id));
  await logActivity(app, { by, area: "website", action: "page.restored", target: detailsOf(row?.draft ?? row?.published).title });
  return { ok: true };
}

/** Daily: what has been in the trash for more than 30 days is gone for good. */
export async function emptyTrash(app: AppContext): Promise<number> {
  const old = await app.db.select({ id: sitePages.id }).from(sitePages).where(and(isNotNull(sitePages.deletedAt), lt(sitePages.deletedAt, trashStart(app))));
  const ids = old.map((page) => page.id);
  if (ids.length === 0) return 0;
  await app.db.transaction(async (tx) => {
    await tx.delete(siteContentVersions).where(inArray(siteContentVersions.key, ids));
    await tx.delete(siteContent).where(inArray(siteContent.key, ids));
    await tx.delete(sitePages).where(inArray(sitePages.id, ids));
  });
  app.log.info({ pages: ids.length }, "trash emptied");
  return ids.length;
}

export const livePageIds = async (app: AppContext): Promise<string[]> =>
  (await app.db.select({ id: sitePages.id }).from(sitePages).where(isNull(sitePages.deletedAt)).orderBy(sitePages.createdAt, sitePages.id)).map((page) => page.id);

/** State of everything that can be edited, the team's own pages, and the pages in the trash. */
export async function siteOverview(app: AppContext, role: string) {
  const [rows, pages] = await Promise.all([app.db.select().from(siteContent), app.db.select().from(sitePages).orderBy(desc(sitePages.createdAt), sitePages.id)]);
  const states = rows.map((row) => ({
    key: row.key, hasDraft: Boolean(row.draft), isLive: Boolean(row.published), updatedBy: row.updatedBy, updatedAt: row.updatedAt, publishedBy: row.publishedBy, publishedAt: row.publishedAt,
  }));
  const view = (page: SitePage) => {
    const row = rows.find((r) => r.key === page.id);
    return { id: page.id, ...detailsOf(row?.draft ?? row?.published), liveSlug: detailsOf(row?.published).slug, deletedAt: page.deletedAt, deletedBy: page.deletedBy };
  };
  return {
    states: states.filter((state) => can(role, permissionFor(state.key as ContentKey)) && !pages.some((page) => page.id === state.key && page.deletedAt)),
    pages: pages.filter((page) => !page.deletedAt).map(view),
    trash: pages.filter((page) => page.deletedAt && page.deletedAt >= trashStart(app)).map(view),
  };
}
