import { asc, eq } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { reviews } from "../../db/schema.ts";
import { findAuthorByLocation } from "../authors/authors.repository.ts";
import { tierOf } from "../plans/plans.access.ts";

/** Public reviews of an author's books, for the praise sections of their GHL site. */
export async function publicReviews(app: AppContext, locationId: string) {
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId)) return undefined;
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author || author.cancelledAt) return undefined;
  // Reviews are a Momentum feature: on a Foundation plan the site's reviews section stays hidden (empty list).
  if (tierOf(author) !== "momentum") return { reviews: [] };
  const rows = await app.db.select().from(reviews).where(eq(reviews.authorEmail, author.email)).orderBy(asc(reviews.sortOrder), asc(reviews.id));
  return { reviews: rows.map((row) => ({ quote: row.quote, name: row.name, source: row.source ?? "", rating: row.rating ?? 0 })) };
}
