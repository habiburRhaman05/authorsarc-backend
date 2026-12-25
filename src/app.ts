import { timingSafeEqual } from "node:crypto";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { AppContext } from "./context.ts";
import { JOBS } from "./context.ts";
import { handleCheckout } from "./flows/checkout.ts";
import { handleIntake } from "./flows/intake.ts";
import { handleInstallHook } from "./flows/installValues.ts";
import { makeCover3d } from "./flows/cover3d.ts";
import { accountView, cancelView, handleInvoicePaid, reactivateView, type HtmlResult, handlePlanChanged } from "./flows/lifecycle.ts";
import { parseOnboarding } from "./flows/onboarding.ts";
import { deletePlanLink, getPlans, setPlanLink } from "./flows/plans.ts";
import { booksEmbedScript, publicBooks, publicReviews, siteStatus } from "./flows/publicBooks.ts";
import { publicLeadMagnet } from "./flows/leadMagnet.ts";
import { downloadFile, downloadPage, resendCode, submitCode, type PageResult } from "./flows/downloads.ts";
import { submitSiteForm } from "./flows/siteForms.ts";
import { buildStatus, handleSignup, SignupConflict, signupSchema, type UploadedFile } from "./flows/signup.ts";
import { adminAllowed, registerDashboardRoutes } from "./routes/dashboard.ts";
import { findAuthorByLocation, recordEvent } from "./db/authors.ts";
import { connectedPage, oauthErrorPage } from "./pages.ts";

type Params = Record<string, unknown>;

/** Query string and body merged (Make's webhooks accepted either). Body wins. */
function params(request: FastifyRequest): Params {
  const body = request.body !== null && typeof request.body === "object" ? (request.body as Params) : {};
  return { ...(request.query as Params), ...body };
}

