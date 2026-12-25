import { and, eq } from "drizzle-orm";
import { JOBS, type AppContext } from "../context.ts";
import { getAuthor, recordEvent, updateAuthor } from "../db/authors.ts";
import { authorEmails, type Author } from "../db/schema.ts";
import type { CustomValue } from "../ghl/api.ts";
import { todayIn } from "../lib/dates.ts";
import { accessOf, tierOf } from "./access.ts";
import { framedEmail, toEmailHtml, toEmailSubject, type AuthorFieldValues } from "./emailHtml.ts";
import { customValueMap } from "./installValues.ts";
import type { TierStep } from "./tiers.ts";

/**
 * Fan-club email series (R05).
 *
 * GHL does the sending: the workflow "AA Fan Series" starts when a contact gets the tag fan-club, checks the
 * custom value "AA Series On" before each email, and sends template "AA Email NN", which reads the custom values
 * "AA Email NN Subject" / "AA Email NN Body".
 * We only keep those custom values right: the author's text (filled in and made email-safe) and the on/off gate.
 */

export const EMAIL_KEYS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11"] as const;
export type EmailKey = (typeof EMAIL_KEYS)[number];
/** Day each email is sent, counted from the signup (the GHL workflow's waits). */
export const EMAIL_DAYS: Record<EmailKey, number> = { "01": 0, "02": 2, "03": 4, "04": 7, "05": 10, "06": 14, "07": 18, "08": 22, "09": 26, "10": 30, "11": 35 };
export const isEmailKey = (value: unknown): value is EmailKey => typeof value === "string" && (EMAIL_KEYS as readonly string[]).includes(value);

export const subjectName = (key: EmailKey) => `AA Email ${key} Subject`;
export const bodyName = (key: EmailKey) => `AA Email ${key} Body`;
export const GATE_NAME = "AA Series On";

const MAX_SUBJECT = 200;
const MAX_BODY = 50_000;

const button = (href: string, label: string) => `<p><a data-button href="${href}">${label}</a></p>`;

