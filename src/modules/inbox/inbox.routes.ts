import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { listInbox, readConversation, markConversationRead, replyToConversation } from "./inbox.service.ts";
import { rateLimit, HOUR } from "../../shared/http/rate-limit.ts";
import { pathParam, str, queryOf, bodyOf } from "../../shared/http/request.ts";

/** /api/me/conversations (Momentum) */
export async function myInboxRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  const premium = { premium: "inbox" } as const;
  const replyLimit = rateLimit(30, HOUR, "You're sending messages very fast. Wait a minute and try again.");
  const id = (request: FastifyRequest) => pathParam(request, "id");

  server.get("/conversations", author((user, request) => listInbox(app, user.email, str(queryOf(request)["q"]) || undefined), premium));
  server.get("/conversations/:id", author((user, request) => readConversation(app, user.email, id(request)), premium));
  server.post("/conversations/:id/read", author((user, request) => markConversationRead(app, user.email, id(request)), premium));
  server.post("/conversations/:id/reply", author(async (user, request) => {
    replyLimit(user.email);
    return replyToConversation(app, user.email, id(request), bodyOf(request)["message"]);
  }, premium));
}
