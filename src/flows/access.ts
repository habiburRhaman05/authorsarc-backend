import type { Author } from "../db/schema.ts";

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
