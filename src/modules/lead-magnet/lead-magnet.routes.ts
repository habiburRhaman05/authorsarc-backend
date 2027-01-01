import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { findAuthorByLocation } from "../authors/authors.repository.ts";
import { leadMagnetStats, sendFreeBookToFan, type PageResult, claimPage, downloadPage, submitCode, resendCode, downloadFile } from "./downloads.service.ts";
import { getMyLeadMagnet, saveMyLeadMagnet, MAX_FILE_BYTES, uploadMyLeadMagnetFile, publicLeadMagnet } from "./lead-magnet.service.ts";
import { AppError } from "../../shared/errors.ts";
import { rateLimit, HOUR } from "../../shared/http/rate-limit.ts";
import { pathParam, bodyOf, visitorIp } from "../../shared/http/request.ts";

/** /api/me: the free book for fan-club signups (Momentum). */
export async function myLeadMagnetRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  const premium = { premium: "lead-magnet" } as const;
  const uploadLimit = rateLimit(20, HOUR, "Too many uploads. Try again in a little while.");

  server.get("/lead-magnet", author(async (user) => ({ ...(await getMyLeadMagnet(app, user.email)), stats: await leadMagnetStats(app, user.email) }), premium));
  server.put("/lead-magnet", author((user, request) => saveMyLeadMagnet(app, user.email, request.body), premium));
  server.get("/lead-magnet/stats", author((user) => leadMagnetStats(app, user.email), premium));
  server.post("/lead-magnet/file", author(async (user, request) => {
    uploadLimit(user.email);
    if (!request.isMultipart()) throw new AppError(400, "Send the file as a form upload.");
    const file = await request.file({ limits: { fileSize: MAX_FILE_BYTES + 1, files: 1 } });
    if (!file) throw new AppError(400, "No file received.");
    return uploadMyLeadMagnetFile(app, user.email, { stream: file.file, fileName: file.filename });
  }, premium));
  server.post("/fans/:contactId/free-book", author((user, request) => sendFreeBookToFan(app, user.email, pathParam(request, "contactId")), premium));
}

/** /api/public/lead-magnet: the free book card on the author's website (no file information, ever). */
export async function publicLeadMagnetRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.get("/lead-magnet/:locationId", async (request, reply) => {
    const locationId = pathParam(request, "locationId");
    const author = /^[A-Za-z0-9]{8,40}$/.test(locationId) ? await findAuthorByLocation(app.db, locationId) : undefined;
    return reply.header("cache-control", "public, max-age=60").send(await publicLeadMagnet(app, author));
  });
}

/** /d/:token: the download page. GET shows it (never uses the code), POST checks the code, /file streams the file. */
export async function downloadRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const send = (reply: FastifyReply, result: PageResult) => reply.code(result.status).headers(result.headers).send(result.body);
  const token = (request: FastifyRequest) => pathParam(request, "token");

  for (const method of ["GET", "POST"] as const) {
    server.route({ method, url: "/for/:locationId/:contactId", handler: async (request, reply) =>
      send(reply, await claimPage(app, pathParam(request, "locationId"), pathParam(request, "contactId"), method === "POST", visitorIp(request))) });
  }
  server.get("/:token", async (request, reply) => send(reply, await downloadPage(app, token(request), request.headers.cookie)));
  server.post("/:token", async (request, reply) => send(reply, await submitCode(app, token(request), bodyOf(request)["code"], visitorIp(request), request.headers.cookie)));
  server.post("/:token/resend", async (request, reply) => send(reply, await resendCode(app, token(request), visitorIp(request), request.headers.cookie)));
  // No HEAD here: it would use up the one download without sending the file.
  server.get("/:token/file", { exposeHeadRoute: false }, async (request, reply) => {
    const result = await downloadFile(app, token(request), request.headers.cookie);
    if ("error" in result) return send(reply, result.error);
    let finished = false;
    reply.raw.once("finish", () => (finished = true));
    reply.raw.once("close", () => {
      if (!finished) result.giveBack().catch((error: unknown) => app.log.error({ message: String(error) }, "free book: could not reopen a broken download"));
    });
    return reply.headers(result.headers).send(result.stream);
  });
}
