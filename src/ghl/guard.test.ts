import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkRequest, GhlBlockedError, type GuardPolicy } from "./guard.ts";

const live: GuardPolicy = { writes: "live", testEmails: [], companyId: "comp1" };
const off: GuardPolicy = { writes: "off", testEmails: [], companyId: "comp1" };
const test: GuardPolicy = { writes: "test", testEmails: ["tester@example.com"], companyId: "comp1" };

const blocked = (fn: () => void): void => assert.throws(fn, GhlBlockedError);

describe("GHL guard: never allowed, in any mode", () => {
  for (const policy of [off, test, live]) {
    it(`blocks DELETE (${policy.writes})`, () => {
      blocked(() => checkRequest({ method: "DELETE", path: "/locations/abc" }, policy));
      blocked(() => checkRequest({ method: "DELETE", path: "/contacts/abc" }, policy));
      blocked(() => checkRequest({ method: "delete", path: "/users/abc" }, policy));
    });
  }

  it("blocks creating, editing or deleting locations (sub-accounts)", () => {
    blocked(() => checkRequest({ method: "POST", path: "/locations" }, live));
    blocked(() => checkRequest({ method: "POST", path: "/locations/" }, live));
    blocked(() => checkRequest({ method: "PUT", path: "/locations/abc" }, live));
    blocked(() => checkRequest({ method: "POST", path: "/locations/abc" }, live));
  });

  it("blocks anything that is not on the allowlist", () => {
    blocked(() => checkRequest({ method: "GET", path: "/users/abc" }, live));
    blocked(() => checkRequest({ method: "PUT", path: "/users/abc" }, live));
    blocked(() => checkRequest({ method: "POST", path: "/contacts/abc/workflow/xyz" }, live));
    blocked(() => checkRequest({ method: "POST", path: "/oauth/token" }, live));
    blocked(() => checkRequest({ method: "PATCH", path: "/contacts/abc" }, live));
  });

  it("blocks path tricks", () => {
    blocked(() => checkRequest({ method: "GET", path: "/contacts/../locations/abc" }, live));
    blocked(() => checkRequest({ method: "GET", path: "//contacts/abc" }, live));
    blocked(() => checkRequest({ method: "GET", path: "contacts/abc" }, live));
  });
});

describe("GHL guard: users", () => {
  const user = (over: Record<string, unknown> = {}) => ({
    method: "POST",
    path: "/users/",
    body: { companyId: "comp1", type: "account", role: "admin", locationIds: ["loc1"], ...over },
  });

  it("allows a location-level admin for exactly one location", () => {
    checkRequest(user(), live);
  });
  it("blocks agency users, other roles, many locations, no locations and other companies", () => {
    blocked(() => checkRequest(user({ type: "agency" }), live));
    blocked(() => checkRequest(user({ role: "user" }), live));
    blocked(() => checkRequest(user({ locationIds: ["a", "b"] }), live));
    blocked(() => checkRequest(user({ locationIds: [] }), live));
    blocked(() => checkRequest(user({ companyId: "someone-else" }), live));
  });
});

describe("GHL guard: write modes", () => {
  it("reads are always allowed", () => {
    checkRequest({ method: "GET", path: "/locations/search" }, off);
    checkRequest({ method: "GET", path: "/locations/abc" }, off);
    checkRequest({ method: "GET", path: "/locations/abc/customValues" }, off);
    checkRequest({ method: "GET", path: "/contacts/abc" }, off);
    checkRequest({ method: "GET", path: "/funnels/funnel/list" }, off);
    checkRequest({ method: "GET", path: "/funnels/page" }, off);
  });

  it("off blocks every write", () => {
    blocked(() => checkRequest({ method: "POST", path: "/contacts/upsert", body: {} }, off));
    blocked(() => checkRequest({ method: "POST", path: "/contacts/abc/tags", body: {} }, off));
    blocked(() => checkRequest({ method: "PUT", path: "/locations/l/customValues/c", body: {} }, off));
    blocked(() => checkRequest({ method: "POST", path: "/medias/upload-file" }, off));
  });

  it("token exchange is not a write but must use the configured company", () => {
    checkRequest({ method: "POST", path: "/oauth/locationToken", body: { companyId: "comp1", locationId: "l" } }, off);
    blocked(() => checkRequest({ method: "POST", path: "/oauth/locationToken", body: { companyId: "x" } }, off));
  });

  it("test mode only writes for listed test emails", () => {
    checkRequest({ method: "POST", path: "/contacts/abc/tags", body: {}, email: "Tester@Example.com" }, test);
    blocked(() => checkRequest({ method: "POST", path: "/contacts/abc/tags", body: {}, email: "real@author.com" }, test));
    blocked(() => checkRequest({ method: "POST", path: "/contacts/abc/tags", body: {} }, test));
  });

  it("test mode blocks a request whose body email differs from the test author", () => {
    blocked(() =>
      checkRequest(
        { method: "POST", path: "/contacts/upsert", body: { email: "real@author.com" }, email: "tester@example.com" },
        test,
      ),
    );
    checkRequest(
      { method: "POST", path: "/contacts/upsert", body: { email: "tester@example.com" }, email: "tester@example.com" },
      test,
    );
  });

  it("live allows the allowlisted writes", () => {
    checkRequest({ method: "POST", path: "/contacts/upsert", body: {} }, live);
    checkRequest({ method: "PUT", path: "/contacts/abc", body: {} }, live);
    checkRequest({ method: "POST", path: "/locations/l/customValues", body: {} }, live);
    checkRequest({ method: "POST", path: "/medias/upload-file" }, live);
  });
});
