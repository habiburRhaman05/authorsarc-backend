import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { HOUR, rateLimit } from "../../shared/http/rate-limit.ts";
import { idParam, pageOf, queryOf, str } from "../../shared/http/request.ts";
import { parseBody } from "../../shared/http/validation.ts";
import { guards } from "../auth/auth.guard.ts";
import { receiveFile } from "./media.files.ts";
import { addMedia, listMedia, mediaDetails, removeMedia, restoreMedia, trashedMedia, updateMedia } from "./media.service.ts";

/** /api/admin/media: the pictures and videos of the AuthorsARC website. */
export async function mediaRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { staff } = guards(app);
  const uploadLimit = rateLimit(200, HOUR, "Too many uploads. Try again in a little while.");

  server.get("/media", staff("content", (_user, request) => {
    const query = queryOf(request);
    return listMedia(app, { q: str(query["q"]), kind: str(query["kind"]), page: pageOf(request) });
  }));
  server.get("/media/trash", staff("content", () => trashedMedia(app)));
  server.post("/media", staff("content", async (user, request, reply) => {
    uploadLimit(user.email);
    const file = await receiveFile(app, request, { kinds: ["image", "video"], by: user.email });
    return reply.code(201).send(await addMedia(app, file, queryOf(request), user.email));
  }));
  server.put("/media/:id", staff("content", async (_user, request) => updateMedia(app, idParam(request), parseBody(mediaDetails, request))));
  server.delete("/media/:id", staff("content", async (user, request) => removeMedia(app, idParam(request), user.email)));
  server.post("/media/:id/restore", staff("content", async (user, request) => restoreMedia(app, idParam(request), user.email)));
}
