import type { AppContext } from "../../context.ts";
import { findAuthorByLocation } from "../authors/authors.repository.ts";
import { accessOf, tierOf } from "../plans/plans.access.ts";
import { todayIn } from "../../shared/dates.ts";

/**
 * Whether an author's website may be shown. Every page of the site asks this when it loads: a cancelled or
 * trial-ended author gets a blocker instead of their content. Unknown sub-accounts (our own template/demo site) stay on.
 */
export async function siteStatus(app: AppContext, locationId: string): Promise<{ active: boolean; reason: string | null; reviews: boolean }> {
  // Unknown sub-accounts (our template / showcase sites) show everything.
  if (!/^[A-Za-z0-9]{8,40}$/.test(locationId)) return { active: true, reason: null, reviews: true };
  const author = await findAuthorByLocation(app.db, locationId);
  if (!author) return { active: true, reason: null, reviews: true };
  const access = accessOf(author, todayIn(app.config.TIMEZONE, app.now()));
  // reviews: false makes the site hide its Reviews menu links (Momentum feature).
  return { active: !access.locked, reason: access.reason, reviews: tierOf(author) === "momentum" };
}
