import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthError, changePassword, login, logout, publicUser, sessionUser, setPasswordWithToken } from "../auth/auth.ts";
import type { AppContext } from "../context.ts";
import type { User } from "../db/schema.ts";
import { authorDetail, listAuthors, loginLink, ownerStats, setLoginDisabled } from "../flows/owner.ts";
import {
  authorOverview,
  bookSchema,
  cancelMySubscription,
  createBook,
  DashboardError,
  deleteBook,
  getSiteValues,
  listFans,
  requestDomain,
  saveSiteValues,
  updateBook,
} from "../flows/siteEditor.ts";

import { getAuthor } from "../db/authors.ts";
import { listInbox, readConversation, replyToConversation } from "../flows/inbox.ts";

type Params = Record<string, unknown>;

const CANCELLED = "Your AuthorsARC subscription has been cancelled, so your dashboard is closed. Contact plottwist@authorsarc.com to come back.";

export function bearer(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  return typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

/** Simple fixed-window limiter per key. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { count: number; reset: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const hit = hits.get(key);
    if (!hit || hit.reset < now) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { count: 1, reset: now + windowMs });
      return true;
    }
    return ++hit.count <= max;
  };
}

export function registerDashboardRoutes(server: FastifyInstance, app: AppContext): void {
  const loginLimit = limiter(20, 15 * 60_000);
  const passwordLimit = limiter(10, 15 * 60_000);
  const replyLimit = limiter(30, 60 * 60_000);

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AuthError || error instanceof DashboardError) return reply.code(error.status).send({ error: error.message });
    app.log.error({ message: error instanceof Error ? error.message : String(error) }, "dashboard request failed");
    return reply.code(503).send({ error: "Something went wrong on our side. Please try again in a minute." });
  };

  const userOf = (request: FastifyRequest) => sessionUser(app.db, bearer(request), app.now());

  /** A cancelled author loses the dashboard (books, fans, conversations, settings) and can't log in. */
  const isCancelled = async (email: string): Promise<boolean> => (await getAuthor(app.db, email))?.billingStatus === "cancelled";

  /** Runs the handler only for a signed-in user with the given role. */
  const as =
    (role: "author" | "owner", handler: (user: User, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = await userOf(request);
        if (!user) return reply.code(401).send({ error: "Please log in." });
        if (user.role !== role) return reply.code(403).send({ error: "You do not have access to this." });
        if (role === "author" && (await isCancelled(user.email))) return reply.code(403).send({ error: CANCELLED, cancelled: true });
        reply.header("cache-control", "no-store");
        return await handler(user, request, reply);
      } catch (error) {
        return fail(reply, error);
      }
    };

  // ---- Login ----
  server.post("/api/auth/login", async (request, reply) => {
    if (!loginLimit(request.ip)) return reply.code(429).send({ error: "Too many attempts. Try again in a few minutes." });
    const body = (request.body ?? {}) as Params;
    const email = typeof body["email"] === "string" ? body["email"] : "";
    const password = typeof body["password"] === "string" ? body["password"] : "";
    if (!email.includes("@") || password === "") return reply.code(400).send({ error: "Enter your email and password." });
    try {
      const session = await login(app.db, email, password, app.now());
      if (session.user.role === "author" && (await isCancelled(session.user.email))) {
        await logout(app.db, session.token);
        return await reply.code(403).send({ error: CANCELLED, cancelled: true });
      }
      return await reply.header("cache-control", "no-store").send(session);
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** First password (sign-up token) or reset (owner-issued link). Signs the user in. */
  server.post("/api/auth/set-password", async (request, reply) => {
    if (!passwordLimit(request.ip)) return reply.code(429).send({ error: "Too many attempts. Try again in a few minutes." });
    const body = (request.body ?? {}) as Params;
    const str = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : "");
    try {
      return await reply.header("cache-control", "no-store").send(await setPasswordWithToken(app.db, str("email"), str("token"), str("password"), app.now()));
    } catch (error) {
      return fail(reply, error);
    }
  });

  server.get("/api/auth/me", async (request, reply) => {
    try {
      const user = await userOf(request);
      if (!user) return reply.code(401).send({ error: "Please log in." });
      if (user.role === "author" && (await isCancelled(user.email))) return reply.code(403).send({ error: CANCELLED, cancelled: true });
      return reply.header("cache-control", "no-store").send({ user: publicUser(user) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  server.post("/api/auth/logout", async (request, reply) => {
    const token = bearer(request);
    if (token) await logout(app.db, token).catch(() => undefined);
    return reply.send({ ok: true });
  });

  server.post("/api/auth/change-password", async (request, reply) => {
    if (!passwordLimit(request.ip)) return reply.code(429).send({ error: "Too many attempts. Try again in a few minutes." });
    try {
      const user = await userOf(request);
      if (!user) return reply.code(401).send({ error: "Please log in." });
      const body = (request.body ?? {}) as Params;
      await changePassword(app.db, user, String(body["currentPassword"] ?? ""), String(body["newPassword"] ?? ""), bearer(request) ?? "");
      return reply.send({ ok: true });
    } catch (error) {
      return fail(reply, error);
    }
  });

  // ---- Author dashboard (only their own data: the email always comes from the session) ----
  server.get("/api/me/overview", as("author", async (user, _request, reply) => reply.send(await authorOverview(app, user.email))));
  server.get("/api/me/site", as("author", async (user, _request, reply) => reply.send(await getSiteValues(app, user.email))));
  server.put(
    "/api/me/site",
    as("author", async (user, request, reply) => {
      const values = ((request.body ?? {}) as Params)["values"];
      if (typeof values !== "object" || values === null) return reply.code(400).send({ error: "values missing" });
      return reply.send({ ok: true, ...(await saveSiteValues(app, user.email, values as Params)) });
    }),
  );
  server.get(
    "/api/me/fans",
    as("author", async (user, request, reply) => {
      const query = request.query as Params;
      return reply.send(await listFans(app, user.email, { page: Number(query["page"] ?? 1) || 1, query: typeof query["q"] === "string" ? query["q"] : undefined }));
    }),
  );
  const bookBody = (request: FastifyRequest) => {
    const parsed = bookSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new DashboardError(400, `Check: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
    return parsed.data;
  };
  const bookId = (request: FastifyRequest): number => {
    const id = Number((request.params as Params)["id"]);
    if (!Number.isSafeInteger(id) || id <= 0) throw new DashboardError(400, "bad book id");
    return id;
  };
  server.get(
    "/api/me/conversations",
    as("author", async (user, request, reply) => {
      const q = (request.query as Params)["q"];
      return reply.send(await listInbox(app, user.email, typeof q === "string" ? q : undefined));
    }),
  );
  const conversationId = (request: FastifyRequest) => String((request.params as Params)["id"] ?? "");
  server.get("/api/me/conversations/:id", as("author", async (user, request, reply) => reply.send(await readConversation(app, user.email, conversationId(request)))));
  server.post(
    "/api/me/conversations/:id/reply",
    as("author", async (user, request, reply) => {
      if (!replyLimit(user.email)) return reply.code(429).send({ error: "You're sending messages very fast. Wait a minute and try again." });
      return reply.send(await replyToConversation(app, user.email, conversationId(request), ((request.body ?? {}) as Params)["message"]));
    }),
  );
  server.post("/api/me/cancel",as("author", async (user, _request, reply) => reply.send(await cancelMySubscription(app, user.email))));
  server.put("/api/me/domain", as("author", async (user, request, reply) => reply.send(await requestDomain(app, user.email, ((request.body ?? {}) as Params)["domain"]))));
  server.post("/api/me/books", as("author", async (user, request, reply) => reply.code(201).send({ book: await createBook(app, user.email, bookBody(request)) })));
  server.put("/api/me/books/:id", as("author", async (user, request, reply) => reply.send({ book: await updateBook(app, user.email, bookId(request), bookBody(request)) })));
  server.delete(
    "/api/me/books/:id",
    as("author", async (user, request, reply) => {
      await deleteBook(app, user.email, bookId(request));
      return reply.send({ ok: true });
    }),
  );

  // ---- Owner panel ----
  server.get("/api/owner/stats", as("owner", async (_user, _request, reply) => reply.send(await ownerStats(app))));
  server.get(
    "/api/owner/authors",
    as("owner", async (_user, request, reply) => {
      const query = request.query as Params;
      const str = (key: string) => (typeof query[key] === "string" ? (query[key] as string) : undefined);
      return reply.send(await listAuthors(app, { query: str("q"), status: str("status"), page: Number(query["page"] ?? 1) || 1 }));
    }),
  );
  const emailParam = (request: FastifyRequest) => String((request.params as Params)["email"] ?? "");
  server.get("/api/owner/authors/:email", as("owner", async (_user, request, reply) => reply.send(await authorDetail(app, emailParam(request)))));
  server.post(
    "/api/owner/authors/:email/login-link",
    as("owner", async (_user, request, reply) => reply.send(await loginLink(app, emailParam(request), app.config.FRONTEND_URL))),
  );
  server.post(
    "/api/owner/authors/:email/login",
    as("owner", async (_user, request, reply) => {
      const disabled = ((request.body ?? {}) as Params)["disabled"] === true;
      await setLoginDisabled(app, emailParam(request), disabled);
      return reply.send({ ok: true, disabled });
    }),
  );

}

/** For the older /admin/* routes: the ADMIN_KEY header or a signed-in owner. */
export async function adminAllowed(app: AppContext, request: FastifyRequest, isAdminKey: (request: FastifyRequest) => boolean): Promise<boolean> {
  if (isAdminKey(request)) return true;
  const user = await sessionUser(app.db, bearer(request), app.now()).catch(() => undefined);
  return user?.role === "owner";
}
