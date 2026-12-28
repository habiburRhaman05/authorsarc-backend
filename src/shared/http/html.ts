import type { FastifyReply } from "fastify";

export function sendHtml(reply: FastifyReply, result: { status: number; html: string; noStore?: boolean }): FastifyReply {
  reply.code(result.status).header("content-type", "text/html; charset=utf-8");
  if (result.noStore) reply.header("cache-control", "no-store");
  return reply.send(result.html);
}
