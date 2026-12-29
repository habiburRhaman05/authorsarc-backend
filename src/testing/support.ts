import { randomBytes } from "node:crypto";
import pg from "pg";
import { directDatabaseUrl, loadConfig, type Config } from "../config.ts";
import type { AppContext, JobName, Timing } from "../context.ts";
import { createDb } from "../db/client.ts";
import { initDatabase } from "../db/init.ts";
import type { AiService } from "../integrations/ai.ts";
import type { BookFacts, BookService } from "../integrations/book-lookup.ts";
import type { FeedService } from "../integrations/feed.ts";
import type { Conversation, ConversationMessage, CustomValue, Fan, GhlPort, RawPlan } from "../integrations/ghl/api.ts";
import { customValueLabels } from "./labels.ts";

export interface Call {
  op: string;
  args: unknown[];
}

export interface FakeGhl extends GhlPort {
  calls: Call[];
  /** Number of "find sub-account" polls that return nothing before it appears. */
  locationAfterPolls: number;
  locationPolls: number;
  /** Custom values the author's sub-account has (names). Default: the full template set. */
  customValueNames: string[];
  /** What each custom value holds (written by update/create). */
  customValueData: Record<string, string>;
  /** Tags a contact already has (by email) before an upsert: a returning fan. */
  contactTags: Record<string, string[]>;
  locationContacts: Record<string, { email: string; firstName: string; tags: string[] }>;
  /** Custom field texts of a main sub-account contact, by email. */
  contactFields: Record<string, string[]>;
  fans: Fan[];
  locationsByEmail: Record<string, string[]>;
  conversations: Conversation[];
  /** Which sub-account a conversation belongs to (default: the one asked about). */
  conversationLocation: Record<string, string>;
  messages: Record<string, ConversationMessage[]>;
  pagesAfterPolls: number;
  pagePolls: number;
  pages: Array<{ id: string; name: string }>;
  failOn: Set<string>;
  plans: RawPlan[];
  subscription: { priceId: string; status: string } | undefined;
  tags(): string[];
}

