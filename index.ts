import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runActivityStream, type ActivityEnvelope } from "./activity-stream";
import { canonicalRoom, peerOf, UnverifiedEventError, XChatCrypto } from "./crypto";
import {
  accountHash,
  loadCursor,
  loadStopped,
  remember,
  SAFE_EVENT_ID,
  savePrivateJSON,
  type CursorState,
} from "./state";
import { sleep, XApiClient, XApiError, type XConfig } from "./x-api";

const root = process.env.AICAT_STATE_DIR || path.join(os.tmpdir(), "aicat-xchat");
const token = process.env.AICAT_TOKEN || "";
const portFile = process.env.AICAT_PORT_FILE || "";
const expectedAuth = token ? Buffer.from("Bearer " + token) : null;
const longPollMs = 30000;

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400) => json({ error }, status);

const errorMessages: Record<string, string> = {
  X_CONFIG_INVALID: "请先填写并保存 App Bearer Token、OAuth Access Token 和 XChat 私钥",
  X_AUTH_EXPIRED: "X 授权已过期，请检查 OAuth Token 或配置刷新凭据",
  X_TOKEN_REFRESH_FAILED: "X 令牌刷新失败，请检查 Client ID、Client Secret 和 Refresh Token",
  X_SUBSCRIPTION_FAILED: "无法检查或创建 X Activity Stream 私信订阅，请检查 dm.read 权限与额度",
  X_STREAM_UNAUTHORIZED: "App Bearer Token 无效或无权访问 Activity Stream",
  X_CRYPTO_INIT_FAILED: "私钥无法匹配此账号的唯一密钥版本，请从已授权的 XChat 设备重新导出。",
};

const STOP_COMMANDS = new Set(["STOP", "停止"]);
const START_COMMANDS = new Set(["START", "恢复"]);

const sanitizeText = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\x00\r\n]/g, " ").trim().slice(0, 256) : "";

const httpsUrl = (value: unknown) => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.startsWith("https://") && trimmed.length <= 2048 ? trimmed : "";
};

type QueuedItem = { seq: number; message: Record<string, unknown> };
type QueueState = { nextSeq: number; items: QueuedItem[] };

const controller = new AbortController();
const signal = controller.signal;

let accountId = "";
let stateDir: string;
let started: Promise<void> | undefined;
let configSignature = "";
let cursorFile = "";
let cursor: CursorState;
let stoppedFile = "";
let stopped: Record<string, boolean> = {};
let queueFile = "";
let queueState: QueueState = { nextSeq: 1, items: [] };
let client: XApiClient | undefined;
let crypto: XChatCrypto | undefined;
let running: Promise<void> = Promise.resolve();
let cryptoQueue: Promise<void> = Promise.resolve();
const waiters = new Set<() => void>();
const recentRequests = new Map<string, { ts: number; result: Promise<string> }>();

function withCryptoLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = cryptoQueue.then(fn, fn);
  cryptoQueue = next.then(() => {}, () => {});
  return next;
}

function saveCursor(next: CursorState) {
  savePrivateJSON(cursorFile, next);
  cursor = next;
}

function loadQueue(dir: string, id: string): QueueState {
  queueFile = path.join(dir, `queue-${id}.json`);
  if (!fs.existsSync(queueFile)) return { nextSeq: 1, items: [] };
  let q: QueueState;
  try {
    q = JSON.parse(fs.readFileSync(queueFile, "utf8")) as QueueState;
  } catch {
    throw new XApiError("X_INVALID_SAVED_STATE");
  }
  if (!Number.isSafeInteger(q.nextSeq) || !Array.isArray(q.items) || q.nextSeq <= q.items.length ||
      q.items.some((item, i) => item.seq !== q.nextSeq - q.items.length + i || !item.message)) {
    throw new XApiError("X_INVALID_SAVED_STATE");
  }
  return q;
}

let sessionToken: Buffer | undefined;

function pushMessage(message: Record<string, unknown>) {
  const seq = queueState.nextSeq;
  const next = {nextSeq: seq + 1, items: [...queueState.items, { seq, message }]};
  savePrivateJSON(queueFile, next);
  queueState = next;
  for (const wake of waiters) wake();
  waiters.clear();
}

