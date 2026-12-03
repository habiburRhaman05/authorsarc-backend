// READ-ONLY. Exports hooks, data structures, variables, connections (metadata only)
// and recent execution logs (real webhook payloads) for the AuthorsARC folder.
// Usage: node --env-file=.env scripts/export-make-extras.mjs
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const { MAKE_API_TOKEN, MAKE_ZONE } = process.env;
const TEAM = process.env.MAKE_TEAM_ID_OVERRIDE || "327883";
const FOLDER = 283576;
const base = `https://${MAKE_ZONE}.make.com/api/v2`;
const out = path.resolve("make-export");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, attempt = 0) {
  const res = await fetch(base + p, { headers: { Authorization: `Token ${MAKE_API_TOKEN}` } });
  if (res.status === 429 && attempt < 8) { await sleep(15000 * (attempt + 1)); return api(p, attempt + 1); }
  if (!res.ok) throw new Error(`${res.status} ${p}: ${(await res.text()).slice(0, 200)}`);
  await sleep(700);
  return res.json();
}
const save = (f, d) => writeFile(path.join(out, f), JSON.stringify(d, null, 2));
async function tryStep(name, fn) { try { await fn(); console.log("✓", name); } catch (e) { console.warn("✗", name, e.message); } }

await mkdir(path.join(out, "logs"), { recursive: true });

await tryStep("hooks", async () => save("hooks.json", await api(`/hooks?teamId=${TEAM}`)));
await tryStep("data structures", async () => {
  const { dataStructures } = await api(`/data-structures?teamId=${TEAM}`);
  const full = [];
  for (const d of dataStructures) full.push((await api(`/data-structures/${d.id}`)).dataStructure);
  await save("data-structures.json", full);
});
await tryStep("team variables", async () => save("team-variables.json", await api(`/teams/${TEAM}/variables`)));
await tryStep("connections (metadata)", async () => save("connections.json", await api(`/connections?teamId=${TEAM}`)));
await tryStep("keys (metadata)", async () => save("keys.json", await api(`/keys?teamId=${TEAM}`)));

const dir = path.join(out, "scenarios");
const arc = readdirSync(dir).map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8"))).filter((s) => s.meta.folderId === FOLDER);
for (const s of arc) {
  await tryStep(`logs ${s.meta.id} ${s.meta.name}`, async () => {
    const list = await api(`/scenarios/${s.meta.id}/logs?pg[limit]=50`);
    const details = [];
    for (const l of (list.scenarioLogs || []).slice(0, 8)) {
      try { details.push(await api(`/scenarios/${s.meta.id}/logs/${l.imtId || l.id}`)); } catch (e) { details.push({ id: l.imtId || l.id, error: e.message }); }
    }
    await save(`logs/${s.meta.id}.json`, { list, details });
  });
}
console.log("Done");
