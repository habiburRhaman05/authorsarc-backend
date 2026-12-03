// Exports every Make.com scenario blueprint (+ data stores) to ./make-export
// Usage: node --env-file=.env scripts/export-make-blueprints.mjs
// Required env: MAKE_API_TOKEN, MAKE_ZONE (e.g. us1, us2, eu1, eu2), MAKE_TEAM_ID
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const { MAKE_API_TOKEN, MAKE_ZONE, MAKE_TEAM_ID } = process.env;
if (!MAKE_API_TOKEN || !MAKE_ZONE || !MAKE_TEAM_ID) {
  console.error("Set MAKE_API_TOKEN, MAKE_ZONE and MAKE_TEAM_ID in .env");
  process.exit(1);
}

const base = `https://${MAKE_ZONE}.make.com/api/v2`;
const outDir = path.resolve("make-export");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, attempt = 0) {
  const res = await fetch(base + p, { headers: { Authorization: `Token ${MAKE_API_TOKEN}` } });
  if (res.status === 429 && attempt < 8) {
    const wait = 15000 * (attempt + 1);
    console.log(`  rate limited, waiting ${wait / 1000}s...`);
    await sleep(wait);
    return api(p, attempt + 1);
  }
  if (!res.ok) throw new Error(`${res.status} ${p}: ${await res.text()}`);
  await sleep(700);
  return res.json();
}

const slug = (s) => s.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 80);

await mkdir(path.join(outDir, "scenarios"), { recursive: true });

const { scenarios } = await api(`/scenarios?teamId=${MAKE_TEAM_ID}&pg[limit]=500`);
await writeFile(path.join(outDir, "scenarios.json"), JSON.stringify(scenarios, null, 2));
console.log(`Found ${scenarios.length} scenarios`);

for (const s of scenarios) {
  const file = path.join(outDir, "scenarios", `${s.id}-${slug(s.name)}.json`);
  if (existsSync(file)) continue;
  const { response } = await api(`/scenarios/${s.id}/blueprint`);
  await writeFile(file, JSON.stringify({ meta: s, ...response }, null, 2));
  console.log(`  ✓ ${s.id} ${s.name}`);
}

try {
  const { dataStores } = await api(`/data-stores?teamId=${MAKE_TEAM_ID}`);
  await writeFile(path.join(outDir, "data-stores.json"), JSON.stringify(dataStores, null, 2));
  for (const ds of dataStores) {
    const recs = [];
    for (let offset = 0; ; offset += 100) {
      const page = await api(`/data-stores/${ds.id}/data?pg[limit]=100&pg[offset]=${offset}`);
      recs.push(...(page.records ?? []));
      if (!page.records || page.records.length < 100) break;
    }
    console.log(`  ✓ data store ${ds.id} ${ds.name}: ${recs.length} records`);
    await writeFile(path.join(outDir, `datastore-${ds.id}-${slug(ds.name)}.json`), JSON.stringify(recs, null, 2));
  }
  console.log(`Exported ${dataStores.length} data stores`);
} catch (e) {
  console.warn("Data store export skipped:", e.message);
}
console.log(`Done -> ${outDir}`);
