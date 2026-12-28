import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../../app.ts";
import { createTestApp, hasDatabase, type TestApp } from "../../testing/support.ts";
import { issueSetupToken } from "../auth/auth.service.ts";
import { fileTypeOf } from "./media.files.ts";

const bytes = (head: string | Buffer, size = 200) => Buffer.concat([typeof head === "string" ? Buffer.from(head, "latin1") : head, Buffer.alloc(size, 1)]);
const PNG = bytes("\x89PNG\r\n\x1a\n");
const MP4 = bytes("\0\0\0\x18ftypisom");
const PASSWORD = "correct horse 42";

describe("file types", () => {
  it("are read from the file itself", () => {
    const cases: Array<[string, string | undefined]> = [["\xff\xd8\xff", "jpg"], ["\x89PNG\r\n\x1a\n", "png"], ["RIFFxxxxWEBP", "webp"], ["GIF89a", "gif"], ["\0\0\0\x18ftypavif", "avif"], ["\0\0\0\x18ftypisom", "mp4"], ["\x1aE\xdf\xa3 webm", "webm"],
      ["\0\0\0\x18ftypheic", undefined], ["\0\0\0\x18ftypqt  ", undefined], ["<svg onload=x>", undefined], ["%PDF-1.7", undefined], ["", undefined]];
    for (const [head, type] of cases) assert.equal(fileTypeOf(bytes(head, 0)), type, JSON.stringify(head));
  });
});

