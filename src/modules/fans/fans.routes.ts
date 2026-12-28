import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { listFans } from "./fans.service.ts";
import { pageOf, str, queryOf } from "../../shared/http/request.ts";

/** /api/me/fans */
export async function myFansRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  server.get("/fans", author((user, request) => listFans(app, user.email, { page: pageOf(request), query: str(queryOf(request)["q"]) || undefined })));
}
