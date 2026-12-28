import { and, eq, sql } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { type Author, planLinks } from "../../db/schema.ts";
import type { RawPlan } from "../../integrations/ghl/api.ts";

export type PlanTier = "foundation" | "momentum";
export const TIERS: readonly PlanTier[] = ["foundation", "momentum"];

export interface PublicPlan {
  id: string;
  name: string;
  /** "foundation" or "momentum", read from the plan title (see planTier). */
  tier: PlanTier;
  /** "Classic", "Modern"... taken from the plan title "Basic (Classic)". */
  style: string;
  description: string;
  /** Plain-language list of what the plan includes (from the GHL plan's products and limits). */
  includes: string[];
  trialDays: number;
  prices: Array<{
    interval: "month" | "year" | string;
    amount: number;
    currency: string;
    label: string;
    /** Where "Choose this plan" goes for this billing period. null until a link has been saved. */
    paymentUrl: string | null;
  }>;
  /** The monthly link (or the yearly one if that is all there is). null until one has been saved. */
  paymentUrl: string | null;
  /** For the admin area: whether the website offers this plan now. */
  onSale?: boolean;
}

const CACHE_MS = 5 * 60 * 1000;
let cache: { at: number; plans: RawPlan[] } | undefined;

/** Plans come live from GHL (cached 5 min, last good copy used if GHL is down). */
export async function livePlans(app: AppContext): Promise<RawPlan[]> {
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

const PRODUCT_LABELS: Record<string, string> = {
  websites: "Your author website, built for you",
  funnels: "Book landing pages",
  blogs: "Blog for news and updates",
  crm: "Fan list and CRM",
  "form-builder": "Signup and contact forms",
  "survey-builder": "Reader surveys",
  quizzes: "Reader quizzes",
  "web-chat": "Website chat",
  "qr-codes": "QR codes for events and print",
};

const stripHtml = (value: string): string => value.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const STYLES = ["classic", "creative", "minimalist", "minimal", "modern", "bold", "literary"];
const cap = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** The template style of a GHL plan: "Basic (Creative)" and "Authorsarc Creative Temp Updated - Basic" both give "Creative". */
export function planStyle(title: string): string {
  const inBrackets = /\(([^)]+)\)/.exec(title)?.[1]?.trim();
  if (inBrackets) return inBrackets;
  const words = title.toLowerCase().split(/[^a-z]+/);
  const known = STYLES.find((style) => words.includes(style));
  return known ? cap(known) : title.trim();
}

/**
 * The plan level from the GHL plan title. Only a title with the word "Momentum" unlocks the premium features;
 * every other title ("Basic", "Foundation", anything unknown) is Foundation, so a typo can never unlock them.
 */
export function planTier(title: string | null | undefined): PlanTier {
  return /\bmomentum\b/i.test(title ?? "") ? "momentum" : "foundation";
}

export const isTier = (value: unknown): value is PlanTier => value === "foundation" || value === "momentum";

/** The name shown on the website: "Foundation (Modern)" or "Momentum (Modern)", whatever the GHL title looks like. */
export function planName(title: string): string {
  const style = planStyle(title);
  if (style === title.trim()) return title;
  return `${cap(planTier(title))} (${style})`;
}

function includesOf(plan: RawPlan): string[] {
  const products = new Set(plan.saasProducts ?? []);
  const list = Object.keys(PRODUCT_LABELS).filter((key) => products.has(key)).map((key) => PRODUCT_LABELS[key] as string);
  if (plan.contactLimit) list.push(`Up to ${plan.contactLimit.toLocaleString("en-US")} fans and contacts`);
  list.splice(1, 0, "Custom domain");
  return list;
}

export interface CurrentPlan {
  planId: string;
  name: string;
  style: string;
  tier: PlanTier;
  interval: string;
  amount: number;
  label: string;
  /** GHL subscription status: trialing, active, past_due, canceled... */
  status: string;
}

const PLAN_MEMO_MS = 2 * 60 * 1000;
const planMemo = new Map<string, { at: number; plan: CurrentPlan | undefined }>();

export function forgetCurrentPlan(locationId?: string): void {
  if (locationId) planMemo.delete(locationId);
  else planMemo.clear();
}

