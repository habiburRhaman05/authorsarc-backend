import { bigint, bigserial, boolean, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/** One row per author. Replaces the Make data store "authors" (key = lower-cased email). */
export const authors = pgTable(
  "authors",
  {
    email: text("email").primaryKey(),
    name: text("name"),
    contactId: text("contact_id"),
    locationId: text("location_id"),
    /** pending_checkout | survey_received | location_created | content_ready | error */
    status: text("status"),
    /** pending | trial | active | cancelled */
    billingStatus: text("billing_status"),
    title: text("title"),
    subtitle: text("subtitle"),
    description: text("description"),
    bio: text("bio"),
    tagline: text("tagline"),
    genre: text("genre"),
    publisher: text("publisher"),
    template: text("template"),
    isbn: text("isbn"),
    asin: text("asin"),
    amazonLink: text("amazon_link"),
    bookStatus: text("book_status"),
    website: text("website"),
    facebook: text("facebook"),
    instagram: text("instagram"),
    twitter: text("twitter"),
    tiktok: text("tiktok"),
    youtube: text("youtube"),
    goodreads: text("goodreads"),
    logoUrl: text("logo_url"),
    extra: text("extra"),
    error: text("error"),
    aiText: text("ai_text"),
    coverUrl: text("cover_url"),
    coverFinal: text("cover_final"),
    cover3d: text("cover_3d"),
    photoUrl: text("photo_url"),
    trialStartAt: date("trial_start_at", { mode: "string" }),
    trialEndAt: date("trial_end_at", { mode: "string" }),
    cancelledAt: date("cancelled_at", { mode: "string" }),
    /** Which build steps already finished, so a retried build resumes instead of restarting. */
    buildState: jsonb("build_state").$type<BuildState>().notNull().default({}),
    /** Everything the author typed into the get-started form (no files), as submitted. */
    signup: jsonb("signup").$type<Record<string, unknown>>(),
    /** Custom domain the author asked to connect (connected by the owner in GHL). */
    customDomain: text("custom_domain"),
    /** "month" or "year", read from the author's GHL SaaS subscription (decides the book limit). */
    planInterval: text("plan_interval"),
    /** "foundation" | "momentum": the plan level, read from the GHL SaaS plan title (or set by the owner). Unknown = Foundation. */
    planTier: text("plan_tier"),
    domainStatus: text("domain_status"),
    /** Set by the owner: access is managed by hand, so GHL plan messages never lock this author. */
    adminManaged: boolean("admin_managed").notNull().default(false),
    /** The author's fan-club email series (R05) is switched on. Sends only while Momentum too. */
    seriesEnabled: boolean("series_enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("authors_location_idx").on(table.locationId),
    index("authors_billing_idx").on(table.billingStatus),
  ],
);

export interface BuildState {
  jobId?: string;
  done?: string[];
  /** Where the author can preview their finished site. */
  previewUrl?: string;
  warnings?: string[];
}

export type Author = typeof authors.$inferSelect;
export type AuthorValues = Omit<typeof authors.$inferInsert, "email" | "createdAt" | "updatedAt">;

/** History per author: every state change, tag and build step. */
export const authorEvents = pgTable(
  "author_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    email: text("email").notNull(),
    kind: text("kind").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("author_events_email_idx").on(table.email, table.createdAt)],
);

/** Audit log of every call made to GoHighLevel (no request bodies, so no passwords). */
export const ghlCalls = pgTable(
  "ghl_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    flow: text("flow"),
    email: text("email"),
    method: text("method").notNull(),
    path: text("path").notNull(),
    status: integer("status"),
    ok: boolean("ok").notNull(),
    ms: integer("ms"),
    note: text("note"),
  },
  (table) => [index("ghl_calls_at_idx").on(table.at)],
);

/** Payment (checkout) link per GHL SaaS plan. GHL's API does not expose these, so we store them. */
export const planLinks = pgTable(
  "plan_links",
  {
    planId: text("plan_id").notNull(),
    /** "month" | "year" (GHL billing interval). */
    interval: text("interval").notNull().default("month"),
    paymentUrl: text("payment_url").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.planId, table.interval] })],
);

