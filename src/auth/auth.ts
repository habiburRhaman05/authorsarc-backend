import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { sessions, users, type User } from "../db/schema.ts";
import { normEmail } from "../lib/links.ts";

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export type Role = "owner" | "author";
export const SESSION_DAYS = 7;
const SETUP_DAYS = 30;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const DAY = 86_400_000;

export class AuthError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const newToken = (): string => randomBytes(32).toString("base64url");

export function passwordProblem(password: unknown): string | undefined {
  if (typeof password !== "string" || password.length < 10) return "Use at least 10 characters.";
  if (password.length > 200) return "That password is too long.";
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) return "Use letters and at least one number.";
  return undefined;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  // Always do the work so a missing account takes as long as a wrong password.
  const [, saltB64, hashB64] = (stored ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$").split("$");
  const expected = Buffer.from(hashB64 ?? "", "base64");
  const actual = await scrypt(password, Buffer.from(saltB64 ?? "", "base64"), 64);
  return stored !== null && expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function findUser(db: Db, email: string): Promise<User | undefined> {
  const [row] = await db.select().from(users).where(eq(users.email, normEmail(email))).limit(1);
  return row;
}

async function createSession(db: Db, userId: number, now: Date): Promise<string> {
  const token = newToken();
  await db.insert(sessions).values({ tokenHash: sha256(token), userId, expiresAt: new Date(now.getTime() + SESSION_DAYS * DAY) });
  return token;
}

export interface PublicUser {
  id: number;
  email: string;
  role: Role;
  name: string | null;
}
export const publicUser = (user: User): PublicUser => ({ id: user.id, email: user.email, role: user.role as Role, name: user.name });

export async function login(db: Db, emailRaw: string, password: string, now: Date): Promise<{ token: string; user: PublicUser }> {
  const user = await findUser(db, emailRaw);
  if (user?.lockedUntil && user.lockedUntil > now) {
    throw new AuthError(429, "Too many attempts. Try again in a few minutes.");
  }
  const ok = await verifyPassword(password, user?.passwordHash ?? null);
  if (!user || !ok || user.disabled) {
    if (user) {
      const fails = user.failedLogins + 1;
      await db
        .update(users)
        .set(fails >= MAX_FAILS ? { failedLogins: 0, lockedUntil: new Date(now.getTime() + LOCK_MINUTES * 60_000) } : { failedLogins: fails })
        .where(eq(users.id, user.id));
    }
    throw new AuthError(401, "Wrong email or password.");
  }
  await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: now }).where(eq(users.id, user.id));
  return { token: await createSession(db, user.id, now), user: publicUser(user) };
}

/** The user behind a bearer token, or undefined (expired, unknown or disabled). */
export async function sessionUser(db: Db, token: string | undefined, now: Date): Promise<User | undefined> {
  if (!token || token.length < 20 || token.length > 100) return undefined;
  const [row] = await db
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, now)))
    .limit(1);
  return row && !row.user.disabled ? row.user : undefined;
}

export async function logout(db: Db, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

export async function purgeExpiredSessions(db: Db, now: Date): Promise<void> {
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
}

/**
 * Creates (or refreshes) a one-time setup token for an account. Used at sign-up (author) and by the
 * owner to send a reset link. A new token replaces the old one.
 */
export async function issueSetupToken(
  db: Db,
  emailRaw: string,
  options: { role: Role; name?: string | undefined; now: Date; days?: number },
): Promise<string> {
  const email = normEmail(emailRaw);
  const token = newToken();
  const expires = new Date(options.now.getTime() + (options.days ?? SETUP_DAYS) * DAY);
  await db
    .insert(users)
    .values({ email, role: options.role, name: options.name ?? null, setupTokenHash: sha256(token), setupExpiresAt: expires })
    .onConflictDoUpdate({ target: users.email, set: { setupTokenHash: sha256(token), setupExpiresAt: expires } });
  return token;
}

export function setupTokenValid(user: User | undefined, token: string | undefined, now: Date): boolean {
  if (!user || !token || !user.setupTokenHash || !user.setupExpiresAt || user.setupExpiresAt < now) return false;
  const a = Buffer.from(user.setupTokenHash, "hex");
  const b = Buffer.from(sha256(token), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Sets the password with a setup/reset token, signs out other sessions, and signs in. */
export async function setPasswordWithToken(
  db: Db,
  emailRaw: string,
  token: string,
  password: string,
  now: Date,
): Promise<{ token: string; user: PublicUser }> {
  const user = await findUser(db, emailRaw);
  if (!setupTokenValid(user, token, now) || !user || user.disabled) throw new AuthError(400, "This link has expired. Ask for a new one.");
  const problem = passwordProblem(password);
  if (problem) throw new AuthError(400, problem);
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password), setupTokenHash: null, setupExpiresAt: null, failedLogins: 0, lockedUntil: null })
    .where(eq(users.id, user.id));
  await db.delete(sessions).where(eq(sessions.userId, user.id));
  return { token: await createSession(db, user.id, now), user: publicUser(user) };
}

export async function changePassword(db: Db, user: User, current: string, next: string, keepToken: string): Promise<void> {
  if (!(await verifyPassword(current, user.passwordHash))) throw new AuthError(400, "Your current password is wrong.");
  const problem = passwordProblem(next);
  if (problem) throw new AuthError(400, problem);
  await db.update(users).set({ passwordHash: await hashPassword(next) }).where(eq(users.id, user.id));
  // Sign out every other device.
  const keep = sha256(keepToken);
  const rows = await db.select({ tokenHash: sessions.tokenHash }).from(sessions).where(eq(sessions.userId, user.id));
  for (const row of rows) if (row.tokenHash !== keep) await db.delete(sessions).where(eq(sessions.tokenHash, row.tokenHash));
}
