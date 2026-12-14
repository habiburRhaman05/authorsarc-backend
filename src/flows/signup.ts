import { z } from "zod";
import type { AppContext } from "../context.ts";
import { eq } from "drizzle-orm";
import { findUser, issueSetupToken, setupTokenValid } from "../auth/auth.ts";
import { getAuthor, updateAuthor } from "../db/authors.ts";
import { books, type Author } from "../db/schema.ts";
import { normEmail } from "../lib/links.ts";
import { handleIntake } from "./intake.ts";
import { affiliateLink } from "../lib/amazon.ts";

const text = (max: number) => z.string().trim().max(max).default("");

/** What the get-started form sends (field names match the website form). */
export const signupSchema = z.object({
  mode: z.enum(["published", "prepublished"]).default("published"),
  fullName: z.string().trim().min(2, "Please enter your full name").max(80, "That name is a little long"),
  email: z.string().trim().max(200, "That email is too long").email("That email address doesn't look right"),
  phone: text(30).refine(
    (v) => v === "" || (/^\+?[\d\s().-]+$/.test(v) && /^\d{7,15}$/.test(v.replace(/\D/g, ""))),
    "Enter a valid phone number with 7-15 digits",
  ),
  bio: text(1500).refine((v) => v.length >= 40, "Tell us a little more - at least 40 characters"),
  website: text(300),
  facebook: text(300),
  instagram: text(300),
  twitter: text(300),
  tiktok: text(300),
  youtube: text(300),
  goodreads: text(300),
  bookTitle: text(160),
  subtitle: text(200),
  genre: text(80),
  publisher: text(120),
  publicationDate: text(20),
  expectedDate: text(20),
  isbn: text(20),
  amazonUrl: text(500),
  description: text(2500),
  shortDescription: text(400),
  style: z.enum(["classic", "creative", "minimalist", "modern", "bold", "literary", "minimal"]).default("classic"),
  tagline: text(120),
  extra: text(1500),
}).superRefine((value, ctx) => {
  if (value.mode !== "published") return;
  if (value.bookTitle === "") ctx.addIssue({ code: "custom", path: ["bookTitle"], message: "Your book title is required" });
});
export type Signup = z.infer<typeof signupSchema>;

export interface UploadedFile {
  data: Uint8Array;
  fileName: string;
  contentType: string;
}

const ALLOWED_IMAGES = new Set(["image/jpeg", "image/png"]);

async function upload(app: AppContext, email: string, kind: string, file: UploadedFile | undefined): Promise<string | undefined> {
  if (!file || file.data.length === 0 || !ALLOWED_IMAGES.has(file.contentType)) return undefined;
  try {
    const safeName = `${kind}-${Date.now()}.${file.contentType === "image/png" ? "png" : "jpg"}`;
    const result = await app.ghl.uploadMedia(
      { data: file.data, fileName: safeName, name: safeName, contentType: file.contentType },
      { flow: "signup", email },
    );
    return result.url;
  } catch (error) {
    app.log.warn({ message: String(error), kind }, "signup image upload failed (continuing without it)");
    return undefined;
  }
}

export class SignupConflict extends Error {}

/**
 * The get-started form: stores the author as "pending checkout" (all fields kept), adds their first
 * book, and returns a one-time setup token (build progress + choosing a password).
 * An email that already has a paid account or a login cannot be signed up again (no take-over).
 */
