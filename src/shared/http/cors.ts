import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";

/** CORS by address. No cookies are used by these routes (bearer tokens only), so "*" is safe where it is allowed. */
export function registerCors(server: FastifyInstance, app: AppContext): void {
  const allowedOrigins = (app.config.CORS_ORIGINS ?? "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);

  server.addHook("onRequest", async (request, reply) => {
    if (request.url.startsWith("/hooks/")) {
      reply.header("access-control-allow-origin", "*");
      reply.header("access-control-allow-headers", "content-type, x-webhook-key");
      reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    } else if (request.url.startsWith("/api/") || request.url.startsWith("/admin/")) {
      // CORS_ORIGINS narrows the API to the website when set.
      const origin = request.headers.origin;
      if (allowedOrigins.length === 0) reply.header("access-control-allow-origin", "*");
      else if (typeof origin === "string" && allowedOrigins.includes(origin)) reply.header("access-control-allow-origin", origin).header("vary", "origin");
      reply.header("access-control-allow-headers", "content-type, x-admin-key, authorization");
      reply.header("access-control-max-age", "600");
      reply.header("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    } else return undefined;
    if (request.method === "OPTIONS") return reply.code(204).send();
    return undefined;
  });
}
