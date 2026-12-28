import { randomBytes } from "node:crypto";
import { pollUntil, type AppContext } from "../../context.ts";
import type { Author, BuildState } from "../../db/schema.ts";
import type { BookFacts } from "../../integrations/book-lookup.ts";
import { getAuthor, recordEvent, replaceAuthor, updateAuthor } from "../authors/authors.repository.ts";
import { syncBookValues } from "../books/books.sync.ts";
import { makeCover3d } from "./cover-3d.service.ts";
import type { OnboardingInput } from "./onboarding.input.ts";
import { writePageLinks } from "../site/page-links.service.ts";
import { writeAuthorValues } from "../site/site-values.service.ts";
import { addDays, todayIn } from "../../shared/dates.ts";
import { accountUrl } from "../../shared/links.ts";
import { aiPart, amazonAffiliateLink, extractAsin } from "../../shared/text.ts";

const nz = (value: string): string | null => (value === "" ? null : value);

/** Same prompt Make used, so the website copy stays the same. */
export function copyPrompt(input: OnboardingInput, facts: BookFacts): string {
  const g = facts.google;
  const o = facts.openLibrary;
  return (
    "You write website copy for an independent author. Use ONLY the facts below. Do not invent awards, sales numbers, reviews, quotes, locations or biographical details. Tone: warm, clear, professional, US English.\n" +
    `Author name: ${input.fullName}\n` +
    `Genre: ${input.genre}\n` +
    `Author bio (from the author): ${input.bio}\n` +
    `Book title: ${input.bookTitle}\n` +
    `Book subtitle: ${input.subtitle}\n` +
    `Book description (from the author): ${input.description}\n` +
    `Author tagline (from the author, may be empty): ${input.tagline}\n` +
    `Extra notes: ${input.extra}\n` +
    "Reference facts from a public book database (may be empty; use them only when they agree with the author text, never contradict the author):\n" +
    `  categories: ${g.categories} | publisher: ${g.publisher} | published: ${g.publishedDate} | pages: ${g.pageCount}\n` +
    `  database description: ${g.description}\n` +
    "Reference facts from Open Library (free book database; may be empty; same rules):\n" +
    `  publisher: ${o.publisher} | published: ${o.publishDate} | pages: ${o.pages}\n` +
    `  subjects: ${o.subjects}\n` +
    `  description: ${o.description}\n\n` +
    "Output EXACTLY seven parts separated by the three characters ||| and nothing else (no labels, no numbering, no markdown, no quotes around parts):\n" +
    "1) a one-line author tagline under 90 characters\n" +
    "2) a short author bio of 2 to 3 sentences\n" +
    "3) a long author bio of 2 to 3 short paragraphs separated by <br><br>\n" +
    "4) a one-sentence book blurb under 160 characters\n" +
    "5) four short book highlights separated by the | character\n" +
    "6) a meta description for the website under 155 characters\n" +
    "7) the book description rewritten as 2 to 4 short, well-written paragraphs separated by <br><br>. Base it on the author's own description and the reference facts. Keep every fact the author gave and add nothing new. Remove emoji, bullet symbols, hashtags, markdown and repeated phrases. Plain text only."
  );
}

/** Cover choice order (same as Make): the author's own cover, Open Library, Google Books, Amazon, placeholder. */
export function chooseCover(input: OnboardingInput, asin: string, facts: BookFacts): string {
  if (input.coverImage !== "") return input.coverImage;
  const isbn = input.isbn.replaceAll("-", "");
  if (facts.openLibraryCover) return `https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg`;
  if (facts.google.thumbnail !== "") return facts.google.thumbnail;
  if (asin.length === 10) return `https://m.media-amazon.com/images/P/${asin}.01.LZZZZZZZ.jpg`;
  return "https://placehold.co/600x900/e9eeeb/7d8a84?text=Book+Cover";
}

export interface TrialBuildOutcome {
  status: "built" | "skipped";
  reason?: string;
}

interface StepOptions {
  /** A fatal step stops the build (and the queue retries it). A non-fatal step records a warning and moves on. */
  fatal: boolean;
}

/**
 * Trial build: everything that happens after the author saves their card.
 * Each finished step is saved, so a retry resumes where the last attempt stopped.
 */
