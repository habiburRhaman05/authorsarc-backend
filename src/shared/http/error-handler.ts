import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { AppError, errorMessage } from "../errors.ts";

/** One error format for every route: { error, code?, ... }. Unexpected errors are logged and never shown. */
export function registerErrorHandler(server: FastifyInstance, app: AppContext): void {
  server.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.status).send({ error: error.message, ...(error.code ? { code: error.code } : {}), ...error.details });
    }
    // Errors Fastify itself raises for a bad request (broken JSON, body or file too large).
    const status = (error as { statusCode?: unknown }).statusCode;
    if (typeof status === "number" && status >= 400 && status < 500) {
      return reply.code(status).send({ error: status === 413 ? "That file is too large." : errorMessage(error) });
    }
    app.log.error({ method: request.method, route: request.routeOptions.url, message: errorMessage(error) }, "request failed");
    return reply.code(503).send({ error: "Something went wrong on our side. Please try again in a minute." });
  });
  server.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "Not found." }));
}
