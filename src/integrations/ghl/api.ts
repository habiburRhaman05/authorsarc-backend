import type { GhlClient, GhlContext } from "./client.ts";

interface LocationSearch {
  locations?: Array<{ id?: string }>;
}
interface CustomValueList {
  customValues?: Array<{ id: string; name: string; value?: string }>;
}
export interface SiteLead {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  source: string;
  tags: string[];
  note: string;
  /** Contact custom fields saved in the same upsert (before any tag starts a workflow). */
  customFields?: Array<{ id: string; field_value: string }>;
}

/** A contact custom field the backend needs in an author's sub-account. */
export interface ContactFieldDef {
  key: string;
  name: string;
  dataType: "TEXT" | "LARGE_TEXT" | "NUMERICAL" | "DATE";
}

interface ContactResponse {
  contact?: { id?: string; tags?: unknown };
}
interface FunnelList {
  funnels?: Array<{ _id?: string; id?: string; name?: string }>;
}

export interface Fan {
  id: string;
  name: string;
  email: string;
  source: string;
  dateAdded: string;
  tags: string[];
}

/** A conversation in an author's sub-account (their inbox). */
export interface Conversation {
  id: string;
  contactId: string;
  name: string;
  email: string;
  phone: string;
  lastMessage: string;
  /** GHL type, e.g. TYPE_EMAIL, TYPE_SMS. */
  lastMessageType: string;
  lastMessageAt: string;
  unread: number;
}

export interface ConversationMessage {
  id: string;
  direction: "inbound" | "outbound";
  body: string;
  type: string;
  at: string;
}

const CONVERSATIONS_VERSION = "2021-04-15";
const str = (value: unknown): string => (typeof value === "string" ? value : "");

export interface CustomValue {
  id: string;
  name: string;
  value: string | undefined;
}

/** A SaaS plan as GHL returns it (only the fields we use). */
export interface RawPlan {
  planId: string;
  title: string;
  description?: string;
  trialPeriod?: number;
  planLevel?: number;
  features?: string[];
  saasProducts?: string[];
  contactLimit?: number;
  userLimit?: number;
  prices?: Array<{ id: string; billingInterval: string; active?: boolean; amount: number; currency: string; symbol?: string }>;
}

