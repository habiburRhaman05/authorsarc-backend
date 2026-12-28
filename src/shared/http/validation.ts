import { z } from "zod";
import type { FastifyRequest } from "fastify";
import { AppError } from "../errors.ts";

/** Optional text: trimmed, limited, and empty becomes null. */
export const optionalText = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : null));

/** The request body checked against a schema, or a 400 that names the fields to look at. */
export function parseBody<T extends z.ZodType>(schema: T, request: FastifyRequest): z.output<T> {
  const parsed = schema.safeParse(request.body ?? {});
  if (!parsed.success) throw new AppError(400, `Check: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  return parsed.data;
}
