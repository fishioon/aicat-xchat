import fs from "node:fs";
import { runActivityStream, type ActivityEnvelope } from "./activity-stream";
import { canonicalRoom, peerOf, UnverifiedEventError, XChatCrypto } from "./crypto";
import {
  loadCursor,
  loadStopped,
  remember,
  SAFE_EVENT_ID,
  savePrivateJSON,
  writeQuarantine,
  type CursorState,
} from "./state";
import { sleep, XApiClient, XApiError, type XConfig } from "./x-api";

type API = {
  stateDirectory: string;
  configuration: XConfig;
  userInitiated: boolean;
  signal: AbortSignal;
  updateRoom(presentation: Record<string, unknown>): Promise<unknown>;
  publish(messages: Record<string, unknown>[]): Promise<unknown>;
  status(phase: string, error?: string): void;
};

const errorMessages: Record<string, string> = {
  X_CONFIG_INVALID: "请先填写并保存 App Bearer Token、OAuth Access Token、XChat 私钥和签名密钥版本",
  X_AUTH_EXPIRED: "X 授权已过期，请检查 OAuth Token 或配置刷新凭据",
  X_TOKEN_REFRESH_FAILED: "X 令牌刷新失败，请检查 Client ID、Client Secret 和 Refresh Token",
  X_SUBSCRIPTION_FAILED: "无法检查或创建 X Activity Stream 私信订阅，请检查 dm.read 权限与额度",
  X_STREAM_UNAUTHORIZED: "App Bearer Token 无效或无权访问 Activity Stream",
  X_CRYPTO_INIT_FAILED: "XChat 私钥或签名密钥版本无效，请检查 Base64 编码与版本号",
};

type Presented = { signature: string; checked: number };

const PRESENTATION_REFRESH_MS = 5 * 60 * 1000;
const STOP_COMMANDS = new Set(["STOP", "停止"]);
const START_COMMANDS = new Set(["START", "恢复"]);

const sanitizeText = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\x00\r\n]/g, " ").trim().slice(0, 256) : "";

const httpsUrl = (value: unknown) => {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.startsWith("https://") && trimmed.length <= 2048 ? trimmed : "";
};

