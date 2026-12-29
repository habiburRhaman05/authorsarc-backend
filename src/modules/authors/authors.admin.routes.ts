import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import type { User } from "../../db/schema.ts";
import { linkPayment } from "../billing/payment-match.service.ts";
import { logActivity } from "../activity/activity.service.ts";
import { guards } from "../auth/auth.guard.ts";
import { ownerStats, attentionList, listAuthors, authorDetail, loginLink, retryBuild, resync, reactivateAuthor, setAccess, deactivateAuthor, setLoginDisabled } from "./authors.admin.service.ts";
import { pathParam, queryOf, str, pageOf, bodyOf } from "../../shared/http/request.ts";

/** /api/admin: overview, "needs attention" and everything the team can do for one author. */
export async function adminAuthorsRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { staff } = guards(app);
  const email = (request: FastifyRequest) => pathParam(request, "email");

  /** A step for one author that ends up in the activity log. */
  const logged = (action: string, step: (user: User, request: FastifyRequest) => Promise<unknown>) => async (user: User, request: FastifyRequest) => {
    const result = await step(user, request);
    await logActivity(app, { by: user.email, area: "authors", action, target: email(request) });
    return result;
  };

  server.get("/stats", staff("authors.view", () => ownerStats(app)));
  server.get("/attention", staff("authors.view", () => attentionList(app)));
  server.get("/authors", staff("authors.view", (_user, request) => {
    const query = queryOf(request);
    return listAuthors(app, { query: str(query["q"]) || undefined, status: str(query["status"]) || undefined, page: pageOf(request) });
  }));
  server.get("/authors/:email", staff("authors.view", (_user, request) => authorDetail(app, email(request))));

  server.post("/authors/:email/login-link", staff("authors.support", logged("author.login_link", (user, request) => loginLink(app, email(request), app.config.FRONTEND_URL, user.email))));
  server.post("/authors/:email/retry-build", staff("authors.support", logged("author.build_retried", (user, request) => retryBuild(app, email(request), user.email))));
  server.post("/authors/:email/resync", staff("authors.support", logged("author.synced", (user, request) => resync(app, email(request), bodyOf(request)["what"], user.email))));

  server.post("/authors/:email/link-payment", staff("authors.manage", logged("author.payment_linked", (user, request) => linkPayment(app, email(request), bodyOf(request)["paidEmail"], user.email))));
  server.post("/authors/:email/reactivate", staff("authors.manage", logged("author.activated", (user, request) => reactivateAuthor(app, email(request), { ...bodyOf(request), by: user.email }))));
  server.post("/authors/:email/access", staff("authors.manage", logged("author.access_changed", (user, request) => setAccess(app, email(request), { ...bodyOf(request), by: user.email }))));
  server.post("/authors/:email/deactivate", staff("authors.manage", logged("author.deactivated", (user, request) => deactivateAuthor(app, email(request), user.email))));
  server.post("/authors/:email/login", staff("authors.manage", async (user, request) => {
    const disabled = bodyOf(request)["disabled"] === true;
    await setLoginDisabled(app, email(request), disabled, user.email);
    await logActivity(app, { by: user.email, area: "authors", action: disabled ? "author.login_off" : "author.login_on", target: email(request) });
    return { ok: true, disabled };
  }));
}
