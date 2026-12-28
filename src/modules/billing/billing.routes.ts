import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { accountView, cancelView, reactivateView } from "./lifecycle.service.ts";
import { cancelMySubscription } from "./my-subscription.service.ts";
import { sendHtml } from "../../shared/http/html.ts";
import { inputOf } from "../../shared/http/request.ts";

/** Signed links from emails: small HTML pages, no login. */
export async function billingPageRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.get("/account", async (request, reply) => sendHtml(reply, await accountView(app, inputOf(request))));
  server.get("/cancel", async (request, reply) => sendHtml(reply, await cancelView(app, inputOf(request))));
  server.get("/reactivate", async (request, reply) => sendHtml(reply, await reactivateView(app, inputOf(request))));
}

/** /api/me/cancel */
export async function mySubscriptionRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  server.post("/cancel", author((user) => cancelMySubscription(app, user.email)));
}
