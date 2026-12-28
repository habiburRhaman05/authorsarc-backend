import type { FastifyInstance } from "fastify";
import { type AppContext, JOBS } from "../../context.ts";
import { recordEvent } from "../authors/authors.repository.ts";
import { handleCheckout } from "../billing/checkout.service.ts";
import { handleInvoicePaid, handlePlanChanged } from "../billing/lifecycle.service.ts";
import { makeCover3d } from "../onboarding/cover-3d.service.ts";
import { handleIntake } from "../onboarding/intake.service.ts";
import { parseOnboarding } from "../onboarding/onboarding.input.ts";
import { handleInstallHook } from "../site/site-values.service.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { keyMatches, queryOf, type Params, inputOf, str } from "../../shared/http/request.ts";
import { normEmail } from "../../shared/links.ts";

/** /hooks: called by GHL workflows. The optional WEBHOOK_KEY is checked for every route in this file. */
export async function webhookRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.addHook("onRequest", async (request) => {
    const key = app.config.WEBHOOK_KEY;
    if (key && !keyMatches(key, request.headers["x-webhook-key"] ?? queryOf(request)["key"])) throw new AppError(401, "unauthorized");
  });

  // Every webhook answers "Accepted", as Make did. A failure answers 500 (GHL retries) and is kept in the author's history.
  const webhook = (name: string, handler: (data: Params) => Promise<unknown>) =>
    server.post(`/${name}`, async (request, reply) => {
      const data = inputOf(request);
      try {
        await handler(data);
        return await reply.header("content-type", "text/plain; charset=utf-8").send("Accepted");
      } catch (error) {
        const message = errorMessage(error);
        app.log.error({ webhook: name, message }, "webhook failed");
        const email = normEmail(data["email"]);
        if (email !== "") await recordEvent(app.db, email, "webhook_failed", { webhook: name, message }).catch(() => {});
        return reply.code(500).send({ error: "failed" });
      }
    });

  webhook("intake", (data) => handleIntake(app, data));
  webhook("checkout", (data) => handleCheckout(app, data));
  webhook("invoice-paid", (data) => handleInvoicePaid(app, data));
  webhook("plan-changed", (data) => handlePlanChanged(app, data));
  webhook("ghl-install", (data) => handleInstallHook(app, data));
  webhook("onboarding", async (data) => {
    const input = parseOnboarding(data);
    if (input.contactId !== "" && input.email !== "") await app.queue.enqueue(JOBS.trialBuild, { input });
  });

  // 3D cover: answers with the same text the Make scenario did.
  server.route({
    method: ["GET", "POST"],
    url: "/cover-3d",
    handler: async (request, reply) => {
      const data = inputOf(request);
      const email = typeof data["e"] === "string" ? data["e"] : str(data["email"]);
      try {
        const result = await makeCover3d(app, email);
        return await reply.header("content-type", "text/plain; charset=utf-8").send(result.message);
      } catch (error) {
        app.log.error({ webhook: "cover-3d", message: errorMessage(error) }, "3D cover failed");
        return reply.code(500).send({ error: "failed" });
      }
    },
  });
}
