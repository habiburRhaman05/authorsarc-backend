import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { AppError } from "../../shared/errors.ts";
import { HOUR, rateLimit } from "../../shared/http/rate-limit.ts";
import { bodyOf, pathParam, queryOf, visitorIp } from "../../shared/http/request.ts";
import { countDownload, isResource, openResource, readPass } from "./resources.service.ts";

/** Kept outside every public folder; only the address below hands it out. Same depth from src/ and dist/. */
const TEMPLATE_FILE = new URL("../../../assets/6x9-book-template.docx", import.meta.url);
const TEMPLATE_NAME = "AuthorsARC-6x9-Book-Template.docx";

/** /api/resources: the free tools on the AuthorsARC website, open to everyone who leaves a name and email. */
export async function resourcesRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const openLimit = rateLimit(20, HOUR);
  const useLimit = rateLimit(60, HOUR);

  server.post("/:resource/open", async (request) => {
    openLimit(visitorIp(request));
    const resource = pathParam(request, "resource");
    if (!isResource(resource)) throw new AppError(404, "not found");
    return openResource(app, resource, bodyOf(request));
  });

  server.post("/:resource/use", async (request) => {
    useLimit(visitorIp(request));
    const resource = pathParam(request, "resource");
    if (!isResource(resource) || resource === "6x9-template") throw new AppError(404, "not found");
    await countDownload(app, resource, bodyOf(request));
    return { ok: true };
  });

  // Only with the pass from the form. Anyone else, also with an old direct link, lands on the page with the form.
  server.get("/6x9-template", async (request, reply) => {
    if (readPass(app, "6x9-template", queryOf(request)["pass"]) === undefined) {
      return reply.header("cache-control", "no-store").redirect(`${app.config.FRONTEND_URL.replace(/\/$/, "")}/6x9temp`, 303);
    }
    const file = await readFile(TEMPLATE_FILE);
    return reply.headers({
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-disposition": `attachment; filename="${TEMPLATE_NAME}"`,
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-content-type-options": "nosniff",
    }).send(file);
  });
}
