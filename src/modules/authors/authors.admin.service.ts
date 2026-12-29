import { and, desc, eq, gte, ilike, inArray, or, sql } from "drizzle-orm";
import { JOBS, type AppContext } from "../../context.ts";
import { authorEvents, authors, books, ghlCalls, sessions, users } from "../../db/schema.ts";
import { findUser, issueSetupToken } from "../auth/auth.service.ts";
import { getAuthor, recordEvent, updateAuthor } from "./authors.repository.ts";
import { cancelAuthor, syncPlanState } from "../billing/lifecycle.service.ts";
import { reportedPayment } from "../billing/payment-match.service.ts";
import { syncBookValues } from "../books/books.sync.ts";
import { onboardingFromRecord } from "../onboarding/onboarding.input.ts";
import { accessOf, tierOf } from "../plans/plans.access.ts";
import { changeTier } from "../plans/tiers.service.ts";
import { todayIn } from "../../shared/dates.ts";
import { AppError } from "../../shared/errors.ts";
import { normEmail } from "../../shared/links.ts";

export async function ownerStats(app: AppContext) {
  const [byStatus, byBilling, [loginCount]] = await Promise.all([
    app.db.select({ key: authors.status, count: sql<number>`count(*)::int` }).from(authors).groupBy(authors.status),
    app.db.select({ key: authors.billingStatus, count: sql<number>`count(*)::int` }).from(authors).groupBy(authors.billingStatus),
    app.db.select({ count: sql<number>`count(*)::int` }).from(users).where(and(eq(users.role, "author"), sql`${users.passwordHash} is not null`)),
  ]);
  const weekAgo = new Date(app.now().getTime() - 7 * 86_400_000);
  const [[recent], [locked], [attention]] = await Promise.all([
    app.db.select({ count: sql<number>`count(*)::int` }).from(authors).where(gte(authors.createdAt, weekAgo)),
    app.db.select({ count: sql<number>`count(*)::int` }).from(authors).where(and(eq(authors.adminManaged, false), or(eq(authors.billingStatus, "cancelled"), and(eq(authors.billingStatus, "trial"), sql`(${authors.cancelledAt} is not null or ${authors.trialEndAt} < ${todayIn(app.config.TIMEZONE, app.now())})`)))),
    app.db.select({ count: sql<number>`count(*)::int` }).from(authors).where(eq(authors.status, "error")),
  ]);
  const total = byStatus.reduce((sum, row) => sum + row.count, 0);
  const asMap = (rows: Array<{ key: string | null; count: number }>) => Object.fromEntries(rows.map((row) => [row.key ?? "none", row.count]));
  return { total, byStatus: asMap(byStatus), byBilling: asMap(byBilling), authorsWithLogin: loginCount?.count ?? 0, newThisWeek: recent?.count ?? 0, locked: locked?.count ?? 0, buildErrors: attention?.count ?? 0 };
}

export async function listAuthors(app: AppContext, options: { query?: string | undefined; status?: string | undefined; page: number }) {
  const limit = 25;
  const page = Math.max(1, Math.min(1000, options.page));
  const q = options.query?.trim().slice(0, 100);
  const filters = [
    q ? or(ilike(authors.email, `%${q}%`), ilike(authors.name, `%${q}%`), ilike(authors.title, `%${q}%`)) : undefined,
    options.status ? or(eq(authors.status, options.status), eq(authors.billingStatus, options.status)) : undefined,
  ].filter((f) => f !== undefined);
  const where = filters.length > 0 ? and(...filters) : undefined;
  const [rows, [count]] = await Promise.all([
    app.db
      .select({
        email: authors.email,
        name: authors.name,
        title: authors.title,
        status: authors.status,
        billingStatus: authors.billingStatus,
        template: authors.template,
        locationId: authors.locationId,
        trialEndAt: authors.trialEndAt,
        cancelledAt: authors.cancelledAt,
        adminManaged: authors.adminManaged,
        planInterval: authors.planInterval,
        planTier: authors.planTier,
        createdAt: authors.createdAt,
        hasLogin: sql<boolean>`exists (select 1 from users u where u.email = ${authors.email} and u.password_hash is not null)`,
      })
      .from(authors)
      .where(where)
      .orderBy(desc(authors.createdAt))
      .limit(limit)
      .offset((page - 1) * limit),
    app.db.select({ count: sql<number>`count(*)::int` }).from(authors).where(where),
  ]);
  const today = todayIn(app.config.TIMEZONE, app.now());
  return { authors: rows.map((row) => ({ ...row, tier: tierOf(row), locked: accessOf(row, today).locked })), total: count?.count ?? 0, page, pageSize: limit };
}