function acknowledgeCursor(acked: number) {
  if (acked <= 0 || queueState.items.length === 0) return;
  const remaining = queueState.items.filter((item) => item.seq > acked);
  if (remaining.length !== queueState.items.length) {
    savePrivateJSON(queueFile, {...queueState, items: remaining});
    queueState.items = remaining;
  }
}

function waitForMessages(reqSignal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      reqSignal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    waiters.add(done);
    reqSignal.addEventListener("abort", done, { once: true });
  });
}

async function handleEnvelope(envelope: ActivityEnvelope) {
  if (!crypto || !client) return;
  const eventUuid = typeof envelope.event_uuid === "string" ? envelope.event_uuid : "";
  if (!SAFE_EVENT_ID.test(eventUuid)) return;
  if (cursor.events.includes(eventUuid)) return;

  const eventType = envelope.event_type;
  if (
    (eventType !== "chat.received" && eventType !== "chat.sent") ||
    envelope.filter?.user_id !== accountId ||
    !envelope.payload?.conversation_id ||
    !envelope.payload?.encoded_event
  ) {
    saveCursor({ ...cursor, events: remember(cursor.events, eventUuid) });
    return;
  }

  const room = canonicalRoom(envelope.payload.conversation_id);
  const peer = peerOf(room, accountId);
  if (!peer) {
    saveCursor({ ...cursor, events: remember(cursor.events, eventUuid) });
    return;
  }

  let decrypted;
  try {
    decrypted = await withCryptoLock(() =>
      crypto!.decryptMessageEvent(
        room,
        peer,
        envelope.payload!.encoded_event!,
        envelope.payload!.conversation_key_change_event || undefined,
        signal,
      ),
    );
  } catch (error) {
    if (error instanceof UnverifiedEventError) {
      console.warn("Skipping unverified XChat event", eventUuid);
      saveCursor({ ...cursor, events: remember(cursor.events, eventUuid) });
      return;
    }
    throw error;
  }

  if (!decrypted) {
    saveCursor({ ...cursor, events: remember(cursor.events, eventUuid) });
    return;
  }

  if (cursor.messages.includes(decrypted.id)) {
    saveCursor({ ...cursor, events: remember(cursor.events, eventUuid) });
    return;
  }

  if (decrypted.senderId === peer) {
    const command = decrypted.text.trim().toUpperCase();
    if (STOP_COMMANDS.has(command) || START_COMMANDS.has(command)) {
      if (STOP_COMMANDS.has(command)) stopped[room] = true;
      else delete stopped[room];
      savePrivateJSON(stoppedFile, stopped);
      saveCursor({
        ...cursor,
        events: remember(cursor.events, eventUuid),
        messages: remember(cursor.messages, decrypted.id),
      });
      return;
    }
    if (stopped[room]) {
      saveCursor({
        ...cursor,
        events: remember(cursor.events, eventUuid),
        messages: remember(cursor.messages, decrypted.id),
      });
      return;
    }
  }

  const record: Record<string, unknown> = {
    msgid: `x:${decrypted.id}`,
    from: decrypted.senderId,
    roomid: room,
    msgtime: decrypted.createdAtMsec,
  };
  if (decrypted.links.length > 1 || (decrypted.text && decrypted.links.length)) {
    record.msgtype = "mixed";
    record.mixed = {
      item: [
        ...(decrypted.text ? [{ msgtype: "text", text: { content: decrypted.text } }] : []),
        ...decrypted.links.map((link) => ({ msgtype: "link", link })),
      ],
    };
  } else if (decrypted.links.length > 0) {
    record.msgtype = "link";
    record.link = decrypted.links[0];
  } else {
    record.msgtype = "text";
    record.text = { content: decrypted.text };
  }
  if (decrypted.replyTo) record.reply_to = decrypted.replyTo;

  pushMessage(record);
  saveCursor({
    ...cursor,
    events: remember(cursor.events, eventUuid),
    messages: remember(cursor.messages, decrypted.id),
  });
}

