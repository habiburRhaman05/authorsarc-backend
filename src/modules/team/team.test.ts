import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { can, permissionsOf } from "../auth/auth.roles.ts";
import { replaceAuthor } from "../authors/authors.repository.ts";

const PASSWORD = "correct horse 42";

describe("roles", () => {
  it("only the owner manages the team; support cannot change plans or access; authors get no staff permission", () => {
    assert.equal(can("owner", "team"), true);
    assert.equal(can("admin", "team"), false);
    assert.equal(can("admin", "plans"), true);
    assert.equal(can("support", "authors.support"), true);
    assert.equal(can("support", "authors.manage"), false);
    assert.deepEqual(permissionsOf("author"), []);
    assert.deepEqual(permissionsOf("something else"), []);
  });
});

describe("team logins", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  type Method = "GET" | "POST" | "PUT" | "DELETE";
  const call = (token: string, method: Method, url: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...(payload ? { "content-type": "application/json" } : {}) }, ...(payload ? { payload } : {}) });
  const useLink = async (link: string) => {
    const url = new URL(link);
    const res = await server.inject({ method: "POST", url: "/api/auth/set-password", payload: { email: url.searchParams.get("email"), token: url.searchParams.get("t"), password: PASSWORD } });
    return { status: res.statusCode, ...(res.json() as any) };
  };
  const invite = async (role: string, email: string) => {
    const res = await call(owner, "POST", "/api/admin/team", { email, name: "Team Person", role });
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as any).url as string;
  };
  const idOf = async (email: string) => ((await call(owner, "GET", "/api/admin/team")).json() as any).members.find((m: any) => m.email === email).id as number;

  let owner = "";
  let admin = "";
  let support = "";
  let author = "";

  before(async () => {
    t = await createTestApp({ config: { ADMIN_KEY: "admin-key-for-tests-123456", FRONTEND_URL: "https://site.example.com" } });
    server = await buildApp(t.app);
    const session = async (email: string, role: "owner" | "author") =>
      (await useLink(`https://x.example.com/?email=${email}&t=${await issueSetupToken(t.app.db, email, { role, now: t.app.now() })}`)).token as string;
    owner = await session("boss@example.com", "owner");
    await replaceAuthor(t.app.db, "ann@example.com", { name: "Ann", status: "content_ready", billingStatus: "active" });
    author = await session("ann@example.com", "author");
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("the owner invites people; they choose a password and get only their role's permissions", async () => {
    const link = await invite("admin", "Ada@Example.com");
    assert.match(link, /^https:\/\/site\.example\.com\/set-password\?email=ada%40example\.com&t=/);
    const session = await useLink(link);
    assert.equal(session.user.role, "admin");
    assert.ok(session.user.permissions.includes("plans") && !session.user.permissions.includes("team"));
    admin = session.token;
    support = (await useLink(await invite("support", "sam@example.com"))).token;
    assert.equal((await useLink(link)).status, 400, "the link works once");
  });

  it("refuses bad invitations and emails that are already used", async () => {
    const tryInvite = async (payload: object) => (await call(owner, "POST", "/api/admin/team", payload)).statusCode;
    assert.equal(await tryInvite({ email: "nope", name: "X", role: "admin" }), 400);
    assert.equal(await tryInvite({ email: "new@example.com", name: "", role: "admin" }), 400);
    assert.equal(await tryInvite({ email: "new@example.com", name: "X", role: "author" }), 400);
    assert.equal(await tryInvite({ email: "ada@example.com", name: "X", role: "support" }), 409);
    assert.equal(await tryInvite({ email: "ann@example.com", name: "X", role: "admin" }), 409, "an author's email");
  });

  it("each role reaches only its own routes", async () => {
    const status = async (token: string, method: Method, url: string, payload?: object) => (await call(token, method, url, payload)).statusCode;
    const ann = "/api/admin/authors/ann@example.com";
    const plans = "/api/admin/plans";
    assert.deepEqual([await status(author, "GET", "/api/admin/stats"), await status(author, "GET", "/api/admin/team"), await status(author, "GET", plans)], [403, 403, 401]);
    assert.deepEqual([await status(support, "GET", ann), await status(support, "POST", `${ann}/login-link`)], [200, 200]);
    assert.deepEqual([await status(support, "POST", `${ann}/deactivate`), await status(support, "POST", `${ann}/access`, { adminManaged: true }), await status(support, "POST", `${ann}/login`, { disabled: true }), await status(support, "GET", plans)], [403, 403, 403, 401]);
    assert.deepEqual([await status(admin, "GET", plans), await status(admin, "POST", `${ann}/access`, { adminManaged: true })], [200, 200]);
    assert.deepEqual([await status(admin, "GET", "/api/admin/team"), await status(admin, "POST", "/api/admin/team", { email: "z@example.com", name: "Z", role: "owner" })], [403, 403]);
    assert.equal(await status(admin, "GET", "/api/me/overview"), 403, "staff have no author dashboard");
    assert.equal((await server.inject({ method: "GET", url: "/api/admin/team" })).statusCode, 401);
    assert.equal((await server.inject({ method: "GET", url: "/api/admin/team", headers: { "x-admin-key": "admin-key-for-tests-123456" } })).statusCode, 401, "the admin key does not open the team page");
  });

  it("deactivating locks an author who was already cancelled but managed by hand", async () => {
    await replaceAuthor(t.app.db, "cal@example.com", { name: "Cal", status: "content_ready", billingStatus: "cancelled", adminManaged: true });
    const cal = "/api/admin/authors/cal@example.com";
    const locked = async () => ((await call(admin, "GET", cal)).json() as any).access.locked;
    assert.equal(await locked(), false);
    assert.equal((await call(admin, "POST", `${cal}/deactivate`)).statusCode, 200);
    assert.equal(await locked(), true);
  });

  it("nobody can take over a staff login through the author tools or the sign-up form", async () => {
    for (const email of ["boss@example.com", "ada@example.com"]) {
      assert.equal((await call(admin, "POST", `/api/admin/authors/${email}/login-link`)).statusCode, 400);
      assert.equal((await call(admin, "POST", `/api/admin/authors/${email}/login`, { disabled: true })).statusCode, 400);
    }
    await invite("admin", "pending@example.com");
    const signup = await server.inject({ method: "POST", url: "/api/get-started", payload: { fullName: "Eve", email: "pending@example.com", bookTitle: "B", isbn: "9780143127741", style: "modern", bio: "b".repeat(50), phone: "+1 555 000 1111" } });
    assert.equal(signup.statusCode, 409, signup.body);
  });

  it("role changes and switching off work at once; the owner cannot change their own login", async () => {
    const ada = await idOf("ada@example.com");
    assert.equal((await call(owner, "PUT", `/api/admin/team/${ada}`, { role: "support" })).statusCode, 200);
    assert.equal((await call(admin, "GET", "/api/admin/plans")).statusCode, 401);
    assert.equal((await call(owner, "PUT", `/api/admin/team/${ada}`, { role: "king" })).statusCode, 400);
    assert.equal((await call(owner, "PUT", `/api/admin/team/${ada}`, { disabled: true })).statusCode, 200);
    assert.equal((await call(admin, "GET", "/api/admin/stats")).statusCode, 401);
    assert.equal((await call(owner, "POST", `/api/admin/team/${ada}/link`)).statusCode, 400);
    const self = await idOf("boss@example.com");
    assert.equal((await call(owner, "PUT", `/api/admin/team/${self}`, { role: "support" })).statusCode, 400);
    assert.equal((await call(owner, "PUT", `/api/admin/team/${self}`, { disabled: true })).statusCode, 400);
    assert.equal((await call(owner, "PUT", "/api/admin/team/999999", { disabled: true })).statusCode, 404);
  });

  it("an unused invitation can be cancelled, a used login cannot be removed", async () => {
    assert.equal((await call(owner, "DELETE", `/api/admin/team/${await idOf("pending@example.com")}`)).statusCode, 200);
    assert.equal((await call(owner, "DELETE", `/api/admin/team/${await idOf("sam@example.com")}`)).statusCode, 400);
  });
});
