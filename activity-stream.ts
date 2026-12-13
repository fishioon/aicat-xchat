import { loadStreamLimit, savePrivateJSON, type StreamLimit } from "./state";
import { rateReset, sleep, XApiError } from "./x-api";

export type ActivityEnvelope = {
  event_uuid?: string;
  event_type?: string;
  created_at?: string;
  filter?: { user_id?: string };
  payload?: {
    id?: string;
    conversation_id?: string;
    encoded_event?: string;
    conversation_key_change_event?: string;
  };
};

export type ActivityStreamOptions = {
  stateDirectory: string;
  apiUrl: string;
  appBearerToken: string;
  signal: AbortSignal;
  onConnected?: () => void;
  onEvent: (event: ActivityEnvelope) => Promise<void>;
  onError?: (code: string, limit?: StreamLimit) => void;
};

const HEADER_TIMEOUT_MS = 45_000;
const IDLE_TIMEOUT_MS = 90_000;
const BACKFILL_MS = 5 * 60 * 1000;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

async function streamLimit(resp: Response): Promise<StreamLimit> {
  const text = await resp.text().catch(() => "");
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(text);
  } catch {
  }
  const headers = resp.headers;
  const number = (value: unknown) => {
    const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : -1;
  };
  const scope = data?.limit_scope;
  const window = data?.limit_window;
  const reason = data ? [data.title, data.detail, data.type].filter(v => typeof v === "string").join(" ") : text;
  const connectionLimit = /too[ -]?many[ -]?connections|connection[ -]?limit|maximum.{0,50}connections/i.test(reason);
  return {
    scope: connectionLimit ? "connections" : scope === "app" || scope === "user" ? scope : "unknown",
    window: typeof window === "string" && /^\d+[smh]$/.test(window) ? window : "unknown",
    limit: number(data?.limit ?? headers.get("x-rate-limit-limit")),
    remaining: number(data?.remaining ?? headers.get("x-rate-limit-remaining")),
    retryAt: rateReset(headers, number(data?.reset), number(data?.retry_after)),
  };
}

export async function runActivityStream(options: ActivityStreamOptions): Promise<void> {
  let failures = 0;
  const { file, saved } = loadStreamLimit(options.stateDirectory, options.apiUrl, options.appBearerToken);
  let retryAt = saved?.retryAt ?? 0;
  if (saved) options.onError?.("X_STREAM_RATE_LIMITED", saved);

  const markFailed = (explicitRetryAt?: number) => {
    failures = Math.min(failures + 1, 7);
    if (explicitRetryAt && explicitRetryAt > Date.now()) {
      retryAt = explicitRetryAt;
      return;
    }
    const backoff = Math.min((1 << (failures - 1)) * 1000, 60_000);
    retryAt = Date.now() + backoff;
  };

  while (!options.signal.aborted) {
    const waitMs = retryAt - Date.now();
    if (waitMs > 0) {
      try {
        await sleep(waitMs, options.signal);
      } catch {
        return;
      }
    }

    const startTime = new Date(Date.now() - BACKFILL_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
    const url = `${options.apiUrl}/2/activity/stream?start_time=${encodeURIComponent(startTime)}`;
    const connController = new AbortController();
    const headerTimer = setTimeout(() => connController.abort(new Error("HEADER_TIMEOUT")), HEADER_TIMEOUT_MS);
    const combined = AbortSignal.any([options.signal, connController.signal]);

    let resp: Response;
    try {
      resp = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${options.appBearerToken}` },
        signal: combined,
      });
    } catch {
      clearTimeout(headerTimer);
      if (options.signal.aborted) return;
      markFailed();
      options.onError?.("X_STREAM_DISCONNECTED");
      continue;
    }
    if (resp.status === 429) {
      const limit = await streamLimit(resp);
      clearTimeout(headerTimer);
      if (options.signal.aborted) return;
      markFailed(limit.retryAt);
      options.onError?.("X_STREAM_RATE_LIMITED", limit);
      try {
        savePrivateJSON(file, limit);
      } catch {
        await sleep(Math.max(0, retryAt - Date.now()), options.signal);
      }
      continue;
    }
    clearTimeout(headerTimer);

    if (resp.status !== 200 || !resp.body) {
      try {
        await resp.body?.cancel();
      } catch {
      }
      if (resp.status === 401 || resp.status === 403) {
        markFailed(Date.now() + 60_000);
        options.onError?.("X_STREAM_UNAUTHORIZED");
      } else {
        markFailed();
        options.onError?.("X_STREAM_DISCONNECTED");
      }
      continue;
    }

    failures = 0;
    options.onConnected?.();

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => connController.abort(new Error("IDLE_TIMEOUT")), IDLE_TIMEOUT_MS);
    };

    resetIdle();
    try {
      while (!options.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdle();
        failures = 0;
        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
          throw new XApiError("X_STREAM_DISCONNECTED", "X Activity Stream line exceeded size limit");
        }
        let newlineIndex: number;
        while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, "").trim();
          buffer = buffer.slice(newlineIndex + 1);
          if (!line) continue;
          let wire: { data?: ActivityEnvelope; errors?: unknown[] };
          try {
            wire = JSON.parse(line) as { data?: ActivityEnvelope; errors?: unknown[] };
          } catch {
            throw new XApiError("X_STREAM_DISCONNECTED", "X Activity Stream returned invalid JSON");
          }
          if (Array.isArray(wire?.errors) && wire.errors.length > 0) {
            throw new XApiError("X_STREAM_DISCONNECTED", "X Activity Stream returned an error event");
          }
          if (wire?.data && typeof wire.data === "object") {
            await options.onEvent(wire.data);
          }
        }
      }
    } catch (error) {
      if (options.signal.aborted) return;
      const code = error instanceof XApiError ? error.code : "X_STREAM_DISCONNECTED";
      markFailed();
      options.onError?.(code);
      continue;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      try {
        await reader.cancel();
      } catch {
      }
    }

    if (options.signal.aborted) return;
    markFailed();
    options.onError?.("X_STREAM_DISCONNECTED");
  }
}