/** Starter text, written with our fields. Same wording as R05-email-content.md. */
export const STARTERS: Record<EmailKey, { topic: string; subject: string; body: string }> = {
  "01": {
    topic: "Welcome",
    subject: "Welcome to the fan club, {first_name}!",
    body:
      "<p>Hi {first_name},</p><p>Thank you for joining my fan club. It truly means a lot that you want to follow along.</p><p>Here's what you can look forward to:</p>" +
      "<ul><li>The stories behind my books</li><li>Sneak peeks before anyone else</li><li>News about new releases</li></ul>" +
      "<p>If you ever want to say hello, just hit reply. I read every message.</p>",
  },
  "02": {
    topic: "The story behind the book",
    subject: "How {book_title} began",
    body:
      "<p>Hi {first_name},</p><p>Every book starts with a small spark. For <strong>{book_title}</strong>, it was a single question I couldn't stop thinking about.</p>" +
      "<p>I carried that question for months before I wrote the first page. Over the next few emails, I'll share more about how it grew into the story it is today.</p>" +
      "<p>Do you remember what made you pick up the last book you loved? I'd love to hear.</p>",
  },
  "03": {
    topic: "A character I love",
    subject: "The character I can't stop thinking about",
    body:
      "<p>Hi {first_name},</p><p>Some characters arrive fully formed. Others take their time and surprise me along the way.</p>" +
      "<p>One of mine still surprises me now. They started as a minor role and slowly took over every scene they were in.</p>" +
      "<p>Do you have a favourite character from any book? Hit reply and tell me who.</p>",
  },
  "04": {
    topic: "How I write",
    subject: "A peek at my writing desk",
    body:
      "<p>Hi {first_name},</p><p>People often ask how I write. The honest answer: coffee, a lot of notes, and many drafts nobody will ever see.</p>" +
      "<p>I write most days, even if it's only a few lines. The first draft is for me. The second and third are for you.</p><p>Next time, I'll share a short excerpt.</p>",
  },
  "05": {
    topic: "An excerpt",
    subject: "A few pages, just for you",
    body:
      "<p>Hi {first_name},</p><p>As promised, here's a little taste of <strong>{book_title}</strong>.</p>" +
      "<p><em>[Paste a short excerpt here: two or three paragraphs that end on a question.]</em></p>" +
      "<p>If you'd like to keep reading, you'll find the book here:</p>" +
      button("{buy_link}", "Keep reading"),
  },
  "06": {
    topic: "Books that inspired me",
    subject: "The books that shaped my writing",
    body:
      "<p>Hi {first_name},</p><p>Every writer is a reader first. Here are a few books that changed the way I tell stories:</p>" +
      "<ul><li>[Book one] – for its unforgettable characters</li><li>[Book two] – for its world-building</li><li>[Book three] – for making me cry on a train</li></ul>" +
      "<p>What's on your nightstand right now?</p>",
  },
  "07": {
    topic: "A question for you",
    subject: "Can I ask you something?",
    body:
      "<p>Hi {first_name},</p><p>I'd love to know a little more about you. What kind of stories do you enjoy most?</p>" +
      "<p>Just hit reply with a sentence or two. Your answers really do help me decide what to write next.</p>",
  },
  "08": {
    topic: "My latest book",
    subject: "Have you read {book_title} yet?",
    body:
      "<p>Hi {first_name},</p><p>If you haven't picked up <strong>{book_title}</strong> yet, now is a great time.</p>" +
      "<p>It's the story I'm most proud of so far, and readers tell me they couldn't put it down.</p>" +
      button("{buy_link}", "Get the book"),
  },
  "09": {
    topic: "What's next",
    subject: "What I'm working on now",
    body:
      "<p>Hi {first_name},</p><p>I've started something new, and you're among the first to hear about it.</p>" +
      "<p>I can't share everything yet, but I can tell you it has [a hint about the next book]. As a fan club member, you'll get news and early peeks before anyone else.</p>",
  },
  "10": {
    topic: "Review request",
    subject: "A small favour, if you have a minute",
    body:
      "<p>Hi {first_name},</p><p>If you've read <strong>{book_title}</strong>, would you leave a short review? Even one sentence helps other readers find the book, and it means the world to me.</p>" +
      button("{buy_link}", "Leave a review") +
      "<p>Thank you, truly.</p>",
  },
  "11": {
    topic: "Thank you",
    subject: "Thank you for being here, {first_name}",
    body:
      "<p>Hi {first_name},</p><p>Over the past few weeks I've shared my stories, my process and a few secrets. Thank you for reading along.</p>" +
      "<p>From here on, I'll write when there's real news: new books, early peeks and special offers for fan club members.</p>" +
      "<p>You can always find everything on my website:</p>" +
      button("{website}", "Visit my website"),
  },
};

export class EmailError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ctxOf = (email: string) => ({ flow: "emails", email });
export const findValue = (list: CustomValue[], name: string) => list.find((entry) => entry.name.trim().toLowerCase() === name.toLowerCase());

/** The author's site address: the connected custom domain, else the preview link. */
function websiteOf(author: Author): string {
  if (author.customDomain && author.domainStatus === "connected") return `https://${author.customDomain}`;
  return author.buildState.previewUrl ?? "";
}

/** Author fields for the emails: live site values first (what the dashboard edits), our stored copy as fallback. */
export function authorFieldValues(author: Author, live: CustomValue[] | undefined): AuthorFieldValues {
  const stored = new Map(customValueMap(author).map((entry) => [entry.label, entry.value]));
  const value = (label: string) => (live ? findValue(live, label)?.value : undefined)?.trim() || stored.get(label)?.trim() || "";
  return {
    author_name: value("Author Name") || author.name || "",
    book_title: value("Book Title") || author.title || "",
    buy_link: value("Amazon Affiliate Url") || author.amazonLink || "",
    website: websiteOf(author),
  };
}

