// Creates (or re-invites) an owner login for the admin panel and prints a one-time link (valid 1 day)
// to choose the password. Usage: npm run owner:create -- owner@example.com "Owner Name"
import { createDb } from "../db/client.ts";
import { initDatabase } from "../db/init.ts";
import { findUser, issueSetupToken } from "../modules/auth/auth.service.ts";
import { normEmail } from "../shared/links.ts";

const url = process.env["DATABASE_URL"];
if (!url) throw new Error("DATABASE_URL is not set");
const email = normEmail(process.argv[2] ?? "");
const name = process.argv[3] ?? "Owner";
if (!email.includes("@")) {
  console.error('Usage: npm run owner:create -- owner@example.com "Owner Name"');
  process.exit(1);
}

const { pool, db } = createDb(url);
try {
  await initDatabase(pool);
  const existing = await findUser(db, email);
  if (existing && existing.role !== "owner") {
    console.error(`${email} is an author login. Use a different email for the owner.`);
    process.exit(1);
  }
  const token = await issueSetupToken(db, email, { role: "owner", name, now: new Date(), days: 1 });
  const site = (process.env["FRONTEND_URL"] ?? "https://authorsarc.com").replace(/\/$/, "");
  console.log(`Owner ${email} ready. Open this link within 24 hours to choose the password:`);
  console.log(`${site}/set-password?email=${encodeURIComponent(email)}&t=${encodeURIComponent(token)}`);
} finally {
  await pool.end();
}
