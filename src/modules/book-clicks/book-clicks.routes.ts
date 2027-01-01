import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { HOUR, rateLimit } from "../../shared/http/rate-limit.ts";
import { bodyOf, pathParam, visitorIp } from "../../shared/http/request.ts";
import { saveBookClick } from "./book-clicks.service.ts";

/** /api/public: the "Buy my book" pop-up on the authors' own websites. */
export async function publicBookClickRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  // Its own limit, so clicking through to Amazon never uses up the tries of the website's forms.
  const limit = rateLimit(30, HOUR);
  server.post("/book-click/:locationId", async (request) => {
    limit(visitorIp(request));
    await saveBookClick(app, pathParam(request, "locationId"), bodyOf(request));
    return { ok: true };
  });
}
