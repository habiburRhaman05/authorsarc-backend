import type { Config } from "../../config.ts";
import { checkRequest, type GuardPolicy } from "./guard.ts";

export interface GhlContext {
  /** Which flow is calling, for the audit log. */
  flow: string;
  /** The author this call is for (drives test-mode write checks). */
  email?: string | undefined;
}

export interface GhlRequest {
  method: "GET" | "POST" | "PUT";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  form?: FormData;
  /** Sub-account the call is for (used to pick a per-location token in exchange/oauth mode). */
  locationId?: string;
  /** GHL API version header (conversations use 2021-04-15). */
  version?: string;
  /** form = application/x-www-form-urlencoded (GHL's OAuth endpoints). */
  encoding?: "json" | "form";
  /** Return non-2xx responses instead of throwing (Make's "don't stop on HTTP error"). */
  allowError?: boolean;
  ctx: GhlContext;
}

export interface GhlResponse<T = unknown> {
  status: number;
  ok: boolean;
  data: T;
}

export interface AuditEntry {
  flow: string;
  email: string | undefined;
  method: string;
  path: string;
  status: number | null;
  ok: boolean;
  ms: number;
  note?: string | undefined;
}

export class GhlHttpError extends Error {
  readonly status: number;
  readonly data: unknown;
  constructor(method: string, path: string, status: number, data: unknown) {
    super(`GHL ${method} ${path} failed with ${status}`);
    this.name = "GhlHttpError";
    this.status = status;
    this.data = data;
  }
}

export interface GhlClientOptions {
  config: Pick<
    Config,
        | "GHL_AGENCY_PIT"
    | "GHL_MAIN_LOCATION_PIT"
    | "GHL_MAIN_LOCATION_ID"
    | "GHL_BASE_URL"
    | "GHL_COMPANY_ID"
    | "GHL_WRITES"
    | "GHL_TEST_EMAILS"
    | "GHL_TOKEN_MODE"
  >;
  /** Agency token from our own GHL app (required for GHL_TOKEN_MODE=oauth). */
  oauth?: {
    accessToken(): Promise<string>;
    refreshNow(locationId?: string): Promise<string>;
    locationToken(locationId: string): Promise<string | undefined>;
  };
  audit: (entry: AuditEntry) => Promise<void>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type TokenScope = { kind: "pit" } | { kind: "main-pit" } | { kind: "agency-oauth" } | { kind: "location"; locationId: string };

const RETRY_DELAYS_MS = [1_000, 4_000, 10_000];
const TOKEN_TTL_MS = 20 * 60 * 1000;

export class GhlClient {
  readonly #config: GhlClientOptions["config"];
  readonly #audit: GhlClientOptions["audit"];
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #policy: GuardPolicy;
  readonly #tokens = new Map<string, { token: string; expires: number }>();
  readonly #oauth: GhlClientOptions["oauth"];

  constructor(options: GhlClientOptions) {
    this.#config = options.config;
    this.#audit = options.audit;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#oauth = options.oauth;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#policy = {
      writes: options.config.GHL_WRITES,
      testEmails: options.config.GHL_TEST_EMAILS,
      companyId: options.config.GHL_COMPANY_ID,
    };
  }

  async request<T = any>(request: GhlRequest): Promise<GhlResponse<T>> {
    checkRequest(
      { method: request.method, path: request.path, body: request.body, email: request.ctx.email },
      this.#policy,
    );

    const url = new URL(this.#config.GHL_BASE_URL + request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const scope = this.#scopeFor(request);
    let token = await this.#tokenFor(scope, request.ctx);
    let authRetried = false;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Version: request.version ?? "2021-07-28",
      Accept: "application/json",
    };
    let body: BodyInit | null = null;
    if (request.form) {
      body = request.form;
    } else if (request.encoding === "form") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(request.body as Record<string, string>);
    } else if (request.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(request.body);
    }

    let lastStatus: number | null = null;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let response: Response | undefined;
      let networkError: unknown;
      try {
        response = await this.#fetch(url, { method: request.method, headers, body });
      } catch (error) {
        networkError = error;
      }

      lastStatus = response?.status ?? null;
      const retryable = response === undefined || response.status === 429 || response.status >= 500;
      const delay = RETRY_DELAYS_MS[attempt];

