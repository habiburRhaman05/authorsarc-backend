import { asc, eq } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { books } from "../../db/schema.ts";
import { getAuthor, recordEvent } from "../authors/authors.repository.ts";
import { overridesSignupBook, customValueMap, FEATURED_LABELS } from "../site/site-values.service.ts";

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
