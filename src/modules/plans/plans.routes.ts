import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { logActivity } from "../activity/activity.service.ts";
import { currentUser, guards } from "../auth/auth.guard.ts";
import { refreshMyPlan } from "./my-plan.service.ts";
import { PREMIUM_FEATURES, READY_FEATURES } from "./plans.access.ts";
import { setPlanLink, deletePlanLink, getPlans } from "./plans.service.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { rateLimit, MINUTE } from "../../shared/http/rate-limit.ts";
import { str, queryOf, pathParam, inputOf } from "../../shared/http/request.ts";

/** /api/plans: the public price list. */
export async function publicPlansRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  server.get("/plans", async (request, reply) => {
    const email = str(queryOf(request)["email"]).trim();
    const plans = await plansOr502(app, { email: email.includes("@") ? email : undefined });
    return reply.header("cache-control", "public, max-age=60").send({ plans });
  });
}

/** /api/me: the author's own plan and what it unlocks. */
export async function myPlanRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { author } = guards(app);
  const refreshLimit = rateLimit(6, MINUTE, "Please wait a minute before checking again.");

  // "Already upgraded? Refresh": re-reads the GHL plan now. Allowed while locked (it can also bring a paid author back).
  server.post("/plan/refresh", author(async (user) => {
    refreshLimit(user.email);
    return refreshMyPlan(app, user.email);
  }, { allowLocked: true }));

  // Momentum areas. Areas whose screen is not built yet answer ready: false ("being prepared").
  for (const feature of PREMIUM_FEATURES) {
    server.get(`/premium/${feature}`, author(async () => ({ feature, unlocked: true, ready: READY_FEATURES.has(feature) }), { premium: feature }));
  }
}

/** /api/admin: every plan with its payment links (one per billing period). */
export async function adminPlansRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const { staffOrKey } = guards(app);
  const log = async (request: FastifyRequest, action: string, planId: string) =>
    logActivity(app, { by: (await currentUser(app, request))?.email ?? "Admin key", area: "plans", action, target: planId });
  const intervalOf = (value: unknown): string => {
    if (value !== "month" && value !== "year") throw new AppError(400, "interval must be month or year");
    return value;
  };

  server.get("/plans", staffOrKey("plans", async () => ({ plans: await plansOr502(app, { everyPlan: true }) })));

  server.put("/plan-links/:planId", staffOrKey("plans", async (request) => {
    const planId = pathParam(request, "planId");
    const data = inputOf(request);
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(planId)) throw new AppError(400, "bad plan id");
    const interval = intervalOf(typeof data["interval"] === "string" ? data["interval"] : "month");
    // Accepts a full link or just the GHL payment-link id.
    const link = str(data["paymentUrl"] ?? data["paymentId"]).trim();
    const url = /^[a-f0-9]{24}$/i.test(link) ? `https://link.fastpaydirect.com/payment-link/${link}` : link;
    if (!/^https:\/\//.test(url) || url.length > 2000) throw new AppError(400, "paymentUrl must be an https URL");
    await setPlanLink(app, planId, interval, url);
    await log(request, "plan_link.saved", planId);
    return { ok: true };
  }));

  server.delete("/plan-links/:planId/:interval", staffOrKey("plans", async (request) => {
    await deletePlanLink(app, pathParam(request, "planId"), intervalOf(pathParam(request, "interval")));
    await log(request, "plan_link.removed", pathParam(request, "planId"));
    return { ok: true };
  }));
}

async function plansOr502(app: AppContext, options: Parameters<typeof getPlans>[1]) {
  try {
    return await getPlans(app, options);
  } catch (error) {
    app.log.error({ message: errorMessage(error) }, "plan list failed");
    throw new AppError(502, "plans unavailable");
  }
}
