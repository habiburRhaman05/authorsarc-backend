import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.ts";

// Return `date` columns as plain "YYYY-MM-DD" strings instead of JS Dates (avoids timezone shifts).
pg.types.setTypeParser(1082, (value: string) => value);

export type Db = ReturnType<typeof createDb>["db"];

export function createDb(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 8 });
  const db = drizzle(pool, { schema });
  return { pool, db };
}

export { schema };
