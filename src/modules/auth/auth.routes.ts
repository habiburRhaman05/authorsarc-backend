import type { FastifyInstance } from "fastify";
import type { AppContext } from "../../context.ts";
import { requireUser, authorAccess, bearer } from "./auth.guard.ts";
import { login, setPasswordWithToken, publicUser, logout, changePassword } from "./auth.service.ts";
import { AppError } from "../../shared/errors.ts";
import { rateLimit, MINUTE } from "../../shared/http/rate-limit.ts";
import { bodyOf, str } from "../../shared/http/request.ts";

/** /api/auth */
export async function authRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const SLOW_DOWN = "Too many attempts. Try again in a few minutes.";
  const loginLimit = rateLimit(20, 15 * MINUTE, SLOW_DOWN);
  const passwordLimit = rateLimit(10, 15 * MINUTE, SLOW_DOWN);

  server.addHook("onRequest", async (_request, reply) => void reply.header("cache-control", "no-store"));

  server.post("/login", async (request) => {
    loginLimit(request.ip);
    const body = bodyOf(request);
    const email = str(body["email"]);
    const password = str(body["password"]);
    if (!email.includes("@") || password === "") throw new AppError(400, "Enter your email and password.");
    return login(app.db, email, password, app.now());
  });

  /** First password (sign-up token) or reset (a link from the team). Signs the user in. */
  server.post("/set-password", async (request) => {
    passwordLimit(request.ip);
    const body = bodyOf(request);
    return setPasswordWithToken(app.db, str(body["email"]), str(body["token"]), str(body["password"]), app.now());
  });

  server.get("/me", async (request) => {
    const user = await requireUser(app, request);
    if (user.role !== "author") return { user: publicUser(user), access: { locked: false, reason: null, message: "" } };
    const { tier, locked, reason, message } = await authorAccess(app, user.email);
    return { user: publicUser(user), access: { locked, reason, message }, tier };
  });

  server.post("/logout", async (request) => {
    const token = bearer(request);
    if (token) await logout(app.db, token).catch(() => undefined);
    return { ok: true };
  });

  server.post("/change-password", async (request) => {
    passwordLimit(request.ip);
    const user = await requireUser(app, request);
    const body = bodyOf(request);
    await changePassword(app.db, user, String(body["currentPassword"] ?? ""), String(body["newPassword"] ?? ""), bearer(request) ?? "");
    return { ok: true };
  });
}
