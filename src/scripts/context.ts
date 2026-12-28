import { loadConfig } from "../config.ts";
import { createDb, schema } from "../db/client.ts";
import { GhlApi } from "../integrations/ghl/api.ts";
import { GhlClient } from "../integrations/ghl/client.ts";
import { GhlOAuth, pgTokenStore } from "../integrations/ghl/oauth.ts";

/** Config, database and guarded GHL access for one-off scripts. */
export function scriptContext() {
  const config = loadConfig();
  const { pool, db } = createDb(config.DATABASE_URL);
  const oauth = new GhlOAuth({ config, store: pgTokenStore(pool, config.LINK_SECRET) });
  const client = new GhlClient({
    config,
    oauth,
    audit: async (entry) => {
      await db.insert(schema.ghlCalls).values({
        flow: entry.flow,
        email: entry.email ?? null,
        method: entry.method,
        path: entry.path,
        status: entry.status,
        ok: entry.ok,
        ms: entry.ms,
        note: entry.note ?? null,
      });
    },
  });
  const ghl = new GhlApi(client, config.GHL_COMPANY_ID, config.GHL_MAIN_LOCATION_ID);
  return { config, pool, db, client, ghl, oauth };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
