import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { authorOverview } from "./my-overview.service.ts";

/** /api/me/overview: the one dashboard call a locked author may make (it then returns only their plan and the way back). */
export async function myOverviewRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  server.get("/overview", author((user) => authorOverview(app, user.email), { allowLocked: true }));
}
