import type { Config } from "../config.ts";

export interface FeedService {
  /** Sends fields to the Google Apps Script "free feed". Never throws: Make ignored failures here too. */
  send(fields: Record<string, string>): Promise<boolean>;
}

export function createFeedService(
  config: Pick<Config, "FEED_URL" | "FEED_SECRET">,
  fetchImpl: typeof fetch = fetch,
): FeedService {
  return {
    async send(fields) {
      if (!config.FEED_URL || !config.FEED_SECRET) return false;
      try {
        const body = new URLSearchParams({ secret: config.FEED_SECRET, ...fields });
        const response = await fetchImpl(config.FEED_URL, {
          method: "POST",
          body,
          signal: AbortSignal.timeout(40_000),
        });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
