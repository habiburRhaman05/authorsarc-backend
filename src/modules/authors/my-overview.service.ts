import { asc, eq } from "drizzle-orm";
import type { AppContext } from "../../context.ts";
import { books } from "../../db/schema.ts";
import { authorOf } from "./authors.lookup.ts";
import { bookLimitFor } from "../books/books.service.ts";
import { buildStatus } from "../onboarding/build-status.service.ts";
import { planOf } from "../plans/my-plan.service.ts";
import { accessOf, tierOf, PREMIUM_FEATURES } from "../plans/plans.access.ts";
import { refreshDomainStatus } from "../site/domain-status.service.ts";
import { todayIn } from "../../shared/dates.ts";

/** Everything the author dashboard's first screen needs. */
export async function authorOverview(app: AppContext, email: string) {
  const author = await authorOf(app, email);
  const access = accessOf(author, todayIn(app.config.TIMEZONE, app.now()));
  /** GHL SaaS v2 has no plan-change API: authors upgrade in their sub-account's Company Billing page. */
  const upgradeUrl = author.locationId ? `${app.config.GHL_APP_URL.replace(/\/$/, "")}/v2/location/${author.locationId}/settings/company-billing` : null;
  const profile = { name: author.name ?? "", email: author.email, photoUrl: author.photoUrl ?? "", tagline: author.tagline ?? "", style: author.template ?? "" };
  if (access.locked) {
    // Locked: only the plan and the way back. No books, fans, site or domain data leaves the server.
    const plan = await planOf(app, author);
    return {
      locked: true,
      reason: access.reason,
      message: access.message,
      profile,
      billing: { status: author.billingStatus ?? "pending", trialEndsAt: author.trialEndAt, cancelledAt: author.cancelledAt, trialStartAt: author.trialStartAt, interval: plan?.interval ?? author.planInterval ?? null },
      plan: plan ?? null,
      tier: tierOf(author),
      upgradeUrl,
      supportEmail: app.config.SUPPORT_EMAIL,
    };
  }
  const [plan, domainStatus] = await Promise.all([planOf(app, author), refreshDomainStatus(app, author)]);
  const interval = plan?.interval ?? author.planInterval ?? undefined;
  const [status, list] = await Promise.all([
    buildStatus(app, email, undefined, { sessionEmail: email }),
    app.db.select().from(books).where(eq(books.authorEmail, email)).orderBy(asc(books.sortOrder), asc(books.id)),
  ]);
  return {
    locked: false,
    profile,
    billing: { status: author.billingStatus ?? "pending", trialEndsAt: author.trialEndAt, cancelledAt: author.cancelledAt, trialStartAt: author.trialStartAt, interval: interval ?? null },
    bookLimit: bookLimitFor(interval),
    plan: plan ?? null,
    /** Set from the live GHL plan by planOf above. The server checks the same value on every premium route. */
    tier: tierOf(author),
    premiumFeatures: PREMIUM_FEATURES,
    upgradeUrl,
    domain: { name: author.customDomain ?? "", status: domainStatus },
    site: { ready: status.stage === "ready", stage: status.stage, percent: status.percent, previewUrl: status.previewUrl ?? null, hasSubAccount: Boolean(author.locationId) },
    books: list,
  };
}
