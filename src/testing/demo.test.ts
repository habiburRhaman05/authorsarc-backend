import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../app.ts";
import { createTestApp, hasDatabase, type TestApp } from "./support.ts";

describe("start from a saved demo", { skip: hasDatabase ? false : "DATABASE_URL is not set" }, () => {
  let t: TestApp;
  let server: Awaited<ReturnType<typeof buildApp>>;
  const find = (email: unknown) => server.inject({ method: "POST", url: "/api/demo", payload: { email } });
  before(async () => {
    t = await createTestApp();
    server = await buildApp(t.app);
    t.ghl.contactFields = {
      "reader@example.com": ["Jane", "https://preview.example.com/my-book?title=The%20Book&author=Jane&style=bold&cover=https%3A%2F%2Fimg.example.com%2Fa.png&secret=x"],
      "other@example.com": ["https://example.com/about?title=No", "https://sneakpeek.authorsarc.com/my-book?author=Jane"],
    };
  });
  after(async () => {
    await server.close();
    await t.cleanup();
  });

  it("finds the demo by email and gives back only what the form uses", async () => {
    const res = await find(" Reader@Example.com ");
    assert.equal(res.statusCode, 200);
    const demo = new URLSearchParams((res.json() as { demo: string }).demo);
    assert.deepEqual(Object.fromEntries(demo), { title: "The Book", author: "Jane", style: "bold", cover: "https://img.example.com/a.png" });
  });

  it("answers the same for an unknown email and for a contact without a demo", async () => {
    const [unknown, without] = [await find("nobody@example.com"), await find("other@example.com")];
    assert.equal(unknown.statusCode, 404);
    assert.equal(without.statusCode, 404);
    assert.equal(unknown.body, without.body);
  });

  it("refuses a wrong email and points to the link when GHL is down", async () => {
    assert.equal((await find("nope")).statusCode, 400);
    t.ghl.failOn.add("contactFieldValues");
    assert.equal((await find("reader@example.com")).statusCode, 503);
    t.ghl.failOn.clear();
  });

  it("stops someone who tries many emails", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await find(`guess${i}@example.com`)).statusCode);
    assert.equal(codes.at(-1), 429);
  });
});