export function fakeGhl(): FakeGhl {
  const calls: Call[] = [];
  const record = (op: string, ...args: unknown[]): void => void calls.push({ op, args });
  const maybeFail = (op: string): void => {
    if (fake.failOn.has(op)) throw new Error(`fake GHL failure in ${op}`);
  };

  const fake: FakeGhl = {
    calls,
    locationAfterPolls: 0,
    locationPolls: 0,
    customValueNames: [...customValueLabels],
    customValueData: {},
    contactTags: {},
    locationContacts: {},
    contactFields: {},
    fans: [],
    locationsByEmail: {},
    conversations: [],
    conversationLocation: {},
    messages: {},
    pagesAfterPolls: 0,
    pagePolls: 0,
    pages: [
      { id: "page-1", name: "AuthorsARC-Creative-Home" },
      { id: "page-2", name: "AuthorsARC-Creative-About-The-Book" },
      { id: "page-3", name: "AuthorsARC-Creative-About-The-Author" },
      { id: "page-4", name: "books" },
      { id: "page-5", name: "AuthorsARC-Creative-Contact" },
      { id: "page-6", name: "AuthorsARC-Creative-Privacy-Policy" },
      { id: "page-7", name: "AuthorsARC-Creative-Terms" },
    ],
    failOn: new Set(),
    plans: [],
    subscription: undefined,
    async getSaasSubscription(locationId) {
      record("getSaasSubscription", locationId);
      return fake.subscription;
    },
    async listPlans() {
      record("listPlans");
      maybeFail("listPlans");
      return fake.plans;
    },
    mainLocationId: "main-location",
    tags: () =>
      calls.filter((call) => call.op === "addTags").flatMap((call) => call.args[1] as string[]),

    async findLocationByEmail(email) {
      record("findLocationByEmail", email);
      maybeFail("findLocationByEmail");
      fake.locationPolls++;
      return fake.locationPolls > fake.locationAfterPolls ? `loc-${email.split("@")[0]}` : undefined;
    },
    async contactFieldId(key) {
      record("contactFieldId", key);
      maybeFail("contactFieldId");
      return `field-${key}`;
    },
    async upsertContact(contact, _ctx, customFields) {
      record("upsertContact", contact, customFields);
      maybeFail("upsertContact");
      return `contact-${contact.email.split("@")[0]}`;
    },
    async addNote(contactId, body) {
      record("addNote", contactId, body);
      maybeFail("addNote");
    },
    async addSiteLead(locationId, lead) {
      record("addSiteLead", locationId, lead);
      maybeFail("addSiteLead");
      return { id: `lead-${lead.email.split("@")[0]}`, tagsBefore: fake.contactTags[lead.email] ?? [] };
    },
    async locationContactFields(locationId, defs) {
      record("locationContactFields", locationId, defs.map((d) => d.key));
      maybeFail("locationContactFields");
      return Object.fromEntries(defs.map((d) => [d.key, `cf-${d.key}`]));
    },
    async getLocationContact(locationId, contactId) {
      record("getLocationContact", locationId, contactId);
      return fake.locationContacts[contactId];
    },
    async updateLocationContact(locationId, contactId, body) {
      record("updateLocationContact", locationId, contactId, body);
      maybeFail("updateLocationContact");
      return true;
    },
    async addTags(contactId, tags) {
      record("addTags", contactId, tags);
      maybeFail("addTags");
    },
    async contactFieldValues(email) {
      record("contactFieldValues", email);
      maybeFail("contactFieldValues");
      return fake.contactFields[email] ?? [];
    },
    async getContact() {
      return undefined;
    },
    async updateContact(contactId, body) {
      record("updateContact", contactId, body);
      maybeFail("updateContact");
      return true;
    },
    async listCustomValues(locationId) {
      record("listCustomValues", locationId);
      maybeFail("listCustomValues");
      return fake.customValueNames.map((name, index): CustomValue => ({ id: `cv${index}`, name, value: fake.customValueData[name] ?? "" }));
    },
    async listFans(locationId, options) {
      record("listFans", locationId, options);
      maybeFail("listFans");
      return { fans: fake.fans, total: fake.fans.length };
    },
    async listLocationIdsByEmail(email) {
      record("listLocationIdsByEmail", email);
      return fake.locationsByEmail[email] ?? [];
    },
    async listConversations(locationId) {
      record("listConversations", locationId);
      maybeFail("listConversations");
      return fake.conversations.filter((c) => (fake.conversationLocation[c.id] ?? locationId) === locationId);
    },
    async getConversation(locationId, conversationId) {
      record("getConversation", locationId, conversationId);
      const c = fake.conversations.find((x) => x.id === conversationId);
      return c ? { id: c.id, locationId: fake.conversationLocation[c.id] ?? locationId, contactId: c.contactId } : undefined;
    },
    async listMessages(locationId, conversationId) {
      record("listMessages", locationId, conversationId);
      return fake.messages[conversationId] ?? [];
    },
    async markConversationRead(locationId, conversationId) {
      record("markConversationRead", locationId, conversationId);
      maybeFail("markConversationRead");
    },
    async sendMessage(locationId, message) {
      record("sendMessage", locationId, message);
      maybeFail("sendMessage");
    },
    async updateCustomValue(locationId, id, name, value) {
      record("updateCustomValue", locationId, id, name, value);
      maybeFail("updateCustomValue");
      fake.customValueData[name] = value;
    },
    async createCustomValue(locationId, name, value) {
      record("createCustomValue", locationId, name, value);
      maybeFail("createCustomValue");
      fake.customValueNames.push(name);
      fake.customValueData[name] = value;
    },
    async setSiteActive(locationId, active) {
      record("setSiteActive", locationId, active);
      maybeFail("setSiteActive");
      return "updated";
    },
    async listFunnelPageIds() {
      record("listFunnelPageIds");
      fake.pagePolls++;
      return fake.pagePolls > fake.pagesAfterPolls ? ["page-1", "page-2"] : [];
    },
    async listFunnelPages() {
      record("listFunnelPages");
      fake.pagePolls++;
      return fake.pagePolls > fake.pagesAfterPolls ? fake.pages : [];
    },
    async createLocationAdminUser(user) {
      record("createLocationAdminUser", { ...user, password: "<hidden>" });
      maybeFail("createLocationAdminUser");
      return 201;
    },
    async uploadMedia(file) {
      record("uploadMedia", file.name);
      maybeFail("uploadMedia");
      return { status: 200, url: "https://media.example.com/cover3d.png", message: undefined };
    },
  };
  return fake;
}

