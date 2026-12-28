import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { guards } from "../auth/auth.guard.ts";
import { publicReviews } from "./reviews.public.service.ts";
import { reviewSchema } from "./reviews.schema.ts";
import { listReviews, createReview, updateReview, deleteReview } from "./reviews.service.ts";
import { idParam, pathParam } from "../../shared/http/request.ts";
import { parseBody } from "../../shared/http/validation.ts";

/** /api/me/reviews (Momentum) */
export async function myReviewsRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  const premium = { premium: "reviews" } as const;

  server.get("/reviews", author(async (user) => ({ reviews: await listReviews(app, user.email) }), premium));
  server.post("/reviews", author(async (user, request, reply) => reply.code(201).send({ review: await createReview(app, user.email, parseBody(reviewSchema, request)) }), premium));
  server.put("/reviews/:id", author(async (user, request) => ({ review: await updateReview(app, user.email, idParam(request), parseBody(reviewSchema, request)) }), premium));
  server.delete("/reviews/:id", author(async (user, request) => {
    await deleteReview(app, user.email, idParam(request));
    return { ok: true };
  }, premium));
}

/** /api/public/reviews */
export async function publicReviewsRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.get("/reviews/:locationId", async (request, reply) => {
    const data = await publicReviews(app, pathParam(request, "locationId"));
    if (!data) return reply.code(404).send({ reviews: [] });
    return reply.header("cache-control", "public, max-age=60").send(data);
  });
}
