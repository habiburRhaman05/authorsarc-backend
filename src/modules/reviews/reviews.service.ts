import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { reviews } from "../../db/schema.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { recordEvent } from "../authors/authors.repository.ts";
import { reviewSchema } from "./reviews.schema.ts";
import { AppError } from "../../shared/errors.ts";

export const MAX_REVIEWS = 30;

export async function listReviews(app: AppContext, email: string) {
  return app.db.select().from(reviews).where(eq(reviews.authorEmail, email)).orderBy(asc(reviews.sortOrder), asc(reviews.id));
}

export async function createReview(app: AppContext, email: string, input: z.infer<typeof reviewSchema>) {
  await authorOf(app, email);
  const existing = await app.db.select({ id: reviews.id }).from(reviews).where(eq(reviews.authorEmail, email));
  if (existing.length >= MAX_REVIEWS) throw new AppError(403, `You can have up to ${MAX_REVIEWS} reviews.`);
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
  if (!row) throw new AppError(404, "Review not found.");
  return row;
}

export async function deleteReview(app: AppContext, email: string, id: number): Promise<void> {
  const rows = await app.db.delete(reviews).where(and(eq(reviews.id, id), eq(reviews.authorEmail, email))).returning({ id: reviews.id });
  if (rows.length === 0) throw new AppError(404, "Review not found.");
  await recordEvent(app.db, email, "review_deleted", { id });
}
