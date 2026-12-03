import { timingSafeEqual } from "node:crypto";
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { AppContext } from "./context.ts";
import { JOBS } from "./context.ts";
import { handleCheckout } from "./flows/checkout.ts";
import { handleIntake } from "./flows/intake.ts";
import { handleInstallHook } from "./flows/installValues.ts";
import { makeCover3d } from "./flows/cover3d.ts";
import {
  accountView,
  cancelView,
  handleInvoicePaid,
  reactivateView,
  type HtmlResult,
} from "./flows/lifecycle.ts";
import { parseOnboarding } from "./flows/onboarding.ts";
import { getPlans, setPlanLink } from "./flows/plans.ts";
import { recordEvent } from "./db/authors.ts";
import { connectedPage, oauthErrorPage } from "./pages.ts";

type Params = Record<string, unknown>;

/** Query string and body merged (Make's webhooks accepted either). Body wins. */
function params(request: FastifyRequest): Params {
  const body = request.body !== null && typeof request.body === "object" ? (request.body as Params) : {};
  return { ...(request.query as Params), ...body };
}

function keyMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function buildApp(app: AppContext): Promise<FastifyInstance> {
  const server = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  await server.register(formbody);

  const sendHtml = (reply: FastifyReply, result: HtmlResult): FastifyReply => {
    reply.code(result.status).header("content-type", "text/html; charset=utf-8");
    if (result.noStore) reply.header("cache-control", "no-store");
    return reply.send(result.html);
  };

  // Webhooks: optional shared key + CORS for the get-started form.
  server.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/hooks/")) return;
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-headers", "content-type, x-webhook-key");
    reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") return reply.code(204).send();
    if (app.config.WEBHOOK_KEY) {
      const given = request.headers["x-webhook-key"] ?? (request.query as Params)["key"];
      if (!keyMatches(app.config.WEBHOOK_KEY, given)) return reply.code(401).send({ error: "unauthorized" });
    }
    return undefined;
  });

  // Every webhook answers like Make did ("Accepted"); failures answer 500 and are logged for retry.
  const webhook =
    (name: string, handler: (data: Params) => Promise<void>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const data = params(request);
      try {
        await handler(data);
        return await reply.code(200).header("content-type", "text/plain; charset=utf-8").send("Accepted");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        app.log.error({ webhook: name, message }, "webhook failed");
        const email = typeof data["email"] === "string" ? data["email"].trim().toLowerCase() : "";
        if (email !== "") await recordEvent(app.db, email, "webhook_failed", { webhook: name, message }).catch(() => {});
        return reply.code(500).send({ error: "failed" });
      }
    };

  server.get("/health", async () => ({ status: "ok" }));

  server.post("/hooks/intake", webhook("intake", async (data) => void (await handleIntake(app, data))));
  server.post("/hooks/checkout", webhook("checkout", async (data) => void (await handleCheckout(app, data))));
  server.post("/hooks/invoice-paid", webhook("invoice-paid", async (data) => void (await handleInvoicePaid(app, data))));
  server.post("/hooks/ghl-install", webhook("ghl-install", async (data) => void (await handleInstallHook(app, data))));
  server.post(
    "/hooks/onboarding",
    webhook("onboarding", async (data) => {
      const input = parseOnboarding(data);
      if (input.contactId !== "" && input.email !== "") await app.queue.enqueue(JOBS.trialBuild, { input });
    }),
  );

  // 3D cover: answers with the same text the Make scenario did.
  const cover = async (request: FastifyRequest, reply: FastifyReply) => {
    const data = params(request);
    const email = typeof data["e"] === "string" ? data["e"] : typeof data["email"] === "string" ? data["email"] : "";
    try {
      const result = await makeCover3d(app, email);
      return await reply.code(200).header("content-type", "text/plain; charset=utf-8").send(result.message);
    } catch (error) {
      app.log.error({ webhook: "cover-3d", message: String(error) }, "3D cover failed");
      return reply.code(500).send({ error: "failed" });
    }
  };
  server.get("/hooks/cover-3d", cover);
  server.post("/hooks/cover-3d", cover);

  // One-time connect of our own GHL app (agency install). Admin only.
  const isAdmin = (request: FastifyRequest): boolean =>
    Boolean(app.config.ADMIN_KEY) &&
    keyMatches(app.config.ADMIN_KEY as string, request.headers["x-admin-key"] ?? (request.query as Params)["key"]);

  server.get("/oauth/connect", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(401).send({ error: "unauthorized" });
    if (!app.oauth?.configured) return reply.code(503).send({ error: "GHL_CLIENT_ID / GHL_CLIENT_SECRET are not set" });
    return reply.redirect(app.oauth.authorizeUrl(app.oauth.newState()));
  });

  server.get("/oauth/status", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(401).send({ error: "unauthorized" });
    return reply.send(app.oauth ? await app.oauth.status() : { configured: false, connected: false });
  });

  // GHL redirects here after the install. Installs started from the GHL app page carry no state, so the
  // real protection is that the token must belong to our agency (checked in GhlOAuth).
  server.get("/oauth/callback", async (request, reply) => {
    const query = request.query as Params;
    const code = typeof query["code"] === "string" ? query["code"] : "";
    const state = typeof query["state"] === "string" ? query["state"] : "";
    if (!app.oauth?.configured) return sendHtml(reply, oauthErrorPage("The app keys are not set on the server yet."));
    if (code === "") return sendHtml(reply, oauthErrorPage("GHL did not send an authorization code."));
    if (state !== "" && !app.oauth.verifyState(state)) return sendHtml(reply, oauthErrorPage("This link expired. Start again from /oauth/connect."));
    try {
      const tokens = await app.oauth.exchangeCode(code);
      app.log.info({ companyId: tokens.companyId, scopes: tokens.scopes }, "GHL app connected");
      return sendHtml(reply, connectedPage());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      app.log.error({ message }, "GHL app connect failed");
      return sendHtml(reply, oauthErrorPage(message));
    }
  });

  // Public plan list for the pricing page: live from GHL + the saved payment link per plan.
  server.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-methods", "GET, OPTIONS");
    if (request.method === "OPTIONS") return reply.code(204).send();
    return undefined;
  });

  server.get("/api/plans", async (request, reply) => {
    const email = (request.query as Params)["email"];
    try {
      const plans = await getPlans(app, { email: typeof email === "string" && email.includes("@") ? email.trim() : undefined });
      return await reply.header("cache-control", "public, max-age=60").send({ plans });
    } catch (error) {
      app.log.error({ message: String(error) }, "plan list failed");
      return reply.code(502).send({ error: "plans unavailable" });
    }
  });

  // Save a plan's payment link (GHL's API does not expose it). Admin only.
  server.put("/admin/plan-links/:planId", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(401).send({ error: "unauthorized" });
    const planId = (request.params as Params)["planId"];
    const url = params(request)["paymentUrl"];
    if (typeof planId !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(planId)) return reply.code(400).send({ error: "bad plan id" });
    if (typeof url !== "string" || !/^https:\/\//.test(url) || url.length > 2000) return reply.code(400).send({ error: "paymentUrl must be an https URL" });
    await setPlanLink(app, planId, url);
    return reply.send({ ok: true });
  });

  // Author-facing pages (signed links).
  server.get("/account", async (request, reply) => sendHtml(reply, await accountView(app, params(request))));
  server.get("/cancel", async (request, reply) => sendHtml(reply, await cancelView(app, params(request))));
  server.get("/reactivate", async (request, reply) => sendHtml(reply, await reactivateView(app, params(request))));

  server.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "Not found" }));
  return server;
}
