import { AppError } from "../errors.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/** Simple fixed-window limiter in memory. Call it with a key (visitor or account); it throws 429 above the limit. */
export function rateLimit(max: number, windowMs: number, message = "Too many tries. Please try again later."): (key: string) => void {
  const hits = new Map<string, { count: number; reset: number }>();
  return (key) => {
    const now = Date.now();
    const hit = hits.get(key);
    if (!hit || hit.reset < now) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { count: 1, reset: now + windowMs });
      return;
    }
    if (++hit.count > max) throw new AppError(429, message);
  };
}
