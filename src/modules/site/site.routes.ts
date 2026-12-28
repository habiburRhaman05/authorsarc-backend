import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { requestDomain } from "./domain.service.ts";
import { getSiteValues, saveSiteValues } from "./site-content.service.ts";
import { submitSiteForm } from "./site-forms.service.ts";
import { siteStatus } from "./site-status.service.ts";
import { UPLOAD_KINDS, uploadAuthorImage } from "./uploads.service.ts";
import { AppError } from "../../shared/errors.ts";
import { rateLimit, HOUR } from "../../shared/http/rate-limit.ts";
import { bodyOf, pathParam, visitorIp, inputOf } from "../../shared/http/request.ts";

/** /api/me: the author's website texts, images and domain. */
export async function mySiteRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  const uploadLimit = rateLimit(40, HOUR, "Too many uploads. Try again in a little while.");

  server.get("/site", author((user) => getSiteValues(app, user.email)));
  server.put("/site", author(async (user, request) => {
    const values = bodyOf(request)["values"];
    if (typeof values !== "object" || values === null) throw new AppError(400, "values missing");
    return { ok: true, ...(await saveSiteValues(app, user.email, values as Record<string, unknown>)) };
  }));
  server.put("/domain", author((user, request) => requestDomain(app, user.email, bodyOf(request)["domain"])));

  // Image upload (book cover, back cover, author photo, site logo). Returns a link the page then saves.
  server.post("/upload", author(async (user, request) => {
    uploadLimit(user.email);
    if (!request.isMultipart()) throw new AppError(400, "Send the image as a form upload.");
    const file = await request.file();
    if (!file) throw new AppError(400, "No image received.");
    const field = file.fields["kind"];
    const kind = typeof field === "object" && field !== null && !Array.isArray(field) && "value" in field ? String((field as { value: unknown }).value) : "";
    if (!UPLOAD_KINDS.has(kind)) throw new AppError(400, "Unknown image type.");
    return uploadAuthorImage(app, user.email, kind, { data: await file.toBuffer(), contentType: file.mimetype });
  }));
}

/** /api/public: asked by the author's own website. */
export async function publicSiteRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const formLimit = rateLimit(10, HOUR);

  // Does this author's website show? (subscription / trial check, asked by every page of the site on load)
  server.get("/site-status/:locationId", async (request, reply) =>
    reply.header("cache-control", "public, max-age=30").send(await siteStatus(app, pathParam(request, "locationId"))));

  // Reader-list and contact forms: the visitor becomes a contact in that sub-account.
  server.post("/forms/:locationId", async (request, reply) => {
    formLimit(visitorIp(request));
    const result = await submitSiteForm(app, pathParam(request, "locationId"), inputOf(request));
    return reply.code(result.status).send(result.body);
  });
}