/** Whether GHL may send the series for this author: Momentum, switched on, not cancelled or locked. */
export function seriesShouldRun(app: AppContext, author: Author): boolean {
  if (tierOf(author) !== "momentum" || !author.seriesEnabled || author.cancelledAt) return false;
  return !accessOf(author, todayIn(app.config.TIMEZONE, app.now())).locked;
}

async function stored(app: AppContext, email: string) {
  const rows = await app.db.select().from(authorEmails).where(eq(authorEmails.authorEmail, email));
  return new Map(rows.map((row) => [row.key, row]));
}

export async function writeValue(app: AppContext, locationId: string, list: CustomValue[], name: string, value: string, email: string): Promise<boolean> {
  const existing = findValue(list, name);
  if (existing) {
    if ((existing.value ?? "") === value) return false;
    await app.ghl.updateCustomValue(locationId, existing.id, existing.name, value, ctxOf(email));
    existing.value = value;
    return true;
  }
  await app.ghl.createCustomValue(locationId, name, value, ctxOf(email));
  list.push({ id: "", name, value });
  return true;
}

/** A GHL value that still holds starter text pasted with our {fields} unfilled (e.g. from the snapshot). */
const hasUnfilledFields = (value: string | undefined) => /\{(first_name|last_name|full_name|email|author_name|book_title|buy_link|website)\}/.test(value ?? "");

/**
 * Brings the author's GHL values in line:
 *  - "AA Series On" = yes / no (seriesShouldRun)
 *  - every email the author saved is rewritten with today's author fields when `rerender` is set
 *  - an email the author never saved: written from the starter text only if GHL has none, or GHL's copy still has
 *    unfilled {fields}. Anything else in GHL is left as it is.
 * Safe to run any number of times. Returns the names it wrote.
 */
export async function syncEmails(app: AppContext, email: string, options: { rerender?: boolean } = {}): Promise<{ written: string[]; gate: "yes" | "no" } | undefined> {
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) return undefined;
  const list = await app.ghl.listCustomValues(author.locationId, ctxOf(email));
  if (!list) return undefined;
  const gate = seriesShouldRun(app, author) ? "yes" : "no";
  const written: string[] = [];
  if (await writeValue(app, author.locationId, list, GATE_NAME, gate, email)) written.push(GATE_NAME);
  // Email texts matter only while the author can use the series; a Foundation author's values are left alone.
  if (tierOf(author) === "momentum") {
    const values = authorFieldValues(author, list);
    const saved = await stored(app, email);
    for (const key of EMAIL_KEYS) {
      const row = saved.get(key);
      const subjectNow = findValue(list, subjectName(key))?.value;
      const bodyNow = findValue(list, bodyName(key))?.value;
      const fromStarter = !row && (subjectNow === undefined || bodyNow === undefined || hasUnfilledFields(subjectNow) || hasUnfilledFields(bodyNow));
      // rerender: rewrite all 11 with today's author fields (starter texts were filled in with the old ones too).
      if (!options.rerender && (row || !fromStarter)) continue;
      const source = row ?? STARTERS[key];
      if (await writeValue(app, author.locationId, list, subjectName(key), toEmailSubject(source.subject, values), email)) written.push(subjectName(key));
      if (await writeValue(app, author.locationId, list, bodyName(key), toEmailHtml(source.body, values), email)) written.push(bodyName(key));
    }
  }
  if (written.length > 0) await recordEvent(app.db, email, "emails_synced", { written, gate });
  return { written, gate };
}

/** Job: keeps the series values right after a plan change, a cancel, or a change to the author's name, book or links. */
export async function runEmailSync(app: AppContext, email: string, rerender: boolean) {
  return syncEmails(app, email, { rerender });
}

/** Plan level change: Foundation turns the gate off, Momentum turns it on again (the texts stay in GHL). */
export const EMAIL_SERIES_STEP: TierStep = {
  feature: "emails",
  async pause(app, author) {
    const result = await syncEmails(app, author.email);
    return result ? `series ${result.gate}` : "no site yet";
  },
  async resume(app, author) {
    const result = await syncEmails(app, author.email, { rerender: true });
    return result ? `series ${result.gate}` : "no site yet";
  },
};