/** The plan GHL actually bills this author's sub-account for (live, memoised 2 min). */
export async function currentPlanOf(app: AppContext, author: Author): Promise<CurrentPlan | undefined> {
  const locationId = author.locationId;
  if (!locationId) return undefined;
  const now = app.now().getTime();
  const memo = planMemo.get(locationId);
  if (memo && now - memo.at < PLAN_MEMO_MS) return memo.plan;
  const ctx = { flow: "plan", email: author.email };
  const sub = await app.ghl.getSaasSubscription(locationId, ctx);
  let plan: CurrentPlan | undefined;
  if (sub) {
    for (const raw of await livePlans(app)) {
      const price = (raw.prices ?? []).find((entry) => entry.id === sub.priceId);
      if (!price) continue;
      plan = {
        planId: raw.planId,
        name: raw.title,
        style: planStyle(raw.title),
        tier: planTier(raw.title),
        interval: price.billingInterval,
        amount: price.amount,
        label: `${money(price.amount, price.currency, price.symbol)}/${price.billingInterval === "year" ? "year" : "month"}`,
        status: sub.status,
      };
      break;
    }
  }
  planMemo.set(locationId, { at: now, plan });
  return plan;
}

/**
 * Two GHL plans of one style and tier (e.g. an updated "Basic (Creative)" next to the old one): the public list
 * shows only the newest one that has a payment link, so the old one steps aside as soon as the new one can be
 * bought. GHL plan ids grow with time, so the larger id is the newer plan. Foundation and Momentum of the same
 * style are different plans and both stay.
 */
function onePlanPerStyle(plans: RawPlan[], hasLink: (plan: RawPlan) => boolean): RawPlan[] {
  const styleOf = (plan: RawPlan): string => `${planStyle(plan.title).toLowerCase()}:${planTier(plan.title)}`;
  const winner = new Map<string, RawPlan>();
  for (const plan of plans) {
    const key = styleOf(plan);
    const best = winner.get(key);
    if (!best) {
      winner.set(key, plan);
      continue;
    }
    const [a, b] = [hasLink(plan), hasLink(best)];
    if ((a && !b) || (a === b && plan.planId > best.planId)) winner.set(key, plan);
  }
  return plans.filter((plan) => winner.get(styleOf(plan)) === plan);
}

export async function getPlans(
  app: AppContext,
  options: { email?: string | undefined; everyPlan?: boolean } = {},
): Promise<PublicPlan[]> {
  const [all, links] = await Promise.all([livePlans(app), app.db.select().from(planLinks)]);
  const byKey = new Map(links.map((row) => [`${row.planId}:${row.interval}`, row.paymentUrl]));
  const hasLink = (plan: RawPlan): boolean => byKey.has(`${plan.planId}:month`) || byKey.has(`${plan.planId}:year`);
  // The website lists only plans that can be bought (a payment link is saved), one per template style and tier.
  // Momentum is sold on the website only once MOMENTUM_PUBLIC is on (its features must exist before we take money).
  const onSale = (plan: RawPlan): boolean => hasLink(plan) && (app.config.MOMENTUM_PUBLIC === "on" || planTier(plan.title) !== "momentum");
  const raw = options.everyPlan ? all : onePlanPerStyle(all.filter(onSale), hasLink);
  const tierRank = (plan: RawPlan): number => TIERS.indexOf(planTier(plan.title));
  return raw
    .slice()
    .sort((a, b) => tierRank(a) - tierRank(b) || (a.planLevel ?? 0) - (b.planLevel ?? 0))
    .map((plan) => {
      const link = (interval: string): string | null => {
        const url = byKey.get(`${plan.planId}:${interval}`);
        return url ? withEmail(url, options.email) : null;
      };
      return {
        id: plan.planId,
        name: options.everyPlan ? plan.title : planName(plan.title),
        tier: planTier(plan.title),
        style: planStyle(plan.title),
        description: stripHtml(plan.description ?? ""),
        includes: includesOf(plan),
        trialDays: plan.trialPeriod ?? 0,
        prices: (plan.prices ?? [])
          .filter((price) => price.active !== false)
          .map((price) => ({
            interval: price.billingInterval,
            amount: price.amount,
            currency: price.currency,
            label: `${money(price.amount, price.currency, price.symbol)}/${price.billingInterval === "year" ? "year" : "month"}`,
            paymentUrl: link(price.billingInterval),
          })),
        paymentUrl: link("month") ?? link("year"),
        ...(options.everyPlan ? { onSale: onSale(plan) } : {}),
      };
    });
}

export async function setPlanLink(app: AppContext, planId: string, interval: string, paymentUrl: string): Promise<void> {
  await app.db
    .insert(planLinks)
    .values({ planId, interval, paymentUrl })
    .onConflictDoUpdate({ target: [planLinks.planId, planLinks.interval], set: { paymentUrl, updatedAt: sql`now()` } });
}

export async function deletePlanLink(app: AppContext, planId: string, interval: string): Promise<void> {
  await app.db.delete(planLinks).where(and(eq(planLinks.planId, planId), eq(planLinks.interval, interval)));
}
