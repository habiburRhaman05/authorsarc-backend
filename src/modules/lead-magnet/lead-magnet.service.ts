import { eq } from "drizzle-orm";
import type { Readable } from "node:stream";
import type { AppContext } from "../../context.ts";
import { leadMagnets, type Author, type LeadMagnet } from "../../db/schema.ts";
import type { ContactFieldDef } from "../../integrations/ghl/api.ts";
import { getAuthor, recordEvent } from "../authors/authors.repository.ts";
import { authorFieldValues, writeValue } from "../emails/emails.service.ts";
import { tierOf } from "../plans/plans.access.ts";
import type { TierStep } from "../plans/tiers.service.ts";
import { AppError } from "../../shared/errors.ts";
import { diskStore, FileTooLarge, type FileStore } from "../../shared/file-store.ts";

/**
 * Lead magnet (R09): the author's free book for fan-club signups.
 *  - The file sits in the private file store (never public); only the download page hands it out after a code (R10).
 *  - The website card reads /api/public/lead-magnet/:locationId (no file information).
 *  - Email 01 and 03 carry the download box through the custom values "AA Lead Magnet Box" / "AA Lead Magnet Reminder",
 *    filled while the lead magnet is on and emptied when it is off. Each fan's own link and code come from their
 *    contact fields, written at signup.
 */

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const BOX_NAME = "AA Lead Magnet Box";
export const REMINDER_NAME = "AA Lead Magnet Reminder";
const BRAND = "#e8735a";
const INK = "#2b2b2b";

/** Contact fields in each author's sub-account (created when missing). Email merge tags use the keys GHL derives from the names. */
export const LM_FIELDS: Record<"title" | "url" | "code" | "status" | "count" | "last", ContactFieldDef> = {
  title: { key: "aa_lead_magnet", name: "AA Lead Magnet", dataType: "TEXT" },
  url: { key: "aa_download_url", name: "AA Download URL", dataType: "TEXT" },
  code: { key: "aa_download_code", name: "AA Download Code", dataType: "TEXT" },
  status: { key: "aa_download_status", name: "AA Download Status", dataType: "TEXT" },
  count: { key: "aa_download_count", name: "AA Download Count", dataType: "NUMERICAL" },
  last: { key: "aa_last_downloaded", name: "AA Last Downloaded", dataType: "DATE" },
};

export const fileStore = (app: AppContext): FileStore => diskStore(app.config.STORAGE_DIR);
const ctxOf = (email: string) => ({ flow: "lead-magnet", email });
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);

export async function leadMagnetOf(app: AppContext, email: string): Promise<LeadMagnet | undefined> {
  return (await app.db.select().from(leadMagnets).where(eq(leadMagnets.authorEmail, email)))[0];
}

/** On for fans: switched on, has a file, and the author is on Momentum and not cancelled. */
export function isLive(author: Author | undefined, magnet: LeadMagnet | undefined): magnet is LeadMagnet & { fileKey: string } {
  return Boolean(author && magnet?.active && magnet.fileKey && tierOf(author) === "momentum" && !author.cancelledAt);
}

// ---- Email boxes (custom values) ----

/**
 * The fan's own page in the emails. It needs only the contact id, which GHL always has: a code saved on the contact can
 * come too late, because GHL sends Email 01 the moment the form is submitted.
 */
const claimLink = (base: string, locationId: string): string => `${base.replace(/\/$/, "")}/d/for/${locationId}/{{contact.id}}`;

