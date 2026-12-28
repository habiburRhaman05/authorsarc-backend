import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { hasAdminKey } from "../auth/auth.guard.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { sendHtml } from "../../shared/http/html.ts";
import { queryOf, str } from "../../shared/http/request.ts";
import { oauthErrorPage, connectedPage } from "../../shared/pages.ts";

/** /oauth: the one-time connect of our own GHL app (agency install). */
export async function ghlConnectRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const requireAdminKey = async (request: FastifyRequest) => {
    if (!hasAdminKey(app, request)) throw new AppError(401, "unauthorized");
  };

  server.get("/connect", { preHandler: requireAdminKey }, async (_request, reply) => {
    if (!app.oauth?.configured) throw new AppError(503, "GHL_CLIENT_ID / GHL_CLIENT_SECRET are not set");
    return reply.redirect(app.oauth.authorizeUrl(app.oauth.newState()));
  });

  server.get("/status", { preHandler: requireAdminKey }, async () => (app.oauth ? app.oauth.status() : { configured: false, connected: false }));

  // GHL redirects here after the install. Installs started from the GHL app page carry no state, so the
  // real protection is that the token must belong to our agency (checked in GhlOAuth).
  server.get("/callback", async (request, reply) => {
    const query = queryOf(request);
    const code = str(query["code"]);
    const state = str(query["state"]);
    if (!app.oauth?.configured) return sendHtml(reply, oauthErrorPage("The app keys are not set on the server yet."));
    if (code === "") return sendHtml(reply, oauthErrorPage("GHL did not send an authorization code."));
    if (state !== "" && !app.oauth.verifyState(state)) return sendHtml(reply, oauthErrorPage("This link expired. Start again from /oauth/connect."));
    try {
      const tokens = await app.oauth.exchangeCode(code);
      app.log.info({ companyId: tokens.companyId, scopes: tokens.scopes }, "GHL app connected");
      return sendHtml(reply, connectedPage());
    } catch (error) {
      app.log.error({ message: errorMessage(error) }, "GHL app connect failed");
      return sendHtml(reply, oauthErrorPage(errorMessage(error)));
    }
  });
}
