import { eq } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { books } from "../../db/schema.ts";
import { findUser, issueSetupToken } from "../auth/auth.service.ts";
import { getAuthor, updateAuthor } from "../authors/authors.repository.ts";
import { handleIntake } from "./intake.service.ts";
import type { Signup } from "./signup.schema.ts";
import { affiliateLink } from "../../shared/amazon.ts";
import { AppError } from "../../shared/errors.ts";
import { normEmail } from "../../shared/links.ts";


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
  if (existingUser?.passwordHash || (existingUser && existingUser.role !== "author")) {
    throw new AppError(409, "An account already exists for this email. Please log in.");
  }
  if (existingAuthor && existingAuthor.status !== "pending_checkout") {
    throw new AppError(409, "This email is already signed up. Please log in, or contact support for a new login link.");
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