describe("media library and profile", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const tokens: Record<string, string> = {};
  let uploads: Array<{ name: string; type: string; size: number }> = [];
  let answer: { status: number; url: string | undefined; message: string | undefined } | undefined;
  const call = async (who: string, method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object) => {
    const res = await server.inject({ method, url: `/api/admin${url}`, headers: tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() as any };
  };
  const upload = async (who: string, data: Buffer, name: string, url = "/media") => {
    const head = `--xx\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`;
    const res = await server.inject({ method: "POST", url: `/api/admin${url}`, headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "multipart/form-data; boundary=xx" }, payload: Buffer.concat([Buffer.from(head), data, Buffer.from("\r\n--xx--\r\n")]) });
    return { status: res.statusCode, body: res.json() as any };
  };
  const login = async (email: string, password = PASSWORD) => {
    const res = await server.inject({ method: "POST", url: "/api/auth/login", payload: { email, password } });
    return { status: res.statusCode, token: (res.json() as any).token as string };
  };

  before(async () => {
    t = await createTestApp();
    t.app.ghl.uploadMedia = async (file) => {
      uploads.push({ name: file.fileName, type: file.contentType, size: file.data instanceof Blob ? file.data.size : file.data.length });
      return answer ?? { status: 200, url: `https://media.example.com/${uploads.length}-${file.fileName.replaceAll(" ", "-")}`, message: undefined };
    };
    server = await buildApp(t.app);
    for (const role of ["owner", "editor", "support", "author"] as const) {
      const email = `${role}@example.com`;
      const token = await issueSetupToken(t.app.db, email, { role, now: t.app.now() });
      tokens[role] = ((await server.inject({ method: "POST", url: "/api/auth/set-password", payload: { email, token, password: PASSWORD } })).json() as any).token;
    }
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("is open to roles that edit the website only", async () => {
    assert.deepEqual(await Promise.all(["owner", "editor", "support", "author", ""].map(async (who) => (await call(who, "GET", "/media")).status)), [200, 200, 403, 403, 401]);
    assert.equal((await upload("support", PNG, "a.png")).status, 403);
    assert.equal(uploads.length, 0);
  });

  it("stores pictures and videos in GHL, and nothing else", async () => {
    const picture = await upload("editor", PNG, "../My <cover>.jpeg", "/media?width=1200&height=-4");
    assert.equal(picture.status, 201, JSON.stringify(picture.body));
    const { name, kind, width, height, usedIn, url } = picture.body.media;
    assert.deepEqual([name, kind, width, height, usedIn], ["My cover", "image", 1200, null, []]);
    assert.deepEqual(uploads[0], { name: "My cover.png", type: "image/png", size: PNG.length });
    assert.match(url, /^https:\/\/media\.example\.com\//);
    assert.equal((await upload("editor", MP4, "Talk.mp4")).body.media.kind, "video");

    const before = uploads.length;
    assert.equal((await upload("editor", Buffer.from("<svg onload=alert(1)>"), "x.png")).status, 400);
    assert.equal((await upload("editor", bytes("\x89PNG\r\n\x1a\n", 10 * 1024 * 1024), "big.png")).status, 413);
    assert.equal(uploads.length, before, "refused files never reach GHL");
  });

  it("says clearly when GHL does not take the file, and lists nothing then", async () => {
    const total = (await call("editor", "GET", "/media")).body.total;
    answer = { status: 401, url: undefined, message: "The token is not authorized for this scope." };
    const refused = await upload("editor", PNG, "a.png");
    assert.deepEqual([refused.status, refused.body.code], [503, "media_not_allowed"]);
    answer = { status: 500, url: undefined, message: undefined };
    assert.equal((await upload("editor", PNG, "a.png")).status, 503);
    answer = undefined;
    assert.equal((await call("editor", "GET", "/media")).body.total, total);
  });

  it("finds, renames, removes and puts back; a file in use stays", async () => {
    const find = async (query: string) => (await call("editor", "GET", `/media?${query}`)).body.media.map((m: any) => m.name);
    assert.deepEqual(await find("kind=video"), ["Talk"]);
    assert.deepEqual(await find("q=COVER"), ["My cover"]);
    assert.deepEqual(await find("q=%25"), [], "% is an ordinary character");
    const [cover] = (await call("editor", "GET", "/media?q=cover")).body.media;
    assert.equal((await call("editor", "PUT", `/media/${cover.id}`, { name: "", alt: "" })).status, 400);
    assert.equal((await call("editor", "PUT", `/media/${cover.id}`, { name: "Front", alt: "A red cover" })).body.media.alt, "A red cover");

    await call("editor", "PUT", "/content/home", { data: { hero: { image: { src: cover.url, alt: "" } } }, revision: 0 });
    assert.deepEqual((await call("editor", "GET", "/media?q=front")).body.media[0].usedIn, ["home"]);
    assert.deepEqual([(await call("editor", "DELETE", `/media/${cover.id}`)).status, (await call("editor", "DELETE", `/media/${cover.id}`)).body.code], [409, "media_in_use"]);
    await call("editor", "PUT", "/content/home", { data: {}, revision: 1 });
    assert.equal((await call("editor", "DELETE", `/media/${cover.id}`)).status, 200);
    assert.deepEqual(await find("q=front"), []);
    assert.equal((await call("editor", "DELETE", `/media/${cover.id}`)).status, 404);
    assert.equal((await call("editor", "POST", `/media/${cover.id}/restore`)).status, 200);
    assert.deepEqual(await find("q=front"), ["Front"]);
  });

  it("every team member keeps their own profile; authors have none here", async () => {
    assert.equal((await call("author", "GET", "/profile")).status, 403);
    assert.equal((await call("support", "PUT", "/profile", { name: " " })).status, 400);
    const saved = await call("support", "PUT", "/profile", { name: "Sam Lee", phone: "+1 555", jobTitle: "Support lead", role: "owner", email: "x@example.com" });
    assert.deepEqual([saved.body.profile.name, saved.body.profile.jobTitle, saved.body.profile.email, saved.body.user.role], ["Sam Lee", "Support lead", "support@example.com", "support"]);
    assert.equal((await upload("support", MP4, "me.mp4", "/profile/photo")).status, 400, "no video as a photo");
    const photo = await upload("support", PNG, "me.png", "/profile/photo");
    assert.match(photo.body.user.photoUrl, /me\.png$/);
    const member = async () => (await call("owner", "GET", "/team")).body.members.find((m: any) => m.name === "Sam Lee");
    assert.equal((await member()).photoUrl, photo.body.user.photoUrl);
    assert.equal((await call("support", "DELETE", "/profile/photo")).body.profile.photoUrl, null);
    const id = (await member()).id;
    assert.equal((await call("owner", "PUT", `/team/${id}`, { jobTitle: "Head of support" })).body.member.name, "Sam Lee", "fields that were not sent stay");
    assert.equal((await call("owner", "PUT", `/team/${id}`, { name: "" })).status, 400);
  });

  it("changing the email needs the password, a free address, and signs out other devices", async () => {
    const other = await login("support@example.com");
    assert.equal((await call("support", "GET", "/profile")).body.otherDevices, 1);
    const change = (email: string, currentPassword = PASSWORD) => call("support", "PUT", "/profile/email", { email, currentPassword });
    assert.equal((await change("sam@example.com", "wrong")).status, 400);
    assert.equal((await change("not an email")).status, 400);
    assert.equal((await change("author@example.com")).status, 409);
    assert.equal((await change(" Sam@Example.com ")).body.profile.email, "sam@example.com");
    tokens["other"] = other.token;
    assert.equal((await call("other", "GET", "/profile")).status, 401);
    assert.equal((await call("support", "GET", "/profile")).status, 200, "this device stays signed in");
    assert.deepEqual([(await login("support@example.com")).status, (await login("sam@example.com")).status], [401, 200]);
    assert.equal((await call("support", "POST", "/profile/sign-out-others")).body.signedOut, 1);
  });
});
