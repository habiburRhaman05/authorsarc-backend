import { timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { AppError } from "../errors.ts";

export type Params = Record<string, unknown>;

export const bodyOf = (request: FastifyRequest): Params =>
  request.body !== null && typeof request.body === "object" ? (request.body as Params) : {};
export const queryOf = (request: FastifyRequest): Params => (request.query ?? {}) as Params;
/** Query string and body merged (webhooks and simple forms may send either). Body wins. */
export const inputOf = (request: FastifyRequest): Params => ({ ...queryOf(request), ...bodyOf(request) });

export const str = (value: unknown): string => (typeof value === "string" ? value : "");
export const pathParam = (request: FastifyRequest, name: string): string => String((request.params as Params)[name] ?? "");
export const pageOf = (request: FastifyRequest): number => Number(queryOf(request)["page"] ?? 1) || 1;

export function idParam(request: FastifyRequest): number {
  const id = Number(pathParam(request, "id"));
  if (!Number.isSafeInteger(id) || id <= 0) throw new AppError(400, "bad id");
  return id;
}

/**
 * The visitor's address for rate limits. Traffic comes Cloudflare -> nginx (this machine) -> us, so Cloudflare's
 * CF-Connecting-IP names the visitor; otherwise the address nginx forwarded (trustProxy: local nginx only).
 */
export function visitorIp(request: FastifyRequest): string {
  const cf = request.headers["cf-connecting-ip"];
  return typeof cf === "string" && /^[0-9a-fA-F:.]{3,45}$/.test(cf) ? cf : request.ip;
}

export function keyMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