// ---- Dashboard ----

async function momentumAuthor(app: AppContext, email: string): Promise<Author & { locationId: string }> {
  const author = await getAuthor(app.db, email);
  if (!author) throw new EmailError(404, "No author profile for this login.");
  if (!author.locationId) throw new EmailError(409, "Your website is still being built.");
  return author as Author & { locationId: string };
}

function emailView(key: EmailKey, source: { subject: string; body: string }, customized: boolean, values: AuthorFieldValues) {
  const subject = toEmailSubject(source.subject, values);
  const body = toEmailHtml(source.body, values);
  return {
    key,
    day: EMAIL_DAYS[key],
    topic: STARTERS[key].topic,
    subject: source.subject,
    body: source.body,
    customized,
    preview: framedEmail(subject, body, values.author_name),
  };
}

/** The Emails page: the 11 emails (author's text or the starter), with a ready preview, plus the series switch. */
export async function listEmails(app: AppContext, email: string) {
  const author = await momentumAuthor(app, email);
  // Make sure GHL has every value (first visit after an upgrade or for a new site). A GHL hiccup must not hide the page.
  let live: CustomValue[] | undefined;
  try {
    await syncEmails(app, email);
    live = await app.ghl.listCustomValues(author.locationId, ctxOf(email));
  } catch (error) {
    app.log.warn({ email, message: String(error) }, "emails: GHL sync failed, showing stored texts");
  }
  const values = authorFieldValues(author, live);
  const saved = await stored(app, email);
  return {
    seriesEnabled: author.seriesEnabled,
    running: seriesShouldRun(app, author),
    fields: values,
    emails: EMAIL_KEYS.map((key) => {
      const row = saved.get(key);
      return emailView(key, row ?? STARTERS[key], Boolean(row), values);
    }),
  };
}

function readInput(raw: unknown): { subject: string; body: string } {
  const input = (raw ?? {}) as Record<string, unknown>;
  const subject = typeof input["subject"] === "string" ? input["subject"].replace(/\s+/g, " ").trim() : "";
  const body = typeof input["body"] === "string" ? input["body"].trim() : "";
  if (subject === "") throw new EmailError(400, "Write a subject line.");
  if (subject.length > MAX_SUBJECT) throw new EmailError(400, `The subject is too long (${MAX_SUBJECT} characters max).`);
  if (body.replace(/<[^>]*>/g, "").trim() === "") throw new EmailError(400, "Write the email first.");
  if (body.length > MAX_BODY) throw new EmailError(400, "This email is too long.");
  return { subject, body };
}

/** Saves one email: our copy (as written) and the GHL values (filled in, email-safe). */
export async function saveEmail(app: AppContext, email: string, key: unknown, raw: unknown) {
  if (!isEmailKey(key)) throw new EmailError(404, "No such email.");
  const input = readInput(raw);
  const author = await momentumAuthor(app, email);
  const list = await app.ghl.listCustomValues(author.locationId, ctxOf(email));
  if (!list) throw new EmailError(409, "Your website is still being built.");
  const values = authorFieldValues(author, list);
  await writeValue(app, author.locationId, list, subjectName(key), toEmailSubject(input.subject, values), email);
  await writeValue(app, author.locationId, list, bodyName(key), toEmailHtml(input.body, values), email);
  const now = app.now();
  await app.db
    .insert(authorEmails)
    .values({ authorEmail: email, key, subject: input.subject, body: input.body, updatedAt: now })
    .onConflictDoUpdate({ target: [authorEmails.authorEmail, authorEmails.key], set: { subject: input.subject, body: input.body, updatedAt: now } });
  await recordEvent(app.db, email, "email_saved", { key });
  return emailView(key, input, true, values);
}

