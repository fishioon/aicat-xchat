import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export const MAX_REMEMBERED = 2048;
export const SAFE_EVENT_ID = /^[a-zA-Z0-9_-]{1,128}$/;

export type CursorState = {
  version: 1;
  accountId: string;
  baseline: number;
  events: string[];
  messages: string[];
};

export type OAuthState = {
  version: 1;
  accountId: string;
  configFingerprint: string;
  accessToken: string;
  refreshToken: string;
  expiresAt?: string;
};

export function accountHash(accountId: string): string {
  return createHash("sha256").update(accountId).digest("hex");
}

export function oauthFingerprint(clientId: string, accessToken: string, refreshToken: string): string {
  return createHash("sha256").update(`${clientId}\0${accessToken}\0${refreshToken}`).digest("hex");
}

export function savePrivateJSON(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${Date.now()}.next`;
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, filePath);
  const dirFd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}

export const MAX_TIMER_MS = 2_147_483_647;

export type StreamLimit = {
  scope: string;
  window: string;
  limit: number;
  remaining: number;
  retryAt: number;
};

export function loadStreamLimit(directory: string, apiUrl: string, appToken: string) {
  const key = createHash("sha256").update(apiUrl + "\0" + appToken).digest("hex");
  const file = path.join(directory, `stream-limit-${key}.json`);
  if (fs.existsSync(file)) {
    try {
      const saved: StreamLimit = JSON.parse(fs.readFileSync(file, "utf8"));
      const wait = saved?.retryAt - Date.now();
      if (Number.isSafeInteger(wait) && wait > 0 && wait <= MAX_TIMER_MS) {
        return { file, saved };
      }
    } catch {
    }
  }
  return { file, saved: null };
}

export function loadCursor(stateDirectory: string, accountId: string): { file: string; state: CursorState } {
  const file = path.join(stateDirectory, `cursor-${accountHash(accountId)}.json`);
  if (!fs.existsSync(file)) {
    const initial: CursorState = { version: 1, accountId, baseline: Date.now(), events: [], messages: [] };
    savePrivateJSON(file, initial);
    return { file, state: initial };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("X_INVALID_SAVED_STATE");
  }
  const obj = parsed as Partial<CursorState> | null;
  if (
    !obj ||
    obj.version !== 1 ||
    obj.accountId !== accountId ||
    typeof obj.baseline !== "number" ||
    !Number.isSafeInteger(obj.baseline) ||
    !Array.isArray(obj.events) ||
    !Array.isArray(obj.messages)
  ) {
    throw new Error("X_INVALID_SAVED_STATE");
  }
  return {
    file,
    state: {
      version: 1,
      accountId,
      baseline: obj.baseline,
      events: obj.events.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-MAX_REMEMBERED),
      messages: obj.messages.filter((id): id is string => typeof id === "string" && id.length > 0).slice(-MAX_REMEMBERED),
    },
  };
}

export function remember(values: string[], id: string): string[] {
  const next = [...values, id];
  return next.length > MAX_REMEMBERED ? next.slice(next.length - MAX_REMEMBERED) : next;
}

export function loadStopped(stateDirectory: string, accountId: string): { file: string; stopped: Record<string, boolean> } {
  const file = path.join(stateDirectory, `stopped-${accountHash(accountId)}.json`);
  if (!fs.existsSync(file)) return { file, stopped: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("X_INVALID_SAVED_STATE");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("X_INVALID_SAVED_STATE");
  }
  const stopped: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === true) stopped[key] = true;
  }
  return { file, stopped };
}

export function oauthPath(stateDirectory: string, accountId: string): string {
  return path.join(stateDirectory, `oauth-${accountHash(accountId)}.json`);
}

export function loadOAuthState(
  stateDirectory: string,
  accountId: string,
  fingerprint: string,
): OAuthState | null {
  const file = oauthPath(stateDirectory, accountId);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<OAuthState> | null;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.accountId === accountId &&
      parsed.configFingerprint === fingerprint &&
      typeof parsed.accessToken === "string" &&
      parsed.accessToken.length > 0
    ) {
      return {
        version: 1,
        accountId,
        configFingerprint: fingerprint,
        accessToken: parsed.accessToken,
        refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : "",
        expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : undefined,
      };
    }
  } catch {
  }
  return null;
}

export function writeQuarantine(stateDirectory: string, roomId: string, eventId: string): void {
  if (!SAFE_EVENT_ID.test(eventId)) return;
  const dir = path.join(stateDirectory, "quarantine");
  savePrivateJSON(path.join(dir, `${eventId}.json`), {
    room_id: roomId,
    event_id: eventId,
    reason: "signature_or_ciphertext_verification_failed",
  });
}
