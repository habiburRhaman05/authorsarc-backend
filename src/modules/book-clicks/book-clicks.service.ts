import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { JOBS, type AppContext } from "../../context.ts";
import { authors, bookClicks, type Author } from "../../db/schema.ts";
import type { ContactFieldDef } from "../../integrations/ghl/api.ts";
import { isAmazonUrl } from "../../shared/amazon.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { str } from "../../shared/http/request.ts";
import { findAuthorByLocation, getAuthor } from "../authors/authors.repository.ts";
import { prepareSignupDelivery } from "../lead-magnet/downloads.service.ts";

/**
 * The "Buy my book" pop-up on an author's website. Every way out of it leads to Amazon:
 *  - "Keep me updated": the reader joins that author's reader list in the author's own sub-account, with the book they clicked
 *  - "No thanks": only the click is counted, without any reader details
 * AuthorsARC's own CRM gets the totals per author (syncBookClickTotals), never the readers: they signed up with the author.
 */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CLICK_TAG = "amazon-click";

/** On the reader's contact in the author's sub-account. */
const READER_FIELDS = {
  title: { key: "book_clicked", name: "Book Clicked", dataType: "TEXT" },
  link: { key: "amazon_link_clicked", name: "Amazon Link Clicked", dataType: "TEXT" },
  count: { key: "book_clicks", name: "Book Clicks", dataType: "NUMERICAL" },
  last: { key: "last_book_click", name: "Last Book Click", dataType: "DATE" },
} as const satisfies Record<string, ContactFieldDef>;

/** On the author's contact in the AuthorsARC CRM. */
const AUTHOR_FIELDS = {
  clicks: { key: "amazon_clicks", name: "Amazon Clicks", dataType: "NUMERICAL" },
  readers: { key: "readers_from_buy_button", name: "Readers From Buy Button", dataType: "NUMERICAL" },
  top: { key: "most_clicked_book", name: "Most Clicked Book", dataType: "TEXT" },
  last: { key: "last_amazon_click", name: "Last Amazon Click", dataType: "DATE" },
} as const satisfies Record<string, ContactFieldDef>;

const day = (date: Date): string => date.toISOString().slice(0, 10);

/** One click through to Amazon. With an email the reader also joins the author's list, in the background. */
export async function saveBookClick(app: AppContext, locationId: string, input: Record<string, unknown>): Promise<void> {
  const line = (key: string, max: number) => str(input[key]).trim().replace(/\s+/g, " ").slice(0, max);
  // Hidden field: answer bots as if it worked. Not "company": browsers autofill that, which lost real readers.
  if (line("aa_hp", 200)) return;
  const email = line("email", 201).toLowerCase();
  const firstName = line("firstName", 60);
  if (email) {
    if (!firstName) throw new AppError(400, "Enter your first name.");
    if (!EMAIL.test(email) || email.length > 200) throw new AppError(400, "Enter a valid email address.");
  }
  const author = /^[A-Za-z0-9]{8,40}$/.test(locationId) ? await findAuthorByLocation(app.db, locationId) : undefined;
  if (!author || author.cancelledAt) throw new AppError(404, "This form is not connected yet.");

  const link = str(input["link"]).trim();
  const [row] = await app.db.insert(bookClicks).values({
    authorEmail: author.email,
    bookTitle: line("bookTitle", 200) || author.title || "",
    link: link.length <= 1000 && isAmazonUrl(link) ? link : "",
    readerEmail: email || null,
    readerName: email ? firstName : null,
    at: app.now(),
  }).returning({ id: bookClicks.id });
  if (email) await app.queue.enqueue(JOBS.bookClick, { id: row!.id });
}

