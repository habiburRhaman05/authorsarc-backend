// Post-deploy smoke test. Usage: npm run smoke -- https://api.example.com [webhook-key]
const [base, key] = process.argv.slice(2);
if (!base) throw new Error("Usage: npm run smoke -- <base-url> [webhook-key]");
const root = base.replace(/\/$/, "");
let failed = 0;

const check = async (label: string, run: () => Promise<boolean>): Promise<void> => {
  const ok = await run().catch(() => false);
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${label}`);
};
const post = (path: string): Promise<Response> =>
  fetch(`${root}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

await check("GET /health", async () => (await fetch(`${root}/health`)).status === 200);
await check("account page rejects a bad link", async () =>
  (await (await fetch(`${root}/account?e=x@y.z&t=bad`)).text()).includes("This link is not valid"));
await check("checkout webhook answers", async () => (await post(`/hooks/checkout${key ? `?key=${encodeURIComponent(key)}` : ""}`)).status === 200);
if (key) await check("webhook without the key is refused", async () => (await post("/hooks/checkout")).status === 401);
process.exit(failed === 0 ? 0 : 1);
