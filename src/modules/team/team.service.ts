import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { sessions, users, type User } from "../../db/schema.ts";
import { logActivity } from "../activity/activity.service.ts";
import { isStaffRole, STAFF_ROLES } from "../auth/auth.roles.ts";
import { findUser, issueSetupToken } from "../auth/auth.service.ts";
import { getAuthor, recordEvent } from "../authors/authors.repository.ts";
import { profileDetails } from "../profile/profile.service.ts";
import { AppError } from "../../shared/errors.ts";
import { normEmail } from "../../shared/links.ts";

const LINK_DAYS = 3;
const memberDetails = profileDetails.partial();

const memberView = (user: User, now: Date) => ({
  id: user.id,
  email: user.email,
  name: user.name,
  jobTitle: user.jobTitle,
  phone: user.phone,
  photoUrl: user.photoUrl,
  role: user.role,
  status: user.disabled ? "disabled" : user.passwordHash ? "active" : "invited",
  linkExpired: !user.passwordHash && (!user.setupExpiresAt || user.setupExpiresAt < now),
  lastLoginAt: user.lastLoginAt,
  createdAt: user.createdAt,
});

export async function listTeam(app: AppContext) {
  const rows = await app.db.select().from(users).where(inArray(users.role, [...STAFF_ROLES])).orderBy(asc(users.createdAt), asc(users.id));
  return { members: rows.map((row) => memberView(row, app.now())) };
}

async function setupLink(app: AppContext, user: { email: string; role: string; name?: string | null }) {
  if (!isStaffRole(user.role)) throw new AppError(400, "This is not a team login.");
  const token = await issueSetupToken(app.db, user.email, { role: user.role, name: user.name ?? undefined, now: app.now(), days: LINK_DAYS });
  const site = app.config.FRONTEND_URL.replace(/\/$/, "");
  return { url: `${site}/set-password?email=${encodeURIComponent(user.email)}&t=${encodeURIComponent(token)}`, expiresInDays: LINK_DAYS };
}

export async function inviteMember(app: AppContext, input: Record<string, unknown>, by: string) {
  const email = normEmail(typeof input["email"] === "string" ? input["email"] : "");
  const name = typeof input["name"] === "string" ? input["name"].trim().slice(0, 120) : "";
  const role = input["role"];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new AppError(400, "Enter a valid email address.");
  if (name === "") throw new AppError(400, "Enter their name.");
  if (!isStaffRole(role)) throw new AppError(400, "Choose a role.");
  const [user, author] = await Promise.all([findUser(app.db, email), getAuthor(app.db, email)]);
  if (user && isStaffRole(user.role)) throw new AppError(409, "This person is already on the team.");
  if (user || author) throw new AppError(409, "This email belongs to an author. Please use a different email for the team login.");
  const link = await setupLink(app, { email, role, name });
  await recordEvent(app.db, email, "team_invited", { role, by });
  await logActivity(app, { by: by, area: "team", action: "team.invited", target: email });
  return link;
}

/** A team member other than the person asking. Nobody edits their own login here, so one owner always remains. */
async function otherMember(app: AppContext, id: number, actor: User): Promise<User> {
  const [user] = await app.db.select().from(users).where(eq(users.id, id)).limit(1);
  if (!user || !isStaffRole(user.role)) throw new AppError(404, "Team member not found.");
  if (user.id === actor.id) throw new AppError(400, "You cannot change your own login here.");
  return user;
}

export async function newMemberLink(app: AppContext, id: number, actor: User) {
  const user = await otherMember(app, id, actor);
  if (user.disabled) throw new AppError(400, "Turn this login on first.");
  const link = await setupLink(app, user);
  await recordEvent(app.db, user.email, "team_link_issued", { by: actor.email });
  await logActivity(app, { by: actor.email, area: "team", action: "team.link", target: user.email });
  return link;
}

export async function updateMember(app: AppContext, id: number, input: Record<string, unknown>, actor: User) {
  const user = await otherMember(app, id, actor);
  const { role, disabled } = input;
  const details = memberDetails.safeParse(input);
  if (!details.success) throw new AppError(400, "Please check the name, job title and phone.");
  // Only the fields that were sent are changed.
  const sent = Object.fromEntries(Object.entries(details.data).filter(([key]) => input[key] !== undefined));
  if (role === undefined && disabled === undefined && Object.keys(sent).length === 0) throw new AppError(400, "Nothing to change.");
  if (role !== undefined && !isStaffRole(role)) throw new AppError(400, "Choose a role.");
  if (disabled !== undefined && typeof disabled !== "boolean") throw new AppError(400, "disabled must be true or false.");
  const change = { ...sent, ...(role !== undefined ? { role } : {}), ...(disabled !== undefined ? { disabled } : {}) };
  const [updated] = await app.db.update(users).set(change).where(eq(users.id, user.id)).returning();
  if (disabled === true) await app.db.delete(sessions).where(eq(sessions.userId, user.id));
  await recordEvent(app.db, user.email, "team_changed", { ...change, by: actor.email });
  await logActivity(app, { by: actor.email, area: "team", action: disabled === true ? "team.login_off" : disabled === false ? "team.login_on" : "team.changed", target: user.email });
  return { member: memberView(updated ?? user, app.now()) };
}

/** Only an invitation nobody has used yet can be removed. A login that was used is switched off instead. */
export async function cancelInvite(app: AppContext, id: number, actor: User): Promise<void> {
  const user = await otherMember(app, id, actor);
  const removed = await app.db.delete(users).where(and(eq(users.id, user.id), isNull(users.passwordHash))).returning({ id: users.id });
  if (removed.length === 0) throw new AppError(400, "This login is already in use. Turn it off instead.");
  await recordEvent(app.db, user.email, "team_invite_cancelled", { by: actor.email });
  await logActivity(app, { by: actor.email, area: "team", action: "team.invite_cancelled", target: user.email });
}
