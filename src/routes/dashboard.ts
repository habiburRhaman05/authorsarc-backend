import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AuthError, changePassword, login, logout, publicUser, sessionUser, setPasswordWithToken } from "../auth/auth.ts";
import type { AppContext } from "../context.ts";
import type { User } from "../db/schema.ts";
import { attentionList, authorDetail, deactivateAuthor, listAuthors, loginLink, ownerStats, reactivateAuthor, resync, retryBuild, setAccess, setLoginDisabled } from "../flows/owner.ts";
import {
  authorOverview,
  bookSchema,
  cancelMySubscription,
  createBook,
  DashboardError,
  deleteBook, setFeaturedBook,
  getSiteValues,
  UPLOAD_KINDS,
  uploadAuthorImage,
  listFans,
  requestDomain,
  saveSiteValues,
  updateBook,
  reviewSchema, listReviews, createReview, updateReview, deleteReview,
  refreshMyPlan,
  PremiumError,
} from "../flows/siteEditor.ts";

import { getAuthor } from "../db/authors.ts";
import { accessOf, PREMIUM_FEATURES, PREMIUM_MESSAGE, READY_FEATURES, tierOf, type Access, type PremiumFeature, type Tier } from "../flows/access.ts";
import { todayIn } from "../lib/dates.ts";
import { listInbox, markConversationRead, readConversation, replyToConversation } from "../flows/inbox.ts";
import { EmailError, listEmails, resetEmail, saveEmail, sendTestEmail, setSeriesEnabled } from "../flows/emails.ts";
import { getMyLeadMagnet, LeadMagnetError, MAX_FILE_BYTES, saveMyLeadMagnet, uploadMyLeadMagnetFile } from "../flows/leadMagnet.ts";
import { leadMagnetStats, sendFreeBookToFan } from "../flows/downloads.ts";

