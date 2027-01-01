import { PgBoss } from "pg-boss";
import { directDatabaseUrl } from "./config.ts";
import { JOBS, type AppContext, type JobName, type JobQueue } from "./context.ts";
import { getAuthor } from "./modules/authors/authors.repository.ts";
import { syncBookClick, syncBookClickTotals } from "./modules/book-clicks/book-clicks.service.ts";
import { applySiteActive, cleanupUnpaid, expireTrials } from "./modules/billing/lifecycle.service.ts";
import { runEmailSync } from "./modules/emails/emails.service.ts";
import { emptyTrash } from "./modules/content/pages.service.ts";
import { makeCover3d } from "./modules/onboarding/cover-3d.service.ts";
import type { OnboardingInput } from "./modules/onboarding/onboarding.input.ts";
import { runTrialBuild, markBuildFailed } from "./modules/onboarding/trial-build.service.ts";
import { applyTierChange } from "./modules/plans/tiers.service.ts";
import { syncResourceContact, type ResourceJob } from "./modules/resources/resources.service.ts";
import { writePageLinks } from "./modules/site/page-links.service.ts";
import { writeAuthorValues } from "./modules/site/site-values.service.ts";

const RETRY_LIMIT = 3;

const JOB_OPTIONS = {
  [JOBS.trialBuild]: { retryLimit: RETRY_LIMIT, retryDelay: 30, retryBackoff: true, expireInSeconds: 3600 },
  [JOBS.siteActive]: { retryLimit: 5, retryDelay: 10, retryBackoff: true, expireInSeconds: 300 },
  [JOBS.installValues]: { retryLimit: RETRY_LIMIT, retryDelay: 30, retryBackoff: true, expireInSeconds: 900 },
  [JOBS.cover3d]: { retryLimit: 2, retryDelay: 30, retryBackoff: true, expireInSeconds: 900 },
  [JOBS.expireTrials]: { retryLimit: 2, retryDelay: 60, expireInSeconds: 900 },
  [JOBS.cleanupUnpaid]: { retryLimit: 2, retryDelay: 60, expireInSeconds: 900 },
  [JOBS.tierChanged]: { retryLimit: 5, retryDelay: 60, retryBackoff: true, expireInSeconds: 900 },
  [JOBS.emailSync]: { retryLimit: 5, retryDelay: 60, retryBackoff: true, expireInSeconds: 900 },
  [JOBS.resourceContact]: { retryLimit: 8, retryDelay: 30, retryBackoff: true, expireInSeconds: 300 },
  [JOBS.bookClick]: { retryLimit: 8, retryDelay: 30, retryBackoff: true, expireInSeconds: 300 },
  [JOBS.bookClickTotals]: { retryLimit: 2, retryDelay: 60, expireInSeconds: 1800 },
} as const satisfies Record<JobName, object>;

export function createBoss(databaseUrl: string): PgBoss {
  // pg-boss needs a direct (non-pooled) connection for its locking.
  return new PgBoss({ connectionString: directDatabaseUrl(databaseUrl), schema: "pgboss" });
}

export function bossQueue(boss: PgBoss): JobQueue {
  return {
    async enqueue(name, data) {
      await boss.send(name, data, JOB_OPTIONS[name]);
    },
  };
}

interface TrialBuildData {
  input: OnboardingInput;
}

/** Registers every background job. Each job is retried by the queue; failures are visible in author_events. */
export async function registerWorkers(boss: PgBoss, app: AppContext): Promise<void> {
  for (const name of Object.values(JOBS)) await boss.createQueue(name);

  await boss.work<TrialBuildData>(JOBS.trialBuild, async (jobs) => {
    for (const job of jobs) {
      try {
        await runTrialBuild(app, job.id, job.data.input);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        app.log.error({ job: job.id, email: job.data.input.email, message }, "trial build failed");
        if (job.retryCount >= RETRY_LIMIT) await markBuildFailed(app, job.data.input.email, message);
        throw error;
      }
    }
  });

  await boss.work<{ email: string; to: "foundation" | "momentum" }>(JOBS.tierChanged, async (jobs) => {
    for (const job of jobs) await applyTierChange(app, job.data.email, job.data.to);
  });
  await boss.work<{ email: string; rerender?: boolean }>(JOBS.emailSync, async (jobs) => {
    for (const job of jobs) await runEmailSync(app, job.data.email, job.data.rerender === true);
  });
  await boss.work<ResourceJob>(JOBS.resourceContact, async (jobs) => {
    for (const job of jobs) await syncResourceContact(app, job.data);
  });
  await boss.work<{ id: number }>(JOBS.bookClick, async (jobs) => {
    for (const job of jobs) await syncBookClick(app, job.data.id);
  });
  await boss.work(JOBS.bookClickTotals, async () => {
    app.log.info(await syncBookClickTotals(app), "book click totals run finished");
  });
  await boss.work<{ email: string; active: boolean }>(JOBS.siteActive, async (jobs) => {
    for (const job of jobs) await applySiteActive(app, job.data.email, job.data.active);
  });

  await boss.work<{ email: string; locationId: string }>(JOBS.installValues, async (jobs) => {
    for (const job of jobs) {
      const author = await getAuthor(app.db, job.data.email);
      if (!author) continue;
      await writeAuthorValues(app, author, job.data.locationId, { newSite: true });
      await writePageLinks(app, job.data.locationId, author.email).catch((error) => app.log.warn({ message: String(error) }, "page links failed"));
    }
  });

  await boss.work<{ email: string }>(JOBS.cover3d, async (jobs) => {
    for (const job of jobs) await makeCover3d(app, job.data.email);
  });

  await boss.work(JOBS.expireTrials, async () => {
    const result = await expireTrials(app);
    app.log.info({ expired: result.expired.length }, "trial expiry run finished");
  });

  await boss.work(JOBS.cleanupUnpaid, async () => {
    const result = await cleanupUnpaid(app);
    app.log.info({ tagged: result.tagged.length }, "90-day cleanup run finished");
    await emptyTrash(app);
  });

  // Same times Make used (09:00 and 09:30 New York).
  await boss.schedule(JOBS.expireTrials, "0 9 * * *", null, { tz: app.config.TIMEZONE });
  await boss.schedule(JOBS.cleanupUnpaid, "30 9 * * *", null, { tz: app.config.TIMEZONE });
  await boss.schedule(JOBS.bookClickTotals, "0 3 * * *", null, { tz: app.config.TIMEZONE });
}
