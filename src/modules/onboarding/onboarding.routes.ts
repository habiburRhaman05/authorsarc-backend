import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppContext } from "../../context.ts";
import { reportPaidEmail } from "../billing/payment-match.service.ts";
import { buildStatus } from "./build-status.service.ts";
import { findDemo } from "./demo.service.ts";
import { signupSchema } from "./signup.schema.ts";
import { handleSignup } from "./signup.service.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { rateLimit, HOUR, MINUTE } from "../../shared/http/rate-limit.ts";
import { inputOf, visitorIp, queryOf, str, pathParam } from "../../shared/http/request.ts";

type SignupFiles = NonNullable<Parameters<typeof handleSignup>[2]>;
const FILE_FIELDS = new Set(["photo", "cover", "backCover", "logo"]);

/** The get-started form as JSON, or multipart when images are attached. */
async function readSignupForm(request: FastifyRequest): Promise<{ fields: Record<string, unknown>; files: SignupFiles }> {
  if (!request.isMultipart()) return { fields: inputOf(request), files: {} };
  const fields: Record<string, unknown> = {};
  const files: SignupFiles = {};
  try {
    for await (const part of request.parts()) {
      if (part.type !== "file") {
        fields[part.fieldname] = part.value;
        continue;
      }
      const data = await part.toBuffer();
      if (FILE_FIELDS.has(part.fieldname)) files[part.fieldname as keyof SignupFiles] = { data, fileName: part.filename, contentType: part.mimetype };
    }
  } catch (error) {
    throw new AppError(400, "could not read the form", { details: { detail: errorMessage(error) } });
  }
  return { fields, files };
}

/** /api: sign-up, build progress and the ISBN lookup that pre-fills the form. */
export async function onboardingRoutes(server: FastifyInstance, app: AppContext): Promise<void> {
  const signupLimit = rateLimit(15, HOUR, "too many submissions, try again later");
  const paidEmailLimit = rateLimit(10, HOUR, "Too many tries. Please wait a little, or write to us.");
  const demoLimit = rateLimit(10, HOUR, "Too many tries. Please paste the link of your demo, or try again later.");
  const isbnLimit = rateLimit(20, MINUTE, "slow down");

  server.post("/get-started", async (request) => {
    signupLimit(visitorIp(request));
    const { fields, files } = await readSignupForm(request);
    const parsed = signupSchema.safeParse(fields);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message }));
      throw new AppError(400, issues[0]?.message ?? "invalid form", { details: { fields: issues.map((issue) => issue.field), issues } });
    }
    try {
      return { ok: true, ...(await handleSignup(app, parsed.data, files)) };
    } catch (error) {
      if (error instanceof AppError) throw error;
      app.log.error({ message: errorMessage(error), route: "get-started" }, "signup failed");
      throw new AppError(503, "We could not save your details right now. Please try again in a minute.");
    }
  });

  server.get("/build-status", async (request, reply) => {
    const query = queryOf(request);
    const token = typeof query["t"] === "string" ? query["t"] : undefined;
    return reply.header("cache-control", "no-store").send(await buildStatus(app, str(query["email"]), token));
  });

  server.post("/build-status/paid-email", async (request) => {
    paidEmailLimit(visitorIp(request));
    const body = inputOf(request);
    await reportPaidEmail(app, { email: body["email"], token: body["t"], paidEmail: body["paidEmail"] });
    return { ok: true };
  });

  server.post("/demo", async (request, reply) => {
    demoLimit(visitorIp(request));
    return reply.header("cache-control", "no-store").send({ demo: await findDemo(app, inputOf(request)["email"]) });
  });

  server.get("/isbn/:isbn", async (request, reply) => {
    isbnLimit(visitorIp(request));
    try {
      return await reply.header("cache-control", "public, max-age=3600").send(await app.books.details(pathParam(request, "isbn")));
    } catch (error) {
      app.log.error({ message: errorMessage(error) }, "isbn lookup failed");
      throw new AppError(502, "lookup unavailable");
    }
  });
}