      if (retryable && delay !== undefined) {
        await this.#record(request, lastStatus, false, Date.now() - started, `retry ${attempt + 1}`);
        await this.#sleep(delay);
        continue;
      }
      if (response === undefined) {
        await this.#record(request, null, false, Date.now() - started, "network error");
        throw networkError instanceof Error ? networkError : new Error("GHL network error");
      }

      // A cached/expired token was rejected: get a fresh one once and try again.
      if (response.status === 401 && !authRetried && scope.kind !== "pit") {
        authRetried = true;
        await this.#record(request, 401, false, Date.now() - started, "token refresh");
        await response.text().catch(() => "");
        token = await this.#tokenFor(scope, request.ctx, true);
        headers["Authorization"] = `Bearer ${token}`;
        attempt--;
        continue;
      }

      const text = await response.text();
      let data: unknown = text;
      try {
        data = text === "" ? null : JSON.parse(text);
      } catch {
        // keep the raw text
      }
      await this.#record(request, response.status, response.ok, Date.now() - started);
      if (!response.ok && request.allowError !== true) {
        throw new GhlHttpError(request.method, request.path, response.status, data);
      }
      return { status: response.status, ok: response.ok, data: data as T };
    }
  }

  /** Which credential a request needs. */
  #scopeFor(request: GhlRequest): TokenScope {
    const mode = this.#config.GHL_TOKEN_MODE;
    if (request.path === "/oauth/locationToken") return { kind: mode === "oauth" ? "agency-oauth" : "pit" };
    let locationId = request.locationId;
    if (locationId === undefined && /^\/(contacts|medias)\//.test(request.path)) {
      if (this.#config.GHL_MAIN_LOCATION_PIT) return { kind: "main-pit" };
      if (mode !== "pit") locationId = this.#config.GHL_MAIN_LOCATION_ID;
    }
    // Agency-level calls (sub-account search, user create) keep using the proven agency PIT.
    if (mode === "pit" || locationId === undefined) return { kind: "pit" };
    return { kind: "location", locationId };
  }

  async #tokenFor(scope: TokenScope, ctx: GhlContext, fresh = false): Promise<string> {
    switch (scope.kind) {
      case "pit":
        return this.#config.GHL_AGENCY_PIT;
      case "main-pit":
        return this.#config.GHL_MAIN_LOCATION_PIT as string;
      case "agency-oauth":
        if (!this.#oauth) throw new Error("GHL_TOKEN_MODE=oauth but the GHL app is not configured");
        return fresh ? this.#oauth.refreshNow() : this.#oauth.accessToken();
      case "location":
        break;
    }

    const { locationId } = scope;
    // App installed directly on this sub-account: its own token, no exchange needed.
    if (this.#oauth) {
      const direct = fresh ? await this.#oauth.refreshNow(locationId).catch(() => undefined) : await this.#oauth.locationToken(locationId).catch(() => undefined);
      if (direct) return direct;
    }
    const cached = this.#tokens.get(locationId);
    if (!fresh && cached && cached.expires > Date.now()) return cached.token;
    this.#tokens.delete(locationId);

    const response = await this.request<{ access_token?: string; expires_in?: number }>({
      method: "POST",
      path: "/oauth/locationToken",
      body: { companyId: this.#config.GHL_COMPANY_ID, locationId },
      encoding: "form",
      ctx,
    });
    const token = response.data.access_token;
    if (!token) throw new Error("GHL did not return a location token");
    const ttl = typeof response.data.expires_in === "number" ? Math.min(TOKEN_TTL_MS, (response.data.expires_in - 60) * 1000) : TOKEN_TTL_MS;
    this.#tokens.set(locationId, { token, expires: Date.now() + ttl });
    return token;
  }

  async #record(request: GhlRequest, status: number | null, ok: boolean, ms: number, note?: string): Promise<void> {
    try {
      await this.#audit({
        flow: request.ctx.flow,
        email: request.ctx.email,
        method: request.method,
        path: request.path,
        status,
        ok,
        ms,
        note,
      });
    } catch {
      // The audit log must never break a real request.
    }
  }
}
