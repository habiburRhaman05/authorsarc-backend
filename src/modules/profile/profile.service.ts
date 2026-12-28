import { and, count, eq, gt } from "drizzle-orm";
import { z } from "zod";
import type { AppContext } from "../../context.ts";
import { sessions, users, type User } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";
import { optionalText } from "../../shared/http/validation.ts";
import { normEmail } from "../../shared/links.ts";
import { findUser, publicUser, signOutOthers, verifyPassword } from "../auth/auth.service.ts";
import { getAuthor, recordEvent } from "../authors/authors.repository.ts";

/** A team member's own profile. */

export const profileDetails = z.object({ name: z.string().trim().min(1).max(120), phone: optionalText(40), jobTitle: optionalText(80) });

export async function getProfile(app: AppContext, user: User) {
  const [open] = await app.db.select({ n: count() }).from(sessions).where(and(eq(sessions.userId, user.id), gt(sessions.expiresAt, app.now())));
  return {
    profile: { email: user.email, name: user.name ?? "", phone: user.phone ?? "", jobTitle: user.jobTitle ?? "", photoUrl: user.photoUrl, createdAt: user.createdAt },
    otherDevices: Math.max(0, (open?.n ?? 1) - 1),
    user: publicUser(user),
  };
}

export async function updateProfile(app: AppContext, user: User, values: Partial<Pick<User, "name" | "phone" | "jobTitle" | "photoUrl" | "email">>) {
  const [updated] = await app.db.update(users).set(values).where(eq(users.id, user.id)).returning();
  return getProfile(app, updated ?? user);
}

/** The sign-in email. Needs the password, and signs out other devices. */
export async function changeEmail(app: AppContext, user: User, input: Record<string, unknown>, keepToken: string) {
  const email = normEmail(typeof input["email"] === "string" ? input["email"] : "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new AppError(400, "Enter a valid email address.");
  if (email === user.email) throw new AppError(400, "This is already your email.");
  if (!(await verifyPassword(String(input["currentPassword"] ?? ""), user.passwordHash))) throw new AppError(400, "Your current password is wrong.");
  if ((await findUser(app.db, email)) || (await getAuthor(app.db, email))) throw new AppError(409, "This email is already used by another account.");
  // A password link sent to the old address must not work any more.
  await app.db.update(users).set({ setupTokenHash: null, setupExpiresAt: null }).where(eq(users.id, user.id));
  const result = await updateProfile(app, user, { email });
  await signOutOthers(app.db, user.id, keepToken);
  await recordEvent(app.db, email, "team_email_changed", { from: user.email });
  return { ...result, otherDevices: 0 };
}
