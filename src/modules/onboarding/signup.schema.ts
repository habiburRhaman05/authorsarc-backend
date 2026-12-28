import { z } from "zod";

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
  style: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Pick a website style").default("classic"),
  tagline: text(120),
  extra: text(1500),
}).superRefine((value, ctx) => {
  if (value.mode !== "published") return;
  if (value.bookTitle === "") ctx.addIssue({ code: "custom", path: ["bookTitle"], message: "Your book title is required" });
});

export type Signup = z.infer<typeof signupSchema>;
