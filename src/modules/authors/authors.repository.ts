import { and, eq, ne, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { authorEvents, authors, type Author, type AuthorValues } from "../../db/schema.ts";

export async function getAuthor(db: Db, email: string): Promise<Author | undefined> {
  const rows = await db.select().from(authors).where(eq(authors.email, email)).limit(1);
  return rows[0];
}

export async function findAuthorByContact(db: Db, contactId: string): Promise<Author | undefined> {
  if (contactId === "") return undefined;
  const rows = await db.select().from(authors).where(eq(authors.contactId, contactId)).limit(1);
  return rows[0];
}

export async function findAuthorByLocation(db: Db, locationId: string): Promise<Author | undefined> {
  const rows = await db.select().from(authors).where(eq(authors.locationId, locationId)).limit(1);
  return rows[0];
}

/** Every column back to empty, then the given values. Matches Make's "AddRecord with overwrite". */
/** The raw sign-up form (`signup`) is never blanked: it is the author's original submission. */
export function blankAuthor(): Required<Omit<AuthorValues, "signup" | "customDomain" | "domainStatus" | "planInterval" | "planTier" | "adminManaged" | "seriesEnabled">> {
  return {
    name: null, contactId: null, locationId: null, status: null, billingStatus: null,
    title: null, subtitle: null, description: null, bio: null, tagline: null, genre: null,
    publisher: null, template: null, isbn: null, asin: null, amazonLink: null, bookStatus: null,
    website: null, facebook: null, instagram: null, twitter: null, tiktok: null, youtube: null, goodreads: null, logoUrl: null, extra: null, error: null,
    aiText: null, coverUrl: null, coverFinal: null, cover3d: null, photoUrl: null,
    trialStartAt: null, trialEndAt: null, cancelledAt: null, buildState: {},
  };
}

export async function replaceAuthor(db: Db, email: string, values: AuthorValues): Promise<void> {
  const full = { ...blankAuthor(), ...values };
  await db
    .insert(authors)
    .values({ email, ...full })
    .onConflictDoUpdate({ target: authors.email, set: { ...full, updatedAt: sql`now()` } });
}

export async function updateAuthor(db: Db, email: string, patch: AuthorValues): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  await db.update(authors).set({ ...patch, updatedAt: sql`now()` }).where(eq(authors.email, email));
}

export async function listTrialAuthorsWithContact(db: Db): Promise<Author[]> {
  return db
    .select()
    .from(authors)
    .where(and(eq(authors.billingStatus, "trial"), isNotNull(authors.contactId), ne(authors.contactId, "")))
    .limit(200);
}

export async function listUnpaidAuthorsWithContact(db: Db): Promise<Author[]> {
  return db
    .select()
    .from(authors)
    .where(
      and(
        isNotNull(authors.contactId),
        ne(authors.contactId, ""),
        sql`coalesce(${authors.billingStatus}, '') not in ('active', 'pending')`,
      ),
    )
    .limit(200);
}

export async function recordEvent(
  db: Db,
  email: string,
  kind: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  await db.insert(authorEvents).values({ email, kind, detail: detail ?? null });
}
