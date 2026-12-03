import { createDb } from "../db/client.ts";
import { initDatabase } from "../db/init.ts";

const url = process.env["DATABASE_URL"];
if (!url) throw new Error("DATABASE_URL is not set");

const { pool } = createDb(url.replace(/^(["'])(.*)\1$/, "$2"));
await initDatabase(pool);
const tables = await pool.query(
  "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
);
console.log("Tables:", tables.rows.map((row: { table_name: string }) => row.table_name).join(", "));
await pool.end();
