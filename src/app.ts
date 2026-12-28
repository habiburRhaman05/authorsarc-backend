import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "./context.ts";
import { registerModules } from "./modules/index.ts";
import { registerCors } from "./shared/http/cors.ts";
import { registerErrorHandler } from "./shared/http/error-handler.ts";

export async function buildApp(app: AppContext): Promise<FastifyInstance> {
  // trustProxy: only nginx on this machine; its X-Forwarded-For gives the visitor's real IP (rate limits per visitor).
  const server = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024, trustProxy: "127.0.0.1" });
  await server.register(formbody);
  await server.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 4, fields: 50 } });
  registerErrorHandler(server, app);
  registerCors(server, app);

  server.get("/health", async () => ({ status: "ok" }));
  await registerModules(server, app);
  return server;
}