/** What the flows need from GHL. Tests supply a fake; production uses GhlApi. */
export interface GhlPort {
  readonly mainLocationId: string;
  findLocationByEmail(email: string, ctx: GhlContext): Promise<string | undefined>;
  upsertContact(
    contact: { name: string; firstName: string; lastName: string; email: string; phone: string; source: string; website: string },
    ctx: GhlContext,
    customFields?: Array<{ id: string; field_value: string }>,
  ): Promise<string>;
  /** The id of a contact custom field in the main location, found by key or name, created as a large text field when missing. */
  contactFieldId(key: string, name: string, ctx: GhlContext): Promise<string>;
  addTags(contactId: string, tags: string[], ctx: GhlContext): Promise<void>;
  /** Adds a note to a contact (contact-form messages). */
  addNote(contactId: string, body: string, ctx: GhlContext): Promise<void>;
  /** A visitor of an author's website (fan-club signup or contact message) becomes a contact in that author's sub-account. */
  addSiteLead(locationId: string, lead: SiteLead, ctx: GhlContext): Promise<{ id: string; tagsBefore: string[]; addedAt?: string }>;
  /** Ids of contact custom fields in a sub-account, found by key or name, created when missing. */
  locationContactFields(locationId: string, defs: ContactFieldDef[], ctx: GhlContext): Promise<Record<string, string>>;
  /** A contact in an author's sub-account. */
  getLocationContact(locationId: string, contactId: string, ctx: GhlContext): Promise<{ email: string; firstName: string; tags: string[] } | undefined>;
  updateLocationContact(locationId: string, contactId: string, body: Record<string, unknown>, ctx: GhlContext): Promise<boolean>;
  getContact(contactId: string, ctx: GhlContext): Promise<{ email: string; website: string; companyName: string; tags: string[] } | undefined>;
  /** Text values of the custom fields of our own contact with this email; empty when there is none. */
  contactFieldValues(email: string, ctx: GhlContext): Promise<string[]>;
  updateContact(contactId: string, body: Record<string, unknown>, ctx: GhlContext): Promise<boolean>;
  listCustomValues(locationId: string, ctx: GhlContext): Promise<CustomValue[] | undefined>;
  /** Contacts (fans) of a sub-account, newest first. */
  listFans(locationId: string, options: { page: number; limit: number; query?: string | undefined }, ctx: GhlContext): Promise<{ fans: Fan[]; total: number }>;
  /** Every sub-account GHL holds for an email (more than one = a duplicate from a repeat purchase). */
  listLocationIdsByEmail(email: string, ctx: GhlContext): Promise<string[]>;
  listConversations(locationId: string, options: { limit: number; query?: string | undefined }, ctx: GhlContext): Promise<Conversation[]>;
  getConversation(locationId: string, conversationId: string, ctx: GhlContext): Promise<{ id: string; locationId: string; contactId: string } | undefined>;
  listMessages(locationId: string, conversationId: string, ctx: GhlContext): Promise<ConversationMessage[]>;
  /** Sets a conversation's unread count to 0 (the author opened it in the dashboard). */
  markConversationRead(locationId: string, conversationId: string, ctx: GhlContext): Promise<void>;
  sendMessage(locationId: string, message: { contactId: string; type: "Email" | "SMS"; text: string; subject: string; html?: string }, ctx: GhlContext): Promise<void>;
  updateCustomValue(locationId: string, id: string, name: string, value: string, ctx: GhlContext): Promise<void>;
  createCustomValue(locationId: string, name: string, value: string, ctx: GhlContext): Promise<void>;
  setSiteActive(locationId: string, active: boolean, ctx: GhlContext): Promise<"updated" | "created" | "no-access">;
  listFunnelPageIds(locationId: string, ctx: GhlContext): Promise<string[]>;
  /** The same pages with their names (home page first), to work out each site's own page links. */
  listFunnelPages(locationId: string, ctx: GhlContext): Promise<Array<{ id: string; name: string }>>;
  createLocationAdminUser(
    user: { firstName: string; lastName: string; email: string; password: string; locationId: string },
    ctx: GhlContext,
  ): Promise<number>;
  /** Stores a file in the main AuthorsARC sub-account's media storage. A Blob may be backed by a file on disk (large videos). */
  uploadMedia(
    file: { data: Uint8Array | Blob; fileName: string; name: string; contentType: string },
    ctx: GhlContext,
  ): Promise<{ status: number; url: string | undefined; message: string | undefined }>;
  listPlans(ctx: GhlContext): Promise<RawPlan[]>;
  /** The SaaS subscription GHL holds for a sub-account (price decides monthly/yearly). */
  getSaasSubscription(locationId: string, ctx: GhlContext): Promise<{ priceId: string; status: string } | undefined>;
}

/** Operations the author flows need. Everything goes through the guarded client. */
export class GhlApi implements GhlPort {
  readonly #client: GhlClient;
  readonly #companyId: string;
  readonly #mainLocationId: string;

  constructor(client: GhlClient, companyId: string, mainLocationId: string) {
    this.#client = client;
    this.#companyId = companyId;
    this.#mainLocationId = mainLocationId;
  }

