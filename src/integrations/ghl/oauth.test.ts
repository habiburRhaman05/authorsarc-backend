import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { directDatabaseUrl } from "../../config.ts";
import { GhlClient } from "./client.ts";
import { GhlOAuth, memoryTokenStore, pgTokenStore } from "./oauth.ts";
import { hasDatabase, testConfig } from "../../testing/support.ts";

const config = testConfig({ GHL_CLIENT_ID: "cid", GHL_CLIENT_SECRET: "csecret", GHL_TOKEN_MODE: "oauth" });

type Call = { url: string; auth: string; body: string; type: string };

function fakeFetch(handler: (call: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = [];
  const impl: typeof fetch = async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const call = { url: String(input), auth: headers["Authorization"] ?? "", body: String(init?.body ?? ""), type: headers["Content-Type"] ?? "" };
    calls.push(call);
    const result = handler(call);
    return new Response(JSON.stringify(result.json), { status: result.status ?? 200 });
  };
  return { impl, calls };
}

const tokenJson = (n: number, over: Record<string, unknown> = {}) => ({
  access_token: `access-${n}`,
  refresh_token: `refresh-${n}`,
  expires_in: 86_399,
  userType: "Company",
  companyId: "company-1",
  scope: "oauth.write",
  ...over,
});

test("authorize URL and signed state", () => {
  let now = 1_000_000;
  const oauth = new GhlOAuth({ config, store: memoryTokenStore(), now: () => now });
  const state = oauth.newState();
  const url = new URL(oauth.authorizeUrl(state));
  assert.equal(url.searchParams.get("client_id"), "cid");
  assert.equal(url.searchParams.get("redirect_uri"), "https://api.test.example/oauth/callback");
  assert.match(url.searchParams.get("scope") ?? "", /oauth\.write/);
  assert.equal(oauth.verifyState(state), true);
  assert.equal(oauth.verifyState(`${now + 1}.${state.split(".")[1]}`), false);
  now += 31 * 60 * 1000;
  assert.equal(oauth.verifyState(state), false);
});

test("code exchange stores tokens, rejects another agency or a sub-account install", async () => {
  const store = memoryTokenStore();
  let reply: unknown = tokenJson(1);
  const { impl, calls } = fakeFetch(() => ({ json: reply }));
  const oauth = new GhlOAuth({ config, store, fetchImpl: impl, now: () => 0 });

  await oauth.exchangeCode("abc");
  assert.equal(store.map.get("agency")?.accessToken, "access-1");
  const sent = new URLSearchParams(calls[0]?.body);
  assert.equal(sent.get("grant_type"), "authorization_code");
  assert.equal(sent.get("user_type"), "Location"); // a sub-account install is tried first
  assert.equal(calls[0]?.type, "application/x-www-form-urlencoded");

  reply = tokenJson(2, { companyId: "someone-else" });
  await assert.rejects(oauth.exchangeCode("x"), /different agency/);
  assert.equal(store.map.get("agency")?.accessToken, "access-1");

  // Installed on one sub-account: stored under that location, agency token untouched.
  reply = tokenJson(3, { userType: "Location", locationId: "loc9" });
  await oauth.exchangeCode("y");
  assert.equal(store.map.get("loc:loc9")?.accessToken, "access-3");
  assert.equal(store.map.get("agency")?.accessToken, "access-1");
  assert.equal(await oauth.locationToken("loc9"), "access-3");
  assert.equal(await oauth.locationToken("other"), undefined);
});

test("access token refreshes near expiry, once for concurrent callers", async () => {
  const store = memoryTokenStore({ userType: "Company", companyId: "company-1", accessToken: "old", refreshToken: "r0", expiresAt: 60_000, scopes: "" });
  let n = 0;
  const { impl, calls } = fakeFetch(() => ({ json: tokenJson(++n) }));
  const oauth = new GhlOAuth({ config, store, fetchImpl: impl, now: () => 0 });

  const [a, b] = await Promise.all([oauth.accessToken(), oauth.accessToken()]);
  assert.equal(a, "access-1");
  assert.equal(b, "access-1");
  assert.equal(calls.length, 1);
  assert.equal(new URLSearchParams(calls[0]?.body).get("refresh_token"), "r0");
  assert.equal(await oauth.accessToken(), "access-1");
  assert.equal(calls.length, 1);
});