export async function handleSignup(
  app: AppContext,
  input: Signup,
  files: { photo?: UploadedFile | undefined; cover?: UploadedFile | undefined; backCover?: UploadedFile | undefined; logo?: UploadedFile | undefined } = {},
): Promise<{ email: string; token: string; style: string }> {
  const email = normEmail(input.email);
  const [existingUser, existingAuthor] = await Promise.all([findUser(app.db, email), getAuthor(app.db, email)]);
  if (existingUser?.passwordHash || existingUser?.role === "owner") {
    throw new SignupConflict("An account already exists for this email. Please log in.");
  }
  if (existingAuthor && existingAuthor.status !== "pending_checkout") {
    throw new SignupConflict("This email is already signed up. Please log in, or contact support for a new login link.");
  }
  const [photoUrl, coverUrl, backCoverUrl, logoUrl] = await Promise.all([
    upload(app, email, "photo", files.photo),
    upload(app, email, "cover", files.cover),
    upload(app, email, "back-cover", files.backCover),
    upload(app, email, "logo", files.logo),
  ]);

  const result = await handleIntake(app, {
    name: input.fullName,
    email,
    phone: input.phone,
    bio: input.bio,
    isbn: input.isbn,
    notes: input.extra,
    genre: input.genre,
    book_title: input.bookTitle,
    tagline: input.tagline,
    x: input.twitter,
    website: input.website,
    facebook: input.facebook,
    instagram: input.instagram,
    subtitle: input.subtitle,
    style: input.style,
    publisher: input.publisher,
    amazon_link: input.amazonUrl,
    status: input.mode === "prepublished" ? "pre" : "pub",
    description: input.description,
    release_date: input.expectedDate,
    pub_date: input.publicationDate,
    photo_data: photoUrl ?? "",
    cover_data: coverUrl ?? "",
  });
  if (!result.handled) throw new Error("signup was not accepted");

  await updateAuthor(app.db, email, {
    signup: { ...input, email, photoUrl: photoUrl ?? "", coverUrl: coverUrl ?? "", backCoverUrl: backCoverUrl ?? "", logoUrl: logoUrl ?? "", submittedAt: app.now().toISOString() },
    tiktok: input.tiktok || null,
    youtube: input.youtube || null,
    goodreads: input.goodreads || null,
    logoUrl: logoUrl ?? null,
  });
  const title = input.bookTitle.trim();
  await app.db.delete(books).where(eq(books.authorEmail, email));
  if (title !== "") {
    await app.db.insert(books).values({
      authorEmail: email,
      title,
      subtitle: input.subtitle || null,
      isbn: input.isbn || null,
      amazonUrl: input.amazonUrl ? await affiliateLink(input.amazonUrl, { title, isbn: input.isbn }, app.config.AFFILIATE_TAG) : null,
      coverUrl: coverUrl ?? null,
      backCoverUrl: backCoverUrl ?? null,
      description: input.description || null,
      shortDescription: input.shortDescription || null,
      genre: input.genre || null,
      status: input.mode === "prepublished" ? "preorder" : "published",
      releaseDate: (input.mode === "prepublished" ? input.expectedDate : input.publicationDate) || null,
    });
  }
  const token = await issueSetupToken(app.db, email, { role: "author", name: input.fullName, now: app.now() });
  return { email, token, style: input.style };
}

export type BuildStage = "unknown" | "waiting_payment" | "building" | "ready" | "error";

/** Steps of the site build, in order, with the wording shown to the author. */
const STEPS: Array<{ key: string; label: string }> = [
  { key: "record", label: "Payment confirmed" },
  { key: "locate-sub-account", label: "Creating your author account" },
  { key: "content", label: "Writing your website text" },
  { key: "write-values", label: "Adding your book to your site" },
  { key: "cover-3d", label: "Making your 3D book cover" },
  { key: "preview-link", label: "Preparing your website preview" },
  { key: "author-login", label: "Setting up your login" },
  { key: "tag-website-ready", label: "Finishing up" },
];

export interface BuildStatus {
  stage: BuildStage;
  percent: number;
  steps: Array<{ label: string; done: boolean }>;
  /** Only returned when the caller proves they own the email (signed token). */
  previewUrl?: string | undefined;
}

function isReady(author: Author): boolean {
  const done = author.buildState.done ?? [];
  if (done.includes("tag-website-ready")) return true;
  // Authors built before this backend existed have no step list.
  return author.status === "content_ready" && done.length === 0 && author.billingStatus !== "pending";
}

export async function buildStatus(
  app: AppContext,
  emailRaw: string,
  token: string | undefined,
  options: { sessionEmail?: string | undefined } = {},
): Promise<BuildStatus & { hasPassword?: boolean }> {
  const email = normEmail(emailRaw);
  const author = email === "" ? undefined : await getAuthor(app.db, email);
  const none = STEPS.map((step) => ({ label: step.label, done: false }));
  if (!author) return { stage: "unknown", percent: 0, steps: none };

  const owner = setupTokenValid(await findUser(app.db, email), token, app.now()) || options.sessionEmail === email;
  if (author.status === "pending_checkout") return { stage: "waiting_payment", percent: 0, steps: none };
  if (isReady(author)) {
    return {
      stage: "ready",
      percent: 100,
      steps: STEPS.map((step) => ({ label: step.label, done: true })),
      previewUrl: owner ? author.buildState.previewUrl : undefined,
    };
  }
  const done = new Set(author.buildState.done ?? []);
  const steps = STEPS.map((step, index) => ({ label: step.label, done: done.has(step.key) || index === 0 }));
  const percent = Math.min(95, Math.round((steps.filter((step) => step.done).length / steps.length) * 100));
  return { stage: author.status === "error" ? "error" : "building", percent, steps };
}