/** Our GHL app's agency tokens (encrypted, see ghl/oauth.ts). One row, id = 'agency'. */
export const ghlOauth = pgTable("ghl_oauth", {
  id: text("id").primaryKey(),
  companyId: text("company_id").notNull(),
  accessToken: text("access_token").notNull(),
  refreshToken: text("refresh_token").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  scopes: text("scopes"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Dashboard logins. role = a staff role (see auth/roles.ts) or "author" (their own site only). */
export const users = pgTable("users", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  email: text("email").notNull().unique(),
  role: text("role").notNull().default("author"),
  name: text("name"),
  phone: text("phone"),
  jobTitle: text("job_title"),
  photoUrl: text("photo_url"),
  /** scrypt hash ("scrypt$salt$hash"); null until the author sets a password. */
  passwordHash: text("password_hash"),
  /** sha256 of the one-time setup / reset token (sign-up or owner-issued reset). */
  setupTokenHash: text("setup_token_hash"),
  setupExpiresAt: timestamp("setup_expires_at", { withTimezone: true }),
  disabled: boolean("disabled").notNull().default(false),
  failedLogins: integer("failed_logins").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export type User = typeof users.$inferSelect;

/** Login sessions. Only the sha256 of the bearer token is stored. */
export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: bigint("user_id", { mode: "number" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("sessions_user_idx").on(table.userId)],
);

/** The author's catalog (dashboard "Books"). The first book comes from the get-started form. */
export const books = pgTable(
  "books",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    authorEmail: text("author_email").notNull(),
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    isbn: text("isbn"),
    amazonUrl: text("amazon_url"),
    coverUrl: text("cover_url"),
    backCoverUrl: text("back_cover_url"),
    description: text("description"),
    shortDescription: text("short_description"),
    genre: text("genre"),
    /** published | preorder | draft */
    status: text("status").notNull().default("published"),
    releaseDate: text("release_date"),
    sortOrder: integer("sort_order").notNull().default(0),
    /** The author's highlighted book: shown in the site hero and on the About the Book page. At most one per author. */
    featured: boolean("featured").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("books_author_idx").on(table.authorEmail, table.sortOrder)],
);
export type Book = typeof books.$inferSelect;

/** Praise for the author's books (dashboard "Reviews"), shown on the site the same way as the book list. */
export const reviews = pgTable(
  "reviews",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    authorEmail: text("author_email").notNull(),
    quote: text("quote").notNull(),
    name: text("name").notNull(),
    /** Who they are: "Books editor, The Quiet Shelf", "Goodreads reader"… */
    source: text("source"),
    /** 1–5 stars, or none. */
    rating: integer("rating"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("reviews_author_idx").on(table.authorEmail, table.sortOrder)],
);
export type Review = typeof reviews.$inferSelect;

/** The author's own text for each email of the fan-club series (R05). The GHL custom values hold the rendered copy. */
export const authorEmails = pgTable(
  "author_emails",
  {
    authorEmail: text("author_email").notNull(),
    /** "01" … "11" */
    key: text("key").notNull(),
    /** As the author wrote them, with fields like {first_name} or {book_title} still in place. */
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.authorEmail, table.key] })],
);
export type AuthorEmail = typeof authorEmails.$inferSelect;

