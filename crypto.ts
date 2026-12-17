import { createChat, type EntityTuple, type ServerChat, type SigningKeyEntry } from "@xdevplatform/chat-xdk-server";
import { SAFE_EVENT_ID } from "./state";
import { XApiError, type PublicKeyItem, type XApiClient } from "./x-api";

export class UnverifiedEventError extends Error {
  constructor(message = "X event verification failed") {
    super(message);
  }
}

export type DecryptedLink = {
  link_url: string;
  title?: string;
};

export type DecryptedMessage = {
  id: string;
  senderId: string;
  conversationId: string;
  createdAtMsec: number;
  text: string;
  link?: DecryptedLink;
  replyTo?: string;
  summary?: string;
};

function extractLinks(raw: unknown): DecryptedLink[] {
  if (!Array.isArray(raw)) return [];
  const links: DecryptedLink[] = [];
  const seen = new Set<string>();
  const add = (url: unknown, title?: unknown) => {
    if (typeof url !== "string") return;
    const trimmed = url.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    const cleanTitle = typeof title === "string" ? title.trim() : "";
    links.push(cleanTitle ? { link_url: trimmed, title: cleanTitle } : { link_url: trimmed });
  };
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, any>;
    if (obj.post && typeof obj.post === "object") add(obj.post.postUrl, obj.post.fallbackText);
    if (obj.url && typeof obj.url === "object") add(obj.url.url, obj.url.displayTitle);
    add(obj.postUrl, obj.fallbackText);
    if (typeof obj.url === "string") add(obj.url, obj.displayTitle);
  }
  return links;
}

function extractReply(raw: unknown, selfId: string): { replyTo?: string; summary?: string } {
  if (!raw || typeof raw !== "object") return {};
  const preview = raw as Record<string, any>;
  const targetId =
    typeof preview.replyingToMessageId === "string" &&
    SAFE_EVENT_ID.test(preview.replyingToMessageId) &&
    preview.replyingToMessageId !== selfId
      ? `x:${preview.replyingToMessageId}`
      : undefined;
  const sender =
    typeof preview.senderDisplayName === "string" && preview.senderDisplayName.trim()
      ? preview.senderDisplayName.trim()
      : typeof preview.senderId === "string"
        ? preview.senderId.trim()
        : "";
  const parts: string[] = [];
  if (typeof preview.messageText === "string" && preview.messageText.trim()) {
    parts.push(preview.messageText.trim());
  }
  for (const link of extractLinks(preview.attachments)) {
    parts.push(link.link_url);
  }
  const summary = parts.length > 0 ? `引用${sender ? ` ${sender}` : ""}: ${parts.join(" ")}`.slice(0, 2048) : undefined;
  return { replyTo: targetId, summary };
}

const KEY_CACHE_TTL_MS = 10 * 60 * 1000;

export function parseNumericId(value: string): bigint | null {
  if (!/^\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function canonicalRoom(value: string): string {
  const parts = value.replaceAll(":", "-").split("-");
  if (parts.length !== 2) return value;
  const a = parseNumericId(parts[0]);
  const b = parseNumericId(parts[1]);
  if (a === null || b === null) return value;
  return a > b ? `${parts[1]}-${parts[0]}` : `${parts[0]}-${parts[1]}`;
}

export function peerOf(room: string, accountId: string): string | null {
  const parts = room.split("-");
  if (parts.length !== 2) return null;
  if (parseNumericId(parts[0]) === null || parseNumericId(parts[1]) === null) return null;
  if (parts[0] === accountId && parts[1] !== accountId) return parts[1];
  if (parts[1] === accountId && parts[0] !== accountId) return parts[0];
  return null;
}

const urlPattern = /https?:\/\/[^\s<>"'`]+/g;
const trailingUrlPunctuation = /[.,;:!?)\]}>，。；：！？）】》]+$/;

