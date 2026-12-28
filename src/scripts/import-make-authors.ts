// Imports the exported Make data store ("authors") into PostgreSQL, then verifies every field.
// Usage: npm run db:import   (reads make-export/datastore-170826-authors.json)
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { initDatabase } from "../db/init.ts";
import { authors, type AuthorValues } from "../db/schema.ts";
import { replaceAuthor } from "../modules/authors/authors.repository.ts";

const FILE = "make-export/datastore-170826-authors.json";
const url = process.env["DATABASE_URL"];
if (!url) throw new Error("DATABASE_URL is not set");

interface MakeRecord {
  key: string;
  data: Record<string, unknown>;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const day = (value: unknown): string | null => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);

function toValues(data: Record<string, unknown>): AuthorValues {
  return {
    name: text(data["name"]),
    contactId: text(data["contactId"]),
    locationId: text(data["locationId"]),
    status: text(data["status"]),
    billingStatus: text(data["billingStatus"]),
    title: text(data["title"]),
    subtitle: text(data["subtitle"]),
    description: text(data["description"]),
    bio: text(data["bio"]),
    tagline: text(data["tagline"]),
    genre: text(data["genre"]),
    publisher: text(data["publisher"]),
    template: text(data["template"]),
    isbn: text(data["isbn"]),
    asin: text(data["asin"]),
    amazonLink: text(data["amazonLink"]),
    bookStatus: text(data["bookStatus"]),
    website: text(data["website"]),
    facebook: text(data["facebook"]),
    instagram: text(data["instagram"]),
    twitter: text(data["twitter"]),
    extra: text(data["extra"]),
    error: text(data["error"]),
    aiText: text(data["aiText"]),
    coverUrl: text(data["coverUrl"]),
    coverFinal: text(data["coverFinal"]),
    cover3d: text(data["cover3D"]),
    photoUrl: text(data["photoUrl"]),
    trialStartAt: day(data["trialStartAt"]),
    trialEndAt: day(data["trialEndAt"]),
    cancelledAt: day(data["cancelledAt"]),
  };
}

const records = JSON.parse(readFileSync(FILE, "utf8")) as MakeRecord[];
const { pool, db } = createDb(url.replace(/^(["'])(.*)\1$/, "$2"));
await initDatabase(pool);

for (const record of records) {
  const email = (text(record.data["email"]) ?? record.key).trim().toLowerCase();
  await replaceAuthor(db, email, toValues(record.data));
}

let mismatches = 0;
for (const record of records) {
  const email = (text(record.data["email"]) ?? record.key).trim().toLowerCase();
  const stored = (await db.select().from(authors).where(eq(authors.email, email)).limit(1))[0];
  if (!stored) {
    console.log(`MISSING in database: record #${records.indexOf(record) + 1}`);
    mismatches++;
    continue;
  }
  const expected = toValues(record.data) as Record<string, unknown>;
  for (const [field, value] of Object.entries(expected)) {
    if ((stored as Record<string, unknown>)[field] !== value) {
      console.log(`MISMATCH record #${records.indexOf(record) + 1} field ${field}`);
      mismatches++;
    }
  }
}

const total = await pool.query("select count(*)::int as n from authors");
console.log(`Imported ${records.length} records. Rows in authors: ${total.rows[0].n}. Field mismatches: ${mismatches}`);
const byStatus = await pool.query(
  "select coalesce(status,'-') as status, coalesce(billing_status,'-') as billing, count(*)::int as n from authors group by 1,2 order by 3 desc",
);
console.table(byStatus.rows);
await pool.end();
process.exit(mismatches === 0 ? 0 : 1);