async function loop() {
  while (!signal.aborted && client) {
    try {
      await runActivityStream({
        stateDirectory: stateDir,
        apiUrl: client.apiUrl,
        appBearerToken: client.getAppBearerToken(),
        signal,
        onConnected: () => {},
        onEvent: handleEnvelope,
        onError: () => {},
      });
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof XApiError ? error.code : "X_API_REQUEST_FAILED";
      const delay =
        code === "X_ACCOUNT_CHANGED" || code === "X_AUTH_EXPIRED" || code === "X_TOKEN_REFRESH_FAILED" || code === "X_CRYPTO_INIT_FAILED"
          ? 30_000
          : 5_000;
      try {
        await sleep(delay, signal);
      } catch {
        return;
      }
    }
  }
}

async function connect(rawCfg: Partial<XConfig>) {
  if (!rawCfg.appBearerToken?.trim() || !rawCfg.accessToken?.trim() || !rawCfg.privateKeyB64?.trim()) {
    throw new XApiError("X_CONFIG_INVALID");
  }
  const cfg = rawCfg as XConfig;
  const sig = JSON.stringify(cfg);
  if (client) {
    if (sig !== configSignature) throw new XApiError("X_CONFIG_INVALID");
    return;
  }
  const opening = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const nextClient = new XApiClient(cfg, root);
  const me = await nextClient.getMe(opening);
  accountId = me.id;
  nextClient.bindAccount(accountId);
  const nextCrypto = new XChatCrypto(accountId, cfg.privateKeyB64.trim(), nextClient);
  await nextCrypto.init(opening);
  stateDir = path.join(root, accountHash(accountId));

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const hash = accountHash(accountId);
  for (const file of [`cursor-${hash}.json`, `stopped-${hash}.json`, `queue-${accountId}.json`]) {
    const target = path.join(stateDir, file);
    if (fs.existsSync(target)) continue;
    for (const dir of fs.readdirSync(root)) {
      if (!/^[a-f0-9]{64}$/.test(dir)) continue;
      const legacy = path.join(root, dir, file);
      if (fs.existsSync(legacy)) {
        fs.renameSync(legacy, target);
        break;
      }
    }
  }
  const loadedCursor = loadCursor(stateDir, accountId);
  cursorFile = loadedCursor.file;
  cursor = loadedCursor.state;
  const loadedStopped = loadStopped(stateDir, accountId);
  stoppedFile = loadedStopped.file;
  stopped = loadedStopped.stopped;
  queueState = loadQueue(stateDir, accountId);

  client = nextClient;
  crypto = nextCrypto;
  configSignature = sig;
}

async function startPolling() {
  await client!.ensureSubscriptions(accountId, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
  running = loop();
}

function checkSessionAuth(request: Request) {
  if (!client || !accountId) throw new XApiError("X_CONFIG_INVALID");
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) throw Error("SERVICE_UNAUTHORIZED");
  const raw = Buffer.from(auth.slice(7));
  if (!sessionToken || raw.length !== sessionToken.length || !timingSafeEqual(raw, sessionToken)) {
    throw Error("SERVICE_UNAUTHORIZED");
  }

}