export async function authorDetail(app: AppContext, emailRaw: string) {
  const email = normEmail(emailRaw);
  const author = await getAuthor(app.db, email);
  if (!author) throw new AppError(404, "Author not found.");
  const [events, list, user, failures] = await Promise.all([
    app.db.select().from(authorEvents).where(eq(authorEvents.email, email)).orderBy(desc(authorEvents.createdAt)).limit(50),
    app.db.select().from(books).where(eq(books.authorEmail, email)),
    findUser(app.db, email),
    app.db.select({ at: ghlCalls.at, flow: ghlCalls.flow, method: ghlCalls.method, path: ghlCalls.path, status: ghlCalls.status, note: ghlCalls.note }).from(ghlCalls).where(and(eq(ghlCalls.email, email), eq(ghlCalls.ok, false))).orderBy(desc(ghlCalls.at)).limit(10),
  ]);
  const { aiText: _ai, ...rest } = author;
  const ghlBase = app.config.GHL_APP_URL.replace(/\/$/, "");
  return {
    author: rest,
    access: accessOf(author, todayIn(app.config.TIMEZONE, app.now())),
    tier: tierOf(author),
    /** The other email a waiting author says they paid with. */
    reportedPayment: author.status === "pending_checkout" ? await reportedPayment(app.db, email) : null,
    links: {
      ghlAccount: author.locationId ? `${ghlBase}/v2/location/${author.locationId}/dashboard` : null,
      ghlBilling: author.locationId ? `${ghlBase}/v2/location/${author.locationId}/settings/company-billing` : null,
      ghlContact: author.contactId ? `${ghlBase}/v2/location/${app.config.GHL_MAIN_LOCATION_ID}/contacts/detail/${author.contactId}` : null,
      preview: author.buildState.previewUrl ?? null,
    },
    ghlFailures: failures,
    books: list,
    events,
    login: user
      ? { hasPassword: Boolean(user.passwordHash), disabled: user.disabled, lastLoginAt: user.lastLoginAt, role: user.role }
      : null,
  };
}

/** A one-time link (3 days) the owner sends to an author to set / reset their password. */
export async function loginLink(app: AppContext, emailRaw: string, frontendUrl: string, by: string): Promise<{ url: string; expiresInDays: number }> {
  const email = normEmail(emailRaw);
  const author = await getAuthor(app.db, email);
  const user = await findUser(app.db, email);
  if (!author && !user) throw new AppError(404, "Author not found.");
  // Never hand out a link into a staff login from here (an admin could take over the owner).
  if (user && user.role !== "author") throw new AppError(400, "This is a team login. The owner manages it on the Team page.");
  const token = await issueSetupToken(app.db, email, { role: "author", name: author?.name ?? undefined, now: app.now(), days: 3 });
  await recordEvent(app.db, email, "login_link_issued", { by });
  const url = `${frontendUrl.replace(/\/$/, "")}/set-password?email=${encodeURIComponent(email)}&t=${encodeURIComponent(token)}`;
  return { url, expiresInDays: 3 };
}

export async function setLoginDisabled(app: AppContext, emailRaw: string, disabled: boolean, by: string): Promise<void> {
  const email = normEmail(emailRaw);
  const user = await findUser(app.db, email);
  if (!user) throw new AppError(404, "This author has no login yet.");
  if (user.role !== "author") throw new AppError(400, "This is a team login. The owner manages it on the Team page.");
  await app.db.update(users).set({ disabled }).where(eq(users.id, user.id));
  if (disabled) await app.db.delete(sessions).where(eq(sessions.userId, user.id));
  await recordEvent(app.db, email, disabled ? "login_disabled" : "login_enabled", { by });
}

// ---- Owner actions (each one is recorded in the author's history) ----

const INTERVALS = new Set(["month", "year"]);

async function authorOrThrow(app: AppContext, emailRaw: string) {
  const email = normEmail(emailRaw);
  const author = await getAuthor(app.db, email);
  if (!author) throw new AppError(404, "Author not found.");
  return { email, author };
}

/**
 * Brings a cancelled / trial-ended author back: dashboard and website on again. By default the author is then
 * "managed by admin", so a GHL plan message can't lock them again until the owner hands them back to GHL.
 */
export async function reactivateAuthor(app: AppContext, emailRaw: string, options: { interval?: unknown; managed?: unknown; by: string }) {
  const { email, author } = await authorOrThrow(app, emailRaw);
  const interval = typeof options.interval === "string" && INTERVALS.has(options.interval) ? options.interval : (author.planInterval ?? "month");
  const managed = options.managed !== false;
  await updateAuthor(app.db, email, { billingStatus: "active", cancelledAt: null, adminManaged: managed, planInterval: interval });
  if (author.locationId) await app.queue.enqueue(JOBS.siteActive, { email, active: true });
  await recordEvent(app.db, email, "admin_reactivated", { by: options.by, interval, managed });
  if (!managed) await syncPlanState(app, email);
  return { billingStatus: "active", adminManaged: managed, planInterval: interval };
}

