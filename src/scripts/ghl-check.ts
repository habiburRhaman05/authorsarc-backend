// READ-ONLY check of the agency PIT (GET requests only). Usage: npm run ghl:check
import { isNotNull } from "drizzle-orm";
import { authors } from "../db/schema.ts";
import { scriptContext, sleep } from "./context.ts";
import { linkToken } from "../shared/links.ts";

const { config, pool, db, client, ghl, oauth } = scriptContext();
const ctx = { flow: "ghl-check" };
const line = (label: string, ok: boolean, detail = ""): void =>
  console.log(`${ok ? "OK  " : "FAIL"} ${label}${detail ? ` - ${detail}` : ""}`);

try {
  const search = await client.request<{ count?: number }>({
    method: "GET",
    path: "/locations/search",
    query: { companyId: config.GHL_COMPANY_ID, limit: 1 },
    allowError: true,
    ctx,
  });
  line("agency: search sub-accounts", search.ok, `status ${search.status}, total ${search.data?.count ?? "?"}`);
} catch (error) {
  line("agency: search sub-accounts", false, error instanceof Error ? error.message : String(error));
}

console.log(`token mode: ${config.GHL_TOKEN_MODE}`);
if (config.GHL_TOKEN_MODE === "oauth") {
  const status = await oauth.status().catch((error: unknown) => ({ configured: false, connected: false, error: String(error) }));
  line("our GHL app connected", status.connected, JSON.stringify(status));
}

const only = process.argv.find((arg) => arg.startsWith("--email="))?.slice(8).toLowerCase();
const rows = (await db.select().from(authors).where(isNotNull(authors.contactId))).filter((row) => !only || row.email === only);
const withLocation = rows.find((row) => row.locationId);
if (withLocation?.locationId) {
  const values = await ghl.listCustomValues(withLocation.locationId, ctx);
  line(
    "sub-account: read custom values with the PIT only",
    values !== undefined,
    values ? `${values.length} values, Site Active present: ${values.some((v) => v.name === "Site Active")}` : "no access (try GHL_TOKEN_MODE=exchange)",
  );
}

let match = 0;
let mismatch = 0;
let noLink = 0;
let makeLinks = 0;
let missing = 0;
for (const row of rows) {
  const contact = await ghl.getContact(row.contactId as string, ctx);
  await sleep(250);
  if (!contact) {
    missing++;
    continue;
  }
  if (contact.website.includes("make.com") || contact.companyName.includes("make.com")) makeLinks++;
  const token = /[?&]t=([0-9a-f]{32})/.exec(contact.website)?.[1];
  if (!token) noLink++;
  else if (token === linkToken(row.email, config.LINK_SECRET)) match++;
  else mismatch++;
}
line("contacts readable", missing === 0, `${rows.length - missing}/${rows.length}`);
line("link signatures match Make's", mismatch === 0 && match > 0, `match ${match}, mismatch ${mismatch}, no link ${noLink}`);
console.log(`Contacts still pointing at make.com: ${makeLinks}`);
await pool.end();
