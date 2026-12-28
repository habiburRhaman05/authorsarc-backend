import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { listEmails, setSeriesEnabled, saveEmail, resetEmail, sendTestEmail } from "./emails.service.ts";
import { pathParam } from "../../shared/http/request.ts";

/** /api/me/emails (Momentum). The texts live in GHL custom values and are sent by the "AA Fan Series" workflow. */
export async function myEmailsRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  const premium = { premium: "emails" } as const;
  const key = (request: FastifyRequest) => pathParam(request, "key");

  server.get("/emails", author((user) => listEmails(app, user.email), premium));
  server.put("/emails/settings", author((user, request) => setSeriesEnabled(app, user.email, request.body), premium));
  server.put("/emails/:key", author(async (user, request) => ({ email: await saveEmail(app, user.email, key(request), request.body) }), premium));
  server.post("/emails/:key/reset", author(async (user, request) => ({ email: await resetEmail(app, user.email, key(request)) }), premium));
  server.post("/emails/:key/test", author((user, request) => sendTestEmail(app, user.email, key(request), request.body), premium));
}
