import type { Author } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";

/**
 * Whether an author's dashboard is locked. A locked author can still log in and sees their plan with an upgrade
 * button, but every other dashboard call is refused by the server (not just hidden in the page).
 *  - cancelled: they cancelled, or GHL reports the subscription cancelled
 *  - trial_ended: the free trial ran out and nothing was paid
 * An author the owner manages by hand (adminManaged) is never locked.
 */
export type LockReason = "cancelled" | "trial_ended";

export interface Access {
  locked: boolean;
  reason: LockReason | null;
  message: string;
}

export const LOCK_MESSAGES: Record<LockReason, string> = {
  cancelled: "Your AuthorsARC subscription has been cancelled. Your website is offline and your dashboard is locked. Choose a plan to switch everything back on.",
  trial_ended: "Your free trial has ended. Your website is offline and your dashboard is locked. Choose a plan to switch everything back on.",
};

export function accessOf(author: Pick<Author, "billingStatus" | "trialEndAt" | "cancelledAt" | "adminManaged">, today: string): Access {
  if (author.adminManaged) return { locked: false, reason: null, message: "" };
  if (author.billingStatus === "cancelled") return { locked: true, reason: "cancelled", message: LOCK_MESSAGES.cancelled };
  const trialRanOut = author.billingStatus === "trial" && (author.cancelledAt !== null || (author.trialEndAt !== null && author.trialEndAt < today));
  if (trialRanOut) return { locked: true, reason: "trial_ended", message: LOCK_MESSAGES.trial_ended };
  return { locked: false, reason: null, message: "" };
}

// ---- Plan level (Foundation / Momentum) ----

export type Tier = "foundation" | "momentum";

/** The premium dashboard areas. Each one is refused by the server (402) for a Foundation author. */
export const PREMIUM_FEATURES = ["reviews", "seo", "inbox", "emails", "lead-magnet", "products", "orders", "payments", "analytics"] as const;
/** Momentum areas whose screens already work. The others show "being prepared" to a Momentum author. */
export const READY_FEATURES: ReadonlySet<string> = new Set(["reviews", "seo", "inbox", "emails", "lead-magnet"]);
/** Site texts that belong to "SEO & sharing" (a Momentum area). Foundation authors can't change them. */
export const SEO_LABELS: ReadonlySet<string> = new Set(["Meta Title", "Meta Description", "Og Title", "Og Description", "Og Image Url", "Site Favicon Url"]);
export type PremiumFeature = (typeof PREMIUM_FEATURES)[number];
export const isPremiumFeature = (value: unknown): value is PremiumFeature =>
  typeof value === "string" && (PREMIUM_FEATURES as readonly string[]).includes(value);

/**
 * The author's plan level as the server trusts it: only the stored value "momentum" unlocks. Anything else
 * (null, empty, an unknown word) is Foundation, so missing data never opens a premium feature.
 * The stored value comes from the GHL SaaS plan (webhooks, payments, dashboard loads, Refresh) or, for an
 * author the owner manages by hand, from the owner.
 */
export function tierOf(author: Pick<Author, "planTier"> | undefined | null): Tier {
  return author?.planTier === "momentum" ? "momentum" : "foundation";
}

export const PREMIUM_MESSAGE = "This is part of the Momentum plan. Upgrade to unlock it.";

/** A Momentum feature asked for by a Foundation author (answered 402 "premium_required"). */
export class PremiumError extends AppError {
  constructor(feature: string) {
    super(402, PREMIUM_MESSAGE, { code: "premium_required", details: { feature } });
  }
}