export function createChannel(api: API) {
  const config = { ...api.configuration };
  let accountId = (config.accountId ?? "").trim();
  const controller = new AbortController();
  const signal = AbortSignal.any([api.signal, controller.signal]);
  const presented = new Map<string, Presented>();

  let cursorFile = "";
  let cursor: CursorState;
  let stoppedFile = "";
  let stopped: Record<string, boolean> = {};
  let client: XApiClient;
  let crypto: XChatCrypto;
  let running: Promise<void> = Promise.resolve();
  let cryptoQueue: Promise<void> = Promise.resolve();

  function withCryptoLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = cryptoQueue.then(fn, fn);
    cryptoQueue = next.then(() => {}, () => {});
    return next;
  }

  function saveCursor(next: CursorState) {
    savePrivateJSON(cursorFile, next);
    cursor = next;
  }

  async function present(room: string, peer: string) {
    const known = presented.get(room);
    if (known && Date.now() - known.checked < PRESENTATION_REFRESH_MS) return;
    const profile = await client.getUserProfile(peer, signal);
    const displayName =
      sanitizeText(profile?.name) ||
      (profile?.username ? sanitizeText(`@${profile.username}`) : "") ||
      peer;
    const avatar = httpsUrl(profile?.profile_image_url);
    const presentation = {
      roomid: room, name: displayName, avatar, kind: "direct",
      members: { [peer]: { name: sanitizeText(profile?.name), username: sanitizeText(profile?.username), avatar } },
    };
    const signature = JSON.stringify(presentation);
    if (known?.signature !== signature) {
      await api.updateRoom(presentation);
    }
    presented.set(room, { signature, checked: Date.now() });
  }

  async function handleEnvelope(envelope: ActivityEnvelope) {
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
        crypto.decryptMessageEvent(
          room,
          peer,
          envelope.payload!.encoded_event!,
          envelope.payload!.conversation_key_change_event || undefined,
          signal,
        ),
      );
    } catch (error) {
      if (error instanceof UnverifiedEventError) {
        writeQuarantine(api.stateDirectory, room, eventUuid);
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

    await present(room, peer);

    const record: Record<string, unknown> = {
      msgid: `x:${decrypted.id}`,
      from: decrypted.senderId,
      tolist: [],
      roomid: room,
      msgtime: decrypted.createdAtMsec,
      msgtype: decrypted.link ? "link" : "text",
      room_type: "direct",
    };
    if (decrypted.link) {
      record.link = decrypted.link;
    } else {
      record.text = { content: decrypted.text };
    }
    if (decrypted.replyTo) record.reply_to = decrypted.replyTo;
    if (decrypted.summary) record.summary = decrypted.summary;
    if (decrypted.senderId === accountId) record.self = true;
    if (decrypted.createdAtMsec < cursor.baseline) record.historical = true;

    await api.publish([record]);
    saveCursor({
      ...cursor,
      events: remember(cursor.events, eventUuid),
      messages: remember(cursor.messages, decrypted.id),
    });
  }

  async function loop() {
    while (!signal.aborted) {
      try {
        await runActivityStream({
          apiUrl: client.apiUrl,
          appBearerToken: client.getAppBearerToken(),
          signal,
          onConnected: () => api.status("connected"),
          onEvent: handleEnvelope,
          onError: (code) => api.status("error", code),
        });
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof XApiError ? error.code : "X_API_REQUEST_FAILED";
        api.status("error", code);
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

  return {
    async open() {
      try {
        if (!config.appBearerToken?.trim() || !config.accessToken?.trim() || !config.privateKeyB64?.trim() || !config.signingKeyVersion?.trim()) {
          throw new XApiError("X_CONFIG_INVALID");
        }
        const opening = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
        client = new XApiClient(config, api.stateDirectory);
        const me = await client.getMe(opening);
        if (!api.userInitiated && me.id !== accountId) throw new XApiError("X_ACCOUNT_CHANGED");
        accountId = me.id;
        config.accountId = accountId;
        const rotated = client.rotatedTokens;
        if (rotated) {
          config.accessToken = rotated.accessToken;
          if (rotated.refreshToken) config.refreshToken = rotated.refreshToken;
        }
        client = new XApiClient(config, api.stateDirectory);
        crypto = new XChatCrypto(accountId, config.privateKeyB64.trim(), config.signingKeyVersion.trim(), client);
        await crypto.init();
        await crypto.ensureSigningKeys([accountId], true, opening);
        await client.ensureSubscriptions(accountId, opening);

        fs.mkdirSync(api.stateDirectory, { recursive: true, mode: 0o700 });
        const loadedCursor = loadCursor(api.stateDirectory, accountId);
        cursorFile = loadedCursor.file;
        cursor = loadedCursor.state;
        const loadedStopped = loadStopped(api.stateDirectory, accountId);
        stoppedFile = loadedStopped.file;
        stopped = loadedStopped.stopped;
        const values: Record<string, string> = { accountId };
        const tokens = client.rotatedTokens ?? rotated;
        if (tokens) {
          values.accessToken = tokens.accessToken;
          if (tokens.refreshToken) values.refreshToken = tokens.refreshToken;
        }
        running = loop();
        return { values };
      } catch (error) {
        if (error instanceof XApiError) throw Error(errorMessages[error.code] ?? error.message);
        throw error;
      }
    },

    async send(event: any) {
      const data = event?.data;
      if (event?.type !== "org.aicat.message.send.requested.v1" || typeof data?.roomid !== "string" || !data.roomid) {
        throw new Error("INVALID_SEND_REQUEST");
      }
      if (data.msgtype !== "text" || typeof data.text?.content !== "string" || !data.text.content.trim()) {
        throw new Error("X replies currently support non-empty text only");
      }
      const room = canonicalRoom(data.roomid);
      const peer = peerOf(room, accountId);
      if (!peer) throw new Error("X supports one-to-one conversation IDs only");
      if (stopped[room]) throw new Error("X automatic replies are stopped for this conversation");

      const messageId = await withCryptoLock(async () => {
        const encrypted = await crypto.encryptTextMessage(room, peer, data.text.content, signal);
        await client.sendMessage(room, encrypted, signal);
        return encrypted.message_id;
      });
      return { chatId: room, channel: "xchat", confirmation: "x_api", messageId };
    },

    async close() {
      controller.abort();
      await running.catch(() => {});
      await withCryptoLock(async () => {
        crypto?.close();
      }).catch(() => {});
    },
  };
}
