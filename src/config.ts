import { z } from "zod";

const csv = (value: string): string[] =>
  value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === "" ? undefined : value.trim()));

const schema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:3001"),
  /** Private files (lead magnets): a folder on this server, never served by nginx. Moves to private cloud storage at handover. */
  STORAGE_DIR: z.string().min(1).default("./storage"),

  DATABASE_URL: z.string().min(1),

  GHL_AGENCY_PIT: z.string().min(1),
  /** Optional location-level PIT for the main AuthorsARC sub-account (contacts, tags, media). */
  GHL_MAIN_LOCATION_PIT: optionalString,
  GHL_COMPANY_ID: z.string().min(1),
  GHL_MAIN_LOCATION_ID: z.string().min(1),
  GHL_BASE_URL: z.string().url().default("https://services.leadconnectorhq.com"),
  /** off = reads only, test = writes only for GHL_TEST_EMAILS, live = all writes. */
  GHL_WRITES: z.enum(["off", "test", "live"]).default("off"),
  GHL_TEST_EMAILS: z.string().default("").transform(csv),
  /** pit = agency PIT everywhere | exchange = PIT -> per-location token | oauth = our app's agency token -> per-location token. */
  GHL_TOKEN_MODE: z.enum(["pit", "exchange", "oauth"]).default("pit"),
  /** Our own private GHL app (agency-level). Needed for GHL_TOKEN_MODE=oauth. */
  GHL_CLIENT_ID: optionalString,
  GHL_CLIENT_SECRET: optionalString,
  GHL_OAUTH_SCOPES: z
    .string()
    .default(
      "oauth.readonly oauth.write locations.readonly locations/customValues.readonly locations/customValues.write locations/customFields.readonly locations/customFields.write contacts.readonly contacts.write medias.readonly medias.write users.readonly users.write funnels/funnel.readonly funnels/page.readonly saas/location.read saas/location.write conversations.readonly conversations.write conversations/message.readonly conversations/message.write",
    ),
  /** Version id of the live app version (from the app's Install link). Defaults to the Client ID prefix. */
  GHL_APP_VERSION_ID: optionalString,
  GHL_OAUTH_AUTHORIZE_URL: z.string().url().default("https://marketplace.gohighlevel.com/oauth/chooselocation"),
  /** Protects /oauth/connect and /oauth/status. */
  ADMIN_KEY: optionalString,
  /** The website (Vercel). Used for login links sent to authors. */
  FRONTEND_URL: z.string().url().default("https://authorsarc.com"),
  /** Comma-separated website origins allowed to call /api (empty = any). */
  CORS_ORIGINS: optionalString,

  /** Optional shared key GHL/forms must send (?key=... or x-webhook-key header) on /hooks/* requests. */
  WEBHOOK_KEY: optionalString,

  LINK_SECRET: z.string().min(16),
  FEED_URL: optionalString,
  FEED_SECRET: optionalString,

  /** Google Gemini: used for the 3D cover (and website text when no OpenAI key). Optional. */
  GEMINI_API_KEY: optionalString,
  /** Where authors log in to their GHL sub-account (white-label domain if you have one). */
  GHL_APP_URL: z.string().url().default("https://app.gohighlevel.com"),
  GEMINI_IMAGE_MODEL: z.string().default("gemini-3.1-flash-image"),
  GEMINI_TEXT_MODEL: z.string().default("gemini-3.5-flash-lite"),
  OPENAI_API_KEY: optionalString,
  OPENAI_TEXT_MODEL: z.string().default("gpt-6-luna"),
  OPENAI_IMAGE_MODEL: z.string().default("gpt-image-2.5-sunburst"),

  /** Trial-expiry and 90-day cleanup only act on emails starting with this (Make parity). Empty = every author. */
  EXPIRE_EMAIL_PREFIX: z.string().default("rakibulhasan.octopidigital"),
  /** "on": the public plan list (website pricing) also offers the Momentum plans. Off until their features are live. */
  MOMENTUM_PUBLIC: z.enum(["on", "off"]).default("off"),
  CHECKOUT_URL: z.string().url().default("https://authorsarc.com/authorarc-foundation-base"),
  SUPPORT_EMAIL: z.string().default("plottwist@authorsarc.com"),
  /** Amazon affiliate tag added to every book link. */
  AFFILIATE_TAG: z.string().default("authorsarc-20"),
  TIMEZONE: z.string().default("America/New_York"),
});

export type Config = z.output<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    // Allow values wrapped in quotes in .env files.
    cleaned[key] = value === undefined ? undefined : value.replace(/^(["'])(.*)\1$/, "$2");
  }
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n  ${problems.join("\n  ")}`);
  }
  return parsed.data;
}

/** Neon "-pooler" hosts (pgbouncer) break job-queue locking, so the queue uses the direct host. */
export function directDatabaseUrl(url: string): string {
  return url.replace("-pooler.", ".");
}