/** The free book box. With a code (our own delivery email) it shows the code; in the series the link page emails one. */
export function boxHtml(magnet: Pick<LeadMagnet, "title" | "subtitle" | "coverUrl">, link: { url: string; code?: string }): string {
  const cover = magnet.coverUrl && /^https:\/\//.test(magnet.coverUrl)
    ? `<td width="96" valign="top" style="padding:0 16px 0 0;"><img src="${escapeHtml(magnet.coverUrl)}" width="96" alt="" style="display:block;width:96px;height:auto;border:0;border-radius:4px;"></td>`
    : "";
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px;"><tr><td bgcolor="#fbf3ea" style="background-color:#fbf3ea;border:1px solid #f0dcc8;border-radius:8px;padding:18px;">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cover}<td valign="top" style="font-family:Arial,Helvetica,sans-serif;color:${INK};">` +
    `<p style="margin:0 0 4px;font-size:12px;line-height:18px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${BRAND};">Your free book</p>` +
    `<p style="margin:0 0 4px;font-family:Georgia,'Times New Roman',serif;font-size:20px;line-height:26px;font-weight:bold;">${escapeHtml(magnet.title)}</p>` +
    (magnet.subtitle ? `<p style="margin:0 0 12px;font-size:14px;line-height:20px;color:#5c5c5c;">${escapeHtml(magnet.subtitle)}</p>` : `<p style="margin:0 0 12px;"></p>`) +
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;"><tr><td bgcolor="${BRAND}" style="background-color:${BRAND};border-radius:6px;">` +
    `<a href="${link.url}" style="display:inline-block;padding:11px 20px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;">Download your free book</a></td></tr></table>` +
    (link.code
      ? `<p style="margin:0;font-size:14px;line-height:20px;">Your code: <strong style="font-family:'Courier New',Courier,monospace;font-size:16px;letter-spacing:1px;">${escapeHtml(link.code)}</strong></p>` +
        `<p style="margin:4px 0 0;font-size:12px;line-height:18px;color:#7a7a7a;">The link asks for this code. It works once and is valid for 30 days.</p>`
      : `<p style="margin:0;font-size:12px;line-height:18px;color:#7a7a7a;">The page will email you a one-time code to open your book.</p>`) +
    `</td></tr></table></td></tr></table>`
  );
}

export function reminderHtml(magnet: Pick<LeadMagnet, "title">, url: string): string {
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px;"><tr><td bgcolor="#fbf3ea" style="background-color:#fbf3ea;border-left:3px solid ${BRAND};padding:14px 16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:${INK};">` +
    `<strong>In case you missed it:</strong> your free copy of <em>${escapeHtml(magnet.title)}</em> is still waiting. ` +
    `<a href="${url}" style="color:${BRAND};font-weight:bold;">Download it here</a>.` +
    `</td></tr></table>`
  );
}

/** Fills or empties the two email boxes in the author's sub-account. Safe to run any number of times. */
export async function syncLeadMagnetValues(app: AppContext, email: string): Promise<{ on: boolean } | undefined> {
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) return undefined;
  const magnet = await leadMagnetOf(app, email);
  const on = isLive(author, magnet);
  const list = await app.ghl.listCustomValues(author.locationId, ctxOf(email));
  if (!list) return undefined;
  const url = claimLink(app.config.PUBLIC_BASE_URL, author.locationId);
  const changed = [
    await writeValue(app, author.locationId, list, BOX_NAME, on ? boxHtml(magnet, { url }) : "", email),
    await writeValue(app, author.locationId, list, REMINDER_NAME, on ? reminderHtml(magnet, url) : "", email),
  ];
  if (changed.some(Boolean)) await recordEvent(app.db, email, "lead_magnet_synced", { on });
  return { on };
}

/** Plan level change: the boxes follow (the lead magnet itself and its file are kept). */
export const LEAD_MAGNET_STEP: TierStep = {
  feature: "lead-magnet",
  async pause(app, author) {
    const result = await syncLeadMagnetValues(app, author.email);
    return result ? `lead magnet ${result.on ? "on" : "off"}` : "no site yet";
  },
  async resume(app, author) {
    const result = await syncLeadMagnetValues(app, author.email);
    return result ? `lead magnet ${result.on ? "on" : "off"}` : "no site yet";
  },
};

// ---- Dashboard ----

async function siteAuthor(app: AppContext, email: string): Promise<Author & { locationId: string }> {
  const author = await getAuthor(app.db, email);
  if (!author) throw new AppError(404, "No author profile for this login.");
  if (!author.locationId) throw new AppError(409, "Your website is still being built.");
  return author as Author & { locationId: string };
}

function view(magnet: LeadMagnet | undefined) {
  return {
    title: magnet?.title ?? "",
    subtitle: magnet?.subtitle ?? "",
    message: magnet?.message ?? "",
    coverUrl: magnet?.coverUrl ?? "",
    active: Boolean(magnet?.active),
    file: magnet?.fileKey ? { name: magnet.fileName ?? "", size: magnet.fileSize ?? 0, type: magnet.fileType ?? "" } : null,
    updatedAt: magnet?.updatedAt?.toISOString() ?? null,
  };
}

export async function getMyLeadMagnet(app: AppContext, email: string) {
  const author = await siteAuthor(app, email);
  const magnet = await leadMagnetOf(app, email);
  const values = authorFieldValues(author, undefined);
  return { leadMagnet: view(magnet), live: isLive(author, magnet), authorName: values.author_name, maxFileBytes: MAX_FILE_BYTES };
}