const TIERS = new Set(["foundation", "momentum"]);

/**
 * Sets the plan period (it decides the book limit) and/or the plan level by hand, and/or hands the author back to
 * GHL. A hand-set level only holds while the author is managed by hand: otherwise the next GHL plan sync replaces it.
 */
export async function setAccess(app: AppContext, emailRaw: string, options: { interval?: unknown; adminManaged?: unknown; tier?: unknown; by: string }) {
  const { email, author } = await authorOrThrow(app, emailRaw);
  const patch: { planInterval?: string; adminManaged?: boolean; planTier?: string } = {};
  if (options.interval !== undefined) {
    if (typeof options.interval !== "string" || !INTERVALS.has(options.interval)) throw new AppError(400, "The plan period must be month or year.");
    patch.planInterval = options.interval;
  }
  if (typeof options.adminManaged === "boolean") patch.adminManaged = options.adminManaged;
  if (options.tier !== undefined) {
    if (typeof options.tier !== "string" || !TIERS.has(options.tier)) throw new AppError(400, "The plan level must be foundation or momentum.");
    const managed = patch.adminManaged ?? author.adminManaged;
    if (!managed) throw new AppError(400, "Turn on \"managed by hand\" first. Otherwise the author's GHL plan decides the level.");
    patch.planTier = options.tier;
  }
  if (Object.keys(patch).length === 0) throw new AppError(400, "Nothing to change.");
  const { planTier, ...rest } = patch;
  if (Object.keys(rest).length > 0) await updateAuthor(app.db, email, rest);
  await recordEvent(app.db, email, "admin_access_changed", { by: options.by, ...patch });
  // A hand-set level goes through changeTier like a GHL one, so Momentum features pause / resume the same way.
  if (planTier === "foundation" || planTier === "momentum") await changeTier(app, { ...author, ...rest }, planTier, { by: options.by, via: "owner" });
  // Handed back to GHL: take over whatever GHL says now (plan period, active / cancelled).
  if (patch.adminManaged === false) await syncPlanState(app, email);
  const fresh = (await getAuthor(app.db, email)) ?? author;
  return { adminManaged: fresh.adminManaged, planInterval: fresh.planInterval, billingStatus: fresh.billingStatus, tier: tierOf(fresh) };
}

/** Closes an author the same way their own cancel does (site off, dashboard locked). */
export async function deactivateAuthor(app: AppContext, emailRaw: string, by: string) {
  const { email } = await authorOrThrow(app, emailRaw);
  await recordEvent(app.db, email, "admin_deactivated", { by });
  await cancelAuthor(app, email);
  // cancelAuthor does nothing for an author who is already cancelled; "managed by hand" would then keep them unlocked.
  await updateAuthor(app.db, email, { adminManaged: false });
  return { billingStatus: "cancelled" };
}

/** Starts the website build again for an author whose build failed or never finished. */
export async function retryBuild(app: AppContext, emailRaw: string, by: string) {
  const { email, author } = await authorOrThrow(app, emailRaw);
  if (!author.contactId) throw new AppError(409, "This author has no contact yet, so there is nothing to build from.");
  await updateAuthor(app.db, email, { status: "survey_received", error: null });
  await app.queue.enqueue(JOBS.trialBuild, { input: onboardingFromRecord((await getAuthor(app.db, email)) ?? author) });
  await recordEvent(app.db, email, "admin_build_retried", { by });
  return { queued: true };
}

/** Re-reads one thing from GHL / re-writes it to the site. */
export async function resync(app: AppContext, emailRaw: string, what: unknown, by: string) {
  const { email } = await authorOrThrow(app, emailRaw);
  await recordEvent(app.db, email, "admin_resync", { by, what });
  if (what === "plan") return { plan: await syncPlanState(app, email) };
  if (what === "books") return { books: await syncBookValues(app, email) };
  throw new AppError(400, "Choose plan or books.");
}

/** What needs a human: failed builds and recent failures. */
export async function attentionList(app: AppContext) {
  const weekAgo = new Date(app.now().getTime() - 7 * 86_400_000);
  const [failedAuthors, events] = await Promise.all([
    app.db.select({ email: authors.email, name: authors.name, error: authors.error, updatedAt: authors.updatedAt }).from(authors).where(eq(authors.status, "error")).orderBy(desc(authors.updatedAt)).limit(30),
    app.db
      .select({ email: authorEvents.email, kind: authorEvents.kind, detail: authorEvents.detail, createdAt: authorEvents.createdAt })
      .from(authorEvents)
      .where(and(gte(authorEvents.createdAt, weekAgo), inArray(authorEvents.kind, ["webhook_failed", "build_failed", "books_sync_failed", "plan_change_unmatched", "duplicate_subaccount", "payment_email_reported"])))
      .orderBy(desc(authorEvents.createdAt))
      .limit(40),
  ]);
  return { failedAuthors, events };
}
