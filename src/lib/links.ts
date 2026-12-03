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
