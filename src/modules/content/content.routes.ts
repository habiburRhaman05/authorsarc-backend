import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import type { User } from "../../db/schema.ts";
import { AppError } from "../../shared/errors.ts";
import { bodyOf, pathParam, queryOf } from "../../shared/http/request.ts";
import { guards } from "../auth/auth.guard.ts";
import { contentKey, isPageId, permissionFor, type PageId, type ContentKey } from "./content.input.ts";
import { createPage, siteOverview, takeOffline, trashPage, untrashPage } from "./pages.service.ts";
import { discardDraft, getContent, previewToken, publish, restoreVersion, saveDraft, websiteContent } from "./content.service.ts";

const pageId = (value: string): PageId => {
  if (!isPageId(value)) throw new AppError(404, "This page does not exist.");
  return value;
};

/** /api/admin: edit the AuthorsARC website (draft, preview, publish, history). */
export async function adminContentRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { staff } = guards(app);
  /** One editable page, for the roles that may change it. */
  const page = (handler: (key: ContentKey, user: User, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const key = contentKey(pathParam(request, "key"));
      return staff(permissionFor(key), (user) => handler(key, user, request))(request, reply);
    };

  server.get("/site", staff("content", (user) => siteOverview(app, user.role)));
  server.post("/pages", staff("content", async (user, request, reply) => reply.code(201).send(await createPage(app, bodyOf(request), user.email))));
  server.post("/pages/:id/offline", staff("content", (user, request) => takeOffline(app, pageId(pathParam(request, "id")), user.email)));
  server.post("/pages/:id/restore", staff("content", (user, request) => untrashPage(app, pageId(pathParam(request, "id")), user.email)));
  server.delete("/pages/:id", staff("content", (user, request) => trashPage(app, pageId(pathParam(request, "id")), user.email)));

  server.post("/content-preview", staff("content", async () => previewToken(app)));
  server.get("/content/:key", page((key) => getContent(app, key)));
  server.put("/content/:key", page((key, user, request) => saveDraft(app, key, bodyOf(request), user.email)));
  server.post("/content/:key/publish", page((key, user, request) => publish(app, key, bodyOf(request), user.email)));
  server.post("/content/:key/discard", page((key, user, request) => discardDraft(app, key, bodyOf(request), user.email)));
  server.post("/content/:key/restore", page((key, user, request) => restoreVersion(app, key, bodyOf(request), user.email)));
}

/** /api/public: what the website shows. ?preview= shows the drafts to someone who was given a preview pass. */
export async function publicContentRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.get("/content", async (request, reply) => {
    const token = queryOf(request)["preview"];
    return reply.header("cache-control", "no-store").send(await websiteContent(app, token === undefined ? undefined : String(token)));
  });
}
