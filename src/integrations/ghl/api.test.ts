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

  it("finds the contact message field by key, creates it when missing, and remembers the id", async () => {
    const sent: any[] = [];
    let fields: any[] = [{ id: "f-other", name: "Website", fieldKey: "contact.website_url" }];
    const client = {
      request: async (request: any) => {
        sent.push(request);
        if (request.method === "GET") return { ok: true, status: 200, data: { customFields: fields } };
        return { ok: true, status: 201, data: { customField: { id: "f-new" } } };
      },
    } as unknown as GhlClient;
    const api = new GhlApi(client, "company", "main-loc");
    assert.equal(await api.contactFieldId("contact_us_message", "Contact Us Message", { flow: "contact" }), "f-new");
    assert.deepEqual(sent[1].body, { name: "Contact Us Message", dataType: "LARGE_TEXT", model: "contact" });
    assert.equal(sent[1].locationId, "main-loc");
    assert.equal(await api.contactFieldId("contact_us_message", "Contact Us Message", { flow: "contact" }), "f-new");
    assert.equal(sent.length, 2);

    fields = [{ id: "f-msg", name: "contact-us-message", fieldKey: "contact.contactusmessage" }];
    const fresh = new GhlApi(client, "company", "main-loc");
    assert.equal(await fresh.contactFieldId("contact_us_message", "Contact Us Message", { flow: "contact" }), "f-msg");
  });

  it("sends custom fields with the upsert when given", async () => {
    const sent: any[] = [];
    const client = { request: async (request: any) => { sent.push(request); return { status: 200, data: { contact: { id: "c1" } } }; } } as unknown as GhlClient;
    const api = new GhlApi(client, "company", "main-loc");
    await api.upsertContact({ name: "C", firstName: "C", lastName: "", email: "c@example.com", phone: "", source: "s", website: "" }, { flow: "contact" }, [{ id: "f1", field_value: "Hi" }]);
    assert.deepEqual(sent[0].body.customFields, [{ id: "f1", field_value: "Hi" }]);
  });
});