/** The author's free book for fan-club signups (R09). One per author. The file lives in the private file store. */
export const leadMagnets = pgTable("lead_magnets", {
  authorEmail: text("author_email").primaryKey(),
  title: text("title").notNull().default(""),
  subtitle: text("subtitle").notNull().default(""),
  message: text("message").notNull().default(""),
  coverUrl: text("cover_url"),
  /** Key in the file store (random name), with the original name and size for the dashboard. */
  fileKey: text("file_key"),
  fileName: text("file_name"),
  fileSize: integer("file_size"),
  fileType: text("file_type"),
  /** Switched on by the author. Shown only while the author is on Momentum too. */
  active: boolean("active").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
export type LeadMagnet = typeof leadMagnets.$inferSelect;

/** One-time download codes for the lead magnet (R10). The code itself is stored only as a hash. */
export const downloadCodes = pgTable(
  "download_codes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    authorEmail: text("author_email").notNull(),
    locationId: text("location_id").notNull(),
    contactId: text("contact_id"),
    fanEmail: text("fan_email").notNull(),
    /** Random link token (in the download URL). */
    token: text("token").notNull().unique(),
    codeHash: text("code_hash").notNull(),
    /** new | used | expired | revoked */
    status: text("status").notNull().default("new"),
    attempts: integer("attempts").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    /** After a correct code, the same browser may download until this time (retries). */
    windowUntil: timestamp("window_until", { withTimezone: true }),
  },
  (table) => [index("download_codes_fan_idx").on(table.locationId, table.fanEmail), index("download_codes_author_idx").on(table.authorEmail, table.createdAt)],
);
export type DownloadCode = typeof downloadCodes.$inferSelect;

/** Every unlocked download (a correct code), for the counts. */
export const downloads = pgTable(
  "downloads",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    codeId: bigint("code_id", { mode: "number" }).notNull(),
    authorEmail: text("author_email").notNull(),
    contactId: text("contact_id"),
    ipHash: text("ip_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("downloads_author_idx").on(table.authorEmail, table.createdAt)],
);

/** Texts and settings of the AuthorsARC website. Only what differs from the texts built into the website is stored. */
export const siteContent = pgTable("site_content", {
  /** home | seo | settings (see modules/content) */
  key: text("key").primaryKey(),
  /** Saved but not live yet. null = nothing waiting. */
  draft: jsonb("draft").$type<Record<string, unknown>>(),
  published: jsonb("published").$type<Record<string, unknown>>(),
  /** Goes up on every change, so two people cannot overwrite each other without noticing. */
  revision: integer("revision").notNull().default(0),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  publishedBy: text("published_by"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
});
export type SiteContent = typeof siteContent.$inferSelect;

/** Everything that was ever live, newest kept (see KEEP_VERSIONS), so an earlier version can be brought back. */
export const siteContentVersions = pgTable(
  "site_content_versions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    key: text("key").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    publishedBy: text("published_by").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("site_content_versions_key_idx").on(table.key, table.id)],
);

/** Pages the team made themselves. Their texts are in site_content under the same id. */
export const sitePages = pgTable("site_pages", {
  /** page-xxxxxxxx */
  id: text("id").primaryKey(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** In the trash since then; gone for good after 30 days. */
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  deletedBy: text("deleted_by"),
});
export type SitePage = typeof sitePages.$inferSelect;

/** What the team did in the admin area (see modules/activity). */
export const staffActivity = pgTable(
  "staff_activity",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    email: text("email").notNull(),
    /** website | plans | authors | team */
    area: text("area").notNull(),
    action: text("action").notNull(),
    /** What it was done to: a page key, a file name, an email… */
    target: text("target").notNull().default(""),
  },
  (table) => [index("staff_activity_at_idx").on(table.at)],
);
export type StaffActivity = typeof staffActivity.$inferSelect;

/** Pictures and videos for the AuthorsARC website. The files are in AuthorsARC's GHL media storage; this is our list of them. */
export const media = pgTable(
  "media",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    url: text("url").notNull(),
    /** image | video */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    /** What the picture shows, offered wherever the picture is chosen. */
    alt: text("alt").notNull().default(""),
    size: integer("size").notNull(),
    width: integer("width"),
    height: integer("height"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Removed from the library. The file stays in GHL: nothing is ever deleted there. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [index("media_created_idx").on(table.createdAt)],
);
export type Media = typeof media.$inferSelect;

/** Who used the free tools on the website (see modules/resources), and how often. Copied to the contact in the CRM. */
export const resourceUses = pgTable(
  "resource_uses",
  {
    email: text("email").notNull(),
    /** 6x9-template | isbn-barcode | 3d-book-mockup */
    resource: text("resource").notNull(),
    name: text("name").notNull(),
    uses: integer("uses").notNull().default(0),
    firstAt: timestamp("first_at", { withTimezone: true }).notNull().defaultNow(),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull().defaultNow(),
    /** When they last said yes to emails in this tool's form. */
    consentAt: timestamp("consent_at", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.email, table.resource] })],
);

/** One click through to Amazon from an author's website. Reader details only when they asked for the author's updates. */
export const bookClicks = pgTable(
  "book_clicks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    authorEmail: text("author_email").notNull(),
    bookTitle: text("book_title").notNull(),
    link: text("link").notNull(),
    readerEmail: text("reader_email"),
    readerName: text("reader_name"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** When the reader's contact was saved in the author's sub-account. */
    savedAt: timestamp("saved_at", { withTimezone: true }),
  },
  (table) => [index("book_clicks_author_idx").on(table.authorEmail, table.at)],
);
