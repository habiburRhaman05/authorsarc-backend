import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import type { Config } from "../../config.ts";

/**
 * OAuth for our own private GHL app.
 *  - Company token (app installed on the agency): used to mint per-sub-account tokens via /oauth/locationToken.
 *  - Location tokens (app installed on a sub-account): used directly for that sub-account.
 * Tokens are stored encrypted in Postgres, keys: "agency" or "loc:<locationId>".
 */

export interface StoredTokens {
  userType: "Company" | "Location";
  companyId: string;
  /** Set for Location tokens. */
  locationId?: string | undefined;
  accessToken: string;
  refreshToken: string;
  /** epoch ms */
  expiresAt: number;
  scopes: string;
}

export interface TokenStore {
  load(key: string): Promise<StoredTokens | undefined>;
  save(key: string, tokens: StoredTokens): Promise<void>;
  keys(): Promise<string[]>;
}

type OAuthConfig = Pick<
  Config,
  "GHL_CLIENT_ID" | "GHL_CLIENT_SECRET" | "GHL_APP_VERSION_ID" | "GHL_BASE_URL" | "GHL_COMPANY_ID" | "GHL_OAUTH_SCOPES" | "GHL_OAUTH_AUTHORIZE_URL" | "PUBLIC_BASE_URL" | "LINK_SECRET"
>;

export class GhlOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GhlOAuthError";
  }
}

const REFRESH_MARGIN_MS = 10 * 60 * 1000;
const STATE_TTL_MS = 30 * 60 * 1000;
const AGENCY = "agency";
const locKey = (locationId: string): string => `loc:${locationId}`;

export class GhlOAuth {
  readonly #config: OAuthConfig;
  readonly #store: TokenStore;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #pending = new Map<string, Promise<string>>();

