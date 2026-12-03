import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { findUser, issueSetupToken } from "../auth/auth.ts";
import type { AppContext } from "../context.ts";
import { getAuthor, recordEvent } from "../db/authors.ts";
import { authorEvents, authors, books, sessions, users } from "../db/schema.ts";
import { normEmail } from "../lib/links.ts";
import { DashboardError } from "./siteEditor.ts";

export async function ownerStats(app: AppContext) {
  const [byStatus, byBilling, [loginCount]] = await Promise.all([
    app.db.select({ key: authors.status, count: sql<number>`count(*)::int` }).from(authors).groupBy(authors.status),
    app.db.select({ key: authors.billingStatus, count: sql<number>`count(*)::int` }).from(authors).groupBy(authors.billingStatus),
    app.db.select({ count: sql<number>`count(*)::int` }).from(users).where(and(eq(users.role, "author"), sql`${users.passwordHash} is not null`)),
  ]);
  const total = byStatus.reduce((sum, row) => sum + row.count, 0);
  const asMap = (rows: Array<{ key: string | null; count: number }>) => Object.fromEntries(rows.map((row) => [row.key ?? "none", row.count]));
  return { total, byStatus: asMap(byStatus), byBilling: asMap(byBilling), authorsWithLogin: loginCount?.count ?? 0 };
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
  return { authors: rows, total: count?.count ?? 0, page, pageSize: limit };
}

export async function authorDetail(app: AppContext, emailRaw: string) {
  const email = normEmail(emailRaw);
  const author = await getAuthor(app.db, email);
  if (!author) throw new DashboardError(404, "Author not found.");
  const [events, list, user] = await Promise.all([
    app.db.select().from(authorEvents).where(eq(authorEvents.email, email)).orderBy(desc(authorEvents.createdAt)).limit(50),
    app.db.select().from(books).where(eq(books.authorEmail, email)),
    findUser(app.db, email),
  ]);
  const { aiText: _ai, ...rest } = author;
  return {
    author: rest,
    books: list,
    events,
    login: user
      ? { hasPassword: Boolean(user.passwordHash), disabled: user.disabled, lastLoginAt: user.lastLoginAt, role: user.role }
      : null,
  };
}

/** A one-time link (3 days) the owner sends to an author to set / reset their password. */
export async function loginLink(app: AppContext, emailRaw: string, frontendUrl: string): Promise<{ url: string; expiresInDays: number }> {
  const email = normEmail(emailRaw);
  const author = await getAuthor(app.db, email);
  const user = await findUser(app.db, email);
  if (!author && !user) throw new DashboardError(404, "Author not found.");
  if (user?.role === "owner") throw new DashboardError(400, "Owner logins are managed with the owner script.");
  const token = await issueSetupToken(app.db, email, { role: "author", name: author?.name ?? undefined, now: app.now(), days: 3 });
  await recordEvent(app.db, email, "login_link_issued", {});
  const url = `${frontendUrl.replace(/\/$/, "")}/set-password?email=${encodeURIComponent(email)}&t=${encodeURIComponent(token)}`;
  return { url, expiresInDays: 3 };
}

export async function setLoginDisabled(app: AppContext, emailRaw: string, disabled: boolean): Promise<void> {
  const email = normEmail(emailRaw);
  const user = await findUser(app.db, email);
  if (!user) throw new DashboardError(404, "This author has no login yet.");
  if (user.role === "owner") throw new DashboardError(400, "Owner logins cannot be disabled here.");
  await app.db.update(users).set({ disabled }).where(eq(users.id, user.id));
  if (disabled) await app.db.delete(sessions).where(eq(sessions.userId, user.id));
  await recordEvent(app.db, email, disabled ? "login_disabled" : "login_enabled", {});
}