test("not connected gives a clear error", async () => {
  const oauth = new GhlOAuth({ config, store: memoryTokenStore() });
  await assert.rejects(oauth.accessToken(), /not connected/);
});

test("client in oauth mode: per-location token via form body, cached, refreshed on 401", async () => {
  const store = memoryTokenStore({ userType: "Company", companyId: "company-1", accessToken: "agency-1", refreshToken: "r", expiresAt: Date.now() + 86_000_000, scopes: "" });
  let locationTokens = 0;
  let rejectNext = false;
  const { impl, calls } = fakeFetch((call) => {
    if (call.url.endsWith("/oauth/locationToken")) return { json: { access_token: `loc-${++locationTokens}`, expires_in: 86_399 } };
    if (rejectNext) {
      rejectNext = false;
      return { status: 401, json: { message: "Invalid JWT" } };
    }
    return { json: { customValues: [] } };
  });
  const oauth = new GhlOAuth({ config, store, fetchImpl: impl });
  const client = new GhlClient({ config, oauth, audit: async () => {}, fetchImpl: impl, sleep: async () => {} });
  const ctx = { flow: "test" };
  const read = () => client.request({ method: "GET", path: "/locations/loc1/customValues", locationId: "loc1", ctx });

  await read();
  const exchange = calls[0];
  assert.equal(exchange?.auth, "Bearer agency-1");
  assert.equal(exchange?.type, "application/x-www-form-urlencoded");
  assert.equal(new URLSearchParams(exchange?.body).get("locationId"), "loc1");
  assert.equal(calls[1]?.auth, "Bearer loc-1");

  await read();
  assert.equal(locationTokens, 1);

  rejectNext = true;
  await read();
  assert.equal(locationTokens, 2);
  assert.equal(calls.at(-1)?.auth, "Bearer loc-2");

  // Contacts without a location go to the main location; agency search keeps the PIT.
  await client.request({ method: "GET", path: "/contacts/c1", ctx });
  assert.equal(new URLSearchParams(calls.at(-2)?.body).get("locationId"), "main-location");
  await client.request({ method: "GET", path: "/locations/search", ctx });
  assert.equal(calls.at(-1)?.auth, "Bearer pit-test");
});

test("tokens are encrypted at rest", { skip: !hasDatabase }, async () => {
  const url = directDatabaseUrl(process.env["DATABASE_URL"] ?? "").replace(/^(["'])(.*)\1$/, "$2");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const schema = `t_oauth_${Date.now()}`;
  try {
    await pool.query(`create schema "${schema}"`);
    await pool.query(`set search_path to "${schema}"`);
    await pool.query(
      `create table ghl_oauth (id text primary key, company_id text not null, access_token text not null, refresh_token text not null, expires_at timestamptz not null, scopes text, updated_at timestamptz not null default now())`,
    );
    const store = pgTokenStore(pool, "secret-secret-secret");
    await store.save("agency", { userType: "Company", companyId: "c", accessToken: "plain-access", refreshToken: "plain-refresh", expiresAt: 1_800_000_000_000, scopes: "s" });
    const raw = await pool.query(`select access_token, refresh_token from ghl_oauth`);
    assert.doesNotMatch(JSON.stringify(raw.rows), /plain-/);
    const back = await store.load("agency");
    assert.equal(back?.accessToken, "plain-access");
    assert.equal(back?.refreshToken, "plain-refresh");
    assert.equal(back?.expiresAt, 1_800_000_000_000);
  } finally {
    await pool.query(`drop schema if exists "${schema}" cascade`);
    await pool.end();
  }
});
