import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GhlApi } from "./api.ts";

const ctx = { flow: "test", email: "a@b.co" };

/** A GHL client that answers the funnel list and page list calls. */
function apiWith(funnelName: string, pages: string[]): GhlApi {
  const client = {
    async request(request: { path: string }) {
      if (request.path === "/funnels/funnel/list") return { ok: true, status: 200, data: { funnels: [{ _id: "f1", name: funnelName }] } };
      return { ok: true, status: 200, data: pages.map((name, i) => ({ _id: `p${i}`, name })) };
    },
  };
  return new GhlApi(client as never, "company", "main");
}

describe("site preview page", () => {
  it("Classic: the home page (named like the funnel) comes first, not 'About The Author'", async () => {
    const api = apiWith("AuthorsARC Classic Template", ["About The Author", "About The Book", "AuthorsARC Classic Template", "Contact", "Privacy Policy", "Terms Of Service"]);
    assert.deepEqual(await api.listFunnelPageIds("loc", ctx), ["p2", "p0", "p1", "p3", "p4", "p5"]);
  });

  it("Bold: already first, stays first", async () => {
    const api = apiWith("AuthorsARC Bold Template", ["AuthorsARC Bold", "AuthorsARC Bold About Author", "AuthorsARC Bold About Book", "AuthorsARC Bold Contact"]);
    assert.equal((await api.listFunnelPageIds("loc", ctx))[0], "p0");
  });

  it("falls back to the first page that is not About / Contact / Privacy / Terms", async () => {
    const api = apiWith("Some Other Funnel", ["About The Author", "Contact", "Home", "Terms Of Service"]);
    assert.equal((await api.listFunnelPageIds("loc", ctx))[0], "p2");
  });

  it("keeps the API order when every page looks like a sub-page", async () => {
    const api = apiWith("X", ["About The Author", "Contact"]);
    assert.deepEqual(await api.listFunnelPageIds("loc", ctx), ["p0", "p1"]);
  });
});
