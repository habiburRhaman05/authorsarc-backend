import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { and, count, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { downloadCodes, downloads, type Author, type DownloadCode, type LeadMagnet } from "../../db/schema.ts";
import { findAuthorByLocation, getAuthor, recordEvent } from "../authors/authors.repository.ts";
import { framedEmail } from "../emails/email-html.ts";
import { authorFieldValues, seriesShouldRun } from "../emails/emails.service.ts";
import { boxHtml, fileStore, isLive, leadMagnetOf, LM_FIELDS } from "./lead-magnet.service.ts";
import { AppError } from "../../shared/errors.ts";

/**
 * Lead magnet delivery (R10): a personal link and a one-time code for each fan.
 *  - Opening the link changes nothing (email scanners open links); only a correct code uses it up.
 *  - One code, one download: a correct code lets the same browser fetch the file once. Only a download that breaks off
 *    before the end can be tried again, within 10 minutes; after that it is "already used".
 *  - 5 wrong codes lock the link for an hour; posts are rate limited per visitor.
 *  - The code is stored only as a keyed hash; the file is streamed by us, its location never shown.
 *  - Each fan's contact in the author's CRM carries the link, code, status, download count and last download date.
 */

export const CODE_DAYS = 30;
const WINDOW_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 60;
const RESEND_HOURS = 24;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const ctxOf = (email: string) => ({ flow: "lead-magnet", email });
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);

export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const hashCode = (app: AppContext, code: string) => createHmac("sha256", app.config.LINK_SECRET).update(`dl-code:${normalizeCode(code)}`).digest("hex");
const ipHash = (app: AppContext, ip: string) => createHash("sha256").update(`${app.config.LINK_SECRET}:${ip}`).digest("hex").slice(0, 32);
export const downloadUrl = (app: AppContext, token: string) => `${app.config.PUBLIC_BASE_URL.replace(/\/$/, "")}/d/${token}`;

