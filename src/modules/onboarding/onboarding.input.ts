import type { Author } from "../../db/schema.ts";
import { normEmail } from "../../shared/links.ts";
import { clean, firstOf, splitName } from "../../shared/text.ts";

/** Everything the trial build needs about an author, in plain strings (safe to store in a job). */
export interface OnboardingInput {
  contactId: string;
  email: string;
  fullName: string;
  firstName: string;
  lastName: string;
  amazonUrl: string;
  bookTitle: string;
  subtitle: string;
  isbn: string;
  description: string;
  bio: string;
  tagline: string;
  genre: string;
  publisher: string;
  style: string;
  bookStatus: string;
  extra: string;
  coverImage: string;
  authorPhoto: string;
  website: string;
  facebook: string;
  instagram: string;
  x: string;
}

type Body = Record<string, unknown>;

/** Reads the form-style payload GHL (and the old Make AC-2 scenario) sends to the onboarding webhook. */
export function parseOnboarding(body: Body): OnboardingInput {
  const fullName = clean(body["full_name"]);
  const name = splitName(fullName);
  return {
    contactId: clean(body["contact_id"]),
    email: normEmail(body["email"]),
    fullName,
    firstName: clean(body["first_name"]) || name.first,
    lastName: clean(body["last_name"]) || name.last,
    amazonUrl: clean(body["Amazon Book URL"]),
    bookTitle: clean(body["Book Title"]),
    subtitle: clean(body["Book Subtitle"]),
    isbn: clean(body["ISBN"]),
    description: clean(body["Book Description"]),
    bio: clean(body["Author Biography"]),
    tagline: clean(body["Tagline / Motto"]),
    genre: clean(body["Book Genre/Category"]),
    publisher: clean(body["Publisher Name"]),
    style: clean(body["Which website style do you want?"]) || clean(body["Choose Your Template"]) || "Classic",
    bookStatus: clean(body["Book Status"]),
    extra: clean(body["Additional Information"]),
    coverImage: firstOf(body["Book Cover Image"]).trim(),
    authorPhoto: firstOf(body["Author Photo"]).trim(),
    website: clean(body["website"]),
    facebook: clean(body["Facebook URL"]),
    instagram: clean(body["Instagram URL"]),
    x: clean(body["X"]),
  };
}

/** What the checkout step hands to the build, taken from the stored author (same fields Make posted). */
export function onboardingFromRecord(author: Author): OnboardingInput {
  const fullName = (author.name ?? "").trim();
  const name = splitName(fullName);
  return {
    contactId: author.contactId ?? "",
    email: author.email,
    fullName: author.name ?? "",
    firstName: name.first,
    lastName: name.last,
    amazonUrl: author.amazonLink ?? "",
    bookTitle: author.title ?? "",
    subtitle: author.subtitle ?? "",
    isbn: author.isbn ?? "",
    description: author.description ?? "",
    bio: author.bio ?? "",
    tagline: author.tagline ?? "",
    genre: author.genre ?? "",
    publisher: author.publisher ?? "",
    style: author.template ?? "",
    bookStatus: author.bookStatus ?? "",
    extra: author.extra ?? "",
    coverImage: author.coverUrl ?? "",
    authorPhoto: author.photoUrl ?? "",
    website: author.website ?? "",
    facebook: author.facebook ?? "",
    instagram: author.instagram ?? "",
    x: author.twitter ?? "",
  };
}
