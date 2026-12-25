import type { GhlOAuth } from "./ghl/oauth.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import type { GhlPort } from "./ghl/api.ts";
import type { AiService } from "./services/ai.ts";
import type { BookService } from "./services/books.ts";
import type { FeedService } from "./services/feed.ts";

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
