import { desc, inArray, lt, and, eq } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { staffActivity } from "../../db/schema.ts";
import { errorMessage } from "../../shared/errors.ts";
import { can, type Permission } from "../auth/auth.roles.ts";

/** Who did what in the admin area. Each area is shown only to roles that may work in it. */
const AREAS = { website: "content", plans: "plans", authors: "authors.view", team: "team" } as const satisfies Record<string, Permission>;
export type ActivityArea = keyof typeof AREAS;

const PER_PAGE = 50;

/** Never stops the work it reports on. */
export async function logActivity(app: AppContext, entry: { by: string; area: ActivityArea; action: string; target?: string }): Promise<void> {
  try {
    await app.db.insert(staffActivity).values({ at: app.now(), email: entry.by, area: entry.area, action: entry.action, target: (entry.target ?? "").slice(0, 300) });
  } catch (error) {
    app.log.warn({ message: errorMessage(error), action: entry.action }, "activity not logged");
  }
}

/** Newest first. before: the id the previous page ended with. */
export async function listActivity(app: AppContext, role: string, filter: { area: string; before: number; limit?: number }) {
  const allowed = (Object.keys(AREAS) as ActivityArea[]).filter((area) => can(role, AREAS[area]));
  const limit = filter.limit ?? PER_PAGE;
  if (allowed.length === 0) return { areas: allowed, activity: [], hasMore: false };
  const rows = await app.db.select().from(staffActivity).where(and(
    inArray(staffActivity.area, allowed),
    allowed.includes(filter.area as ActivityArea) ? eq(staffActivity.area, filter.area) : undefined,
    Number.isSafeInteger(filter.before) && filter.before > 0 ? lt(staffActivity.id, filter.before) : undefined,
  )).orderBy(desc(staffActivity.id)).limit(limit + 1);
  return { areas: allowed, activity: rows.slice(0, limit), hasMore: rows.length > limit };
}