function keyMatches(expected: string, given: unknown): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function buildApp(app: AppContext): Promise<FastifyInstance> {
  // trustProxy: only nginx on this machine; its X-Forwarded-For gives the visitor's real IP (rate limits per visitor).
  const server = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024, trustProxy: "127.0.0.1" });
  // The visitor's address for rate limits. Traffic comes Cloudflare -> nginx (this machine) -> us, so Cloudflare's
  // CF-Connecting-IP names the visitor; otherwise the address nginx forwarded (trustProxy: local nginx only).
  const visitorIp = (request: FastifyRequest): string => {
    const cf = request.headers["cf-connecting-ip"];
    return typeof cf === "string" && /^[0-9a-fA-F:.]{3,45}$/.test(cf) ? cf : request.ip;
  };
  await server.register(formbody);
  await server.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 4, fields: 50 } });

  const sendHtml = (reply: FastifyReply, result: HtmlResult): FastifyReply => {
    reply.code(result.status).header("content-type", "text/html; charset=utf-8");
    if (result.noStore) reply.header("cache-control", "no-store");
    return reply.send(result.html);
  };

  // Webhooks: optional shared key + CORS for the get-started form.
  server.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/hooks/")) return;
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-headers", "content-type, x-webhook-key");
    reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") return reply.code(204).send();
    if (app.config.WEBHOOK_KEY) {
      const given = request.headers["x-webhook-key"] ?? (request.query as Params)["key"];
      if (!keyMatches(app.config.WEBHOOK_KEY, given)) return reply.code(401).send({ error: "unauthorized" });
    }
    return undefined;
  });

  // Every webhook answers like Make did ("Accepted"); failures answer 500 and are logged for retry.
  const webhook =
    (name: string, handler: (data: Params) => Promise<void>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const data = params(request);
      try {
        await handler(data);
        return await reply.code(200).header("content-type", "text/plain; charset=utf-8").send("Accepted");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        app.log.error({ webhook: name, message }, "webhook failed");
        const email = typeof data["email"] === "string" ? data["email"].trim().toLowerCase() : "";
        if (email !== "") await recordEvent(app.db, email, "webhook_failed", { webhook: name, message }).catch(() => {});
        return reply.code(500).send({ error: "failed" });
      }
    };

  server.get("/health", async () => ({ status: "ok" }));

  server.post("/hooks/intake", webhook("intake", async (data) => void (await handleIntake(app, data))));
  server.post("/hooks/checkout", webhook("checkout", async (data) => void (await handleCheckout(app, data))));
  server.post("/hooks/invoice-paid", webhook("invoice-paid", async (data) => void (await handleInvoicePaid(app, data))));
  server.post("/hooks/plan-changed", webhook("plan-changed", async (data) => void (await handlePlanChanged(app, data))));
  server.post("/hooks/ghl-install", webhook("ghl-install", async (data) => void (await handleInstallHook(app, data))));
  server.post(
    "/hooks/onboarding",
    webhook("onboarding", async (data) => {
      const input = parseOnboarding(data);
      if (input.contactId !== "" && input.email !== "") await app.queue.enqueue(JOBS.trialBuild, { input });
    }),
  );

  // 3D cover: answers with the same text the Make scenario did.
  const cover = async (request: FastifyRequest, reply: FastifyReply) => {
    const data = params(request);
    const email = typeof data["e"] === "string" ? data["e"] : typeof data["email"] === "string" ? data["email"] : "";
    try {
      const result = await makeCover3d(app, email);
      return await reply.code(200).header("content-type", "text/plain; charset=utf-8").send(result.message);
    } catch (error) {
      app.log.error({ webhook: "cover-3d", message: String(error) }, "3D cover failed");
      return reply.code(500).send({ error: "failed" });
    }
  };
  server.get("/hooks/cover-3d", cover);
  server.post("/hooks/cover-3d", cover);

  // One-time connect of our own GHL app (agency install). Admin only.
  const isAdmin = (request: FastifyRequest): boolean =>
    Boolean(app.config.ADMIN_KEY) &&
    keyMatches(app.config.ADMIN_KEY as string, request.headers["x-admin-key"] ?? (request.query as Params)["key"]);

  server.get("/oauth/connect", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(401).send({ error: "unauthorized" });
    if (!app.oauth?.configured) return reply.code(503).send({ error: "GHL_CLIENT_ID / GHL_CLIENT_SECRET are not set" });
    return reply.redirect(app.oauth.authorizeUrl(app.oauth.newState()));
  });

  server.get("/oauth/status", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(401).send({ error: "unauthorized" });
    return reply.send(app.oauth ? await app.oauth.status() : { configured: false, connected: false });
  });

  // GHL redirects here after the install. Installs started from the GHL app page carry no state, so the
  // real protection is that the token must belong to our agency (checked in GhlOAuth).
  server.get("/oauth/callback", async (request, reply) => {
    const query = request.query as Params;
    const code = typeof query["code"] === "string" ? query["code"] : "";
    const state = typeof query["state"] === "string" ? query["state"] : "";
    if (!app.oauth?.configured) return sendHtml(reply, oauthErrorPage("The app keys are not set on the server yet."));
    if (code === "") return sendHtml(reply, oauthErrorPage("GHL did not send an authorization code."));
    if (state !== "" && !app.oauth.verifyState(state)) return sendHtml(reply, oauthErrorPage("This link expired. Start again from /oauth/connect."));
    try {
      const tokens = await app.oauth.exchangeCode(code);
      app.log.info({ companyId: tokens.companyId, scopes: tokens.scopes }, "GHL app connected");
      return sendHtml(reply, connectedPage());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      app.log.error({ message }, "GHL app connect failed");
      return sendHtml(reply, oauthErrorPage(message));
    }
  });

  const allowedOrigins = (app.config.CORS_ORIGINS ?? "").split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);

  // ---- Public API for the website (CORS open: no cookies, nothing secret in the responses) ----
  server.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/") && !request.url.startsWith("/admin/")) return;
    // Bearer tokens (no cookies), so "*" is safe; CORS_ORIGINS narrows it to the website when set.
    const origin = request.headers.origin;
    if (allowedOrigins.length === 0) reply.header("access-control-allow-origin", "*");
    else if (typeof origin === "string" && allowedOrigins.includes(origin)) reply.header("access-control-allow-origin", origin).header("vary", "origin");
    reply.header("access-control-allow-headers", "content-type, x-admin-key, authorization");
    reply.header("access-control-max-age", "600");
    reply.header("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    if (request.method === "OPTIONS") return reply.code(204).send();
    return undefined;
  });

  server.get("/api/plans", async (request, reply) => {
    const email = (request.query as Params)["email"];
    try {
      const plans = await getPlans(app, { email: typeof email === "string" && email.includes("@") ? email.trim() : undefined });
      return await reply.header("cache-control", "public, max-age=60").send({ plans });
    } catch (error) {
      app.log.error({ message: String(error) }, "plan list failed");
      return reply.code(502).send({ error: "plans unavailable" });
    }
  });

  // Public book list + embed script for the author's GHL /books page (renders any number of books).
  server.get("/api/public/books/:locationId", async (request, reply) => {
    const data = await publicBooks(app, String((request.params as Params)["locationId"] ?? ""));
    if (!data) return reply.code(404).send({ books: [] });
    return reply.header("cache-control", "public, max-age=60").send(data);
  });
  server.get("/api/public/reviews/:locationId", async (request, reply) => {
    const data = await publicReviews(app, String((request.params as Params)["locationId"] ?? ""));
    if (!data) return reply.code(404).send({ reviews: [] });
    return reply.header("cache-control", "public, max-age=60").send(data);
  });
  // Reader-list and contact forms on the author's own website: the visitor becomes a contact in that sub-account.
  const formHits = new Map<string, { count: number; reset: number }>();
  server.post("/api/public/forms/:locationId", async (request, reply) => {
    const now = Date.now();
    const ip = visitorIp(request);
    const hit = formHits.get(ip);
    if (!hit || hit.reset < now) {
      if (formHits.size > 10_000) formHits.clear();
      formHits.set(ip, { count: 1, reset: now + 3_600_000 });
    } else if (++hit.count > 10) return reply.code(429).send({ error: "Too many tries. Please try again later." });
    const result = await submitSiteForm(app, String((request.params as Params)["locationId"] ?? ""), params(request));
    return reply.code(result.status).send(result.body);
  });
  // Free book card on the author's website (no file information, ever).
  server.get("/api/public/lead-magnet/:locationId", async (request, reply) => {
    const locationId = String((request.params as Params)["locationId"] ?? "");
    const author = /^[A-Za-z0-9]{8,40}$/.test(locationId) ? await findAuthorByLocation(app.db, locationId) : undefined;
    return reply.header("cache-control", "public, max-age=60").send(await publicLeadMagnet(app, author));
  });
  // Free book download page: GET shows it (never uses the code), POST checks the code, /file streams the file.
  const pageReply = (reply: FastifyReply, result: PageResult) => reply.code(result.status).headers(result.headers).send(result.body);
  const tokenOf = (request: FastifyRequest) => String((request.params as Params)["token"] ?? "");
  server.get("/d/:token", async (request, reply) => pageReply(reply, await downloadPage(app, tokenOf(request), request.headers.cookie)));
  server.post("/d/:token", async (request, reply) =>
    pageReply(reply, await submitCode(app, tokenOf(request), ((request.body ?? {}) as Params)["code"], visitorIp(request), request.headers.cookie)),
  );
  server.post("/d/:token/resend", async (request, reply) => pageReply(reply, await resendCode(app, tokenOf(request), visitorIp(request), request.headers.cookie)));
  server.get("/d/:token/file", async (request, reply) => {
    const result = await downloadFile(app, tokenOf(request), request.headers.cookie);
    if ("error" in result) return pageReply(reply, result.error);
    return reply.headers(result.headers).send(result.stream);
  });
  // Does this author's website show? (subscription / trial check, asked by every page of the site on load)
  server.get("/api/public/site-status/:locationId", async (request, reply) => {
    const status = await siteStatus(app, String((request.params as Params)["locationId"] ?? ""));
    return reply.header("cache-control", "public, max-age=30").send(status);
  });
  const embed = booksEmbedScript(app.config.PUBLIC_BASE_URL);
  server.get("/embed/books.js", async (_request, reply) =>
    reply.header("content-type", "application/javascript; charset=utf-8").header("cache-control", "public, max-age=300").header("access-control-allow-origin", "*").send(embed),
  );

  // ISBN -> book details, to pre-fill the form.
  const isbnHits = new Map<string, { count: number; reset: number }>();
  server.get("/api/isbn/:isbn", async (request, reply) => {
    const ip = visitorIp(request);
    const now = Date.now();
    const hit = isbnHits.get(ip);
    if (!hit || hit.reset < now) isbnHits.set(ip, { count: 1, reset: now + 60_000 });
    else if (++hit.count > 20) return reply.code(429).send({ error: "slow down" });
    const isbn = String((request.params as Params)["isbn"] ?? "");
    try {
      return await reply.header("cache-control", "public, max-age=3600").send(await app.books.details(isbn));
    } catch (error) {
      app.log.error({ message: String(error) }, "isbn lookup failed");
      return reply.code(502).send({ error: "lookup unavailable" });
    }
  });

  // The get-started form (JSON, or multipart when a photo / cover image is attached).
  const signupHits = new Map<string, { count: number; reset: number }>();
  server.post("/api/get-started", async (request, reply) => {
    const ip = visitorIp(request);
    const now = Date.now();
    const hit = signupHits.get(ip);
    if (!hit || hit.reset < now) signupHits.set(ip, { count: 1, reset: now + 3_600_000 });
    else if (++hit.count > 15) return reply.code(429).send({ error: "too many submissions, try again later" });

    const fields: Record<string, unknown> = {};
    const files: { photo?: UploadedFile; cover?: UploadedFile; backCover?: UploadedFile; logo?: UploadedFile } = {};
    try {
      if (request.isMultipart()) {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            const data = await part.toBuffer();
            if (part.fieldname === "photo" || part.fieldname === "cover" || part.fieldname === "backCover" || part.fieldname === "logo") {
              files[part.fieldname] = { data, fileName: part.filename, contentType: part.mimetype };
            }
          } else {
            fields[part.fieldname] = part.value;
          }
        }
      } else {
        Object.assign(fields, params(request));
      }
    } catch (error) {
      return reply.code(400).send({ error: "could not read the form", detail: error instanceof Error ? error.message : String(error) });
    }

    const parsed = signupSchema.safeParse(fields);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
      return reply.code(400).send({ error: issues[0]?.message ?? "invalid form", fields: issues.map((issue) => issue.field), issues });
    }
    try {
      return await reply.send({ ok: true, ...(await handleSignup(app, parsed.data, files)) });
    } catch (error) {
      if (error instanceof SignupConflict) return reply.code(409).send({ error: error.message });
      const message = error instanceof Error ? error.message : String(error);
      app.log.error({ message, route: "get-started" }, "signup failed");
      return reply.code(503).send({ error: "We could not save your details right now. Please try again in a minute." });
    }
  });

  // Homepage "Join the ARC" newsletter: the reader becomes a contact in the main AuthorsARC account.
  const newsletterHits = new Map<string, { count: number; reset: number }>();
  server.post("/api/newsletter", async (request, reply) => {
    const now = Date.now();
    const hit = newsletterHits.get(visitorIp(request));
    if (!hit || hit.reset < now) {
      if (newsletterHits.size > 10_000) newsletterHits.clear();
      newsletterHits.set(visitorIp(request), { count: 1, reset: now + 3_600_000 });
    } else if (++hit.count > 10) return reply.code(429).send({ error: "Too many tries. Please try again later." });
    const body = params(request);
    const name = (typeof body["name"] === "string" ? body["name"] : "").trim().replace(/\s+/g, " ").slice(0, 80);
    const email = (typeof body["email"] === "string" ? body["email"] : "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) return reply.code(400).send({ error: "Enter a valid email address." });
    if (!/\p{L}/u.test(name)) return reply.code(400).send({ error: "Enter your name." });
    const [firstName = "", ...rest] = name.split(" ");
    try {
      const contactId = await app.ghl.upsertContact(
        { name, firstName, lastName: rest.join(" "), email, phone: "", source: "AuthorsARC newsletter (Join the ARC)", website: "" },
        { flow: "newsletter", email },
      );
      await app.ghl.addTags(contactId, ["newsletter", "join-the-arc"], { flow: "newsletter", email });
      return await reply.send({ ok: true });
    } catch (error) {
      app.log.error({ route: "newsletter", message: error instanceof Error ? error.message : String(error) }, "newsletter signup failed");
      return reply.code(503).send({ error: "We couldn't sign you up right now. Please try again in a minute." });
    }
  });

  // Contact page: the sender becomes a contact in the main AuthorsARC account, with the message as a note.
  const contactHits = new Map<string, { count: number; reset: number }>();
  server.post("/api/contact", async (request, reply) => {
    const now = Date.now();
    const hit = contactHits.get(visitorIp(request));
    if (!hit || hit.reset < now) {
      if (contactHits.size > 10_000) contactHits.clear();
      contactHits.set(visitorIp(request), { count: 1, reset: now + 3_600_000 });
    } else if (++hit.count > 5) return reply.code(429).send({ error: "Too many messages. Please try again later." });
    const body = params(request);
    const text = (key: string, max: number): string => (typeof body[key] === "string" ? (body[key] as string) : "").trim().replace(/[ \t]+/g, " ").slice(0, max);
    const firstName = text("firstName", 60);
    const lastName = text("lastName", 60);
    const email = text("email", 200).toLowerCase();
    const phone = text("phone", 30);
    const message = text("message", 2000);
    if (!/\p{L}/u.test(firstName)) return reply.code(400).send({ error: "Enter your first name.", field: "firstName" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return reply.code(400).send({ error: "Enter a valid email address.", field: "email" });
    if (phone !== "" && !/^[+()\d\s.-]{7,20}$/.test(phone)) return reply.code(400).send({ error: "Enter a valid phone number.", field: "phone" });
    if (message.length < 5) return reply.code(400).send({ error: "Write a short message.", field: "message" });
    const name = `${firstName} ${lastName}`.trim();
    try {
      // The message also goes into the "Contact Us Message" custom field, for workflows and emails. If that field can't be reached, the note still carries it.
      const fieldId = await app.ghl.contactFieldId("contact_us_message", "Contact Us Message", { flow: "contact", email }).catch((error: unknown) => {
        app.log.warn({ route: "contact", message: error instanceof Error ? error.message : String(error) }, "contact message field unavailable");
        return undefined;
      });
      const contactId = await app.ghl.upsertContact(
        { name, firstName, lastName, email, phone, source: "AuthorsARC contact page", website: "" },
        { flow: "contact", email },
        fieldId ? [{ id: fieldId, field_value: message }] : undefined,
      );
      await app.ghl.addNote(contactId, `Message from the AuthorsARC contact page:\n\n${message}`, { flow: "contact", email });
      await app.ghl.addTags(contactId, ["contact-form"], { flow: "contact", email });
      return await reply.send({ ok: true });
    } catch (error) {
      app.log.error({ route: "contact", message: error instanceof Error ? error.message : String(error) }, "contact message failed");
      return reply.code(503).send({ error: "We couldn't send your message right now. Please email plottwist@authorsarc.com." });
    }
  });

  // Build progress for the "your site is being built" page.
  server.get("/api/build-status", async (request, reply) => {
    const query = request.query as Params;
    const email = typeof query["email"] === "string" ? query["email"] : "";
    const token = typeof query["t"] === "string" ? query["t"] : undefined;
    return reply.header("cache-control", "no-store").send(await buildStatus(app, email, token));
  });

  // ---- Admin (needs ADMIN_KEY): payment links per plan and billing period ----
  server.get("/admin/plans", async (request, reply) => {
    if (!(await adminAllowed(app, request, isAdmin))) return reply.code(401).send({ error: "unauthorized" });
    try {
      return await reply.header("cache-control", "no-store").send({ plans: await getPlans(app, { everyPlan: true }) });
    } catch {
      return reply.code(502).send({ error: "plans unavailable" });
    }
  });

  const INTERVALS = new Set(["month", "year"]);
  server.put("/admin/plan-links/:planId", async (request, reply) => {
    if (!(await adminAllowed(app, request, isAdmin))) return reply.code(401).send({ error: "unauthorized" });
    const planId = (request.params as Params)["planId"];
    const data = params(request);
    // Accepts a full link or just the GHL payment-link id.
    const rawLink = typeof data["paymentUrl"] === "string" ? data["paymentUrl"].trim() : data["paymentId"];
    const url = typeof rawLink === "string" && /^[a-f0-9]{24}$/i.test(rawLink.trim())
      ? `https://link.fastpaydirect.com/payment-link/${rawLink.trim()}`
      : rawLink;
    const interval = typeof data["interval"] === "string" ? data["interval"] : "month";
    if (typeof planId !== "string" || !/^[A-Za-z0-9_-]{6,64}$/.test(planId)) return reply.code(400).send({ error: "bad plan id" });
    if (!INTERVALS.has(interval)) return reply.code(400).send({ error: "interval must be month or year" });
    if (typeof url !== "string" || !/^https:\/\//.test(url) || url.length > 2000) return reply.code(400).send({ error: "paymentUrl must be an https URL" });
    await setPlanLink(app, planId, interval, url);
    return reply.send({ ok: true });
  });

  server.delete("/admin/plan-links/:planId/:interval", async (request, reply) => {
    if (!(await adminAllowed(app, request, isAdmin))) return reply.code(401).send({ error: "unauthorized" });
    const { planId, interval } = request.params as { planId: string; interval: string };
    if (!INTERVALS.has(interval)) return reply.code(400).send({ error: "interval must be month or year" });
    await deletePlanLink(app, planId, interval);
    return reply.send({ ok: true });
  });

  registerDashboardRoutes(server, app);

  // Author-facing pages (signed links).
  server.get("/account", async (request, reply) => sendHtml(reply, await accountView(app, params(request))));
  server.get("/cancel", async (request, reply) => sendHtml(reply, await cancelView(app, params(request))));
  server.get("/reactivate", async (request, reply) => sendHtml(reply, await reactivateView(app, params(request))));

  server.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "Not found" }));
  return server;
}
