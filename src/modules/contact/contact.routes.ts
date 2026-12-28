import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { joinNewsletter, sendContactMessage } from "./contact.service.ts";
import { rateLimit, HOUR } from "../../shared/http/rate-limit.ts";
import { visitorIp, inputOf } from "../../shared/http/request.ts";

/** /api: the forms on the AuthorsARC website itself. */
export async function contactRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const newsletterLimit = rateLimit(10, HOUR);
  const contactLimit = rateLimit(5, HOUR, "Too many messages. Please try again later.");

  server.post("/newsletter", async (request) => {
    newsletterLimit(visitorIp(request));
    await joinNewsletter(app, inputOf(request));
    return { ok: true };
  });
  server.post("/contact", async (request) => {
    contactLimit(visitorIp(request));
    await sendContactMessage(app, inputOf(request));
    return { ok: true };
  });
}