export const SEVEN_PARTS = [
  "A tagline",
  "Short bio. Two sentences.",
  "Long bio paragraph one.<br><br>Paragraph two.",
  "One sentence blurb.",
  "One|Two|Three|Four",
  "Meta description",
  "Rewritten description.<br><br>Second paragraph.",
].join(" ||| ");

export interface FakeAi extends AiService {
  prompts: string[];
  covers: number;
  copy: string | null;
  failCover: boolean;
}

export function fakeAi(): FakeAi {
  const fake: FakeAi = {
    prompts: [],
    covers: 0,
    copy: SEVEN_PARTS,
    failCover: false,
    async writeCopy(prompt) {
      fake.prompts.push(prompt);
      return fake.copy;
    },
    async makeCover3d() {
      fake.covers++;
      if (fake.failCover) throw new Error("fake image failure");
      return new Uint8Array([1, 2, 3]);
    },
  };
  return fake;
}

export const EMPTY_FACTS: BookFacts = {
  google: { categories: "", publisher: "", publishedDate: "", pageCount: "", description: "", thumbnail: "" },
  openLibrary: { publisher: "", publishDate: "", pages: "", subjects: "", description: "" },
  openLibraryCover: false,
};

export function fakeBooks(facts: BookFacts = EMPTY_FACTS): BookService {
  return {
    lookup: async () => facts,
    details: async () => ({ found: false, title: "", subtitle: "", authors: "", publisher: "", publishedDate: "", description: "", genre: "", coverUrl: "", pages: "" }),
  };
}

export function fakeFeed(): FeedService & { sent: Array<Record<string, string>> } {
  const sent: Array<Record<string, string>> = [];
  return {
    sent,
    async send(fields) {
      sent.push(fields);
      return true;
    },
  };
}

export const FAST_TIMING: Timing = {
  pollMs: 1,
  locationTimeoutMs: 100,
  customValuesTimeoutMs: 100,
  funnelTimeoutMs: 100,
};

export const hasDatabase = Boolean(process.env["DATABASE_URL"]);

export function testConfig(over: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_URL: "postgres://unused",
    GHL_AGENCY_PIT: "pit-test",
    GHL_COMPANY_ID: "company-1",
    GHL_MAIN_LOCATION_ID: "main-location",
    LINK_SECRET: "unit-test-secret-key-123456",
    PUBLIC_BASE_URL: "https://api.test.example",
    EXPIRE_EMAIL_PREFIX: "tester.",
    ...over,
  });
}

export interface TestApp {
  app: AppContext;
  ghl: FakeGhl;
  ai: FakeAi;
  feed: ReturnType<typeof fakeFeed>;
  queued: Array<{ name: JobName; data: Record<string, unknown> }>;
  fetchCalls: string[];
  setNow(date: Date): void;
  cleanup(): Promise<void>;
}

/** An app wired to fakes and an isolated temporary schema in the real database (dropped afterwards). */
export async function createTestApp(over: { config?: Record<string, string>; fetchImpl?: typeof fetch } = {}): Promise<TestApp> {
  const url = directDatabaseUrl(process.env["DATABASE_URL"] ?? "").replace(/^(["'])(.*)\1$/, "$2");
  const schemaName = `t_${randomBytes(6).toString("hex")}`;

  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`create schema "${schemaName}"`);

  const { pool, db } = createDb(url);
  pool.on("connect", (client) => {
    void client.query(`set search_path to "${schemaName}"`);
  });
  await initDatabase(pool);

  const ghl = fakeGhl();
  const ai = fakeAi();
  const feed = fakeFeed();
  const queued: TestApp["queued"] = [];
  const fetchCalls: string[] = [];
  let now = new Date("2026-12-02T15:00:00Z");

  const defaultFetch: typeof fetch = async (input) => {
    fetchCalls.push(String(input));
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
  };

  const app: AppContext = {
    config: testConfig(over.config),
    db,
    ghl,
    ai,
    books: fakeBooks(),
    feed,
    queue: {
      async enqueue(name, data) {
        queued.push({ name, data });
      },
    },
    log: { info() {}, warn() {}, error() {} },
    timing: FAST_TIMING,
    now: () => now,
    fetch: over.fetchImpl ?? defaultFetch,
  };

  return {
    app,
    ghl,
    ai,
    feed,
    queued,
    fetchCalls,
    setNow(date) {
      now = date;
    },
    async cleanup() {
      await pool.end();
      await admin.query(`drop schema "${schemaName}" cascade`);
      await admin.end();
    },
  };
}
