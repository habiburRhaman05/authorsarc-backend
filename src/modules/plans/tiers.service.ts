import { JOBS, type AppContext } from "../../context.ts";
import type { Author } from "../../db/schema.ts";
import { getAuthor, recordEvent, updateAuthor } from "../authors/authors.repository.ts";
import { EMAIL_SERIES_STEP } from "../emails/emails.service.ts";
import { LEAD_MAGNET_STEP } from "../lead-magnet/lead-magnet.service.ts";
import { tierOf, type Tier } from "./plans.access.ts";

/**
 * What a Momentum feature must do when an author drops to Foundation (pause) or comes back to Momentum (resume).
 * Rules for every step:
 *  - keep all data: pause hides or stops, it never deletes; resume brings back exactly what was there
 *  - idempotent: a job can be retried, so running a step twice must be harmless
 *  - return a short note for the author's event log
 *
 * Features that switch themselves by reading the plan level live need no step here:
 *  - reviews: the site's reviews list and Reviews menu links follow /api/public/* (plan level read on each request)
 *  - SEO & sharing: the texts stay on the site, only editing is locked
 *  - inbox: dashboard only, locked by the server
 * Steps: email series (R05: the "AA Series On" gate in GHL). Still to add, each with its feature: lead magnet (R09: hide the
 * offer), shop (R13: hide the Shop page and links, stop checkout).
 */
export interface TierStep {
  feature: string;
  pause(app: AppContext, author: Author): Promise<string | void>;
  resume(app: AppContext, author: Author): Promise<string | void>;
}

export const TIER_STEPS: TierStep[] = [EMAIL_SERIES_STEP, LEAD_MAGNET_STEP];

/** Saves a new plan level and, if it really changed, queues the pause / resume job. Every tier change goes through here. */
export async function changeTier(app: AppContext, author: Author, to: Tier, info: Record<string, unknown> = {}): Promise<boolean> {
  if (author.planTier === to) return false;
  const stored = author.planTier;
  const from = tierOf(author); // what the author had in effect (unset counts as Foundation)
  await updateAuthor(app.db, author.email, { planTier: to });
  author.planTier = to;
  await recordEvent(app.db, author.email, "tier_changed", { from: stored ?? null, to, ...info });
  // First time set to Foundation (was unset) changes nothing in effect, so no job.
  if (from !== to) await app.queue.enqueue(JOBS.tierChanged, { email: author.email, from, to });
  return true;
}

/**
 * Job: runs the pause steps (Momentum -> Foundation) or resume steps (Foundation -> Momentum).
 * If the author has changed plan again since the job was queued, it does nothing: a newer job carries the newer change.
 * A failed step is logged and the job fails, so pg-boss retries it (steps are idempotent).
 */
export async function applyTierChange(app: AppContext, email: string, to: Tier, steps: TierStep[] = TIER_STEPS): Promise<{ ran: string[]; skipped?: string }> {
  const author = await getAuthor(app.db, email);
  if (!author) return { ran: [], skipped: "no author" };
  if (tierOf(author) !== to) return { ran: [], skipped: "plan changed again" };
  const action = to === "momentum" ? "resume" : "pause";
  const ran: string[] = [];
  const failed: string[] = [];
  const notes: Record<string, string> = {};
  for (const step of steps) {
    try {
      const note = await step[action](app, author);
      ran.push(step.feature);
      if (note) notes[step.feature] = note;
    } catch (error) {
      failed.push(step.feature);
      notes[step.feature] = error instanceof Error ? error.message : String(error);
    }
  }
  await recordEvent(app.db, email, to === "momentum" ? "tier_upgraded" : "tier_downgraded", { action, ran, failed, notes });
  if (failed.length > 0) throw new Error(`tier ${action} failed for: ${failed.join(", ")}`);
  return { ran };
}
