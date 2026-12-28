import type { AppContext } from "../../context.ts";
import type { Author } from "../../db/schema.ts";
import { authorOf } from "../authors/authors.lookup.ts";
import { updateAuthor, getAuthor } from "../authors/authors.repository.ts";
import { syncPlanState } from "../billing/lifecycle.service.ts";
import { tierOf } from "./plans.access.ts";
import { type CurrentPlan, currentPlanOf, forgetCurrentPlan } from "./plans.service.ts";
import { changeTier } from "./tiers.service.ts";

/** "month" | "year" from the author's GHL SaaS subscription, cached on the author. Undefined if unknown. */
export async function planIntervalOf(app: AppContext, author: Author): Promise<string | undefined> {
  return (await planOf(app, author))?.interval ?? author.planInterval ?? undefined;
}

/** Live plan from GHL; keeps authors.plan_interval in step (it decides the book limit when GHL is unreachable). */
export async function planOf(app: AppContext, author: Author): Promise<CurrentPlan | undefined> {
  // Managed by hand by the owner: the plan period is whatever the owner set, GHL is not asked.
  if (author.adminManaged) return undefined;
  try {
    const plan = await currentPlanOf(app, author);
    if (plan && plan.interval !== author.planInterval) await updateAuthor(app.db, author.email, { planInterval: plan.interval });
    // An upgrade or downgrade in GHL shows up here within the 2-minute plan memo, even if the webhook was missed.
    if (plan) await changeTier(app, author, plan.tier, { plan: plan.name, via: "dashboard" });
    return plan;
  } catch (error) {
    app.log.warn({ email: author.email, message: String(error) }, "plan lookup failed");
    return undefined;
  }
}

/** "Already upgraded? Refresh": reads the plan from GHL now instead of waiting for the webhook or the 2-minute memo. */
export async function refreshMyPlan(app: AppContext, email: string): Promise<{ tier: "foundation" | "momentum"; plan: string | null }> {
  const author = await authorOf(app, email);
  if (author.locationId) forgetCurrentPlan(author.locationId);
  // An author the owner manages by hand keeps the tier the owner set; syncPlanState leaves them alone.
  const result = author.adminManaged ? {} : await syncPlanState(app, email);
  const fresh = (await getAuthor(app.db, email)) ?? author;
  return { tier: tierOf(fresh), plan: result.plan ?? null };
}
