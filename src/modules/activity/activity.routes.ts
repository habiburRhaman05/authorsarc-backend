import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { queryOf, str } from "../../shared/http/request.ts";
import { guards } from "../auth/auth.guard.ts";
import { listActivity } from "./activity.service.ts";

/** /api/admin/activity: what the team did, as far as this role may see it. */
export async function activityRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { anyStaff } = guards(app);
  server.get("/activity", anyStaff((user, request) => {
    const query = queryOf(request);
    return listActivity(app, user.role, { area: str(query["area"]), before: Number(query["before"]) });
  }));
}