function extractUrlEntities(text: string): EntityTuple[] {
  const entities: EntityTuple[] = [];
  for (const match of text.matchAll(urlPattern)) {
    const start = match.index;
    if (start === undefined) continue;
    const raw = match[0].replace(trailingUrlPunctuation, "");
    if (!raw) continue;
    const startIndex = Array.from(text.slice(0, start)).length;
    const endIndex = startIndex + Array.from(raw).length;
    if (endIndex > startIndex) {
      entities.push([startIndex, endIndex, "url"]);
    }
  }
  return entities;
}

export class XChatCrypto {
  private chat: ServerChat | null = null;
  private readonly signingKeys = new Map<string, SigningKeyEntry>();
  private readonly keyTimes = new Map<string, number>();
  private readonly keyRooms = new Set<string>();

  constructor(
    private readonly accountId: string,
    private readonly privateKeyB64: string,
    private readonly api: XApiClient,
  ) {}

  async init(signal: AbortSignal): Promise<string> {
    const records = await this.api.getPublicKeys(this.accountId, signal);
    let bytes: Uint8Array;
    try {
      const buf = Buffer.from(this.privateKeyB64.trim(), "base64");
      if (buf.length === 0) throw new Error("empty key");
      bytes = new Uint8Array(buf);
    } catch {
      throw new XApiError("X_CRYPTO_INIT_FAILED", "Invalid XChat private key encoding");
    }
    const chat = await createChat();
    try {
      chat.importKeys({ keys: bytes });
      const probe = new TextEncoder().encode("XChat local key check");
      const signature = chat.sign(probe);
      const matches = records.filter((item) =>
        chat.matchesRegisteredKey(item.public_key) && chat.verify(item.signing_public_key, signature, probe)
      );
      const signingKeyVersion = matches.length === 1 && matches[0].public_key_version;
      if (!signingKeyVersion) throw Error("No unique registered key");
      chat.setIdentity({ userId: this.accountId, signingKeyVersion });
      this.cacheSigningKeys(this.accountId, records);
      chat.setSigningKeys([...this.signingKeys.values()]);
      chat.setRejectUnverified(true);
      chat.setCacheKeys(true);
      this.chat = chat;
      return signingKeyVersion;
    } catch (error) {
      chat.free();
      throw new XApiError(
        "X_CRYPTO_INIT_FAILED",
        error instanceof Error ? error.message : "Failed to initialize XChat crypto",
      );
    } finally {
      bytes.fill(0);
    }
  }

  close(): void {
    if (this.chat) {
      this.chat.free();
      this.chat = null;
    }
  }

  private requireChat(): ServerChat {
    if (!this.chat) throw new XApiError("X_CRYPTO_INIT_FAILED", "XChat crypto is not initialized");
    return this.chat;
  }

  private cacheSigningKeys(user: string, records: PublicKeyItem[]): void {
    for (const item of records) {
      this.signingKeys.set(`${user}:${item.public_key_version}`, {
        userId: user,
        publicKeyVersion: item.public_key_version,
        publicKey: item.signing_public_key,
        identityPublicKey: item.public_key,
        identityPublicKeySignature: item.identity_public_key_signature,
      });
    }
    this.keyTimes.set(user, Date.now());
  }

  async ensureSigningKeys(users: string[], force: boolean, signal?: AbortSignal): Promise<void> {
    const chat = this.requireChat();
    const now = Date.now();
    for (const user of users) {
      const last = this.keyTimes.get(user) ?? 0;
      if (!force && now - last < KEY_CACHE_TTL_MS) continue;
      const records = await this.api.getPublicKeys(user, signal);
      if (records.length === 0) {
        throw new XApiError("X_API_REQUEST_FAILED", `X account ${user} has no signing keys`);
      }
      this.cacheSigningKeys(user, records);
    }
    chat.setSigningKeys([...this.signingKeys.values()]);
  }

  async cacheKeyEvents(room: string, peer: string, events: string[], signal?: AbortSignal): Promise<void> {
    const chat = this.requireChat();
    const check = () => {
      const res = chat.decryptEvents({ events });
      return (
        Object.keys(res.errors ?? {}).length === 0 &&
        Object.keys(res.unverifiedKeyChanges ?? {}).length === 0 &&
        Object.keys(res.undecryptableKeyChanges ?? {}).length === 0 &&
        Object.keys(res.rejectedSigningKeys ?? {}).length === 0
      );
    };
    let ok = false;
    try {
      ok = check();
    } catch {
      ok = false;
    }
    if (!ok) {
      await this.ensureSigningKeys([this.accountId, peer], true, signal);
      try {
        ok = check();
      } catch {
        ok = false;
      }
      if (!ok) throw new UnverifiedEventError("X conversation key signature could not be verified");
    }
    this.keyRooms.add(room);
  }

