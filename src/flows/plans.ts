import { sql } from "drizzle-orm";
import type { AppContext } from "../context.ts";
import type { RawPlan } from "../ghl/api.ts";
import { planLinks } from "../db/schema.ts";

export interface PublicPlan {
  id: string;
  name: string;
  /** "Classic", "Modern"... taken from the plan title "Basic (Classic)". */
  style: string;
  description: string;
  trialDays: number;
  prices: Array<{ interval: "month" | "year" | string; amount: number; currency: string; label: string }>;
  /** Where "Choose this plan" goes. null until the payment link has been saved for this plan. */
  paymentUrl: string | null;
}

const CACHE_MS = 5 * 60 * 1000;
let cache: { at: number; plans: RawPlan[] } | undefined;

/** Plans come live from GHL (cached 5 min, last good copy used if GHL is down). */
async function livePlans(app: AppContext): Promise<RawPlan[]> {
  const now = app.now().getTime();
  if (cache && now - cache.at < CACHE_MS) return cache.plans;
  try {
    const plans = await app.ghl.listPlans({ flow: "plans" });
    cache = { at: now, plans };
    return plans;
  } catch (error) {
    if (cache) {
      app.log.warn({ message: String(error) }, "GHL plan list failed, serving the last copy");
      return cache.plans;
    }
    throw error;
  }
}

export function resetPlanCache(): void {
  cache = undefined;
}

const money = (amount: number, currency: string, symbol?: string): string =>
  `${symbol ?? (currency === "USD" ? "$" : currency + " ")}${amount.toFixed(2)}`;

function withEmail(url: string, email: string | undefined): string {
  if (!email) return url;
  try {
    const target = new URL(url);
    target.searchParams.set("email", email);
    return target.toString();
  } catch {
    return url;
  }
}

export async function getPlans(app: AppContext, options: { email?: string | undefined } = {}): Promise<PublicPlan[]> {
  const [raw, links] = await Promise.all([livePlans(app), app.db.select().from(planLinks)]);
  const byId = new Map(links.map((row) => [row.planId, row.paymentUrl]));
  return raw
    .slice()
    .sort((a, b) => (a.planLevel ?? 0) - (b.planLevel ?? 0))
    .map((plan) => {
      const url = byId.get(plan.planId);
      return {
        id: plan.planId,
        name: plan.title,
        style: /\(([^)]+)\)/.exec(plan.title)?.[1]?.trim() ?? plan.title,
        description: plan.description ?? "",
        trialDays: plan.trialPeriod ?? 0,
        prices: (plan.prices ?? [])
          .filter((price) => price.active !== false)
          .map((price) => ({
            interval: price.billingInterval,
            amount: price.amount,
            currency: price.currency,
            label: `${money(price.amount, price.currency, price.symbol)}/${price.billingInterval === "year" ? "year" : "month"}`,
          })),
        paymentUrl: url ? withEmail(url, options.email) : null,
      };
    });
}

export async function setPlanLink(app: AppContext, planId: string, paymentUrl: string): Promise<void> {
  await app.db
    .insert(planLinks)
    .values({ planId, paymentUrl })
    .onConflictDoUpdate({ target: planLinks.planId, set: { paymentUrl, updatedAt: sql`now()` } });
}
