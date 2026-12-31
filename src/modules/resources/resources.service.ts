import { createHmac } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { ContactFieldDef } from "../../integrations/ghl/api.ts";
import { JOBS, type AppContext } from "../../context.ts";
import { resourceUses } from "../../db/schema.ts";
import { AppError, errorMessage } from "../../shared/errors.ts";
import { MINUTE } from "../../shared/http/rate-limit.ts";
import { keyMatches, str } from "../../shared/http/request.ts";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DAY = 24 * 60 * MINUTE;

/** The free tools. Everyone who uses one becomes a contact with its tag; the field on the contact holds how often they used it. */
export const RESOURCES = {
  "6x9-template": { tag: "6x9-template", passMs: 60 * MINUTE, field: { key: "6x9_template_downloads", name: "6x9 Template Downloads", dataType: "NUMERICAL" } },
  "3d-book-mockup": { tag: "3d-book-mockup", passMs: 365 * DAY, field: { key: "3d_mockup_downloads", name: "3D Mockup Downloads", dataType: "NUMERICAL" } },
  "isbn-barcode": { tag: "isbn-barcode", passMs: 30 * DAY, field: { key: "isbn_barcode_downloads", name: "ISBN Barcode Downloads", dataType: "NUMERICAL" } },
} as const;
export type Resource = keyof typeof RESOURCES;
export const isResource = (value: string): value is Resource => Object.hasOwn(RESOURCES, value);

/** Yes on "email me" gives this tag, for automations. The fields hold the answer and when it was given. */
const OPT_IN_TAG = "email-opt-in";
const FIELDS = {
  consent: { key: "email_marketing_consent", name: "Email Marketing Consent", dataType: "TEXT" },
  consentDate: { key: "email_consent_date", name: "Email Consent Date", dataType: "DATE" },
  // Names of their own, so they never overwrite what the sign-up saved about an author's book.
  bookTitle: { key: "mockup_book_title", name: "Mockup Book Title", dataType: "TEXT" },
  authorName: { key: "mockup_author_name", name: "Mockup Author Name", dataType: "TEXT" },
} as const satisfies Record<string, ContactFieldDef>;

/** A pass opens one tool for a while after its form was sent: details and expiry, signed. */
const sign = (app: AppContext, body: string) => createHmac("sha256", app.config.LINK_SECRET).update(`resource-pass:${body}`).digest("base64url");

function makePass(app: AppContext, resource: Resource, email: string): string {
  const body = Buffer.from(JSON.stringify([resource, email, app.now().getTime() + RESOURCES[resource].passMs])).toString("base64url");
  return `${body}.${sign(app, body)}`;
}

/** The email the pass was given to ("" when the pass holds none), or undefined when it does not open this tool. */
export function readPass(app: AppContext, resource: Resource, pass: unknown): string | undefined {
  const [body = "", signature] = str(pass).split(".");
  if (!keyMatches(sign(app, body), signature)) return undefined;
  const [forResource, email, until] = JSON.parse(Buffer.from(body, "base64url").toString()) as [string, string, number];
  return forResource === resource && until > app.now().getTime() ? email : undefined;
}

/** The form in front of a tool. The template counts right away (the download follows), the others when something is downloaded. */
export async function openResource(app: AppContext, resource: Resource, input: Record<string, unknown>): Promise<{ pass: string }> {
  const line = (key: string, max: number) => str(input[key]).trim().replace(/\s+/g, " ").slice(0, max);
  const name = line("name", 80);
  const email = str(input["email"]).trim().toLowerCase();
  if (!/\p{L}/u.test(name)) throw new AppError(400, "Enter your name.");
  if (!EMAIL.test(email) || email.length > 200) throw new AppError(400, "Enter a valid email address.");
  const isTemplate = resource === "6x9-template";
  await saveUse(app, resource, email, isTemplate ? 1 : 0, { name, consent: input["consent"] === true, ...bookOf(input) });
  // The template's pass is part of a web address, so it does not carry the email.
  return { pass: makePass(app, resource, isTemplate ? "" : email) };
}

/** Every barcode or mockup that is downloaded. */
export async function countDownload(app: AppContext, resource: Resource, input: Record<string, unknown>): Promise<void> {
  const email = readPass(app, resource, input["pass"]);
  if (!email) throw new AppError(401, "Please fill in the form again to download.");
  await saveUse(app, resource, email, 1, bookOf(input));
}

