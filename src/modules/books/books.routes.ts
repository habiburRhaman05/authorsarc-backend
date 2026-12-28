import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { publicBooks, booksEmbedScript } from "./books.public.service.ts";
import { bookSchema } from "./books.schema.ts";
import { createBook, updateBook, setFeaturedBook, deleteBook } from "./books.service.ts";
import { idParam, pathParam } from "../../shared/http/request.ts";
import { parseBody } from "../../shared/http/validation.ts";

/** /api/me/books */
export async function myBooksRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);

  server.post("/books", author(async (user, request, reply) => reply.code(201).send({ book: await createBook(app, user.email, parseBody(bookSchema, request)) })));
  server.put("/books/:id", author(async (user, request) => ({ book: await updateBook(app, user.email, idParam(request), parseBody(bookSchema, request)) })));
  server.put("/books/:id/feature", author((user, request) => setFeaturedBook(app, user.email, idParam(request))));
  server.delete("/books/:id", author(async (user, request) => {
    await deleteBook(app, user.email, idParam(request));
    return { ok: true };
  }));
}

/** /api/public/books: the book list the author's website shows. */
export async function publicBooksRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.get("/books/:locationId", async (request, reply) => {
    const data = await publicBooks(app, pathParam(request, "locationId"));
    if (!data) return reply.code(404).send({ books: [] });
    return reply.header("cache-control", "public, max-age=60").send(data);
  });
}

/** /embed/books.js: the script on the author's GHL /books page. */
export async function booksEmbedRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const script = booksEmbedScript(app.config.PUBLIC_BASE_URL);
  server.get("/books.js", async (_request, reply) =>
    reply.header("content-type", "application/javascript; charset=utf-8").header("cache-control", "public, max-age=300").header("access-control-allow-origin", "*").send(script));
}
