import type { FastifyInstance } from "fastify";
import type { AppContext } from "../context.ts";
import { activityRoutes } from "./activity/activity.routes.ts";
import { authRoutes } from "./auth/auth.routes.ts";
import { adminAuthorsRoutes } from "./authors/authors.admin.routes.ts";
import { myOverviewRoutes } from "./authors/my-overview.routes.ts";
import { mySubscriptionRoutes, billingPageRoutes } from "./billing/billing.routes.ts";
import { publicBookClickRoutes } from "./book-clicks/book-clicks.routes.ts";
import { myBooksRoutes, publicBooksRoutes, booksEmbedRoutes } from "./books/books.routes.ts";
import { contactRoutes } from "./contact/contact.routes.ts";
import { adminContentRoutes, publicContentRoutes } from "./content/content.routes.ts";
import { myEmailsRoutes } from "./emails/emails.routes.ts";
import { myFansRoutes } from "./fans/fans.routes.ts";
import { ghlConnectRoutes } from "./ghl-connect/ghl-connect.routes.ts";
import { myInboxRoutes } from "./inbox/inbox.routes.ts";
import { myLeadMagnetRoutes, publicLeadMagnetRoutes, downloadRoutes } from "./lead-magnet/lead-magnet.routes.ts";
import { mediaRoutes } from "./media/media.routes.ts";
import { onboardingRoutes } from "./onboarding/onboarding.routes.ts";
import { myPlanRoutes, adminPlansRoutes, publicPlansRoutes } from "./plans/plans.routes.ts";
import { profileRoutes } from "./profile/profile.routes.ts";
import { resourcesRoutes } from "./resources/resources.routes.ts";
import { myReviewsRoutes, publicReviewsRoutes } from "./reviews/reviews.routes.ts";
import { mySiteRoutes, publicSiteRoutes } from "./site/site.routes.ts";
import { teamRoutes } from "./team/team.routes.ts";
import { webhookRoutes } from "./webhooks/webhooks.routes.ts";

type Routes = (server: FastifyInstance, app: AppContext) => Promise<void>;

/** The map of the whole API: which address group is served by which modules. */
export async function registerModules(server: FastifyInstance, app: AppContext): Promise<void> {
  const group = (prefix: string, ...modules: Routes[]) =>
    server.register(async (scope) => {
      for (const routes of modules) await routes(scope, app);
    }, { prefix });

  // Signed-in users. Who may do what is decided by the guards in modules/auth.
  await group("/api/auth", authRoutes);
  await group("/api/me", myOverviewRoutes, myPlanRoutes, mySubscriptionRoutes, mySiteRoutes, myBooksRoutes, myReviewsRoutes, myFansRoutes, myInboxRoutes, myEmailsRoutes, myLeadMagnetRoutes);
  await group("/api/admin", adminAuthorsRoutes, adminPlansRoutes, adminContentRoutes, mediaRoutes, teamRoutes, profileRoutes, activityRoutes);

  // The AuthorsARC website and the authors' own websites (no login).
  await group("/api", publicPlansRoutes, onboardingRoutes, contactRoutes);
  await group("/api/public", publicSiteRoutes, publicBooksRoutes, publicReviewsRoutes, publicLeadMagnetRoutes, publicContentRoutes, publicBookClickRoutes);
  await group("/api/resources", resourcesRoutes);
  await group("/embed", booksEmbedRoutes);
  await group("/d", downloadRoutes);
  await group("/", billingPageRoutes);

  // GHL.
  await group("/hooks", webhookRoutes);
  await group("/oauth", ghlConnectRoutes);

  // Old admin addresses, used by the website until its new version is live. Remove them after that.
  await group("/api/owner", adminAuthorsRoutes);
  await group("/admin", adminPlansRoutes);
}