  async loadConversationKeys(room: string, peer: string, signal?: AbortSignal): Promise<void> {
    await this.ensureSigningKeys([this.accountId, peer], false, signal);
    const keys = await this.api.getConversationKeyEvents(room, signal);
    if (keys.length === 0) {
      throw new XApiError("X_API_REQUEST_FAILED", "No verified conversation key events available");
    }
    await this.cacheKeyEvents(room, peer, keys, signal);
  }

  async decryptMessageEvent(
    room: string,
    peer: string,
    encodedEvent: string,
    keyChangeEvent?: string,
    signal?: AbortSignal,
  ): Promise<DecryptedMessage | null> {
    const chat = this.requireChat();
    await this.ensureSigningKeys([this.accountId, peer], false, signal);
    if (keyChangeEvent) {
      await this.cacheKeyEvents(room, peer, [keyChangeEvent], signal);
    }

    let event: ReturnType<ServerChat["decryptEvent"]>;
    try {
      event = chat.decryptEvent({ eventB64: encodedEvent });
    } catch {
      if (!this.keyRooms.has(room)) {
        await this.loadConversationKeys(room, peer, signal);
      }
      await this.ensureSigningKeys([this.accountId, peer], true, signal);
      try {
        event = chat.decryptEvent({ eventB64: encodedEvent });
      } catch {
        throw new UnverifiedEventError("X message signature or ciphertext verification failed");
      }
    }

    if (event.type !== "message") return null;
    if (
      !event.verified ||
      typeof event.senderId !== "string" ||
      (event.senderId !== peer && event.senderId !== this.accountId) ||
      typeof event.conversationId !== "string" ||
      canonicalRoom(event.conversationId) !== room ||
      typeof event.id !== "string" ||
      !SAFE_EVENT_ID.test(event.id)
    ) {
      throw new UnverifiedEventError("X message metadata verification failed");
    }

    const content = event.content as Record<string, any> | undefined;
    const text = typeof content?.text === "string" ? content.text : "";
    const links = extractLinks(content?.attachments ?? (event as Record<string, any>).attachments);
    const reply = extractReply(content?.replyingToPreview, event.id);
    const createdAtMsec = typeof event.createdAtMsec === "number" ? event.createdAtMsec : Number(event.createdAtMsec);
    if ((!text && links.length === 0) || !Number.isSafeInteger(createdAtMsec)) return null;

    const summaryParts: string[] = [];
    if (reply.summary) summaryParts.push(reply.summary);
    if (text && links.length > 0) summaryParts.push(`附件: ${links.map((item) => item.link_url).join(" ")}`);

    return {
      id: event.id,
      senderId: event.senderId,
      conversationId: room,
      createdAtMsec,
      text,
      link: !text && links.length > 0 ? links[0] : undefined,
      replyTo: reply.replyTo,
      summary: summaryParts.length > 0 ? summaryParts.join("\n").slice(0, 4096) : undefined,
    };
  }

  async encryptTextMessage(
    room: string,
    peer: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<{
    message_id: string;
    encoded_message_create_event: string;
    encoded_message_event_signature: string;
  }> {
    const chat = this.requireChat();
    if (!this.keyRooms.has(room)) {
      await this.loadConversationKeys(room, peer, signal);
    }
    const entities = extractUrlEntities(text);
    const payload = chat.encryptMessage({
      conversationId: room.replaceAll("-", ":"),
      text,
      entities: entities.length > 0 ? entities : undefined,
    });
    return {
      message_id: payload.messageId,
      encoded_message_create_event: payload.encodedMessageCreateEvent,
      encoded_message_event_signature: payload.encodedMessageEventSignature,
    };
  }
}
