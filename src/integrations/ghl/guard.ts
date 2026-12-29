/**
 * Safety guard for every GoHighLevel request.
 *
 * The agency PIT can do almost anything, so this module decides what the backend is *allowed* to do:
 *  - only an exact allowlist of method + path combinations, nothing else
 *  - DELETE is never allowed, on anything
 *  - no creating, editing or deleting locations (sub-accounts)
 *  - users can only be created as a location-level admin for exactly one location
 *  - writes depend on GHL_WRITES: off (reads only) / test (only GHL_TEST_EMAILS) / live
 */

export type WriteMode = "off" | "test" | "live";

export interface GuardPolicy {
  writes: WriteMode;
  testEmails: readonly string[];
  companyId: string;
}

export interface GuardRequest {
  method: string;
  path: string;
  body?: unknown;
  /** The author this request is on behalf of (used for test mode). */
  email?: string | undefined;
}

export class GhlBlockedError extends Error {
  constructor(message: string) {
    super(`GHL request blocked: ${message}`);
    this.name = "GhlBlockedError";
  }
}

interface Rule {
  method: "GET" | "POST" | "PUT";
  pattern: RegExp;
  /** false = only reads or issues a token, never changes author data. */
  write: boolean;
  check?: (body: unknown, policy: GuardPolicy) => string | null;
}

const ID = "[A-Za-z0-9_-]+";

const asRecord = (body: unknown): Record<string, unknown> =>
  body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};

function checkUserCreate(body: unknown, policy: GuardPolicy): string | null {
  const data = asRecord(body);
  if (data["companyId"] !== policy.companyId) return "user must belong to the configured company";
  if (data["type"] !== "account") return "only type=account users may be created";
  if (data["role"] !== "admin") return "only role=admin users may be created";
  const locations = data["locationIds"];
  if (!Array.isArray(locations) || locations.length !== 1 || typeof locations[0] !== "string" || locations[0] === "") {
    return "a user must be tied to exactly one location";
  }
  return null;
}

/** Marking a conversation read may change nothing else on it. */
function checkMarkRead(body: unknown): string | null {
  const data = asRecord(body);
  const keys = Object.keys(data).filter((key) => key !== "locationId");
  return keys.length === 1 && keys[0] === "unreadCount" && data["unreadCount"] === 0 ? null : "only unreadCount=0 may be set on a conversation";
}

function checkTokenExchange(body: unknown, policy: GuardPolicy): string | null {
  return asRecord(body)["companyId"] === policy.companyId ? null : "token exchange must use the configured company";
}

const RULES: readonly Rule[] = [
  { method: "GET", pattern: /^\/locations\/search$/, write: false },
  { method: "GET", pattern: new RegExp(`^/locations/${ID}$`), write: false },
  { method: "GET", pattern: new RegExp(`^/contacts/${ID}$`), write: false },
  { method: "POST", pattern: /^\/contacts\/search$/, write: false },
  { method: "GET", pattern: /^\/contacts\/search\/duplicate$/, write: false },
  { method: "POST", pattern: /^\/contacts\/upsert$/, write: true },
  { method: "POST", pattern: new RegExp(`^/contacts/${ID}/tags$`), write: true },
  { method: "POST", pattern: new RegExp(`^/contacts/${ID}/notes$`), write: true },
  { method: "PUT", pattern: new RegExp(`^/contacts/${ID}$`), write: true },
  { method: "GET", pattern: new RegExp(`^/locations/${ID}/customValues$`), write: false },
  { method: "PUT", pattern: new RegExp(`^/locations/${ID}/customValues/${ID}$`), write: true },
  { method: "POST", pattern: new RegExp(`^/locations/${ID}/customValues$`), write: true },
  { method: "GET", pattern: new RegExp(`^/locations/${ID}/customFields$`), write: false },
  { method: "POST", pattern: new RegExp(`^/locations/${ID}/customFields$`), write: true },
  { method: "GET", pattern: new RegExp(`^/saas-api/public-api/agency-plans/${ID}$`), write: false },
  { method: "GET", pattern: new RegExp(`^/saas-api/public-api/get-saas-subscription/${ID}$`), write: false },
  { method: "GET", pattern: /^\/funnels\/funnel\/list$/, write: false },
  { method: "GET", pattern: /^\/funnels\/page$/, write: false },
  { method: "POST", pattern: /^\/users\/$/, write: true, check: checkUserCreate },
  { method: "POST", pattern: /^\/medias\/upload-file$/, write: true },
  // Author dashboard inbox: read their own sub-account's conversations, reply to a fan.
  { method: "GET", pattern: /^\/conversations\/search$/, write: false },
  { method: "GET", pattern: new RegExp(`^/conversations/${ID}$`), write: false },
  { method: "GET", pattern: new RegExp(`^/conversations/${ID}/messages$`), write: false },
  { method: "POST", pattern: /^\/conversations\/messages$/, write: true },
  { method: "PUT", pattern: new RegExp(`^/conversations/${ID}$`), write: true, check: checkMarkRead },
  { method: "POST", pattern: /^\/oauth\/locationToken$/, write: false, check: checkTokenExchange },
];

export function checkRequest(request: GuardRequest, policy: GuardPolicy): void {
  const method = request.method.toUpperCase();
  const path = request.path.split("?")[0] ?? "";

  if (method === "DELETE") throw new GhlBlockedError("DELETE is never allowed");
  if (!path.startsWith("/") || path.includes("..") || path.includes("//")) {
    throw new GhlBlockedError(`unsafe path ${path}`);
  }

  const rule = RULES.find((candidate) => candidate.method === method && candidate.pattern.test(path));
  if (!rule) throw new GhlBlockedError(`${method} ${path} is not on the allowlist`);

  if (rule.check) {
    const problem = rule.check(request.body, policy);
    if (problem) throw new GhlBlockedError(problem);
  }

  if (!rule.write) return;

  if (policy.writes === "off") throw new GhlBlockedError(`writes are off (GHL_WRITES=off): ${method} ${path}`);
  if (policy.writes === "test") {
    const subject = (request.email ?? "").trim().toLowerCase();
    if (subject === "" || !policy.testEmails.includes(subject)) {
      throw new GhlBlockedError(`test mode: ${subject || "(no author)"} is not in GHL_TEST_EMAILS`);
    }
    const bodyEmail = asRecord(request.body)["email"];
    if (typeof bodyEmail === "string" && bodyEmail.trim().toLowerCase() !== subject) {
      throw new GhlBlockedError("test mode: request body email differs from the test author");
    }
  }
}