  async listPlans(ctx: GhlContext): Promise<RawPlan[]> {
    const response = await this.#client.request<{ data?: RawPlan[] }>({
      method: "GET",
      path: `/saas-api/public-api/agency-plans/${this.#companyId}`,
      ctx,
    });
    return Array.isArray(response.data?.data) ? response.data.data : [];
  }

  async getSaasSubscription(locationId: string, ctx: GhlContext): Promise<{ priceId: string; status: string } | undefined> {
    const response = await this.#client.request<{ data?: { priceId?: string; subscriptionStatus?: string } }>({
      method: "GET",
      path: `/saas-api/public-api/get-saas-subscription/${locationId}`,
      query: { companyId: this.#companyId },
      allowError: true,
      ctx,
    });
    const data = response.ok ? response.data?.data : undefined;
    return data?.priceId ? { priceId: data.priceId, status: data.subscriptionStatus ?? "" } : undefined;
  }

  get mainLocationId(): string {
    return this.#mainLocationId;
  }

  /** The SaaS sub-account GHL created for this author (found by their email), if it exists yet. */
  async findLocationByEmail(email: string, ctx: GhlContext): Promise<string | undefined> {
    const response = await this.#client.request<LocationSearch>({
      method: "GET",
      path: "/locations/search",
      query: { companyId: this.#companyId, email, limit: 5 },
      allowError: true,
      ctx,
    });
    return response.ok ? response.data.locations?.[0]?.id : undefined;
  }

  async upsertContact(
    contact: { name: string; firstName: string; lastName: string; email: string; phone: string; source: string; website: string },
    ctx: GhlContext,
    customFields?: Array<{ id: string; field_value: string }>,
  ): Promise<string> {
    const response = await this.#client.request<ContactResponse>({
      method: "POST",
      path: "/contacts/upsert",
      // Empty fields are left out, so a returning contact never loses a phone, name or website GHL already has.
      body: {
        locationId: this.#mainLocationId,
        ...Object.fromEntries(Object.entries(contact).filter(([, value]) => value !== "")),
        ...(customFields?.length ? { customFields } : {}),
      },
      ctx,
    });
    const id = response.data.contact?.id;
    if (!id) throw new Error("GHL contact upsert returned no contact id");
    return id;
  }

  readonly #fieldIds = new Map<string, string>();

  async contactFieldId(key: string, name: string, ctx: GhlContext): Promise<string> {
    const cached = this.#fieldIds.get(key);
    if (cached) return cached;
    const locationId = this.#mainLocationId;
    const path = `/locations/${locationId}/customFields`;
    const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
    const list = await this.#client.request<{ customFields?: Array<{ id: string; name?: string; fieldKey?: string }> }>({
      method: "GET",
      path,
      query: { model: "contact" },
      locationId,
      ctx,
    });
    if (!list.ok) throw new Error(`GHL custom field list failed (${list.status})`);
    const found = (list.data.customFields ?? []).find(
      (field) => plain((field.fieldKey ?? "").replace(/^contact\./, "")) === plain(key) || plain(field.name ?? "") === plain(name),
    );
    let id = found?.id;
    if (!id) {
      const created = await this.#client.request<{ customField?: { id?: string } }>({
        method: "POST",
        path,
        body: { name, dataType: "LARGE_TEXT", model: "contact" },
        locationId,
        ctx,
      });
      id = created.data.customField?.id;
    }
    if (!id) throw new Error(`GHL custom field ${key} could not be found or created`);
    this.#fieldIds.set(key, id);
    return id;
  }

  async addTags(contactId: string, tags: string[], ctx: GhlContext): Promise<void> {
    await this.#client.request({
      method: "POST",
      path: `/contacts/${contactId}/tags`,
      body: { tags },
      ctx,
    });
  }

  async addSiteLead(locationId: string, lead: SiteLead, ctx: GhlContext): Promise<{ id: string; tagsBefore: string[]; addedAt?: string }> {
    const name = `${lead.firstName} ${lead.lastName}`.trim();
    const response = await this.#client.request<ContactResponse>({
      method: "POST",
      path: "/contacts/upsert",
      body: {
        locationId, email: lead.email, firstName: lead.firstName, lastName: lead.lastName, name, source: lead.source,
        ...(lead.phone ? { phone: lead.phone } : {}),
        ...(lead.customFields?.length ? { customFields: lead.customFields } : {}),
      },
      locationId,
      ctx,
    });
    const id = response.data.contact?.id;
    if (!id) throw new Error("GHL contact upsert returned no contact id");
    const rawTags = response.data.contact?.tags;
    const tagsBefore = Array.isArray(rawTags) ? rawTags.map((tag) => String(tag).toLowerCase()) : [];
    // Tags are added (never replaced), so a returning fan keeps the tags they already had.
    if (lead.tags.length) await this.#client.request({ method: "POST", path: `/contacts/${id}/tags`, body: { tags: lead.tags }, locationId, ctx });
    if (lead.note) await this.#client.request({ method: "POST", path: `/contacts/${id}/notes`, body: { body: lead.note }, locationId, ctx });
    const added = (response.data.contact as Record<string, unknown> | undefined)?.["dateAdded"];
    return { id, tagsBefore, ...(typeof added === "string" ? { addedAt: added } : {}) };
  }

  readonly #locationFieldIds = new Map<string, string>();
  async locationContactFields(locationId: string, defs: ContactFieldDef[], ctx: GhlContext): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const missing = defs.filter((def) => {
      const cached = this.#locationFieldIds.get(`${locationId}:${def.key}`);
      if (cached) out[def.key] = cached;
      return !cached;
    });
    if (missing.length === 0) return out;
    const path = `/locations/${locationId}/customFields`;
    const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");
    const list = await this.#client.request<{ customFields?: Array<{ id: string; name?: string; fieldKey?: string }> }>({ method: "GET", path, query: { model: "contact" }, locationId, ctx });
    if (!list.ok) throw new Error(`GHL custom field list failed (${list.status})`);
    for (const def of missing) {
      const found = (list.data.customFields ?? []).find(
        (field) => plain((field.fieldKey ?? "").replace(/^contact\./, "")) === plain(def.key) || plain(field.name ?? "") === plain(def.name),
      );
      let id = found?.id;
      if (!id) {
        const created = await this.#client.request<{ customField?: { id?: string } }>({ method: "POST", path, body: { name: def.name, dataType: def.dataType, model: "contact" }, locationId, ctx });
        id = created.data.customField?.id;
      }
      if (!id) throw new Error(`GHL custom field ${def.key} could not be found or created`);
      this.#locationFieldIds.set(`${locationId}:${def.key}`, id);
      out[def.key] = id;
    }
    return out;
  }

  async getLocationContact(locationId: string, contactId: string, ctx: GhlContext): Promise<{ email: string; firstName: string; tags: string[] } | undefined> {
    const response = await this.#client.request<{ contact?: Record<string, unknown> }>({ method: "GET", path: `/contacts/${contactId}`, locationId, allowError: true, ctx });
    const contact = response.data?.contact;
    if (!response.ok || !contact) return undefined;
    if (typeof contact["locationId"] === "string" && contact["locationId"] !== locationId) return undefined;
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    const tags = Array.isArray(contact["tags"]) ? (contact["tags"] as unknown[]).map((tag) => String(tag).toLowerCase()) : [];
    return { email: text(contact["email"]).toLowerCase(), firstName: text(contact["firstName"]), tags };
  }

  async updateLocationContact(locationId: string, contactId: string, body: Record<string, unknown>, ctx: GhlContext): Promise<boolean> {
    const response = await this.#client.request({ method: "PUT", path: `/contacts/${contactId}`, body, locationId, allowError: true, ctx });
    return response.ok;
  }

  async addNote(contactId: string, body: string, ctx: GhlContext): Promise<void> {
    await this.#client.request({ method: "POST", path: `/contacts/${contactId}/notes`, body: { body }, ctx });
  }

  async getContact(
    contactId: string,
    ctx: GhlContext,
  ): Promise<{ email: string; website: string; companyName: string; tags: string[] } | undefined> {
    const response = await this.#client.request<{ contact?: Record<string, unknown> }>({
      method: "GET",
      path: `/contacts/${contactId}`,
      allowError: true,
      ctx,
    });
    const contact = response.data?.contact;
    if (!response.ok || !contact) return undefined;
    const text = (value: unknown): string => (typeof value === "string" ? value : "");
    const tags = Array.isArray(contact["tags"]) ? (contact["tags"] as unknown[]).map((tag) => String(tag).toLowerCase()) : [];
    return { email: text(contact["email"]), website: text(contact["website"]), companyName: text(contact["companyName"]), tags };
  }

  async contactFieldValues(email: string, ctx: GhlContext): Promise<string[]> {
    const response = await this.#client.request<{ contact?: { email?: string; customFields?: Array<{ value?: unknown }> } | null }>({
      method: "GET",
      path: "/contacts/search/duplicate",
      query: { locationId: this.#mainLocationId, email },
      ctx,
    });
    const contact = response.data.contact;
    if (contact?.email?.toLowerCase() !== email) return [];
    return (contact.customFields ?? []).map((field) => field.value).filter((value): value is string => typeof value === "string");
  }

  async updateContact(contactId: string, body: Record<string, unknown>, ctx: GhlContext): Promise<boolean> {
    const response = await this.#client.request({
      method: "PUT",
      path: `/contacts/${contactId}`,
      body,
      allowError: true,
      ctx,
    });
    return response.ok;
  }

  async listCustomValues(locationId: string, ctx: GhlContext): Promise<CustomValue[] | undefined> {
    const response = await this.#client.request<CustomValueList>({
      method: "GET",
      path: `/locations/${locationId}/customValues`,
      locationId,
      allowError: true,
      ctx,
    });
    if (!response.ok) return undefined;
    return (response.data.customValues ?? []).map((entry) => ({ id: entry.id, name: entry.name, value: entry.value }));
  }

  async listFans(
    locationId: string,
    options: { page: number; limit: number; query?: string | undefined },
    ctx: GhlContext,
  ): Promise<{ fans: Fan[]; total: number }> {
    const response = await this.#client.request<{ contacts?: Array<Record<string, unknown>>; total?: number }>({
      method: "POST",
      path: "/contacts/search",
      body: {
        locationId,
        page: options.page,
        pageLimit: options.limit,
        ...(options.query ? { query: options.query } : {}),
        sort: [{ field: "dateAdded", direction: "desc" }],
      },
      locationId,
      ctx,
    });
    const str = (value: unknown): string => (typeof value === "string" ? value : "");
    const all = (response.data.contacts ?? []).map((c) => ({
      id: str(c["id"]),
      name: [str(c["firstNameLowerCase"] ?? c["firstName"]), str(c["lastNameLowerCase"] ?? c["lastName"])].join(" ").trim()
        .replace(/\b\w/g, (m) => m.toUpperCase()) || str(c["contactName"]),
      email: str(c["email"]),
      source: str(c["source"]),
      dateAdded: str(c["dateAdded"]),
      tags: Array.isArray(c["tags"]) ? (c["tags"] as unknown[]).filter((t): t is string => typeof t === "string") : [],
    }));
    // The snapshot ships GHL's sample contacts ("(Example) Casey Morgan"): not real fans.
    const fans = all.filter((f) => !/^\(example\)/i.test(f.name));
    const total = typeof response.data.total === "number" ? response.data.total - (all.length - fans.length) : fans.length;
    return { fans, total: Math.max(total, fans.length) };
  }

  async listLocationIdsByEmail(email: string, ctx: GhlContext): Promise<string[]> {
    const response = await this.#client.request<LocationSearch>({
      method: "GET",
      path: "/locations/search",
      query: { companyId: this.#companyId, email, limit: 10 },
      allowError: true,
      ctx,
    });
    return response.ok ? (response.data.locations ?? []).map((l) => l.id).filter((id): id is string => typeof id === "string") : [];
  }

  async listConversations(locationId: string, options: { limit: number; query?: string | undefined }, ctx: GhlContext): Promise<Conversation[]> {
    const response = await this.#client.request<{ conversations?: Array<Record<string, unknown>> }>({
      method: "GET",
      path: "/conversations/search",
      query: { locationId, limit: options.limit, sort: "desc", sortBy: "last_message_date", ...(options.query ? { query: options.query } : {}) },
      locationId,
      version: CONVERSATIONS_VERSION,
      ctx,
    });
    return (response.data.conversations ?? []).map((c) => ({
      id: str(c["id"]),
      contactId: str(c["contactId"]),
      name: str(c["fullName"]) || str(c["contactName"]) || str(c["email"]) || str(c["phone"]) || "Reader",
      email: str(c["email"]),
      phone: str(c["phone"]),
      lastMessage: str(c["lastMessageBody"]).slice(0, 200),
      lastMessageType: str(c["lastMessageType"]),
      lastMessageAt: typeof c["lastMessageDate"] === "number" ? new Date(c["lastMessageDate"]).toISOString() : str(c["lastMessageDate"]),
      unread: typeof c["unreadCount"] === "number" ? c["unreadCount"] : 0,
    }));
  }

  async getConversation(locationId: string, conversationId: string, ctx: GhlContext): Promise<{ id: string; locationId: string; contactId: string } | undefined> {
    const response = await this.#client.request<Record<string, unknown>>({
      method: "GET",
      path: `/conversations/${conversationId}`,
      locationId,
      version: CONVERSATIONS_VERSION,
      allowError: true,
      ctx,
    });
    if (!response.ok) return undefined;
    const data = (response.data["conversation"] as Record<string, unknown> | undefined) ?? response.data;
    return { id: str(data["id"]), locationId: str(data["locationId"]), contactId: str(data["contactId"]) };
  }

  async listMessages(locationId: string, conversationId: string, ctx: GhlContext): Promise<ConversationMessage[]> {
    const response = await this.#client.request<{ messages?: { messages?: Array<Record<string, unknown>> } }>({
      method: "GET",
      path: `/conversations/${conversationId}/messages`,
      query: { limit: 50 },
      locationId,
      version: CONVERSATIONS_VERSION,
      ctx,
    });
    return (response.data.messages?.messages ?? [])
      .map((m) => ({
        id: str(m["id"]),
        direction: str(m["direction"]) === "outbound" ? ("outbound" as const) : ("inbound" as const),
        body: str(m["body"]),
        type: str(m["messageType"]),
        at: str(m["dateAdded"]),
      }))
      .reverse();
  }

  async markConversationRead(locationId: string, conversationId: string, ctx: GhlContext): Promise<void> {
    await this.#client.request({
      method: "PUT",
      path: `/conversations/${conversationId}`,
      body: { locationId, unreadCount: 0 },
      locationId,
      version: CONVERSATIONS_VERSION,
      ctx,
    });
  }

  async sendMessage(locationId: string, message: { contactId: string; type: "Email" | "SMS"; text: string; subject: string; html?: string }, ctx: GhlContext): Promise<void> {
    const html = message.html ?? message.text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] ?? ch).replace(/\n/g, "<br>");
    await this.#client.request({
      method: "POST",
      path: "/conversations/messages",
      body: message.type === "Email"
        ? { type: "Email", contactId: message.contactId, subject: message.subject, html, message: message.text }
        : { type: "SMS", contactId: message.contactId, message: message.text },
      locationId,
      version: CONVERSATIONS_VERSION,
      ctx,
    });
  }

  async updateCustomValue(locationId: string, id: string, name: string, value: string, ctx: GhlContext): Promise<void> {
    await this.#client.request({
      method: "PUT",
      path: `/locations/${locationId}/customValues/${id}`,
      body: { name, value },
      locationId,
      ctx,
    });
  }

  async createCustomValue(locationId: string, name: string, value: string, ctx: GhlContext): Promise<void> {
    await this.#client.request({
      method: "POST",
      path: `/locations/${locationId}/customValues`,
      body: { name, value },
      locationId,
      ctx,
    });
  }

  /** Sets "Site Active" to 1 or 0, creating the custom value if the sub-account doesn't have it yet. */
  async setSiteActive(locationId: string, active: boolean, ctx: GhlContext): Promise<"updated" | "created" | "no-access"> {
    const values = await this.listCustomValues(locationId, ctx);
    if (values === undefined) return "no-access";
    const value = active ? "1" : "0";
    const existing = values.find((entry) => entry.name === "Site Active");
    if (existing) {
      await this.updateCustomValue(locationId, existing.id, "Site Active", value, ctx);
      return "updated";
    }
    await this.createCustomValue(locationId, "Site Active", value, ctx);
    return "created";
  }

  /**
 * Page ids of the author's first funnel, with the HOME page first (it is used for the site preview link).
 * GHL lists pages by name, so "About The Author" can come before the home page. The home page is the one named like
 * the funnel ("AuthorsARC Classic Template"), otherwise the first that is not About / Contact / Privacy / Terms.
 */
  async listFunnelPageIds(locationId: string, ctx: GhlContext): Promise<string[]> {
    return (await this.listFunnelPages(locationId, ctx)).map((page) => page.id);
  }

  async listFunnelPages(locationId: string, ctx: GhlContext): Promise<Array<{ id: string; name: string }>> {
    const funnels = await this.#client.request<FunnelList>({
      method: "GET",
      path: "/funnels/funnel/list",
      query: { locationId, limit: 10, offset: 0 },
      locationId,
      allowError: true,
      ctx,
    });
    const firstFunnel = funnels.data?.funnels?.[0];
    const funnelId = firstFunnel?._id ?? firstFunnel?.id;
    if (!funnels.ok || !funnelId) return [];

    const pages = await this.#client.request<unknown>({
      method: "GET",
      path: "/funnels/page",
      query: { locationId, funnelId, limit: 10, offset: 0 },
      locationId,
      allowError: true,
      ctx,
    });
    if (!pages.ok) return [];
    const list = Array.isArray(pages.data) ? pages.data : ((pages.data as { pages?: unknown[] } | null)?.pages ?? []);
    const pagesOf = (list as Array<{ _id?: string; id?: string; name?: string }>)
      .map((page) => ({ id: page._id ?? page.id, name: (page.name ?? "").trim() }))
      .filter((page): page is { id: string; name: string } => typeof page.id === "string" && page.id !== "");
    const funnelName = (firstFunnel?.name ?? "").trim().toLowerCase();
    const home =
      pagesOf.find((page) => funnelName !== "" && page.name.toLowerCase() === funnelName) ??
      pagesOf.find((page) => !/about|contact|privacy|terms/i.test(page.name));
    return [...(home ? [home] : []), ...pagesOf.filter((page) => page !== home)];
  }

  /** Creates the author's login for their own sub-account. Returns the HTTP status (non-2xx is tolerated). */
  async createLocationAdminUser(
    user: { firstName: string; lastName: string; email: string; password: string; locationId: string },
    ctx: GhlContext,
  ): Promise<number> {
    const response = await this.#client.request({
      method: "POST",
      path: "/users/",
      body: {
        companyId: this.#companyId,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        password: user.password,
        type: "account",
        role: "admin",
        locationIds: [user.locationId],
      },
      allowError: true,
      ctx,
    });
    return response.status;
  }

  async uploadMedia(
    file: { data: Uint8Array | Blob; fileName: string; name: string; contentType: string },
    ctx: GhlContext,
  ): Promise<{ status: number; url: string | undefined; message: string | undefined }> {
    const form = new FormData();
    form.set("file", file.data instanceof Blob ? file.data : new Blob([file.data as BlobPart], { type: file.contentType }), file.fileName);
    form.set("name", file.name);
    form.set("hosted", "false");
    form.set("altId", this.#mainLocationId);
    form.set("altType", "location");
    const response = await this.#client.request<{ url?: string; message?: string }>({
      method: "POST",
      path: "/medias/upload-file",
      form,
      allowError: true,
      ctx,
    });
    const data = (response.data ?? {}) as { url?: string; message?: string };
    return { status: response.status, url: data.url, message: data.message };
  }
}