async function api(request: Request, url: URL) {
  const route = url.pathname.slice(4);

  if (request.method === "POST" && route === "connect") {
    const auth = Buffer.from(request.headers.get("authorization") ?? "");
    if (!expectedAuth || auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
      return fail("SERVICE_UNAUTHORIZED", 401);
    }
    let username = "";
    let cfg: Partial<XConfig> = {};
    try {
      const text = await request.text();
      if (text.trim()) {
        const parsed = JSON.parse(text) as { username?: string; config?: XConfig };
        if (typeof parsed.username === "string") username = parsed.username.trim();
        if (parsed.config && typeof parsed.config === "object") cfg = parsed.config;
      }
    } catch {
      return fail("INVALID_REQUEST", 400);
    }
    if (!username) return fail("INVALID_REQUEST", 400);
    await connect(cfg);
    sessionToken ??= Buffer.from(randomBytes(24).toString("hex"));
    return json({
      channel_id: "xchat",
      username,
      name: "XChat",
      token: sessionToken.toString(),
      capabilities: ["rooms", "send"],
      account_id: accountId,
    });
  }

  if (request.method === "GET" && route === "messages") {
    checkSessionAuth(request);
    const rawCursor = url.searchParams.get("cursor") ?? "";
    const after = rawCursor ? Number(rawCursor) : 0;
    if (!Number.isInteger(after) || after < 0) return fail("INVALID_REQUEST", 400);
    if (after >= queueState.nextSeq || (rawCursor && after < queueState.nextSeq - queueState.items.length - 1)) {
      return fail("X_INVALID_SAVED_STATE", 400);
    }
    await (started ??= startPolling().catch(error => {
      started = undefined;
      throw error;
    }));
    acknowledgeCursor(after);

    const pick = () => queueState.items.slice(0, 200);
    let batch = pick();
    if (batch.length === 0 && !request.signal.aborted) {
      await waitForMessages(request.signal, longPollMs);
      batch = pick();
    }
    if (batch.length === 0) {
      return json({ cursor: String(after || Math.max(0, queueState.nextSeq - 1)), messages: [] });
    }
    return json({
      cursor: String(batch[batch.length - 1].seq),
      messages: batch.map((item) => item.message),
    });
  }

  if (request.method === "GET" && route === "room") {
    checkSessionAuth(request);
    const roomid = url.searchParams.get("roomid") ?? "";
    if (!roomid || !client) return fail("INVALID_REQUEST", 400);
    const peer = peerOf(canonicalRoom(roomid), accountId);
    if (!peer) return fail("ROOM_NOT_FOUND", 404);
    const profile = await client.getUserProfile(peer, request.signal);
    const displayName =
      sanitizeText(profile?.name) ||
      (profile?.username ? sanitizeText(`@${profile.username}`) : "") ||
      peer;
    const avatar = httpsUrl(profile?.profile_image_url);
    return json({
      id: roomid,
      type: "direct",
      name: displayName,
      ...(avatar ? { avatar } : {}),
      members: [{ id: peer, name: sanitizeText(profile?.name) || displayName, ...(avatar ? { avatar } : {}) }],
    });
  }

  if (request.method === "POST" && route === "messages") {
    checkSessionAuth(request);
    const req = (await request.json()) as {
      request_id?: string;
      roomid?: string;
      msgtype?: string;
      text?: { content?: string };
    };
    if (!req || typeof req.roomid !== "string" || !req.roomid || typeof req.request_id !== "string" || !req.request_id) {
      return fail("INVALID_SEND_REQUEST", 400);
    }
    const now = Date.now();
    for (const [k, v] of recentRequests) {
      if (now - v.ts > 600000) recentRequests.delete(k);
    }
    const existing = recentRequests.get(req.request_id);
    if (existing) return json({msgid: await existing.result});

    if (req.msgtype !== "text" || typeof req.text?.content !== "string" || !req.text.content.trim()) {
      return fail("X replies currently support non-empty text only", 400);
    }
    const room = canonicalRoom(req.roomid);
    const peer = peerOf(room, accountId);
    if (!peer) return fail("X supports one-to-one conversation IDs only", 400);
    if (stopped[room]) return fail("X automatic replies are stopped for this conversation", 400);

    const result = withCryptoLock(async () => {
      const encrypted = await crypto!.encryptTextMessage(room, peer, req.text!.content!, signal);
      await client!.sendMessage(room, encrypted, signal);
      return encrypted.message_id;
    });
    recentRequests.set(req.request_id, { ts: now, result });
    return json({ msgid: await result });
  }

  return fail("NOT_FOUND", 404);
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/v1/")) return fail("NOT_FOUND", 404);
    try {
      return await api(request, url);
    } catch (error) {
      if (error instanceof Error && error.message === "SERVICE_UNAUTHORIZED") return fail("SERVICE_UNAUTHORIZED", 401);
      if (error instanceof XApiError) {
        if (error.code === "X_ACCOUNT_CHANGED") return fail(errorMessages[error.code] ?? error.message, 409);
        if (error.code === "X_CONFIG_INVALID") return fail(errorMessages[error.code] ?? error.message, 400);
        return fail(errorMessages[error.code] ?? error.message, 500);
      }
      return fail(error instanceof Error ? error.message : "X_API_REQUEST_FAILED", 500);
    }
  },
});

if (portFile) {
  const temp = portFile + ".next";
  fs.writeFileSync(temp, `http://127.0.0.1:${server.port}\n`, { mode: 0o600 });
  fs.renameSync(temp, portFile);
}

async function shutdown() {
  controller.abort();
  void server.stop(true);
  await running.catch(() => {});
  await withCryptoLock(async () => {
    crypto?.close();
  }).catch(() => {});
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
