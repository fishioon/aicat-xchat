import { loadOAuthState, oauthFingerprint, savePrivateJSON, type OAuthState } from "./state";

export type XConfig = {
  appBearerToken: string;
  accessToken: string;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  privateKeyB64: string;
  signingKeyVersion: string;
  apiUrl?: string;
  accountId?: string;
};

export type PublicKeyItem = {
  public_key_version: string;
  public_key: string;
  signing_public_key: string;
  identity_public_key_signature: string;
};

export type UserProfile = {
  id: string;
  name?: string;
  username?: string;
  profile_image_url?: string;
};

export class XApiError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryAt?: number;

  constructor(code: string, message?: string, status?: number, retryAt?: number) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
  }
}

export function normalizeApiUrl(raw?: string): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  return trimmed || "https://api.x.com";
}

export function rateBucket(method: string, route: string): string {
  const pathOnly = route.split("?")[0] ?? route;
  const parts = pathOnly.split("/").map((part, index) =>
    index > 1 && part.length > 0 && part[0] >= "0" && part[0] <= "9" ? ":id" : part,
  );
  return `${method} ${parts.join("/")}`;
}

export function rateReset(headers: Headers): number {
  const now = Date.now();
  let next = now + 60_000;
  let known = false;
  const resetHeader = headers.get("x-rate-limit-reset");
  if (resetHeader) {
    const unixSec = Number.parseInt(resetHeader, 10);
    if (Number.isFinite(unixSec) && unixSec * 1000 > now) {
      next = unixSec * 1000;
      known = true;
    }
  }
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number.parseInt(retryAfter, 10);
    if (Number.isFinite(seconds) && seconds > 0 && String(seconds) === retryAfter.trim()) {
      const candidate = now + seconds * 1000;
      if (!known || candidate > next) next = candidate;
      known = true;
    } else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed) && parsed > now) {
        if (!known || parsed > next) next = parsed;
        known = true;
      }
    }
  }
  return next + 1000;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class XApiClient {
  readonly apiUrl: string;
  private readonly appBearerToken: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly stateDirectory?: string;
  private readonly accountId?: string;
  private readonly fingerprint: string;
  private accessToken: string;
  private refreshTokenValue: string;
  private oauthFile?: string;
  private readonly retryAt = new Map<string, number>();
  private refreshing: Promise<void> | null = null;
  private tokenRotated = false;

  constructor(config: XConfig, stateDirectory?: string) {
    this.apiUrl = normalizeApiUrl(config.apiUrl);
    this.appBearerToken = (config.appBearerToken ?? "").trim();
    this.clientId = (config.clientId ?? "").trim();
    this.clientSecret = (config.clientSecret ?? "").trim();
    this.accessToken = (config.accessToken ?? "").trim();
    this.refreshTokenValue = (config.refreshToken ?? "").trim();
    this.stateDirectory = stateDirectory;
    this.accountId = config.accountId?.trim();
    this.fingerprint = oauthFingerprint(this.clientId, this.accessToken, this.refreshTokenValue);
    if (this.stateDirectory && this.accountId) {
      const loaded = loadOAuthState(this.stateDirectory, this.accountId, this.fingerprint);
      this.oauthFile = loaded.file;
      if (loaded.state) {
        this.accessToken = loaded.state.accessToken;
        if (loaded.state.refreshToken) this.refreshTokenValue = loaded.state.refreshToken;
      }
    }
  }

  get rotatedTokens(): { accessToken: string; refreshToken: string } | null {
    return this.tokenRotated
      ? { accessToken: this.accessToken, refreshToken: this.refreshTokenValue }
      : null;
  }

  getAppBearerToken(): string {
    return this.appBearerToken;
  }

  private async refresh(signal?: AbortSignal): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const job = this.doRefresh(signal);
    this.refreshing = job;
    try {
      await job;
    } finally {
      if (this.refreshing === job) this.refreshing = null;
    }
  }

  private async doRefresh(signal?: AbortSignal): Promise<void> {
    if (this.stateDirectory && this.accountId) {
      const loaded = loadOAuthState(this.stateDirectory, this.accountId, this.fingerprint);
      if (loaded.state && loaded.state.accessToken !== this.accessToken) {
        this.accessToken = loaded.state.accessToken;
        if (loaded.state.refreshToken) this.refreshTokenValue = loaded.state.refreshToken;
        return;
      }
    }
    if (!this.refreshTokenValue || !this.clientId) {
      throw new XApiError("X_AUTH_EXPIRED", "X authorization expired");
    }
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.refreshTokenValue,
      client_id: this.clientId,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (this.clientSecret) {
      headers.Authorization = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64")}`;
    }
    const timeout = AbortSignal.timeout(30_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let resp: Response;
    try {
      resp = await fetch(`${this.apiUrl}/2/oauth2/token`, {
        method: "POST",
        headers,
        body: form.toString(),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new XApiError("X_TOKEN_REFRESH_FAILED", "X token refresh network failure");
    }
    if (resp.status !== 200) {
      throw new XApiError("X_TOKEN_REFRESH_FAILED", `X token refresh returned HTTP ${resp.status}`, resp.status);
    }
    let payload: { access_token?: string; refresh_token?: string; expires_in?: number };
    try {
      payload = (await resp.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    } catch {
      throw new XApiError("X_TOKEN_REFRESH_FAILED", "Invalid X token refresh response");
    }
    if (typeof payload?.access_token !== "string" || !payload.access_token) {
      throw new XApiError("X_TOKEN_REFRESH_FAILED", "Invalid X token refresh response");
    }
    this.accessToken = payload.access_token;
    if (typeof payload.refresh_token === "string" && payload.refresh_token) {
      this.refreshTokenValue = payload.refresh_token;
    }
    this.tokenRotated = true;
    if (this.oauthFile && this.accountId) {
      const next: OAuthState = {
        version: 1,
        accountId: this.accountId,
        configFingerprint: this.fingerprint,
        accessToken: this.accessToken,
        refreshToken: this.refreshTokenValue,
        expiresAt:
          typeof payload.expires_in === "number" && payload.expires_in > 0
            ? new Date(Date.now() + payload.expires_in * 1000).toISOString()
            : undefined,
      };
      savePrivateJSON(this.oauthFile, next);
    }
  }

  async call<T = unknown>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.request<T>(method, route, body, false, signal);
  }

  async callApp<T = unknown>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.request<T>(method, route, body, true, signal);
  }

  private async request<T>(
    method: string,
    route: string,
    body: unknown,
    app: boolean,
    signal?: AbortSignal,
  ): Promise<T> {
    const encoded = body !== undefined ? JSON.stringify(body) : undefined;
    const bucket = (app ? "app " : "") + rateBucket(method, route);
    let refreshed = false;
    let rateAttempts = 0;

    while (true) {
      const waitUntil = this.retryAt.get(bucket) ?? 0;
      const waitMs = waitUntil - Date.now();
      if (waitMs > 0) await sleep(waitMs, signal);

      const token = app ? this.appBearerToken : this.accessToken;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };
      if (encoded !== undefined) headers["Content-Type"] = "application/json";

      const timeout = AbortSignal.timeout(30_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let resp: Response;
      try {
        resp = await fetch(`${this.apiUrl}${route}`, {
          method,
          headers,
          body: encoded,
          signal: combined,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new XApiError("X_API_REQUEST_FAILED", "X API network failure");
      }

      let rawText: string;
      try {
        rawText = await resp.text();
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new XApiError("X_API_REQUEST_FAILED", "Failed to read X API response");
      }

      if (resp.status === 401 && !refreshed && !app) {
        await this.refresh(signal);
        refreshed = true;
        continue;
      }

      if (resp.status === 429) {
        const nextRetry = rateReset(resp.headers);
        this.retryAt.set(bucket, nextRetry);
        rateAttempts++;
        if (rateAttempts < 3) continue;
        throw new XApiError("X_API_RATE_LIMITED", `X API ${method} ${route.split("?")[0]} returned HTTP 429`, 429, nextRetry);
      }

      if (resp.status < 200 || resp.status >= 300) {
        const code = resp.status === 401 || resp.status === 403 ? (app ? "X_STREAM_UNAUTHORIZED" : "X_AUTH_EXPIRED") : "X_API_REQUEST_FAILED";
        throw new XApiError(code, `X API ${method} ${route.split("?")[0]} returned HTTP ${resp.status}`, resp.status);
      }

      if (!rawText) return undefined as T;
      try {
        return JSON.parse(rawText) as T;
      } catch {
        throw new XApiError("X_API_REQUEST_FAILED", "Invalid X API response JSON");
      }
    }
  }

  async getMe(signal?: AbortSignal): Promise<UserProfile> {
    const res = await this.call<{ data?: UserProfile }>("GET", "/2/users/me", undefined, signal);
    if (!res?.data?.id) throw new XApiError("X_API_REQUEST_FAILED", "Missing user ID from /2/users/me");
    return res.data;
  }

  async getUserProfile(userId: string, signal?: AbortSignal): Promise<UserProfile | null> {
    try {
      const res = await this.call<{ data?: UserProfile }>(
        "GET",
        `/2/users/${encodeURIComponent(userId)}?user.fields=name,username,profile_image_url`,
        undefined,
        signal,
      );
      return res?.data?.id ? res.data : null;
    } catch {
      return null;
    }
  }

  async getPublicKeys(userId: string, signal?: AbortSignal): Promise<PublicKeyItem[]> {
    const res = await this.call<{ data?: PublicKeyItem[] }>(
      "GET",
      `/2/users/${encodeURIComponent(userId)}/public_keys`,
      undefined,
      signal,
    );
    return Array.isArray(res?.data) ? res.data : [];
  }

  async ensureSubscriptions(accountId: string, signal?: AbortSignal): Promise<void> {
    const found = new Set<string>();
    const seen = new Set<string>();
    let token = "";

    while (true) {
      const query = new URLSearchParams({ user_id: accountId, max_results: "1000" });
      if (token) query.set("pagination_token", token);
      const page = await this.callApp<{
        data?: Array<{
          event_type?: string;
          webhook_id?: string;
          expires_at?: string;
          filter?: { user_id?: string; qualifiers?: Record<string, unknown> };
        }>;
        meta?: { next_token?: string };
      }>("GET", `/2/activity/subscriptions?${query.toString()}`, undefined, signal);

      for (const sub of page?.data ?? []) {
        const qualifiers = sub.filter?.qualifiers;
        const noQualifiers = !qualifiers || Object.keys(qualifiers).length === 0;
        if (!sub.webhook_id && !sub.expires_at && sub.filter?.user_id === accountId && noQualifiers && sub.event_type) {
          found.add(sub.event_type);
        }
      }
      const next = page?.meta?.next_token ?? "";
      if (!next) break;
      if (seen.has(next)) throw new XApiError("X_SUBSCRIPTION_FAILED", "Subscription pagination repeated a token");
      seen.add(next);
      token = next;
    }

    for (const kind of ["chat.received", "chat.sent"]) {
      if (found.has(kind)) continue;
      try {
        await this.call(
          "POST",
          "/2/activity/subscriptions",
          { event_type: kind, filter: { user_id: accountId }, tag: `aicat-${accountId}` },
          signal,
        );
      } catch (error) {
        if (error instanceof XApiError && (error.code === "X_AUTH_EXPIRED" || error.code === "X_TOKEN_REFRESH_FAILED")) {
          throw error;
        }
        throw new XApiError("X_SUBSCRIPTION_FAILED", error instanceof Error ? error.message : "Subscription creation failed");
      }
    }
  }

  async getConversationKeyEvents(room: string, signal?: AbortSignal): Promise<string[]> {
    const res = await this.call<{ meta?: { conversation_key_events?: string[] } }>(
      "GET",
      `/2/chat/conversations/${encodeURIComponent(room)}/events?max_results=1`,
      undefined,
      signal,
    );
    return Array.isArray(res?.meta?.conversation_key_events) ? res.meta.conversation_key_events : [];
  }

  async sendMessage(
    room: string,
    payload: {
      message_id: string;
      encoded_message_create_event: string;
      encoded_message_event_signature: string;
    },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call("POST", `/2/chat/conversations/${encodeURIComponent(room)}/messages`, payload, signal);
  }
}