type Params = Record<string, unknown>;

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
    if (error instanceof PremiumError) return reply.code(402).send({ error: error.message, code: "premium_required", feature: error.feature });
    if (error instanceof AuthError || error instanceof DashboardError || error instanceof EmailError || error instanceof LeadMagnetError) return reply.code(error.status).send({ error: error.message });
    app.log.error({ message: error instanceof Error ? error.message : String(error) }, "dashboard request failed");
    return reply.code(503).send({ error: "Something went wrong on our side. Please try again in a minute." });
  };

  const userOf = (request: FastifyRequest) => sessionUser(app.db, bearer(request), app.now());

  /**
   * A cancelled / trial-ended author can still log in, but is LOCKED: only the plan screen works (see allowLocked).
   * Every other author route is refused here on the server, whatever the page shows.
   */
  const accessFor = async (email: string): Promise<Access & { tier: Tier }> => {
    const author = await getAuthor(app.db, email);
    const access = author ? accessOf(author, todayIn(app.config.TIMEZONE, app.now())) : { locked: false, reason: null, message: "" };
    return { ...access, tier: tierOf(author) };
  };

  /**
   * Runs the handler only for a signed-in user with the given role.
   * premium: the route belongs to a Momentum feature. A Foundation author gets 402 "premium_required" from the
   * server (the stored plan level is checked on every call, so hiding the tab in the page is never the only lock).
   */
  const as =
    (
      role: "author" | "owner",
      handler: (user: User, request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
      options: { allowLocked?: boolean; premium?: PremiumFeature } = {},
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const user = await userOf(request);
        if (!user) return reply.code(401).send({ error: "Please log in." });
        if (user.role !== role) return reply.code(403).send({ error: "You do not have access to this." });
        if (role === "author" && (!options.allowLocked || options.premium)) {
          const access = await accessFor(user.email);
          if (access.locked) return reply.code(403).send({ error: access.message, locked: true, reason: access.reason });
          if (options.premium && access.tier !== "momentum") {
            return reply.code(402).header("cache-control", "no-store").send({ error: PREMIUM_MESSAGE, code: "premium_required", feature: options.premium });
          }
        }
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
      const full = user.role === "author" ? await accessFor(user.email) : undefined;
      const access = full ? { locked: full.locked, reason: full.reason, message: full.message } : { locked: false, reason: null, message: "" };
      return reply.header("cache-control", "no-store").send({ user: publicUser(user), access, ...(full ? { tier: full.tier } : {}) });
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
  // The one dashboard call a locked author may make: it returns only their plan and the upgrade link.
  server.get("/api/me/overview", as("author", async (user, _request, reply) => reply.send(await authorOverview(app, user.email)), { allowLocked: true }));

  // "Already upgraded? Refresh": re-reads the GHL plan now. Allowed while locked (it can also bring a paid author back).
  const refreshLimit = limiter(6, 60_000);
  server.post(
    "/api/me/plan/refresh",
    as("author", async (user, _request, reply) => {
      if (!refreshLimit(user.email)) return reply.code(429).send({ error: "Please wait a minute before checking again." });
      return reply.send(await refreshMyPlan(app, user.email));
    }, { allowLocked: true }),
  );

  // Momentum areas. Each is behind the server-side plan check (402 for Foundation). The screens are filled in
  // feature by feature (email series, lead magnet, shop...); until then a Momentum author sees "being prepared".
  for (const feature of PREMIUM_FEATURES) {
    server.get(`/api/me/premium/${feature}`, as("author", async (_user, _request, reply) => reply.send({ feature, unlocked: true, ready: READY_FEATURES.has(feature) }), { premium: feature }));
  }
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
    }, { premium: "inbox" }),
  );
  const conversationId = (request: FastifyRequest) => String((request.params as Params)["id"] ?? "");
  server.get("/api/me/conversations/:id", as("author", async (user, request, reply) => reply.send(await readConversation(app, user.email, conversationId(request))), { premium: "inbox" }));
  server.post("/api/me/conversations/:id/read", as("author", async (user, request, reply) => reply.send(await markConversationRead(app, user.email, conversationId(request))), { premium: "inbox" }));
  server.post(
    "/api/me/conversations/:id/reply",
    as("author", async (user, request, reply) => {
      if (!replyLimit(user.email)) return reply.code(429).send({ error: "You're sending messages very fast. Wait a minute and try again." });
      return reply.send(await replyToConversation(app, user.email, conversationId(request), ((request.body ?? {}) as Params)["message"]));
    }, { premium: "inbox" }),
  );
  // Image upload (book cover, back cover, author photo, site logo). Returns a link the page then saves.
  const uploadLimit = limiter(40, 60 * 60_000);
  server.post(
    "/api/me/upload",
    as("author", async (user, request, reply) => {
      if (!uploadLimit(user.email)) return reply.code(429).send({ error: "Too many uploads. Try again in a little while." });
      if (!request.isMultipart()) return reply.code(400).send({ error: "Send the image as a form upload." });
      const file = await request.file();
      if (!file) return reply.code(400).send({ error: "No image received." });
      const field = file.fields["kind"];
      const kind = typeof field === "object" && field !== null && !Array.isArray(field) && "value" in field ? String((field as { value: unknown }).value) : "";
      if (!UPLOAD_KINDS.has(kind)) return reply.code(400).send({ error: "Unknown image type." });
      const data = await file.toBuffer();
      return reply.send(await uploadAuthorImage(app, user.email, kind, { data, contentType: file.mimetype }));
    }),
  );
  server.post("/api/me/cancel",as("author", async (user, _request, reply) => reply.send(await cancelMySubscription(app, user.email))));
  server.put("/api/me/domain", as("author", async (user, request, reply) => reply.send(await requestDomain(app, user.email, ((request.body ?? {}) as Params)["domain"]))));
  server.post("/api/me/books", as("author", async (user, request, reply) => reply.code(201).send({ book: await createBook(app, user.email, bookBody(request)) })));
  server.put("/api/me/books/:id", as("author", async (user, request, reply) => reply.send({ book: await updateBook(app, user.email, bookId(request), bookBody(request)) })));
  server.put("/api/me/books/:id/feature", as("author", async (user, request, reply) => reply.send(await setFeaturedBook(app, user.email, bookId(request)))));
  const reviewBody = (request: FastifyRequest) => {
    const parsed = reviewSchema.safeParse(request.body ?? {});
    if (!parsed.success) throw new DashboardError(400, `Check: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
    return parsed.data;
  };
  server.get("/api/me/reviews", as("author", async (user, _request, reply) => reply.send({ reviews: await listReviews(app, user.email) }), { premium: "reviews" }));
  server.post("/api/me/reviews", as("author", async (user, request, reply) => reply.code(201).send({ review: await createReview(app, user.email, reviewBody(request)) }), { premium: "reviews" }));
  server.put("/api/me/reviews/:id", as("author", async (user, request, reply) => reply.send({ review: await updateReview(app, user.email, bookId(request), reviewBody(request)) }), { premium: "reviews" }));
  server.delete(
    "/api/me/reviews/:id",
    as("author", async (user, request, reply) => {
      await deleteReview(app, user.email, bookId(request));
      return reply.send({ ok: true });
    }, { premium: "reviews" }),
  );
  // Fan-club email series (Momentum): texts live in GHL custom values, sent by the "AA Fan Series" workflow.
  const emailKey = (request: FastifyRequest) => String((request.params as Params)["key"] ?? "");
  server.get("/api/me/emails", as("author", async (user, _request, reply) => reply.send(await listEmails(app, user.email)), { premium: "emails" }));
  server.put("/api/me/emails/settings", as("author", async (user, request, reply) => reply.send(await setSeriesEnabled(app, user.email, request.body)), { premium: "emails" }));
  server.put("/api/me/emails/:key", as("author", async (user, request, reply) => reply.send({ email: await saveEmail(app, user.email, emailKey(request), request.body) }), { premium: "emails" }));
  server.post("/api/me/emails/:key/reset", as("author", async (user, request, reply) => reply.send({ email: await resetEmail(app, user.email, emailKey(request)) }), { premium: "emails" }));
  server.post("/api/me/emails/:key/test", as("author", async (user, request, reply) => reply.send(await sendTestEmail(app, user.email, emailKey(request), request.body)), { premium: "emails" }));
  // Free book (lead magnet) for fan-club signups (Momentum).
  server.get("/api/me/lead-magnet", as("author", async (user, _request, reply) =>
    reply.send({ ...(await getMyLeadMagnet(app, user.email)), stats: await leadMagnetStats(app, user.email) }), { premium: "lead-magnet" }));
  server.put("/api/me/lead-magnet", as("author", async (user, request, reply) => reply.send(await saveMyLeadMagnet(app, user.email, request.body)), { premium: "lead-magnet" }));
  const bookFileLimit = limiter(20, 60 * 60_000);
  server.post(
    "/api/me/lead-magnet/file",
    as("author", async (user, request, reply) => {
      if (!bookFileLimit(user.email)) return reply.code(429).send({ error: "Too many uploads. Try again in a little while." });
      if (!request.isMultipart()) return reply.code(400).send({ error: "Send the file as a form upload." });
      const file = await request.file({ limits: { fileSize: MAX_FILE_BYTES + 1, files: 1 } });
      if (!file) return reply.code(400).send({ error: "No file received." });
      return reply.send(await uploadMyLeadMagnetFile(app, user.email, { stream: file.file, fileName: file.filename }));
    }, { premium: "lead-magnet" }),
  );
  server.get("/api/me/lead-magnet/stats", as("author", async (user, _request, reply) => reply.send(await leadMagnetStats(app, user.email)), { premium: "lead-magnet" }));
  server.post(
    "/api/me/fans/:contactId/free-book",
    as("author", async (user, request, reply) => reply.send(await sendFreeBookToFan(app, user.email, String((request.params as Params)["contactId"] ?? ""))), { premium: "lead-magnet" }),
  );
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
  const bodyOf = (request: FastifyRequest): Params => (request.body ?? {}) as Params;
  server.get("/api/owner/attention", as("owner", async (_user, _request, reply) => reply.send(await attentionList(app))));
  server.post("/api/owner/authors/:email/reactivate", as("owner", async (user, request, reply) => reply.send(await reactivateAuthor(app, emailParam(request), { ...bodyOf(request), by: user.email }))));
  server.post("/api/owner/authors/:email/access", as("owner", async (user, request, reply) => reply.send(await setAccess(app, emailParam(request), { ...bodyOf(request), by: user.email }))));
  server.post("/api/owner/authors/:email/deactivate", as("owner", async (user, request, reply) => reply.send(await deactivateAuthor(app, emailParam(request), user.email))));
  server.post("/api/owner/authors/:email/retry-build", as("owner", async (user, request, reply) => reply.send(await retryBuild(app, emailParam(request), user.email))));
  server.post("/api/owner/authors/:email/resync", as("owner", async (user, request, reply) => reply.send(await resync(app, emailParam(request), bodyOf(request)["what"], user.email))));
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