/** Back to the starter text. */
export async function resetEmail(app: AppContext, email: string, key: unknown) {
  if (!isEmailKey(key)) throw new EmailError(404, "No such email.");
  const author = await momentumAuthor(app, email);
  const list = await app.ghl.listCustomValues(author.locationId, ctxOf(email));
  if (!list) throw new EmailError(409, "Your website is still being built.");
  const values = authorFieldValues(author, list);
  await writeValue(app, author.locationId, list, subjectName(key), toEmailSubject(STARTERS[key].subject, values), email);
  await writeValue(app, author.locationId, list, bodyName(key), toEmailHtml(STARTERS[key].body, values), email);
  await app.db.delete(authorEmails).where(and(eq(authorEmails.authorEmail, email), eq(authorEmails.key, key)));
  await recordEvent(app.db, email, "email_reset", { key });
  return emailView(key, STARTERS[key], false, values);
}

const testHits = new Map<string, { count: number; reset: number }>();
/** Sends the email (as shown in the editor, or as saved) to the author's own address, through their GHL account. */
export async function sendTestEmail(app: AppContext, email: string, key: unknown, raw: unknown) {
  if (!isEmailKey(key)) throw new EmailError(404, "No such email.");
  const now = app.now().getTime();
  const hit = testHits.get(email);
  if (!hit || hit.reset < now) testHits.set(email, { count: 1, reset: now + 3_600_000 });
  else if (++hit.count > 10) throw new EmailError(429, "That's a lot of test emails. Please try again in an hour.");
  const author = await momentumAuthor(app, email);
  const saved = (await stored(app, email)).get(key);
  const input = raw && typeof raw === "object" && "subject" in raw ? readInput(raw) : (saved ?? STARTERS[key]);
  const list = await app.ghl.listCustomValues(author.locationId, ctxOf(email));
  const values = authorFieldValues(author, list);
  const subject = toEmailSubject(input.subject, values);
  const html = framedEmail(subject, toEmailHtml(input.body, values), values.author_name, false)
    // The author's own name stands in for the fan's.
    .replace(/\{\{contact\.(first_name|name)\}\}/g, (values.author_name.split(" ")[0] ?? "") || "there")
    .replace(/\{\{contact\.[a-z_]+\}\}/g, "");
  // The author as a contact in their own sub-account, tagged so no fan workflow picks them up.
  const { id: contactId } = await app.ghl.addSiteLead(
    author.locationId,
    { firstName: (author.name ?? "").split(" ")[0] ?? "", lastName: "", email, phone: "", source: "AuthorsARC test email", tags: ["aa-test-email"], note: "" },
    ctxOf(email),
  );
  await app.ghl.sendMessage(
    author.locationId,
    { contactId, type: "Email", subject: `[Test] ${subject.replace(/\{\{contact\.[a-z_]+\}\}/g, (values.author_name.split(" ")[0] ?? "") || "there")}`, text: "", html },
    ctxOf(email),
  );
  await recordEvent(app.db, email, "email_test_sent", { key });
  return { sentTo: email };
}

/** Series on / off. The gate in GHL follows at once. */
export async function setSeriesEnabled(app: AppContext, email: string, raw: unknown) {
  const enabled = (raw as Record<string, unknown> | undefined)?.["seriesEnabled"];
  if (typeof enabled !== "boolean") throw new EmailError(400, "Say whether the series is on or off.");
  await momentumAuthor(app, email);
  await updateAuthor(app.db, email, { seriesEnabled: enabled });
  await recordEvent(app.db, email, "series_switched", { enabled });
  const result = await syncEmails(app, email);
  return { seriesEnabled: enabled, running: result?.gate === "yes" };
}

/** After the author edits their name, book title or buy link: rewrite the saved emails with the new values. */
export const EMAIL_FIELD_LABELS = new Set(["Author Name", "Book Title", "Amazon Affiliate Url"]);
export async function queueEmailRefresh(app: AppContext, email: string) {
  await app.queue.enqueue(JOBS.emailSync, { email, rerender: true });
}
