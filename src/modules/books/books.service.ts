import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { books } from "../../db/schema.ts";
import { amazonCover } from "../../integrations/book-lookup.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { recordEvent } from "../authors/authors.repository.ts";
import { bookSchema } from "./books.schema.ts";
import { syncBookValues } from "./books.sync.ts";
import { planIntervalOf } from "../plans/my-plan.service.ts";
import { affiliateLink, isAmazonUrl } from "../../shared/amazon.ts";
import { AppError } from "../../shared/errors.ts";

export const MAX_BOOKS = 50;

/** Monthly plan: up to 3 books. Yearly plan: no practical limit. */
export const MONTHLY_BOOK_LIMIT = 3;

export const bookLimitFor = (interval: string | undefined): number => (interval === "year" ? MAX_BOOKS : MONTHLY_BOOK_LIMIT);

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
    throw new AppError(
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
  if (!row) throw new AppError(404, "Book not found.");
  await syncBookValues(app, email);
  return row;
}

export async function deleteBook(app: AppContext, email: string, id: number): Promise<void> {
  const rows = await app.db.delete(books).where(and(eq(books.id, id), eq(books.authorEmail, email))).returning({ id: books.id, featured: books.featured });
  if (rows.length === 0) throw new AppError(404, "Book not found.");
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
  if (!target) throw new AppError(404, "Book not found.");
  await app.db.update(books).set({ featured: false }).where(and(eq(books.authorEmail, email), eq(books.featured, true)));
  const [row] = await app.db.update(books).set({ featured: true, updatedAt: app.now() }).where(and(eq(books.id, id), eq(books.authorEmail, email))).returning();
  await recordEvent(app.db, email, "book_featured", { id });
  const sync = await syncBookValues(app, email, { applyFeatured: true });
  return { book: row, synced: !sync.error };
}