  constructor(options: { config: OAuthConfig; store: TokenStore; fetchImpl?: typeof fetch; now?: () => number }) {
    this.#config = options.config;
    this.#store = options.store;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  get configured(): boolean {
    return Boolean(this.#config.GHL_CLIENT_ID && this.#config.GHL_CLIENT_SECRET);
  }

  get redirectUri(): string {
    return `${this.#config.PUBLIC_BASE_URL.replace(/\/$/, "")}/oauth/callback`;
  }

  /** Signed, time-limited state so a callback can be tied to a connect we started. */
  newState(): string {
    const stamp = String(this.#now());
    return `${stamp}.${this.#sign(stamp)}`;
  }

  verifyState(state: string): boolean {
    const [stamp, mac] = state.split(".");
    if (!stamp || !mac || !/^\d+$/.test(stamp)) return false;
    const expected = Buffer.from(this.#sign(stamp));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
    return this.#now() - Number(stamp) < STATE_TTL_MS;
  }

  authorizeUrl(state: string): string {
    this.#requireConfigured();
    const url = new URL(this.#config.GHL_OAUTH_AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("client_id", this.#config.GHL_CLIENT_ID as string);
    url.searchParams.set("scope", this.#config.GHL_OAUTH_SCOPES);
    url.searchParams.set("state", state);
    // GHL's own install links carry the app (version) id: the Client ID without its "-suffix".
    url.searchParams.set("version_id", this.#config.GHL_APP_VERSION_ID ?? ((this.#config.GHL_CLIENT_ID as string).split("-")[0] as string));
    return url.toString();
  }

  /** Callback: swap the one-time code for tokens (sub-account install first, then agency install). */
  async exchangeCode(code: string): Promise<StoredTokens> {
    const base = { grant_type: "authorization_code", code, redirect_uri: this.redirectUri };
    let tokens: StoredTokens;
    try {
      tokens = await this.#tokenRequest(base, "Location");
    } catch (first) {
      if (first instanceof GhlOAuthError && /different agency/.test(first.message)) throw first;
      try {
        tokens = await this.#tokenRequest(base, "Company");
      } catch {
        throw first;
      }
    }
    await this.#store.save(this.#keyOf(tokens), tokens);
    return tokens;
  }

  /** A valid agency access token (for /oauth/locationToken), refreshed when close to expiry. */
  accessToken(): Promise<string> {
    return this.#valid(AGENCY, "app not connected on the agency yet: open /oauth/connect and choose the agency", false);
  }

  /** A token for one sub-account where the app was installed directly, or undefined if it was not. */
  async locationToken(locationId: string): Promise<string | undefined> {
    if (!(await this.#store.load(locKey(locationId)))) return undefined;
    return this.#valid(locKey(locationId), "", false);
  }

  /** Force a refresh (e.g. after a 401). */
  refreshNow(locationId?: string): Promise<string> {
    return this.#valid(locationId ? locKey(locationId) : AGENCY, "app not connected yet: open /oauth/connect", true);
  }

  async status(): Promise<{ configured: boolean; connected: boolean; agency: boolean; locations: string[]; expiresAt?: string; scopes?: string }> {
    if (!this.configured) return { configured: false, connected: false, agency: false, locations: [] };
    const keys = await this.#store.keys();
    const locations = keys.filter((key) => key.startsWith("loc:")).map((key) => key.slice(4));
    const agency = keys.includes(AGENCY);
    const first = await this.#store.load(agency ? AGENCY : keys[0] ?? AGENCY);
    return {
      configured: true,
      connected: keys.length > 0,
      agency,
      locations,
      ...(first ? { expiresAt: new Date(first.expiresAt).toISOString(), scopes: first.scopes } : {}),
    };
  }

  #keyOf(tokens: StoredTokens): string {
    if (tokens.userType === "Location") {
      if (!tokens.locationId) throw new GhlOAuthError("GHL did not say which sub-account the app was installed on");
      return locKey(tokens.locationId);
    }
    return AGENCY;
  }

  async #valid(key: string, missing: string, force: boolean): Promise<string> {
    this.#requireConfigured();
    const current = await this.#store.load(key);
    if (!current) throw new GhlOAuthError(missing || "no token stored for this sub-account");
    if (!force && current.expiresAt - REFRESH_MARGIN_MS > this.#now()) return current.accessToken;

    // Refresh tokens are one-time use: never refresh the same key twice at once.
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = this.#refresh(key, current).finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    return pending;
  }

  async #refresh(key: string, current: StoredTokens): Promise<string> {
    const tokens = await this.#tokenRequest({ grant_type: "refresh_token", refresh_token: current.refreshToken }, current.userType);
    await this.#store.save(key, { ...tokens, locationId: tokens.locationId ?? current.locationId });
    return tokens.accessToken;
  }

  async #tokenRequest(grant: Record<string, string>, userType: "Company" | "Location"): Promise<StoredTokens> {
    this.#requireConfigured();
    const form = new URLSearchParams({
      client_id: this.#config.GHL_CLIENT_ID as string,
      client_secret: this.#config.GHL_CLIENT_SECRET as string,
      user_type: userType,
      ...grant,
    });
    const response = await this.#fetch(`${this.#config.GHL_BASE_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form,
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const reason = typeof data["error_description"] === "string" ? data["error_description"] : typeof data["message"] === "string" ? data["message"] : "";
      throw new GhlOAuthError(`GHL token request failed with ${response.status}${reason ? `: ${reason}` : ""}`);
    }
    const accessToken = data["access_token"];
    const refreshToken = data["refresh_token"];
    if (typeof accessToken !== "string" || typeof refreshToken !== "string") throw new GhlOAuthError("GHL token response is missing tokens");
    const companyId = typeof data["companyId"] === "string" ? data["companyId"] : "";
    if (companyId !== this.#config.GHL_COMPANY_ID) throw new GhlOAuthError("app was installed on a different agency");
    const type = data["userType"] === "Company" || data["userType"] === "Location" ? data["userType"] : userType;
    const expiresIn = typeof data["expires_in"] === "number" ? data["expires_in"] : 86_399;
    return {
      userType: type,
      companyId,
      locationId: typeof data["locationId"] === "string" ? data["locationId"] : undefined,
      accessToken,
      refreshToken,
      expiresAt: this.#now() + expiresIn * 1000,
      scopes: typeof data["scope"] === "string" ? data["scope"] : "",
    };
  }

  #sign(value: string): string {
    return createHmac("sha256", `oauth-state:${this.#config.LINK_SECRET}`).update(value).digest("hex").slice(0, 32);
  }

  #requireConfigured(): void {
    if (!this.configured) throw new GhlOAuthError("GHL_CLIENT_ID / GHL_CLIENT_SECRET are not set");
  }
}

/** Tokens at rest are AES-256-GCM encrypted with a key derived from LINK_SECRET. */
export function pgTokenStore(pool: Pick<Pool, "query">, secret: string): TokenStore {
  const key = createHash("sha256").update(`ghl-oauth:${secret}`).digest();
  const seal = (plain: string): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64")).join(".");
  };
  const open = (sealed: string): string => {
    const [iv, tag, body] = sealed.split(".").map((part) => Buffer.from(part, "base64"));
    if (!iv || !tag || !body) throw new GhlOAuthError("stored GHL token is corrupt");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  };

  return {
    async load(id) {
      const result = await pool.query(
        `select company_id, access_token, refresh_token, expires_at, scopes from ghl_oauth where id = $1`,
        [id],
      );
      const row = result.rows[0] as Record<string, unknown> | undefined;
      if (!row) return undefined;
      return {
        userType: id === "agency" ? "Company" : "Location",
        companyId: String(row["company_id"]),
        locationId: id.startsWith("loc:") ? id.slice(4) : undefined,
        accessToken: open(String(row["access_token"])),
        refreshToken: open(String(row["refresh_token"])),
        expiresAt: new Date(row["expires_at"] as string | Date).getTime(),
        scopes: String(row["scopes"] ?? ""),
      };
    },
    async save(id, tokens) {
      await pool.query(
        `insert into ghl_oauth (id, company_id, access_token, refresh_token, expires_at, scopes, updated_at)
         values ($1, $2, $3, $4, $5, $6, now())
         on conflict (id) do update set company_id = excluded.company_id, access_token = excluded.access_token,
           refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, scopes = excluded.scopes, updated_at = now()`,
        [id, tokens.companyId, seal(tokens.accessToken), seal(tokens.refreshToken), new Date(tokens.expiresAt), tokens.scopes],
      );
    },
    async keys() {
      const result = await pool.query(`select id from ghl_oauth order by id`);
      return result.rows.map((row: { id: string }) => row.id);
    },
  };
}

export function memoryTokenStore(initial?: StoredTokens): TokenStore & { map: Map<string, StoredTokens> } {
  const map = new Map<string, StoredTokens>();
  if (initial) map.set(initial.userType === "Location" && initial.locationId ? locKey(initial.locationId) : AGENCY, initial);
  return {
    map,
    async load(id) {
      return map.get(id);
    },
    async save(id, tokens) {
      map.set(id, tokens);
    },
    async keys() {
      return [...map.keys()];
    },
  };
}
