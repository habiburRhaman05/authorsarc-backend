import { and, count, desc, eq, gt, ilike, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { media, siteContent, type Media } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";
import { logActivity } from "../activity/activity.service.ts";
import { trashStart } from "../content/pages.service.ts";
import type { MediaKind, StoredFile } from "./media.files.ts";

/** The media library: which pictures and videos there are, what they are called and where they are used. */

const PER_PAGE = 40;

export const mediaDetails = z.object({ name: z.string().trim().min(1).max(120), alt: z.string().trim().max(300) });

/** Which editable pages show a file, in the live version or in a draft. */
async function usage(app: AppContext): Promise<(url: string) => string[]> {
  const rows = await app.db.select().from(siteContent);
  const pages = rows.map((row) => ({ key: row.key, text: JSON.stringify([row.draft, row.published]) }));
  return (url) => pages.filter((page) => page.text.includes(JSON.stringify(url))).map((page) => page.key);
}

const view = (row: Media, usedIn: string[]) => ({
  id: row.id, url: row.url, kind: row.kind, name: row.name, alt: row.alt, size: row.size, width: row.width, height: row.height,
  createdBy: row.createdBy, createdAt: row.createdAt, usedIn,
});

export async function listMedia(app: AppContext, filter: { q: string; kind: string; page: number }) {
  const like = `%${filter.q.trim().slice(0, 80).replace(/[\\%_]/g, "\\$&")}%`;
  const where = and(
    isNull(media.deletedAt),
    filter.q.trim() ? or(ilike(media.name, like), ilike(media.alt, like)) : undefined,
    filter.kind === "image" || filter.kind === "video" ? eq(media.kind, filter.kind satisfies MediaKind) : undefined,
  );
  const page = Math.max(1, Math.floor(filter.page));
  const [rows, [total], usedIn] = await Promise.all([
    app.db.select().from(media).where(where).orderBy(desc(media.createdAt), desc(media.id)).limit(PER_PAGE).offset((page - 1) * PER_PAGE),
    app.db.select({ n: count() }).from(media).where(where),
    usage(app),
  ]);
  const n = total?.n ?? 0;
  return { media: rows.map((row) => view(row, usedIn(row.url))), total: n, page, pages: Math.max(1, Math.ceil(n / PER_PAGE)) };
}

const pixels = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 20_000 ? n : null;
};

export async function addMedia(app: AppContext, file: StoredFile, dimensions: { width?: unknown; height?: unknown }, by: string) {
  const [row] = await app.db.insert(media)
    .values({ url: file.url, kind: file.kind, name: file.name, size: file.size, width: pixels(dimensions.width), height: pixels(dimensions.height), createdBy: by, createdAt: app.now() })
    .returning();
  await logActivity(app, { by, area: "website", action: "media.added", target: file.name });
  return { media: view(row as Media, []) };
}

async function change(app: AppContext, id: number, values: Partial<Media>, deleted = false) {
  const [row] = await app.db.update(media).set(values).where(and(eq(media.id, id), deleted ? isNotNull(media.deletedAt) : isNull(media.deletedAt))).returning();
  if (!row) throw new AppError(404, "This file is no longer in the library.");
  return { media: view(row, (await usage(app))(row.url)) };
}

export const updateMedia = (app: AppContext, id: number, details: z.output<typeof mediaDetails>) => change(app, id, details);

/** Takes a file out of the library, unless a page still shows it. It stays in GHL and can be put back. */
export async function removeMedia(app: AppContext, id: number, by: string) {
  const [row] = await app.db.select().from(media).where(and(eq(media.id, id), isNull(media.deletedAt))).limit(1);
  if (!row) throw new AppError(404, "This file is no longer in the library.");
  const usedIn = (await usage(app))(row.url);
  if (usedIn.length > 0) throw new AppError(409, "This file is still used on the website. Please replace it there first.", { code: "media_in_use" });
  const removed = await change(app, id, { deletedAt: app.now() });
  await logActivity(app, { by, area: "website", action: "media.removed", target: row.name });
  return removed;
}

export async function restoreMedia(app: AppContext, id: number, by: string) {
  const restored = await change(app, id, { deletedAt: null }, true);
  await logActivity(app, { by, area: "website", action: "media.restored", target: restored.media.name });
  return restored;
}

/** Removed in the last 30 days, newest first. */
export async function trashedMedia(app: AppContext) {
  const rows = await app.db.select().from(media).where(gt(media.deletedAt, trashStart(app))).orderBy(desc(media.deletedAt)).limit(100);
  return { media: rows.map((row) => ({ ...view(row, []), deletedAt: row.deletedAt })) };
}
