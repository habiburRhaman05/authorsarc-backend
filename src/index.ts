import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { DEFAULT_TIMING, type AppContext } from "./context.ts";
import { createDb, schema } from "./db/client.ts";
import { initDatabase } from "./db/init.ts";
import { createAiService } from "./integrations/ai.ts";
import { createBookService } from "./integrations/book-lookup.ts";
import { createFeedService } from "./integrations/feed.ts";
import { GhlApi } from "./integrations/ghl/api.ts";
import { GhlClient } from "./integrations/ghl/client.ts";
import { GhlOAuth, pgTokenStore } from "./integrations/ghl/oauth.ts";
import { createLogger } from "./logger.ts";
import { bossQueue, createBoss, registerWorkers } from "./queue.ts";

const config = loadConfig();
const log = createLogger();

const { pool, db } = createDb(config.DATABASE_URL);
await initDatabase(pool);

const oauth = new GhlOAuth({ config, store: pgTokenStore(pool, config.LINK_SECRET) });
const ghlClient = new GhlClient({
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

const boss = createBoss(config.DATABASE_URL);
boss.on("error", (error) => log.error({ error: String(error) }, "queue error"));
await boss.start();

const app: AppContext = {
  config,
  db,
  oauth,
  ghl: new GhlApi(ghlClient, config.GHL_COMPANY_ID, config.GHL_MAIN_LOCATION_ID),
  ai: createAiService(config),
  books: createBookService(),
  feed: createFeedService(config),
  queue: bossQueue(boss),
  log,
  timing: DEFAULT_TIMING,
  now: () => new Date(),
  fetch,
};

await registerWorkers(boss, app);
const server = await buildApp(app);
await server.listen({ host: config.HOST, port: config.PORT });
log.info({ host: config.HOST, port: config.PORT, ghlWrites: config.GHL_WRITES }, "backend listening");

async function shutdown(signal: string): Promise<void> {
  log.info({ signal }, "shutting down");
  await server.close();
  await boss.stop({ graceful: true });
  await pool.end();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
