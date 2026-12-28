import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import type { User } from "../../db/schema.ts";
import { type Permission, can, isStaffRole } from "./auth.roles.ts";
import { sessionUser } from "./auth.service.ts";
import { getAuthor } from "../authors/authors.repository.ts";
import { type Access, type Tier, accessOf, tierOf, type PremiumFeature, PremiumError } from "../plans/plans.access.ts";
import { todayIn } from "../../shared/dates.ts";
import { AppError } from "../../shared/errors.ts";
import { keyMatches, queryOf } from "../../shared/http/request.ts";

type UserHandler = (user: User, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type RouteHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function bearer(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  return typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

export const currentUser = (app: AppContext, request: FastifyRequest): Promise<User | undefined> => sessionUser(app.db, bearer(request), app.now());

export async function requireUser(app: AppContext, request: FastifyRequest): Promise<User> {
  const user = await currentUser(app, request);
  if (!user) throw new AppError(401, "Please log in.");
  return user;
}

/** The ADMIN_KEY (header or ?key=), used by scripts and the one-time GHL connect. */
export const hasAdminKey = (app: AppContext, request: FastifyRequest): boolean =>
  Boolean(app.config.ADMIN_KEY) && keyMatches(app.config.ADMIN_KEY as string, request.headers["x-admin-key"] ?? queryOf(request)["key"]);

/**
 * A cancelled / trial-ended author can still log in, but is LOCKED: only the plan screen works (see allowLocked).
 * Every other author route is refused here on the server, whatever the page shows.
 */
export async function authorAccess(app: AppContext, email: string): Promise<Access & { tier: Tier }> {
  const author = await getAuthor(app.db, email);
  const access = author ? accessOf(author, todayIn(app.config.TIMEZONE, app.now())) : { locked: false, reason: null, message: "" };
  return { ...access, tier: tierOf(author) };
}

const FORBIDDEN = "You do not have access to this.";

/** Wrappers that decide who may use a route. Every signed-in route goes through one of them. */
export function guards(app: AppContext) {
  return {
    /**
     * A signed-in author, on their own data only (the email always comes from the session).
     * premium: the route belongs to a Momentum feature. A Foundation author gets 402 "premium_required" from the
     * server (the stored plan level is checked on every call, so hiding the tab in the page is never the only lock).
     */
    author:
      (handler: UserHandler, options: { allowLocked?: boolean; premium?: PremiumFeature } = {}): RouteHandler =>
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const user = await requireUser(app, request);
        if (user.role !== "author") throw new AppError(403, FORBIDDEN);
        if (!options.allowLocked || options.premium) {
          const access = await authorAccess(app, user.email);
          if (access.locked) throw new AppError(403, access.message, { details: { locked: true, reason: access.reason } });
          if (options.premium && access.tier !== "momentum") throw new PremiumError(options.premium);
        }
        return handler(user, request, reply);
      },

    /** A staff login whose role has this permission (see auth.roles.ts). */
    staff:
      (permission: Permission, handler: UserHandler): RouteHandler =>
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const user = await requireUser(app, request);
        if (!can(user.role, permission)) throw new AppError(403, FORBIDDEN);
        return handler(user, request, reply);
      },

    /** Any staff login, whatever its role: for their own profile. */
    anyStaff:
      (handler: UserHandler): RouteHandler =>
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const user = await requireUser(app, request);
        if (!isStaffRole(user.role)) throw new AppError(403, FORBIDDEN);
        return handler(user, request, reply);
      },

    /** The same as staff(), but the ADMIN_KEY is accepted too. */
    staffOrKey:
      (permission: Permission, handler: RouteHandler): RouteHandler =>
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        if (!hasAdminKey(app, request)) {
          const user = await currentUser(app, request);
          if (!user || !can(user.role, permission)) throw new AppError(401, "unauthorized");
        }
        return handler(request, reply);
      },
  };
}