export async function runTrialBuild(app: AppContext, jobId: string, input: OnboardingInput): Promise<TrialBuildOutcome> {
  const email = input.email;
  if (input.contactId === "" || email === "") return { status: "skipped", reason: "missing contact id or email" };

  const existing = await getAuthor(app.db, email);
  const resuming = existing?.buildState.jobId === jobId;
  const notBuiltYet = !existing?.status || existing.status === "survey_received" || existing.status === "error";
  if (!resuming && !notBuiltYet) return { status: "skipped", reason: `already ${existing?.status}` };

  const state: BuildState = resuming && existing ? { ...existing.buildState } : { jobId, done: [], warnings: [] };
  state.done ??= [];
  state.warnings ??= [];
  const ctx = { flow: "trial-build", email };

  const save = async (): Promise<void> => updateAuthor(app.db, email, { buildState: state });

  const step = async (name: string, options: StepOptions, run: () => Promise<void>): Promise<void> => {
    if (state.done?.includes(name)) return;
    try {
      await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordEvent(app.db, email, "build_step_failed", { step: name, message, fatal: options.fatal });
      if (options.fatal) throw error;
      // Non-fatal: remember it, keep going, and leave the step "not done" so a job retry tries it again.
      const warning = `${name}: ${message}`;
      if (!state.warnings?.includes(warning)) state.warnings?.push(warning);
      app.log.warn({ email, step: name, message }, "non-fatal build step failed");
      await save();
      return;
    }
    state.done?.push(name);
    await save();
  };

  const asin = extractAsin(input.amazonUrl);
  const amazonLink = input.amazonUrl.trim() !== "" ? amazonAffiliateLink(asin, input.isbn, input.bookTitle) : "";
  const bookStatus = input.bookStatus.toLowerCase().includes("pre") ? "prepublished" : "published";

  // 1. Store the author as "in trial" (replaces the stored record, like Make's AddRecord with overwrite).
  await step("record", { fatal: true }, async () => {
    const trialStart = todayIn(app.config.TIMEZONE, app.now());
    await replaceAuthor(app.db, email, {
      name: nz(input.fullName),
      contactId: input.contactId,
      status: "survey_received",
      billingStatus: "trial",
      bio: nz(input.bio),
      asin: nz(asin),
      isbn: nz(input.isbn),
      extra: nz(input.extra),
      genre: nz(input.genre),
      title: nz(input.bookTitle),
      tagline: nz(input.tagline),
      twitter: nz(input.x),
      website: nz(input.website),
      coverUrl: nz(input.coverImage),
      facebook: nz(input.facebook),
      photoUrl: nz(input.authorPhoto),
      subtitle: nz(input.subtitle),
      template: input.style,
      instagram: nz(input.instagram),
      publisher: nz(input.publisher),
      amazonLink: nz(amazonLink),
      bookStatus,
      description: nz(input.description),
      trialStartAt: trialStart,
      trialEndAt: addDays(trialStart, 14),
      buildState: { jobId, done: [], warnings: [] },
      // Keep a sub-account the owner already linked (buyer paid with a different email).
      locationId: existing?.locationId ?? null,
    });
    await recordEvent(app.db, email, "trial_started", { trialStart });
  });

  // 2. Wait for GHL to create the author's sub-account (SaaS), checking every few seconds.
  // A sub-account linked by hand (owner, when the buyer paid with a different email) wins over the email search.
  await step("locate-sub-account", { fatal: true }, async () => {
    const linked = (await getAuthor(app.db, email))?.locationId ?? "";
    if (linked !== "") {
      await updateAuthor(app.db, email, { status: "location_created" });
      return;
    }
    const locationId = await pollUntil(() => app.ghl.findLocationByEmail(email, ctx), {
      intervalMs: app.timing.pollMs,
      timeoutMs: app.timing.locationTimeoutMs,
    });
    if (!locationId) throw new Error("The author's sub-account was not found in GHL yet");
    await updateAuthor(app.db, email, { status: "location_created", locationId });
  });

  // 3. Book data + AI website copy + cover choice.
  await step("content", { fatal: true }, async () => {
    const facts = await app.books.lookup(input.isbn, input.bookTitle);
    const answer = await app.ai.writeCopy(copyPrompt(input, facts));
    const aiOk = answer !== null && answer.split("|||").length >= 6;
    if (!aiOk) state.warnings?.push("ai-fallback");
    await updateAuthor(app.db, email, {
      status: "content_ready",
      error: aiOk ? null : "ai-fallback",
      aiText: aiOk ? answer : null,
      coverFinal: chooseCover(input, asin, facts),
    });
  });

  await step("tag-trial-started", { fatal: true }, async () => {
    await app.ghl.addTags(input.contactId, ["trial-started"], ctx);
  });

  const fresh = async (): Promise<Author> => {
    const author = await getAuthor(app.db, email);
    if (!author) throw new Error("Author record disappeared during the build");
    return author;
  };

  // 4. Put the author's content into their site (custom values).
  await step("write-values", { fatal: true }, async () => {
    const author = await fresh();
    if (!author.locationId) throw new Error("No sub-account on the author record");
    await writeAuthorValues(app, author, author.locationId, { newSite: true });
  });

  // 5. 3D cover (needs the OpenAI key; a failure never blocks the site, same as Make).
  await step("cover-3d", { fatal: false }, async () => {
    const result = await makeCover3d(app, email);
    if (!result.ok) throw new Error(result.message);
  });

  // 6. Link the contact to the site preview (or to the account page until the site page exists).
  // Books from the dashboard/sign-up into "Book 1 Title", ... custom values (created if missing).
  await step("book-values", { fatal: false }, async () => {
    const result = await syncBookValues(app, email);
    if (result.error && result.error !== "no sub-account yet") throw new Error(result.error);
  });

  await step("preview-link", { fatal: false }, async () => {
    const author = await fresh();
    const locationId = author.locationId ?? "";
    const pageIds = await pollUntil(
      async () => {
        const ids = await app.ghl.listFunnelPageIds(locationId, ctx);
        return ids.length > 0 ? ids : undefined;
      },
      { intervalMs: app.timing.pollMs, timeoutMs: app.timing.funnelTimeoutMs },
    );
    const link = pageIds?.[0]
      ? `https://sites.leadconnectorhq.com/preview/${pageIds[0]}`
      : accountUrl(app.config.PUBLIC_BASE_URL, email, app.config.LINK_SECRET);
    state.previewUrl = link;
    await app.ghl.updateContact(input.contactId, { companyName: link }, ctx);
  });

  // The template's menu and buttons open THIS site's pages (each site has its own page ids).
  await step("page-links", { fatal: false }, async () => {
    const author = await fresh();
    await writePageLinks(app, author.locationId ?? "", email);
  });

  // 7. Create the author's login and store the temporary password on the contact for the welcome email.
  await step("author-login", { fatal: false }, async () => {
    const author = await fresh();
    const password = `Aa1!${randomBytes(7).toString("hex")}`;
    const status = await app.ghl.createLocationAdminUser(
      {
        firstName: input.firstName || input.fullName,
        lastName: input.lastName || input.fullName,
        email,
        password,
        locationId: author.locationId ?? "",
      },
      ctx,
    );
    await app.ghl.updateContact(
      input.contactId,
      { customFields: [{ key: "temp_password", field_value: status < 300 ? password : "" }] },
      ctx,
    );
    await recordEvent(app.db, email, "author_login", { created: status < 300, status });
  });

  // 8. Send the author's data to the free feed (Google Apps Script). Failures are ignored.
  await step("feed", { fatal: false }, async () => {
    const author = await fresh();
    const pageIds = await app.ghl.listFunnelPageIds(author.locationId ?? "", ctx);
    const ai = author.aiText;
    const ok = ai !== null && ai !== "";
    await app.feed.send({
      mode: "put",
      email,
      page_ids: pageIds.join(","),
      author_name: input.fullName,
      author_tagline: ok ? aiPart(ai, 1) : input.tagline,
      author_bio_short: ok ? aiPart(ai, 2) : input.bio,
      author_bio_long: ok ? aiPart(ai, 3) : input.bio,
      book_blurb_short: ok ? aiPart(ai, 4) : input.description.slice(0, 160),
      book_highlights: ok ? aiPart(ai, 5) : "",
      meta_description: ok ? aiPart(ai, 6) : "",
      book_title: input.bookTitle,
      book_subtitle: input.subtitle,
      book_genre: input.genre,
      book_description_long: aiPart(ai, 7) || input.description,
      amazon_affiliate_url: amazonLink,
      book_cover_url: author.coverFinal ?? "",
      author_photo_url: author.photoUrl ?? "",
      book_status: bookStatus,
      social_facebook: input.facebook,
      social_instagram: input.instagram,
      social_x: input.x,
      social_website: input.website,
      site_active: "1",
    });
  });

  // 9. Tell GHL the site is ready (a GHL workflow sends the welcome email on this tag).
  await step("tag-website-ready", { fatal: true }, async () => {
    await app.ghl.addTags(input.contactId, ["website-ready"], ctx);
  });

  const aiFallback = state.warnings?.includes("ai-fallback") === true;
  await updateAuthor(app.db, email, { status: "content_ready", error: aiFallback ? "ai-fallback" : null });
  await recordEvent(app.db, email, "build_finished", { warnings: state.warnings ?? [] });
  return { status: "built" };
}

/** Called when the queue gives up on a build, so the author shows up as "error" (and can be re-run). */
export async function markBuildFailed(app: AppContext, email: string, message: string): Promise<void> {
  await updateAuthor(app.db, email, { status: "error", error: message.slice(0, 500) });
  await recordEvent(app.db, email, "build_failed", { message });
}
