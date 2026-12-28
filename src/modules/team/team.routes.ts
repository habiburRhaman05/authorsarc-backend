import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { listTeam, inviteMember, updateMember, newMemberLink, cancelInvite } from "./team.service.ts";
import { bodyOf, idParam } from "../../shared/http/request.ts";

/** /api/admin/team: staff logins and roles (owner only). */
export async function teamRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { staff } = guards(app);

  server.get("/team", staff("team", () => listTeam(app)));
  server.post("/team", staff("team", async (user, request, reply) => reply.code(201).send(await inviteMember(app, bodyOf(request), user.email))));
  server.put("/team/:id", staff("team", (user, request) => updateMember(app, idParam(request), bodyOf(request), user)));
  server.post("/team/:id/link", staff("team", (user, request) => newMemberLink(app, idParam(request), user)));
  server.delete("/team/:id", staff("team", async (user, request) => {
    await cancelInvite(app, idParam(request), user);
    return { ok: true };
  }));
}
