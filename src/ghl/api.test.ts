import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GhlApi } from "./api.ts";
import type { GhlClient } from "./client.ts";

describe("GhlApi.upsertContact", () => {
  it("leaves empty fields out, so a returning contact keeps the phone and website GHL already has", async () => {
    const sent: any[] = [];
    const client = { request: async (request: any) => { sent.push(request); return { status: 200, data: { contact: { id: "c1" } } }; } } as unknown as GhlClient;
    const api = new GhlApi(client, "company", "main-loc");
    const id = await api.upsertContact({ name: "Rita Reader", firstName: "Rita", lastName: "", email: "rita@example.com", phone: "", source: "AuthorsARC newsletter (Join the ARC)", website: "" }, { flow: "newsletter" });
    assert.equal(id, "c1");
    assert.deepEqual(sent[0].body, { locationId: "main-loc", name: "Rita Reader", firstName: "Rita", email: "rita@example.com", source: "AuthorsARC newsletter (Join the ARC)" });
  });
});