/** The book typed into the mockup maker; what was left empty is not touched. */
function bookOf(input: Record<string, unknown>): Record<string, string> {
  const values = (["bookTitle", "authorName"] as const).map((key) => [key, str(input[key]).trim().replace(/\s+/g, " ").slice(0, 120)] as const);
  return Object.fromEntries(values.filter(([, value]) => value !== ""));
}

interface FormAnswers {
  name?: string;
  /** Only known when the form was sent. */
  consent?: boolean;
  bookTitle?: string;
  authorName?: string;
}

/** What the background job gets. consent only when this form decided it. */
export interface ResourceJob {
  email: string;
  resource: Resource;
  consent?: "Yes" | "No";
  consentDate?: string;
  bookTitle?: string;
  authorName?: string;
}

/** Our own table has the exact count. The CRM follows in the background with retries, so its hiccups neither lose a contact nor stop an author. */
async function saveUse(app: AppContext, resource: Resource, email: string, add: 0 | 1, form: FormAnswers): Promise<void> {
  const now = app.now();
  const { name, consent, ...book } = form;
  try {
    await app.db.insert(resourceUses).values({ email, resource, name: name ?? "", uses: add, firstAt: now, lastAt: now, consentAt: consent ? now : null }).onConflictDoUpdate({
      target: [resourceUses.email, resourceUses.resource],
      set: { uses: sql`${resourceUses.uses} + ${add}`, lastAt: now, ...(name ? { name } : {}), ...(consent ? { consentAt: now } : {}) },
    });
    const job: ResourceJob = { email, resource, ...book };
    if (consent) Object.assign(job, { consent: "Yes", consentDate: now.toISOString().slice(0, 10) });
    // An unticked box is no withdrawal: an earlier Yes stays until the reader unsubscribes.
    else if (consent === false && !(await saidYes(app, email))) job.consent = "No";
    await app.queue.enqueue(JOBS.resourceContact, { ...job });
  } catch (error) {
    app.log.error({ route: "resources", resource, message: errorMessage(error) }, "resource use not saved");
    throw new AppError(503, "Something went wrong on our side. Please try again in a minute.");
  }
}

async function saidYes(app: AppContext, email: string): Promise<boolean> {
  const rows = await app.db.select({ email: resourceUses.email }).from(resourceUses).where(and(eq(resourceUses.email, email), isNotNull(resourceUses.consentAt))).limit(1);
  return rows.length > 0;
}

/**
 * Background job: creates or updates the contact, with the tag and the current count. Safe to run again.
 * Consent is written only by the form that gave it, so later downloads never undo an unsubscribe in the CRM.
 */
export async function syncResourceContact(app: AppContext, job: ResourceJob): Promise<void> {
  const { email, resource } = job;
  const [use] = await app.db.select().from(resourceUses).where(and(eq(resourceUses.email, email), eq(resourceUses.resource, resource)));
  if (!use) return;
  const { tag, field } = RESOURCES[resource];
  const ctx = { flow: "resource", email };
  const values: Array<[ContactFieldDef, string]> = [[field, String(use.uses)]];
  for (const key of ["consent", "consentDate", "bookTitle", "authorName"] as const) if (job[key]) values.push([FIELDS[key], job[key]]);
  // Without the fields the contact and tags are still saved first; the job then runs again for the rest.
  let fieldError: unknown;
  const ids = await app.ghl.locationContactFields(app.ghl.mainLocationId, values.map(([def]) => def), ctx).catch((error: unknown) => {
    fieldError = error;
    return undefined;
  });
  const [firstName = "", ...rest] = use.name.split(" ");
  const contactId = await app.ghl.upsertContact(
    { name: use.name, firstName, lastName: rest.join(" "), email, phone: "", source: `AuthorsARC ${field.name.replace(" Downloads", "")}`, website: "" },
    ctx,
    ids && values.map(([def, value]) => ({ id: ids[def.key]!, field_value: value })),
  );
  await app.ghl.addTags(contactId, job.consent === "Yes" ? [tag, OPT_IN_TAG] : [tag], ctx);
  if (!ids) throw fieldError;
}