/** Background job: the reader's contact in the author's sub-account. Safe to run again. */
export async function syncBookClick(app: AppContext, id: number): Promise<void> {
  const [click] = await app.db.select().from(bookClicks).where(eq(bookClicks.id, id));
  if (!click?.readerEmail || click.savedAt) return;
  const author = await getAuthor(app.db, click.authorEmail);
  if (!author?.locationId || author.cancelledAt) return;
  const { locationId } = author;
  const ctx = { flow: "book-click", email: author.email };

  const mine = and(eq(bookClicks.authorEmail, author.email), eq(bookClicks.readerEmail, click.readerEmail));
  const [seen] = await app.db.select({ count: sql<number>`count(*)::int`, saved: sql<number>`count(${bookClicks.savedAt})::int` }).from(bookClicks).where(mine);
  // Joining (welcome emails, free book) happens once. Later clicks only update the book fields.
  const joins = !seen!.saved;
  const delivery = joins ? await freeBook(app, { ...author, locationId }, click.readerEmail, click.readerName ?? "") : undefined;

  const ids = await app.ghl.locationContactFields(locationId, Object.values(READER_FIELDS), ctx);
  const values: Array<[ContactFieldDef, string]> = [[READER_FIELDS.title, click.bookTitle], [READER_FIELDS.link, click.link], [READER_FIELDS.count, String(seen!.count)], [READER_FIELDS.last, day(click.at)]];
  const saved = await app.ghl.addSiteLead(locationId, {
    firstName: click.readerName ?? "",
    lastName: "",
    email: click.readerEmail,
    phone: "",
    source: "Website: buy button",
    tags: joins ? [CLICK_TAG, "fan-club", "website-form"] : [CLICK_TAG],
    note: "",
    customFields: [...values.filter(([, value]) => value !== "").map(([def, value]) => ({ id: ids[def.key]!, field_value: value })), ...(delivery?.customFields ?? [])],
  }, ctx);
  await app.db.update(bookClicks).set({ savedAt: app.now() }).where(eq(bookClicks.id, id));
  await delivery?.afterSave(saved.id, saved.tagsBefore).catch((error: unknown) => app.log.error({ ...ctx, message: errorMessage(error) }, "free book after a book click failed"));
}

/** The author's free book for new readers. A problem here must never lose the reader. */
async function freeBook(app: AppContext, author: Author & { locationId: string }, email: string, firstName: string) {
  try {
    return await prepareSignupDelivery(app, author, { email, firstName });
  } catch (error) {
    app.log.error({ flow: "book-click", email: author.email, message: errorMessage(error) }, "free book not prepared");
    return undefined;
  }
}

/** Daily job: how many buyers each author's website sent to Amazon, on the author's contact in the AuthorsARC CRM. Only numbers. */
export async function syncBookClickTotals(app: AppContext): Promise<{ updated: number; failed: number }> {
  const since = new Date(app.now().getTime() - 2 * 24 * 60 * 60_000);
  const rows = await app.db
    .select({ email: authors.email, contactId: authors.contactId, clicks: sql<number>`count(*)::int`, readers: sql<number>`count(distinct ${bookClicks.readerEmail})::int`, last: sql<string>`max(${bookClicks.at})` })
    .from(bookClicks).innerJoin(authors, eq(authors.email, bookClicks.authorEmail))
    .where(and(isNotNull(authors.contactId), isNull(authors.cancelledAt)))
    .groupBy(authors.email, authors.contactId)
    .having(sql`max(${bookClicks.at}) > ${since.toISOString()}::timestamptz`);
  let failed = 0;
  for (const row of rows) {
    const ctx = { flow: "book-click-totals", email: row.email };
    try {
      const [top] = await app.db.select({ title: bookClicks.bookTitle }).from(bookClicks).where(eq(bookClicks.authorEmail, row.email)).groupBy(bookClicks.bookTitle).orderBy(desc(sql`count(*)`), bookClicks.bookTitle).limit(1);
      const ids = await app.ghl.locationContactFields(app.ghl.mainLocationId, Object.values(AUTHOR_FIELDS), ctx);
      const values: Array<[ContactFieldDef, string]> = [[AUTHOR_FIELDS.clicks, String(row.clicks)], [AUTHOR_FIELDS.readers, String(row.readers)], [AUTHOR_FIELDS.top, top?.title ?? ""], [AUTHOR_FIELDS.last, day(new Date(row.last))]];
      const ok = await app.ghl.updateContact(row.contactId!, { customFields: values.filter(([, value]) => value !== "").map(([def, value]) => ({ id: ids[def.key]!, field_value: value })) }, ctx);
      if (!ok) throw new Error("GHL did not accept the update");
    } catch (error) {
      failed++;
      app.log.error({ ...ctx, message: errorMessage(error) }, "book click totals not saved");
    }
  }
  return { updated: rows.length - failed, failed };
}