function newCode(): string {
  let code = "";
  for (let i = 0; i < 8; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** A fresh code for one fan; their older unused codes stop working (only the newest email's code counts). */
export async function issueCode(app: AppContext, author: Author & { locationId: string }, fan: { email: string; contactId?: string | null }) {
  const code = newCode();
  const token = randomBytes(24).toString("base64url");
  const now = app.now();
  await app.db
    .update(downloadCodes)
    .set({ status: "revoked" })
    .where(and(eq(downloadCodes.locationId, author.locationId), eq(downloadCodes.fanEmail, fan.email), eq(downloadCodes.status, "new")));
  const [row] = await app.db
    .insert(downloadCodes)
    .values({
      authorEmail: author.email,
      locationId: author.locationId,
      contactId: fan.contactId ?? null,
      fanEmail: fan.email,
      token,
      codeHash: hashCode(app, code),
      expiresAt: new Date(now.getTime() + CODE_DAYS * 86_400_000),
      createdAt: now,
    })
    .returning();
  return { row: row!, code, url: downloadUrl(app, token) };
}

async function fieldIds(app: AppContext, author: Author & { locationId: string }) {
  return app.ghl.locationContactFields(author.locationId, Object.values(LM_FIELDS), ctxOf(author.email));
}

const day = (date: Date) => date.toISOString().slice(0, 10);

/** The fan's download record on their contact (what the author sees in their CRM). */
async function writeContactRecord(app: AppContext, author: Author & { locationId: string }, contactId: string, values: Partial<Record<keyof typeof LM_FIELDS, string>>) {
  const ids = await fieldIds(app, author);
  const customFields = Object.entries(values).map(([field, value]) => ({ id: ids[LM_FIELDS[field as keyof typeof LM_FIELDS].key]!, field_value: value }));
  await app.ghl.updateLocationContact(author.locationId, contactId, { customFields }, ctxOf(author.email));
}

/** The delivery email, sent straight from the author's account (when the series won't send Email 01). */
export async function sendDeliveryEmail(app: AppContext, author: Author & { locationId: string }, magnet: LeadMagnet, fan: { contactId: string; firstName: string }, link: { url: string; code: string }) {
  const values = authorFieldValues(author, undefined);
  const hello = `<p style="margin:0 0 16px;">Hi ${escapeHtml(fan.firstName || "there")},</p><p style="margin:0 0 16px;">Here is your free book, as promised. Enjoy!</p>`;
  const box = boxHtml(magnet, { url: escapeHtml(link.url), code: link.code });
  const subject = `Your free book: ${magnet.title}`;
  await app.ghl.sendMessage(author.locationId, { contactId: fan.contactId, type: "Email", subject, text: `Your free book: ${link.url} Code: ${link.code}`, html: framedEmail(subject, hello + box, values.author_name, false) }, ctxOf(author.email));
}

/**
 * Fan-club signup with a live free book, called BEFORE the contact is saved: GHL starts the series on the fan-club tag,
 * so the link and code must be on the contact before that tag (addSiteLead saves the fields first, then adds the tags).
 * Returns the fields to save and what to do once the contact is saved.
 */
export async function prepareSignup(app: AppContext, author: Author & { locationId: string }, fan: { email: string; firstName: string }) {
  const magnet = await leadMagnetOf(app, author.email);
  if (!isLive(author, magnet)) return undefined;
  const justNow = new Date(app.now().getTime() - JUST_NOW_MS);
  // The form sent twice: the code already in their welcome email must keep working.
  const [pending] = await app.db
    .select({ id: downloadCodes.id })
    .from(downloadCodes)
    .where(and(eq(downloadCodes.locationId, author.locationId), eq(downloadCodes.fanEmail, fan.email), eq(downloadCodes.status, "new"), isNotNull(downloadCodes.contactId), gte(downloadCodes.createdAt, justNow)))
    .limit(1);
  if (pending) return undefined;
  const ids = await fieldIds(app, author);
  const issued = await issueCode(app, author, { email: fan.email });
  const values = { title: magnet.title, url: issued.url, code: issued.code, status: "sent" };
  return {
    customFields: Object.entries(values).map(([field, value]) => ({ id: ids[LM_FIELDS[field as keyof typeof values].key]!, field_value: value })),
    async afterSave(saved: { id: string; tagsBefore: string[]; addedAt?: string }) {
      await app.db.update(downloadCodes).set({ contactId: saved.id }).where(eq(downloadCodes.id, issued.row.id));
      // The series sends Email 01 (with the link and code) only for a new fan-club tag while it runs. A returning fan or a
      // paused series gets the book straight away instead. A contact made just now counts as new even if it has the tag.
      const madeNow = saved.addedAt !== undefined && Date.parse(saved.addedAt) > justNow.getTime();
      const fresh = await getAuthor(app.db, author.email);
      const seriesSends = Boolean(fresh && seriesShouldRun(app, fresh)) && (madeNow || !saved.tagsBefore.includes("fan-club"));
      if (!seriesSends) await sendDeliveryEmail(app, author, magnet, { contactId: saved.id, firstName: fan.firstName }, issued);
      await recordEvent(app.db, author.email, "lead_magnet_issued", { contactId: saved.id, via: seriesSends ? "series" : "direct" });
    },
  };
}
const JUST_NOW_MS = 5 * 60_000;

/** New link and code: on the fan's contact and by email. */
async function issueToContact(app: AppContext, author: Author & { locationId: string }, magnet: LeadMagnet, fan: { contactId: string; email: string; firstName: string }) {
  const issued = await issueCode(app, author, { email: fan.email, contactId: fan.contactId });
  await writeContactRecord(app, author, fan.contactId, { title: magnet.title, url: issued.url, code: issued.code, status: "sent" });
  await sendDeliveryEmail(app, author, magnet, fan, issued);
  return issued;
}

// ---- Download page ----

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

type PageState =
  | { kind: "ask"; action: string }
  | { kind: "code"; error?: string }
  | { kind: "ready" }
  | { kind: "used"; note?: string }
  | { kind: "expired"; note?: string }
  | { kind: "locked" }
  | { kind: "gone" }
  | { kind: "invalid" }
  | { kind: "sent" };

function page(token: string, state: PageState, info: { authorName: string; title: string; subtitle: string; coverUrl: string }): string {
  const t = escapeHtml(token);
  const resend = `<form method="post" action="/d/${t}/resend"><button class="ghost" type="submit">Send me a new code</button></form>`;
  const body = (() => {
    switch (state.kind) {
      case "ask":
        return `<p>We'll email you a one-time code to open your free book.</p><form method="post" action="${escapeHtml(state.action)}"><button type="submit">Email me my code</button></form>`;
      case "code":
        return `<p>Enter the code from your email to download your free book. New codes can take a minute to arrive.</p>
<form method="post" action="/d/${t}" autocomplete="off">
<label for="code">Your code</label>
<input id="code" name="code" inputmode="text" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="ABCD-2345" required autofocus>
${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ""}
<button type="submit">Download</button></form>`;
      case "ready":
        return `<p>Your book is downloading. Thank you for reading.</p><p class="small">If the download stops before it finishes, reload this page within ${WINDOW_MINUTES} minutes.</p>`;
      case "used":
        return `<p>This code has already been used.</p>${state.note ? `<p class="small">${escapeHtml(state.note)}</p>` : ""}${resend}`;
      case "expired":
        return `<p>This code has expired.</p>${state.note ? `<p class="small">${escapeHtml(state.note)}</p>` : ""}${resend}`;
      case "locked":
        return `<p>Too many wrong codes. Please try again in an hour.</p>`;
      case "gone":
        return `<p>This free book is no longer available.</p>`;
      case "invalid":
        return `<p>This download link isn't valid. Please use the link from your email.</p>`;
      case "sent":
        return `<p>We've emailed you a new code. Check your inbox (and the spam folder) in a minute or two.</p>`;
    }
  })();
  const cover = info.coverUrl && /^https:\/\//.test(info.coverUrl) ? `<img src="${escapeHtml(info.coverUrl)}" alt="">` : "";
  const auto = state.kind === "ready" ? `<meta http-equiv="refresh" content="0;url=/d/${t}/file">` : "";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${auto}
<title>${escapeHtml(info.title || "Your free book")}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f1ea;color:#2b2b2b;font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px}
main{width:100%;max-width:440px;background:#fff;border-radius:16px;padding:32px 28px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 12px 32px rgba(60,40,20,.08);text-align:center}
img{display:block;margin:0 auto 18px;max-width:132px;max-height:190px;border-radius:6px;box-shadow:0 6px 18px rgba(0,0,0,.15)}
.by{margin:0;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#e8735a;font-weight:700}h1{margin:6px 0 4px;font:700 26px/1.2 Georgia,"Times New Roman",serif}.sub{margin:0 0 18px;color:#666}
label{display:block;text-align:left;font-size:13px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:13px 14px;font:600 20px/1 "Courier New",monospace;letter-spacing:.12em;text-transform:uppercase;text-align:center;border:1.5px solid #e2d6c6;border-radius:10px}
input:focus{outline:none;border-color:#e8735a;box-shadow:0 0 0 4px rgba(232,115,90,.15)}
button,.button{display:block;width:100%;margin-top:14px;padding:13px;border:0;border-radius:999px;background:#e8735a;color:#fff;font:700 16px/1 inherit;text-decoration:none;cursor:pointer}
.ghost{background:transparent;color:#e8735a;border:1.5px solid #e8735a}.error{color:#b42318;font-size:14px;margin:10px 0 0}.small{font-size:13px;color:#777}
</style></head><body><main>${cover}<p class="by">${escapeHtml(info.authorName || "Your free book")}</p><h1>${escapeHtml(info.title || "Your free book")}</h1>${info.subtitle ? `<p class="sub">${escapeHtml(info.subtitle)}</p>` : ""}${body}</main></body></html>`;
}

const postHits = new Map<string, { count: number; reset: number }>();
function tooManyPosts(app: AppContext, ip: string): boolean {
  const now = app.now().getTime();
  const hit = postHits.get(ip);
  if (!hit || hit.reset < now) {
    if (postHits.size > 20_000) postHits.clear();
    postHits.set(ip, { count: 1, reset: now + 60_000 });
    return false;
  }
  return ++hit.count > 10;
}

const cookieName = (token: string) => `dl_${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
const cookieValue = (app: AppContext, token: string, until: Date) => {
  const exp = String(until.getTime());
  return `${exp}.${createHmac("sha256", app.config.LINK_SECRET).update(`dl-window:${token}:${exp}`).digest("base64url")}`;
};
function cookieOk(app: AppContext, token: string, header: string | undefined, now: Date): boolean {
  const raw = (header ?? "").split(/;\s*/).find((part) => part.startsWith(`${cookieName(token)}=`))?.split("=")[1];
  if (!raw) return false;
  const [exp] = raw.split(".");
  if (!exp || Number(exp) < now.getTime()) return false;
  const expected = cookieValue(app, token, new Date(Number(exp)));
  return expected.length === raw.length && timingSafeEqual(Buffer.from(expected), Buffer.from(raw));
}

interface Loaded {
  code: DownloadCode;
  author: Author & { locationId: string };
  magnet: LeadMagnet | undefined;
  live: boolean;
  info: { authorName: string; title: string; subtitle: string; coverUrl: string };
}
async function load(app: AppContext, token: string): Promise<Loaded | undefined> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return undefined;
  const code = (await app.db.select().from(downloadCodes).where(eq(downloadCodes.token, token)))[0];
  if (!code) return undefined;
  const author = await findAuthorByLocation(app.db, code.locationId);
  if (!author?.locationId || author.email !== code.authorEmail) return undefined;
  const magnet = await leadMagnetOf(app, author.email);
  const values = authorFieldValues(author, undefined);
  return {
    code,
    author: author as Author & { locationId: string },
    magnet,
    live: isLive(author, magnet),
    info: { authorName: values.author_name, title: magnet?.title ?? "", subtitle: magnet?.subtitle ?? "", coverUrl: magnet?.coverUrl ?? "" },
  };
}

const EMPTY_INFO = { authorName: "", title: "", subtitle: "", coverUrl: "" };
export type PageResult = { status: number; headers: Record<string, string>; body: string };
const html = (status: number, token: string, state: PageState, info: Loaded["info"], extra: Record<string, string> = {}): PageResult => ({
  status,
  headers: { ...PAGE_HEADERS, ...extra },
  body: page(token, state, info),
});

function stateOf(app: AppContext, l: Loaded, cookie: string | undefined): PageState {
  const now = app.now();
  if (!l.live) return { kind: "gone" };
  if (l.code.status === "used") return l.code.windowUntil && l.code.windowUntil > now && cookieOk(app, l.code.token, cookie, now) ? { kind: "ready" } : { kind: "used" };
  if (l.code.status === "revoked") return { kind: "used", note: "A newer email has your current code." };
  if (l.code.status === "expired" || l.code.expiresAt <= now) return { kind: "expired" };
  if (l.code.lockedUntil && l.code.lockedUntil > now) return { kind: "locked" };
  return { kind: "code" };
}

/** GET /d/:token — shows the page; never uses the code. */
export async function downloadPage(app: AppContext, token: string, cookie: string | undefined): Promise<PageResult> {
  const l = await load(app, token);
  if (!l) return html(404, token, { kind: "invalid" }, EMPTY_INFO);
  const state = stateOf(app, l, cookie);
  return html(state.kind === "gone" ? 410 : 200, token, state, l.info);
}

/**
 * /d/for/:locationId/:contactId — the link in the series emails. It leads to the page of the fan's newest code. Only a
 * fan without any code (e.g. the tag was added by hand) is offered one by email; GET itself changes nothing (email scanners open links).
 */
export async function claimPage(app: AppContext, locationId: string, contactId: string, send: boolean, ip: string): Promise<PageResult> {
  const invalid = html(404, "", { kind: "invalid" }, EMPTY_INFO);
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId) || !/^[A-Za-z0-9_-]{6,64}$/.test(contactId)) return invalid;
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author?.locationId) return invalid;
  const located = author as Author & { locationId: string };
  const magnet = await leadMagnetOf(app, author.email);
  const info = { authorName: authorFieldValues(author, undefined).author_name, title: magnet?.title ?? "", subtitle: magnet?.subtitle ?? "", coverUrl: magnet?.coverUrl ?? "" };
  if (!isLive(author, magnet)) return html(410, "", { kind: "gone" }, info);
  const toCode = (token: string): PageResult => ({ status: 303, headers: { location: `/d/${token}`, "cache-control": "no-store" }, body: "" });
  const latest = async () =>
    (await app.db.select({ token: downloadCodes.token }).from(downloadCodes).where(and(eq(downloadCodes.locationId, locationId), eq(downloadCodes.contactId, contactId))).orderBy(desc(downloadCodes.id)).limit(1))[0];
  const existing = await latest();
  if (existing) return toCode(existing.token);
  if (!send) return html(200, "", { kind: "ask", action: `/d/for/${locationId}/${contactId}` }, info);
  if (tooManyPosts(app, ip)) return html(429, "", { kind: "ask", action: `/d/for/${locationId}/${contactId}` }, info);
  // A double click must not send two emails.
  const key = `${locationId}:${contactId}`;
  let job = claims.get(key);
  if (!job) {
    job = (async () => {
      const contact = await app.ghl.getLocationContact(locationId, contactId, ctxOf(author.email));
      if (!contact?.email) return undefined;
      const issued = await issueToContact(app, located, magnet, { contactId, email: contact.email, firstName: contact.firstName });
      await recordEvent(app.db, author.email, "lead_magnet_issued", { contactId, via: "link" });
      return issued.row.token;
    })().finally(() => claims.delete(key));
    claims.set(key, job);
  }
  const token = await job;
  return token ? toCode(token) : invalid;
}
const claims = new Map<string, Promise<string | undefined>>();

/** POST /d/:token — checks the code; a correct one is used up and allows one download within 10 minutes. */
export async function submitCode(app: AppContext, token: string, rawCode: unknown, ip: string, cookie: string | undefined): Promise<PageResult> {
  const l = await load(app, token);
  if (!l) return html(404, token, { kind: "invalid" }, EMPTY_INFO);
  if (tooManyPosts(app, ip)) return html(429, token, { kind: "code", error: "Too many tries. Please wait a minute." }, l.info);
  const state = stateOf(app, l, cookie);
  if (state.kind !== "code") return html(200, token, state, l.info);
  const now = app.now();
  const given = Buffer.from(hashCode(app, typeof rawCode === "string" ? rawCode : ""));
  const right = given.length === l.code.codeHash.length && timingSafeEqual(given, Buffer.from(l.code.codeHash));
  if (!right) {
    const attempts = l.code.attempts + 1;
    const lock = attempts >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCK_MINUTES * 60_000) : null;
    await app.db.update(downloadCodes).set({ attempts: lock ? 0 : attempts, lockedUntil: lock }).where(eq(downloadCodes.id, l.code.id));
    if (lock) return html(200, token, { kind: "locked" }, l.info);
    return html(200, token, { kind: "code", error: `That code isn't right. Check your email and try again (${MAX_ATTEMPTS - attempts} ${MAX_ATTEMPTS - attempts === 1 ? "try" : "tries"} left).` }, l.info);
  }
  const windowUntil = new Date(now.getTime() + WINDOW_MINUTES * 60_000);
  // Only one request can turn "new" into "used".
  const won = await app.db
    .update(downloadCodes)
    .set({ status: "used", usedAt: now, windowUntil })
    .where(and(eq(downloadCodes.id, l.code.id), eq(downloadCodes.status, "new")))
    .returning({ id: downloadCodes.id });
  if (won.length === 0) return html(200, token, { kind: "used" }, l.info);
  await app.db.insert(downloads).values({ codeId: l.code.id, authorEmail: l.author.email, contactId: l.code.contactId, ipHash: ipHash(app, ip), createdAt: now });
  await recordEvent(app.db, l.author.email, "lead_magnet_downloaded", { contactId: l.code.contactId });
  // The fan's record in the author's CRM (best effort: the download must not wait for GHL).
  if (l.code.contactId) {
    const contactId = l.code.contactId;
    void (async () => {
      const [{ total } = { total: 0 }] = await app.db
        .select({ total: count() })
        .from(downloads)
        .innerJoin(downloadCodes, eq(downloads.codeId, downloadCodes.id))
        .where(and(eq(downloadCodes.locationId, l.code.locationId), eq(downloadCodes.fanEmail, l.code.fanEmail)));
      await writeContactRecord(app, l.author, contactId, { status: "downloaded", count: String(total), last: day(now) });
    })().catch((error) => app.log.warn({ message: String(error), email: l.author.email }, "lead magnet: CRM record update failed"));
  }
  const cookieHeader = `${cookieName(token)}=${cookieValue(app, token, windowUntil)}; Path=/d/${token}; Max-Age=${WINDOW_MINUTES * 60}; HttpOnly; Secure; SameSite=Lax`;
  return html(200, token, { kind: "ready" }, l.info, { "set-cookie": cookieHeader });
}

/**
 * GET /d/:token/file — the file itself, once, with the cookie from the correct code. The download is taken before the
 * file is sent (two requests at once get one file); `giveBack` allows another try when it broke off before the end.
 */
export async function downloadFile(app: AppContext, token: string, cookie: string | undefined) {
  const l = await load(app, token);
  if (!l) return { error: html(404, token, { kind: "invalid" }, EMPTY_INFO) } as const;
  const state = stateOf(app, l, cookie);
  if (state.kind !== "ready" || !l.magnet?.fileKey) return { error: html(403, token, state.kind === "ready" ? { kind: "gone" } : state, l.info) } as const;
  const store = fileStore(app);
  const size = await store.size(l.magnet.fileKey);
  if (size === undefined) return { error: html(410, token, { kind: "gone" }, l.info) } as const;
  const windowUntil = l.code.windowUntil;
  const taken = await app.db.update(downloadCodes).set({ windowUntil: null }).where(and(eq(downloadCodes.id, l.code.id), isNotNull(downloadCodes.windowUntil))).returning({ id: downloadCodes.id });
  if (taken.length === 0) return { error: html(403, token, { kind: "used" }, l.info) } as const;
  const extension = l.magnet.fileType === "epub" ? "epub" : "pdf";
  const base = (l.magnet.title || "free-book").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 80) || "free-book";
  const ascii = base.replace(/[^\x20-\x7e]/g, "").replace(/"/g, "") || "free-book";
  return {
    stream: store.open(l.magnet.fileKey),
    async giveBack() {
      await app.db.update(downloadCodes).set({ windowUntil }).where(eq(downloadCodes.id, l.code.id));
    },
    headers: {
      "x-accel-buffering": "no", // a proxy must not take the whole file ahead of the reader: a broken download would look finished
      "content-type": extension === "epub" ? "application/epub+zip" : "application/pdf",
      "content-length": String(size),
      "content-disposition": `attachment; filename="${ascii}.${extension}"; filename*=UTF-8''${encodeURIComponent(`${base}.${extension}`)}`,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
    },
  } as const;
}

/** POST /d/:token/resend — a new code by email, at most once a day per fan. */
export async function resendCode(app: AppContext, token: string, ip: string, cookie: string | undefined): Promise<PageResult> {
  const l = await load(app, token);
  if (!l) return html(404, token, { kind: "invalid" }, EMPTY_INFO);
  if (tooManyPosts(app, ip)) return html(429, token, { kind: "used", note: "Too many tries. Please wait a minute." }, l.info);
  const state = stateOf(app, l, cookie);
  if (state.kind === "gone" || state.kind === "invalid") return html(410, token, state, l.info);
  if (state.kind === "code" || state.kind === "ready" || state.kind === "locked") return html(200, token, state, l.info);
  const stale = (note: string): PageState => (state.kind === "expired" ? { kind: "expired", note } : { kind: "used", note });
  const since = new Date(app.now().getTime() - RESEND_HOURS * 3_600_000);
  const recent = await app.db
    .select({ id: downloadCodes.id })
    .from(downloadCodes)
    .where(and(eq(downloadCodes.locationId, l.code.locationId), eq(downloadCodes.fanEmail, l.code.fanEmail), gte(downloadCodes.createdAt, since), sql`${downloadCodes.id} <> ${l.code.id}`));
  if (recent.length > 0 || l.code.createdAt > since) return html(200, token, stale("We already sent you a code today. Please check your email, or try again tomorrow."), l.info);
  if (!l.code.contactId || !l.magnet) return html(200, token, stale("Please contact the author to get a new code."), l.info);
  const contact = await app.ghl.getLocationContact(l.author.locationId, l.code.contactId, ctxOf(l.author.email));
  if (!contact || contact.email !== l.code.fanEmail) return html(200, token, stale("Please contact the author to get a new code."), l.info);
  const issued = await issueCode(app, l.author, { email: l.code.fanEmail, contactId: l.code.contactId });
  await writeContactRecord(app, l.author, l.code.contactId, { url: issued.url, code: issued.code, status: "sent" });
  await sendDeliveryEmail(app, l.author, l.magnet, { contactId: l.code.contactId, firstName: contact.firstName }, issued);
  await recordEvent(app.db, l.author.email, "lead_magnet_resent", { contactId: l.code.contactId, by: "fan" });
  return html(200, token, { kind: "sent" }, l.info);
}

// ---- Dashboard ----

export async function leadMagnetStats(app: AppContext, email: string) {
  const since = new Date(app.now().getTime() - 30 * 86_400_000);
  const [codes] = await app.db
    .select({ issued: count(), used: sql<number>`count(*) filter (where ${downloadCodes.status} = 'used')` })
    .from(downloadCodes)
    .where(eq(downloadCodes.authorEmail, email));
  const [all] = await app.db.select({ total: count() }).from(downloads).where(eq(downloads.authorEmail, email));
  const byDay = await app.db
    .select({ day: sql<string>`to_char(${downloads.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`, total: count() })
    .from(downloads)
    .where(and(eq(downloads.authorEmail, email), gte(downloads.createdAt, since)))
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  const fans = await app.db
    .select({ email: downloadCodes.fanEmail, total: count(downloads.id) })
    .from(downloadCodes)
    .leftJoin(downloads, eq(downloads.codeId, downloadCodes.id))
    .where(eq(downloadCodes.authorEmail, email))
    .groupBy(downloadCodes.fanEmail);
  return {
    issued: Number(codes?.issued ?? 0),
    used: Number(codes?.used ?? 0),
    downloads: Number(all?.total ?? 0),
    fans: fans.length,
    fansDownloaded: fans.filter((f) => Number(f.total) > 0).length,
    last30: byDay.map((row) => ({ day: row.day, downloads: Number(row.total) })),
  };
}

/** Download counts per fan (for the Fans page), by contact id. */
export async function fanDownloadCounts(app: AppContext, email: string, contactIds: string[]): Promise<Record<string, number>> {
  if (contactIds.length === 0) return {};
  const rows = await app.db
    .select({ contactId: downloadCodes.contactId, total: count(downloads.id) })
    .from(downloadCodes)
    .leftJoin(downloads, eq(downloads.codeId, downloadCodes.id))
    .where(and(eq(downloadCodes.authorEmail, email), inArray(downloadCodes.contactId, contactIds)))
    .groupBy(downloadCodes.contactId);
  return Object.fromEntries(rows.map((row) => [row.contactId ?? "", Number(row.total)]));
}

const authorSends = new Map<string, { count: number; reset: number }>();
/** "Send free book" on a fan in the dashboard (e.g. a fan who joined before the lead magnet was on). */
export async function sendFreeBookToFan(app: AppContext, email: string, contactId: string) {
  if (!/^[A-Za-z0-9]{6,64}$/.test(contactId)) throw new AppError(400, "Unknown fan.");
  const author = await getAuthor(app.db, email);
  if (!author?.locationId) throw new AppError(409, "Your website is still being built.");
  const magnet = await leadMagnetOf(app, email);
  if (!isLive(author, magnet)) throw new AppError(400, "Switch your free book on first.");
  const now = app.now().getTime();
  const key = `${email}:${contactId}`;
  const hit = authorSends.get(key);
  if (!hit || hit.reset < now) authorSends.set(key, { count: 1, reset: now + 86_400_000 });
  else if (++hit.count > 3) throw new AppError(429, "You've sent this fan the book 3 times today. Try again tomorrow.");
  const located = author as Author & { locationId: string };
  const contact = await app.ghl.getLocationContact(located.locationId, contactId, ctxOf(email));
  if (!contact?.email) throw new AppError(404, "That fan has no email address.");
  const issued = await issueCode(app, located, { email: contact.email, contactId });
  await writeContactRecord(app, located, contactId, { title: magnet.title, url: issued.url, code: issued.code, status: "sent" });
  await sendDeliveryEmail(app, located, magnet, { contactId, firstName: contact.firstName }, issued);
  await recordEvent(app.db, email, "lead_magnet_resent", { contactId, by: "author" });
  return { sentTo: contact.email };
}
