import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../../app.ts";
import { siteContentVersions } from "../../db/schema.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { cleanContent, CONTENT_KEYS } from "./content.input.ts";

describe("website content input", () => {
  it("keeps texts, switches, lists and groups", () => {
    const data = { hero: { heading: " One\r\ntwo ", show: false, ticks: ["a", "b"], image: { src: "/aria/desk.webp", alt: "" } } };
    assert.deepEqual(cleanContent(data), { hero: { heading: "One\ntwo", show: false, ticks: ["a", "b"], image: { src: "/aria/desk.webp", alt: "" } } });
  });
  it("refuses links that run code, odd names and other shapes; ordinary words stay fine", () => {
    for (const bad of [{ a: "javascript:alert(1)" }, { a: " JAVA\nscript:alert(1)" }, { a: "data:text/html,x" }, { a: 5 }, { a: null }, { "a b": "x" }, { constructor: { x: "y" } }, { a: "x".repeat(5001) }, { a: Array(61).fill("x") }, [], "x", null]) {
      assert.throws(() => cleanContent(bad), /./, JSON.stringify(bad)?.slice(0, 60));
    }
    assert.throws(() => cleanContent(JSON.parse('{"__proto__":{"x":"y"}}')));
    assert.deepEqual(cleanContent({ a: "Data: what we keep" }), { a: "Data: what we keep" });
  });
});

describe("website content", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const tokens: Record<string, string> = {};
  const call = async (who: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
    const res = await server.inject({ method, url, headers: tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as any };
  };
  const live = async (query = "") => (await call("", "GET", `/api/public/content${query}`)).body.content;
  const home = "/api/admin/content/home";

  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
    for (const role of ["owner", "admin", "editor", "support", "author"] as const) {
      const email = `${role}@example.com`;
      const token = await issueSetupToken(t.app.db, email, { role, now: t.app.now() });
      tokens[role] = ((await server.inject({ method: "POST", url: "/api/auth/set-password", payload: { email, token, password: "correct horse 42" } })).json() as any).token;
    }
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("only roles with the content permission may open it; an editor gets nothing else", async () => {
    const statuses = async (url: string) => Promise.all(["owner", "admin", "editor", "support", "author", ""].map(async (who) => (await call(who, "GET", url)).status));
    assert.deepEqual(await statuses(home), [200, 200, 200, 403, 403, 401]);
    for (const key of ["pricing", "templates"]) assert.deepEqual(await statuses(`/api/admin/content/${key}`), [200, 200, 403, 403, 403, 401], key);
    assert.equal((await call("editor", "PUT", "/api/admin/content/pricing", { data: {}, revision: 0 })).status, 403);
    assert.equal((await call("editor", "GET", "/api/admin/authors")).status, 403);
    assert.equal((await call("support", "PUT", home, { data: {}, revision: 0 })).status, 403);
    assert.equal((await call("editor", "GET", "/api/admin/content/other")).status, 404);
  });

  it("a draft is not live until it is published, and a preview pass shows it early", async () => {
    assert.deepEqual(await live(), Object.fromEntries(CONTENT_KEYS.map((key) => [key, {}])));
    const saved = await call("editor", "PUT", home, { data: { hero: { heading: "New" } }, revision: 0 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.hasDraft, saved.body.revision, saved.body.updatedBy], [true, 1, "editor@example.com"]);
    assert.deepEqual((await live()).home, {});

    const { token } = (await call("editor", "POST", "/api/admin/content-preview", {})).body;
    assert.deepEqual((await live(`?preview=${token}`)).home, { hero: { heading: "New" } });
    const [expires, signature] = token.split(".");
    for (const bad of ["", "x", `${Number(expires) + 1000}.${signature}`, `1000000000000.${signature}`]) assert.equal((await call("", "GET", `/api/public/content?preview=${bad}`)).status, 403);
    assert.equal((await call("support", "POST", "/api/admin/content-preview", {})).status, 403);

    const published = await call("editor", "POST", `${home}/publish`, { revision: 1 });
    assert.deepEqual([published.status, published.body.hasDraft, published.body.versions.length], [200, false, 1]);
    assert.deepEqual((await live()).home, { hero: { heading: "New" } });
    assert.equal((await call("editor", "POST", `${home}/publish`, { revision: 2 })).status, 400, "nothing new");
  });

  it("two people cannot overwrite each other", async () => {
    const first = (await call("admin", "PUT", home, { data: { hero: { heading: "Admin" } }, revision: 2 })).body;
    const second = await call("editor", "PUT", home, { data: { hero: { heading: "Editor" } }, revision: 2 });
    assert.deepEqual([second.status, second.body.code], [409, "content_changed"]);
    assert.equal((await call("editor", "POST", `${home}/publish`, { revision: 2 })).status, 409, "publishing something not seen");
    assert.equal((await call("editor", "PUT", home, { data: {} })).status, 409, "no revision given");
    assert.equal((await call("admin", "POST", `${home}/publish`, { revision: first.revision })).status, 200);
  });

  it("changes can be dropped and an earlier version brought back; the original texts are one save away", async () => {
    let page = (await call("editor", "GET", home)).body;
    page = (await call("editor", "PUT", home, { data: { hero: { heading: "Oops" } }, revision: page.revision })).body;
    page = (await call("editor", "POST", `${home}/discard`, { revision: page.revision })).body;
    assert.deepEqual([page.hasDraft, page.data.hero.heading], [false, "Admin"]);

    page = (await call("editor", "POST", `${home}/restore`, { versionId: page.versions.at(-1).id, revision: page.revision })).body;
    assert.deepEqual([page.hasDraft, page.data.hero.heading, (await live()).home.hero.heading], [true, "New", "Admin"]);
    assert.equal((await call("editor", "POST", "/api/admin/content/seo/restore", { versionId: page.versions[0].id, revision: 0 })).status, 404, "a version of another page");

    page = (await call("editor", "PUT", home, { data: { hero: { heading: "Admin" } }, revision: page.revision })).body;
    assert.equal(page.hasDraft, false, "the same as the live version is not a change");

    page = (await call("editor", "PUT", home, { data: {}, revision: page.revision })).body;
    assert.equal(page.hasDraft, true);
    await call("editor", "POST", `${home}/publish`, { revision: page.revision });
    assert.deepEqual((await live()).home, {});
  });

  it("takes the footer with its columns of links, the deepest content there is", async () => {
    const data = { footer: { columns: [{ id: "a", title: "Explore", links: [{ title: "Home", link: "/" }] }] } };
    const saved = await call("editor", "PUT", "/api/admin/content/settings", { data, revision: 0 });
    assert.deepEqual([saved.status, saved.body.data], [200, data]);
    const bad = { footer: { columns: [{ id: "a", title: "x", links: [{ title: "x", link: "javascript:alert(1)" }] }] } };
    assert.equal((await call("editor", "PUT", "/api/admin/content/settings", { data: bad, revision: 1 })).status, 400);
  });

  it("keeps the last 30 versions", async () => {
    let revision = (await call("editor", "GET", home)).body.revision;
    for (let i = 0; i < 31; i += 1) {
      revision = (await call("editor", "PUT", home, { data: { n: `v${i}` }, revision })).body.revision;
      revision = (await call("editor", "POST", `${home}/publish`, { revision })).body.revision;
    }
    assert.equal(await t.app.db.$count(siteContentVersions, eq(siteContentVersions.key, "home")), 30);
  });
});