function text(input: Record<string, unknown>, key: string, max: number, label: string): string {
  const value = typeof input[key] === "string" ? (input[key] as string).replace(/\s+/g, " ").trim() : "";
  if (value.length > max) throw new AppError(400, `${label} is too long (${max} characters max).`);
  return value;
}

export async function saveMyLeadMagnet(app: AppContext, email: string, raw: unknown) {
  const author = await siteAuthor(app, email);
  const input = (raw ?? {}) as Record<string, unknown>;
  const title = text(input, "title", 80, "The title");
  const subtitle = text(input, "subtitle", 120, "The subtitle");
  const message = typeof input["message"] === "string" ? (input["message"] as string).trim() : "";
  if (message.length > 300) throw new AppError(400, "The message is too long (300 characters max).");
  const coverUrl = text(input, "coverUrl", 1000, "The cover link");
  if (coverUrl && !/^https:\/\/[^\s"'<>]+$/.test(coverUrl)) throw new AppError(400, "Upload the cover image again.");
  const active = input["active"] === true;
  const existing = await leadMagnetOf(app, email);
  if (active && !existing?.fileKey) throw new AppError(400, "Upload the file first, then switch it on.");
  if (active && !title) throw new AppError(400, "Give your free book a title.");
  const values = { title, subtitle, message, coverUrl: coverUrl || null, active, updatedAt: app.now() };
  await app.db.insert(leadMagnets).values({ authorEmail: email, ...values }).onConflictDoUpdate({ target: leadMagnets.authorEmail, set: values });
  await recordEvent(app.db, email, "lead_magnet_saved", { active });
  try {
    await syncLeadMagnetValues(app, email);
  } catch (error) {
    app.log.warn({ email, message: String(error) }, "lead magnet: email box update failed");
    throw new AppError(503, "Saved, but the welcome email couldn't be updated right now. Save again in a minute.");
  }
  const magnet = await leadMagnetOf(app, email);
  return { leadMagnet: view(magnet), live: isLive(author, magnet) };
}

/** What the file really is, from its first bytes (never trust the name or the browser's type). */
export function sniffBookFile(head: Buffer): "pdf" | "epub" | undefined {
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  // EPUB: a zip whose first entry is the uncompressed file "mimetype" containing "application/epub+zip".
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && head.subarray(30, 58).toString("latin1") === "mimetypeapplication/epub+zip") return "epub";
  return undefined;
}

export async function uploadMyLeadMagnetFile(app: AppContext, email: string, file: { stream: Readable; fileName: string }) {
  const author = await siteAuthor(app, email);
  const extension = /\.epub$/i.test(file.fileName) ? "epub" : "pdf";
  const store = fileStore(app);
  let saved: { key: string; size: number };
  try {
    saved = await store.save(file.stream, extension, MAX_FILE_BYTES);
  } catch (error) {
    if (error instanceof FileTooLarge) throw new AppError(413, "That file is too large (50 MB at most).");
    throw error;
  }
  const kind = sniffBookFile(await store.head(saved.key, 64));
  if (!kind || kind !== extension || saved.size === 0) {
    await store.remove(saved.key);
    throw new AppError(400, "Please upload a PDF or EPUB file.");
  }
  const existing = await leadMagnetOf(app, email);
  const name = file.fileName.replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 120) || `free-book.${kind}`;
  const values = { fileKey: saved.key, fileName: name, fileSize: saved.size, fileType: kind, updatedAt: app.now() };
  await app.db.insert(leadMagnets).values({ authorEmail: email, ...values }).onConflictDoUpdate({ target: leadMagnets.authorEmail, set: values });
  // The old file goes once the new one is in place (unused codes now get the new file).
  if (existing?.fileKey && existing.fileKey !== saved.key) await store.remove(existing.fileKey);
  await recordEvent(app.db, email, "lead_magnet_file", { size: saved.size, type: kind });
  const magnet = await leadMagnetOf(app, email);
  return { leadMagnet: view(magnet), live: isLive(author, magnet) };
}

// ---- Website card ----

export async function publicLeadMagnet(app: AppContext, author: Author | undefined) {
  if (!author) return { active: false };
  const magnet = await leadMagnetOf(app, author.email);
  if (!isLive(author, magnet)) return { active: false };
  return { active: true, title: magnet.title, subtitle: magnet.subtitle, message: magnet.message, coverUrl: magnet.coverUrl ?? "" };
}
