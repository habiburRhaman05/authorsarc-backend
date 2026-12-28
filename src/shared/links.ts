import { createHmac, timingSafeEqual } from "node:crypto";

export const normEmail = (value: unknown): string => (typeof value === "string" ? value.trim().toLowerCase() : "");

/**
 * Signed-link token. Same scheme Make used: HMAC-SHA256 of the lower-cased, trimmed email,
 * hex encoded, first 32 characters. Keeps links already sent in emails working.
 */
export function linkToken(email: string, secret: string): string {
  return createHmac("sha256", secret).update(normEmail(email)).digest("hex").slice(0, 32);
}

export function verifyLinkToken(email: unknown, token: unknown, secret: string): boolean {
  const normalised = normEmail(email);
  if (normalised === "" || typeof token !== "string" || token.length !== 32) return false;
  const expected = Buffer.from(linkToken(normalised, secret));
  const received = Buffer.from(token);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export function accountUrl(baseUrl: string, email: string, secret: string): string {
  const e = encodeURIComponent(normEmail(email));
  return `${baseUrl.replace(/\/$/, "")}/account?e=${e}&t=${linkToken(email, secret)}`;
}

const SOCIAL_HOME: Record<string, (handle: string) => string> = {
  "social facebook": (h) => `https://www.facebook.com/${h}`,
  "social instagram": (h) => `https://www.instagram.com/${h}`,
  "social x": (h) => `https://x.com/${h}`,
  "social tiktok": (h) => `https://www.tiktok.com/@${h}`,
  "social youtube": (h) => `https://www.youtube.com/@${h}`,
  "social goodreads": (h) => `https://www.goodreads.com/${h}`,
};

/**
 * Authors type social links many ways: "https://…", "www.facebook.com/me", "facebook.com/me", "@me" or "me".
 * The site needs a full https link, so every form becomes one. Anything that is not a link or a handle stays as typed.
 */
export function socialUrl(label: string, value: string): string {
  const v = value.trim();
  if (v === "") return "";
  if (/^https?:\/\//i.test(v)) return v.replace(/^http:\/\//i, "https://");
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(v)) return `https://${v}`;
  const handle = /^@?([A-Za-z0-9._-]{1,60})$/.exec(v)?.[1];
  const home = SOCIAL_HOME[label.toLowerCase()];
  return handle && home ? home(handle) : v;
}
