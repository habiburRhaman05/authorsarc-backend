import { AppError } from "../../shared/errors.ts";
import type { Permission } from "../auth/auth.roles.ts";

/** The parts of the website that can be edited. Their fields and built-in texts live in the frontend (src/content). */
export const CONTENT_KEYS = ["contact", "faqs", "freeResources", "home", "howItWorks", "ourStory", "pricing", "pricingPage", "privacy", "reviews", "reviewsPage", "seo", "settings", "templates"] as const;
type FixedKey = (typeof CONTENT_KEYS)[number];
/** A page the team made themselves (table site_pages). */
export type PageId = `page-${string}`;
export type ContentKey = FixedKey | PageId;
export const isPageId = (value: string): value is PageId => /^page-[a-z0-9]{8}$/.test(value);
/** What is sold is for those who manage the plans; everything else for those who edit the website. */
export const permissionFor = (key: ContentKey): Permission => (key === "pricing" || key === "templates" ? "plans" : "content");
export type ContentData = Record<string, unknown>;

export function contentKey(value: string): ContentKey {
  if (!CONTENT_KEYS.includes(value as FixedKey) && !isPageId(value)) throw new AppError(404, "This page cannot be edited.");
  return value as ContentKey;
}

const MAX_TOTAL = 200_000;
const MAX_TEXT = 5_000;
const MAX_ITEMS = 60;
const MAX_DEPTH = 8;
const NAME = /^[a-zA-Z][a-zA-Z0-9]{0,40}$/;
const FORBIDDEN_NAMES = new Set(["constructor", "prototype"]);
/** Addresses that would run code when clicked. Spaces and line breaks inside do not stop a browser, so they are ignored. */
const isScriptLink = (text: string): boolean => /^(javascript:|vbscript:|data:[a-z]+\/)/i.test(text.replace(/[\u0000-\u0020]/g, ""));

/** Plain texts, switches, lists and groups only, within sane limits. The website prints them as text, never as HTML. */
export function cleanContent(input: unknown): ContentData {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new AppError(400, "The content is missing.");
  const data = clean(input, "", 0) as ContentData;
  if (JSON.stringify(data).length > MAX_TOTAL) throw new AppError(400, "This page has too much text to save.");
  return data;
}

function clean(value: unknown, where: string, depth: number): unknown {
  const refuse = (why: string) => new AppError(400, `${where || "Content"}: ${why}`);
  if (depth > MAX_DEPTH) throw refuse("too many levels");
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > MAX_TEXT) throw refuse(`longer than ${MAX_TEXT} characters`);
    if (isScriptLink(value)) throw refuse("this link is not allowed");
    return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ITEMS) throw refuse(`more than ${MAX_ITEMS} items`);
    return value.map((item, i) => clean(item, `${where} ${i + 1}`.trim(), depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const out: ContentData = {};
    for (const [name, item] of Object.entries(value)) {
      if (!NAME.test(name) || FORBIDDEN_NAMES.has(name)) throw refuse("unknown field");
      out[name] = clean(item, where ? `${where}.${name}` : name, depth + 1);
    }
    return out;
  }
  throw refuse("not a text");
}
