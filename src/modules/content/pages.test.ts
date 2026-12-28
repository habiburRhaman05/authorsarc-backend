import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { buildApp } from "../../app.ts";
import { siteContent, sitePages } from "../../db/schema.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { emptyTrash } from "./pages.service.ts";

describe("own pages, trash and activity", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const tokens: Record<string, string> = {};
  const call = async (who: string, method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object) => {
    const res = await server.inject({ method, url: url.startsWith("/api") ? url : `/api/admin${url}`, headers: tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as any };
  };
  const page = (title: string, slug: string, more = {}) => ({ page: { title, slug }, layout: [{ id: "a", type: "text", data: { heading: title } }], ...more });
  const livePages = async (query = "") => (await call("", "GET", `/api/public/content${query}`)).body.pages;
  let id = "";

  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
    for (const role of ["owner", "admin", "editor", "support"] as const) {
      const email = `${role}@example.com`;
      const token = await issueSetupToken(t.app.db, email, { role, now: t.app.now() });
      tokens[role] = ((await server.inject({ method: "POST", url: "/api/auth/set-password", payload: { email, token, password: "correct horse 42" } })).json() as any).token;
    }
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("a new page is a draft until it is published", async () => {
    assert.equal((await call("support", "POST", "/pages", { data: page("Terms", "terms") })).status, 403);
    const made = await call("editor", "POST", "/pages", { data: page("Terms", "terms") });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    id = made.body.id;
    assert.deepEqual(await livePages(), []);
    const { token } = (await call("editor", "POST", "/content-preview", {})).body;
    assert.equal((await livePages(`?preview=${token}`))[0].data.page.slug, "terms");
    assert.equal((await call("editor", "POST", `/content/${id}/publish`, { revision: 1 })).status, 200);
    assert.deepEqual((await livePages()).map((p: any) => [p.id, p.data.page.title]), [[id, "Terms"]]);
  });

  it("needs a name and an address that is free", async () => {
    const status = async (title: string, slug: string) => (await call("editor", "POST", "/pages", { data: page(title, slug) })).status;
    assert.deepEqual([await status("", "x"), await status("A", ""), await status("A", "Has Space"), await status("A", "a/b"), await status("A", "-a")], [400, 400, 400, 400, 400]);
    assert.deepEqual([await status("A", "pricing"), await status("A", "admin"), await status("A", "terms")], [409, 409, 409]);
    const other = (await call("editor", "POST", "/pages", { data: page("Other", "other") })).body.id;
    assert.equal((await call("editor", "PUT", `/content/${other}`, { data: page("Other", "terms"), revision: 1 })).status, 409, "renamed onto another page");
    assert.equal((await call("editor", "PUT", `/content/${id}`, { data: page("Terms", "terms-of-service"), revision: 2 })).status, 200);
    assert.equal(await status("A", "terms"), 409, "still live under the old address");
    assert.equal((await call("editor", "PUT", "/content/page-00000000", { data: page("A", "a"), revision: 0 })).status, 404);
  });

  it("goes offline and keeps its texts", async () => {
    assert.equal((await call("editor", "POST", `/pages/${id}/offline`)).status, 200);
    assert.deepEqual(await livePages(), []);
    const doc = (await call("editor", "GET", `/content/${id}`)).body;
    assert.deepEqual([doc.hasDraft, doc.data.page.slug], [true, "terms-of-service"]);
    assert.equal((await call("editor", "POST", `/pages/${id}/offline`)).status, 400);
    assert.equal((await call("editor", "POST", `/content/${id}/publish`, { revision: doc.revision })).status, 200);
  });

  it("the trash hides a page, gives it back, and empties itself after 30 days", async () => {
    assert.equal((await call("editor", "DELETE", `/pages/${id}`)).status, 200);
    assert.deepEqual(await livePages(), []);
    assert.equal((await call("editor", "GET", `/content/${id}`)).status, 404);
    const { pages, trash, states } = (await call("editor", "GET", "/site")).body;
    assert.deepEqual([pages.map((p: any) => p.title), trash.map((p: any) => [p.title, p.deletedBy]), states.some((s: any) => s.key === id)], [["Other"], [["Terms", "editor@example.com"]], false]);

    const thief = (await call("editor", "POST", "/pages", { data: page("New terms", "terms-of-service") })).body.id;
    assert.equal((await call("editor", "POST", `/pages/${id}/restore`)).status, 409, "its address is in use now");
    await call("editor", "DELETE", `/pages/${thief}`);
    assert.equal((await call("editor", "POST", `/pages/${id}/restore`)).status, 200);
    assert.equal((await livePages()).length, 1, "live again");

    await call("editor", "DELETE", `/pages/${id}`);
    assert.equal(await emptyTrash(t.app), 0);
    await t.app.db.update(sitePages).set({ deletedAt: new Date(t.app.now().getTime() - 31 * 86_400_000) }).where(eq(sitePages.id, id));
    assert.equal((await call("editor", "POST", `/pages/${id}/restore`)).status, 404);
    assert.equal(await emptyTrash(t.app), 1);
    assert.equal(await t.app.db.$count(siteContent, eq(siteContent.key, id)), 0);
    assert.equal(await t.app.db.$count(sitePages, eq(sitePages.id, thief)), 1, "younger ones stay");
  });

  it("everyone sees the activity of the areas they work in", async () => {
    await call("owner", "POST", "/team", { email: "new@example.com", name: "Nina", role: "editor" });
    const seen = async (who: string, query = "") => (await call(who, "GET", `/activity${query}`)).body;
    const editor = await seen("editor");
    assert.deepEqual(editor.areas, ["website"]);
    assert.equal(editor.activity[0].action, "page.trashed");
    assert.ok(editor.activity.some((a: any) => a.action === "content.published" && a.target === id && a.email === "editor@example.com"));
    assert.equal((await seen("owner")).activity[0].action, "team.invited");
    assert.ok(!(await seen("admin")).activity.some((a: any) => a.area === "team"));
    assert.deepEqual((await seen("support")).areas, ["authors"]);
    assert.equal((await seen("editor", "?area=team")).activity.some((a: any) => a.area === "team"), false);
    assert.equal((await seen("editor", `?before=${editor.activity[0].id}`)).activity[0].id < editor.activity[0].id, true);
  });
});
