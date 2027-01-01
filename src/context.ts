import type { Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import type { AiService } from "./integrations/ai.ts";
import type { BookService } from "./integrations/book-lookup.ts";
import type { FeedService } from "./integrations/feed.ts";
import type { GhlPort } from "./integrations/ghl/api.ts";
import type { GhlOAuth } from "./integrations/ghl/oauth.ts";

export interface Logger {
  info(object: Record<string, unknown> | string, message?: string): void;
  warn(object: Record<string, unknown> | string, message?: string): void;
  error(object: Record<string, unknown> | string, message?: string): void;
}

export const JOBS = {
  trialBuild: "trial-build",
  siteActive: "site-active",
  installValues: "install-values",
  cover3d: "cover-3d",
  expireTrials: "expire-trials",
  cleanupUnpaid: "cleanup-unpaid",
  /** The author's plan level changed (Foundation <-> Momentum): pause or resume Momentum features. */
  tierChanged: "tier-changed",
  /** Fan-club email series values in GHL: on/off gate, and the texts re-filled with new author fields. */
  emailSync: "email-sync",
  /** Someone used a free tool on the website: their contact, tag and count in the CRM. */
  resourceContact: "resource-contact",
  /** A reader left their email in the "Buy my book" pop-up of an author's website: their contact in that author's CRM. */
  bookClick: "book-click",
  /** Once a day: each author's Amazon clicks on their contact in the AuthorsARC CRM. */
  bookClickTotals: "book-click-totals",
} as const;

export type JobName = (typeof JOBS)[keyof typeof JOBS];

export interface JobQueue {
  enqueue(name: JobName, data: Record<string, unknown>): Promise<void>;
}

/** How long the build waits for things GHL does on its own (sub-account creation, site template). */
export interface Timing {
  pollMs: number;
  locationTimeoutMs: number;
  customValuesTimeoutMs: number;
  funnelTimeoutMs: number;
}

export const DEFAULT_TIMING: Timing = {
  pollMs: 5_000,
  locationTimeoutMs: 5 * 60_000,
  customValuesTimeoutMs: 3 * 60_000,
  funnelTimeoutMs: 2 * 60_000,
};

export interface AppContext {
  config: Config;
  /** Our own GHL app (agency OAuth). Absent in tests. */
  oauth?: GhlOAuth;
  db: Db;
  ghl: GhlPort;
  ai: AiService;
  books: BookService;
  feed: FeedService;
  queue: JobQueue;
  log: Logger;
  timing: Timing;
  now: () => Date;
  fetch: typeof fetch;
}

export async function pollUntil<T>(
  attempt: () => Promise<T | undefined>,
  options: { intervalMs: number; timeoutMs: number },
): Promise<T | undefined> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const result = await attempt();
    if (result !== undefined) return result;
    if (Date.now() + options.intervalMs > deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs));
  }
}
