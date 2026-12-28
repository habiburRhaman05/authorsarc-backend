import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { siteContent, siteContentVersions, type SiteContent } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";
import { keyMatches } from "../../shared/http/request.ts";
import { logActivity } from "../activity/activity.service.ts";
import { cleanContent, CONTENT_KEYS, isPageId, type ContentData, type ContentKey } from "./content.input.ts";
import { checkPage, livePageIds, requirePage } from "./pages.service.ts";

/*
 * Website content: save a draft, look at it, publish it. Visitors only ever get what was published.
 * What is stored is only what differs from the texts built into the website, so {} means "the original texts".
 */

const KEEP_VERSIONS = 30;
const PREVIEW_MS = 2 * 60 * 60_000;

const rowOf = async (app: AppContext, key: ContentKey): Promise<SiteContent | undefined> =>
  (await app.db.select().from(siteContent).where(eq(siteContent.key, key)).limit(1))[0];

export async function getContent(app: AppContext, key: ContentKey) {
  if (isPageId(key)) await requirePage(app, key);
  const [row, versions] = await Promise.all([
    rowOf(app, key),
    app.db
      .select({ id: siteContentVersions.id, publishedBy: siteContentVersions.publishedBy, publishedAt: siteContentVersions.publishedAt })
      .from(siteContentVersions).where(eq(siteContentVersions.key, key)).orderBy(desc(siteContentVersions.id)).limit(KEEP_VERSIONS),
  ]);
  return {
    key,
    data: row?.draft ?? row?.published ?? {},
    hasDraft: Boolean(row?.draft),
    revision: row?.revision ?? 0,
    updatedBy: row?.updatedBy ?? null,
    updatedAt: row?.updatedAt ?? null,
    publishedBy: row?.publishedBy ?? null,
    publishedAt: row?.publishedAt ?? null,
    versions,
  };
}

type Change = Partial<Pick<SiteContent, "draft" | "published" | "publishedBy" | "publishedAt" | "updatedBy" | "updatedAt">>;
type Tx = Pick<AppContext["db"], "update" | "insert" | "delete" | "select">;

/** Applies a change only if nobody else changed the page since it was opened. */
async function change(tx: Tx, key: ContentKey, revision: unknown, values: Change): Promise<void> {
  const changed = await tx
    .update(siteContent).set({ ...values, revision: sql`${siteContent.revision} + 1` })
    .where(and(eq(siteContent.key, key), eq(siteContent.revision, Number.isSafeInteger(revision) ? (revision as number) : -1)))
    .returning({ key: siteContent.key });
  if (changed.length === 0) throw new AppError(409, "Someone else changed this page in the meantime. Please reload to see their version.", { code: "content_changed" });
}

async function saveDraftData(app: AppContext, key: ContentKey, data: ContentData, revision: unknown, by: string) {
  if (isPageId(key)) await checkPage(app, key, data);
  await app.db.insert(siteContent).values({ key }).onConflictDoNothing();
  const live = (await rowOf(app, key))?.published ?? {};
  await change(app.db, key, revision, { draft: isDeepStrictEqual(data, live) ? null : data, updatedBy: by, updatedAt: app.now() });
  return getContent(app, key);
}

export const saveDraft = (app: AppContext, key: ContentKey, input: Record<string, unknown>, by: string) =>
  saveDraftData(app, key, cleanContent(input["data"]), input["revision"], by);

/** The live version stays; the saved changes are dropped. */
export async function discardDraft(app: AppContext, key: ContentKey, input: Record<string, unknown>, by: string) {
  await change(app.db, key, input["revision"], { draft: null, updatedBy: by, updatedAt: app.now() });
  return getContent(app, key);
}

/** Puts an earlier version into the draft. It goes live only when it is published. */
export async function restoreVersion(app: AppContext, key: ContentKey, input: Record<string, unknown>, by: string) {
  const id = input["versionId"];
  const [version] = Number.isSafeInteger(id)
    ? await app.db.select().from(siteContentVersions).where(and(eq(siteContentVersions.id, id as number), eq(siteContentVersions.key, key))).limit(1)
    : [];
  if (!version) throw new AppError(404, "This version is no longer kept.");
  return saveDraftData(app, key, version.data, input["revision"], by);
}

export async function publish(app: AppContext, key: ContentKey, input: Record<string, unknown>, by: string) {
  if (isPageId(key)) await requirePage(app, key);
  await app.db.transaction(async (tx) => {
    const [row] = await tx.select().from(siteContent).where(eq(siteContent.key, key)).limit(1);
    if (!row?.draft) throw new AppError(400, "There is nothing new to publish.");
    // The revision check also covers the row read above: a newer draft has a newer revision.
    await change(tx, key, input["revision"] === row.revision ? row.revision : -1, { published: row.draft, draft: null, publishedBy: by, publishedAt: app.now() });
    await tx.insert(siteContentVersions).values({ key, data: row.draft, publishedBy: by, publishedAt: app.now() });
    const [oldest] = await tx
      .select({ id: siteContentVersions.id }).from(siteContentVersions)
      .where(eq(siteContentVersions.key, key)).orderBy(desc(siteContentVersions.id)).offset(KEEP_VERSIONS - 1).limit(1);
    if (oldest) await tx.delete(siteContentVersions).where(and(eq(siteContentVersions.key, key), lt(siteContentVersions.id, oldest.id)));
  });
  await logActivity(app, { by, area: key === "pricing" || key === "templates" ? "plans" : "website", action: "content.published", target: key });
  return getContent(app, key);
}

/* ---------- What the website reads ---------- */

const signature = (app: AppContext, expires: number) =>
  createHmac("sha256", app.config.LINK_SECRET).update(`content-preview:${expires}`).digest("base64url");

/** A pass to see the drafts on the website for two hours. */
export function previewToken(app: AppContext) {
  const expires = app.now().getTime() + PREVIEW_MS;
  return { token: `${expires}.${signature(app, expires)}` };
}

function mayPreview(app: AppContext, token: string): boolean {
  const [expires = "", given = ""] = token.split(".");
  return /^\d{10,15}$/.test(expires) && Number(expires) > app.now().getTime() && keyMatches(signature(app, Number(expires)), given);
}

export async function websiteContent(app: AppContext, token?: string) {
  if (token !== undefined && !mayPreview(app, token)) throw new AppError(403, "This preview has ended. Please open a new one.");
  const [rows, pageIds] = await Promise.all([app.db.select().from(siteContent), livePageIds(app)]);
  const shown = (row: SiteContent | undefined) => (token !== undefined ? row?.draft : undefined) ?? row?.published;
  const of = (key: ContentKey) => shown(rows.find((r) => r.key === key)) ?? {};
  const pages = pageIds.map((id) => ({ id, data: shown(rows.find((r) => r.key === id)) })).filter((page) => page.data);
  return { pages, content: Object.fromEntries(CONTENT_KEYS.map((key) => [key, of(key)])) };
}
