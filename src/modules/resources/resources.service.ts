import { createHmac } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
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
  "isbn-barcode": { tag: "isbn-barcode", passMs: 30 * DAY, field: { key: "isbn_barcode_downloads", name: "ISBN Barcode Downloads", dataType: "NUMERICAL" } },
} as const;
export type Resource = keyof typeof RESOURCES;
export const isResource = (value: string): value is Resource => Object.hasOwn(RESOURCES, value);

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

/** The form in front of a tool. The template counts right away (the download follows), a barcode when it is downloaded. */
export async function openResource(app: AppContext, resource: Resource, input: Record<string, unknown>): Promise<{ pass: string }> {
  const name = str(input["name"]).trim().replace(/\s+/g, " ").slice(0, 80);
  const email = str(input["email"]).trim().toLowerCase();
  if (!/\p{L}/u.test(name)) throw new AppError(400, "Enter your name.");
  if (!EMAIL.test(email) || email.length > 200) throw new AppError(400, "Enter a valid email address.");
  const isTemplate = resource === "6x9-template";
  await saveUse(app, resource, email, isTemplate ? 1 : 0, name);
  // The template's pass is part of a web address, so it does not carry the email.
  return { pass: makePass(app, resource, isTemplate ? "" : email) };
}

export async function useBarcode(app: AppContext, input: Record<string, unknown>): Promise<void> {
  const email = readPass(app, "isbn-barcode", input["pass"]);
  if (!email) throw new AppError(401, "Please fill in the form again to use the barcode tool.");
  await saveUse(app, "isbn-barcode", email, 1);
}

/** Our own table has the exact count. The CRM follows in the background with retries, so its hiccups neither lose a contact nor stop an author. */
async function saveUse(app: AppContext, resource: Resource, email: string, add: 0 | 1, name?: string): Promise<void> {
  const now = app.now();
  try {
    await app.db.insert(resourceUses).values({ email, resource, name: name ?? "", uses: add, firstAt: now, lastAt: now }).onConflictDoUpdate({
      target: [resourceUses.email, resourceUses.resource],
      set: { uses: sql`${resourceUses.uses} + ${add}`, lastAt: now, ...(name ? { name } : {}) },
    });
    await app.queue.enqueue(JOBS.resourceContact, { email, resource });
  } catch (error) {
    app.log.error({ route: "resources", resource, message: errorMessage(error) }, "resource use not saved");
    throw new AppError(503, "Something went wrong on our side. Please try again in a minute.");
  }
}

/** Background job: creates or updates the contact, with the tag and the current count. Safe to run again. */
export async function syncResourceContact(app: AppContext, email: string, resource: Resource): Promise<void> {
  const [use] = await app.db.select().from(resourceUses).where(and(eq(resourceUses.email, email), eq(resourceUses.resource, resource)));
  if (!use) return;
  const { tag, field } = RESOURCES[resource];
  const ctx = { flow: "resource", email };
  // Without the field the contact and tag are still saved first; the job then runs again for the count.
  let fieldError: unknown;
  const ids = await app.ghl.locationContactFields(app.ghl.mainLocationId, [field], ctx).catch((error: unknown) => {
    fieldError = error;
    return {} as Record<string, string>;
  });
  const id = ids[field.key];
  const [firstName = "", ...rest] = use.name.split(" ");
  const contactId = await app.ghl.upsertContact(
    { name: use.name, firstName, lastName: rest.join(" "), email, phone: "", source: `AuthorsARC ${field.name.replace(" Downloads", "")}`, website: "" },
    ctx,
    id ? [{ id, field_value: String(use.uses) }] : undefined,
  );
  await app.ghl.addTags(contactId, [tag], ctx);
  if (!id) throw fieldError ?? new Error(`custom field ${field.key} missing`);
}
