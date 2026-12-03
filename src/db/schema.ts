import { bigserial, boolean, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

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
