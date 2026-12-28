// Repoints contact links (website = My Account link, companyName = site preview/account link) from
// Make to this backend. Dry run by default. Usage: npm run links:migrate [-- --apply]
// --apply writes to GHL and needs GHL_WRITES=live (or test + GHL_TEST_EMAILS).
import { isNotNull } from "drizzle-orm";
import { authors } from "../db/schema.ts";
import { scriptContext, sleep } from "./context.ts";
import { accountUrl } from "../shared/links.ts";

const apply = process.argv.includes("--apply");
const { config, pool, db, ghl } = scriptContext();
const rows = await db.select().from(authors).where(isNotNull(authors.contactId));
let toChange = 0;
let changed = 0;
let unchanged = 0;
let failed = 0;

for (const row of rows) {
  const ctx = { flow: "links-migrate", email: row.email };
  try {
    const contact = await ghl.getContact(row.contactId as string, ctx);
    await sleep(250);
    if (!contact) {
      unchanged++;
      continue;
    }
    const body: Record<string, string> = {};
    const link = accountUrl(config.PUBLIC_BASE_URL, row.email, config.LINK_SECRET);
    if (contact.website.includes("hook.us2.make.com")) body["website"] = link;
    if (contact.companyName.includes("hook.us2.make.com")) body["companyName"] = link;
    if (Object.keys(body).length === 0) {
      unchanged++;
      continue;
    }
    toChange++;
    if (apply && (await ghl.updateContact(row.contactId as string, body, ctx))) changed++;
    await sleep(250);
  } catch (error) {
    failed++;
    console.log(`FAILED ${row.email}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(
  `${apply ? "APPLIED" : "DRY RUN"}: contacts ${rows.length}, need change ${toChange}, updated ${changed}, unchanged ${unchanged}, failed ${failed}`,
);
await pool.end();
