const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { chromium } = require(process.env.AICAT_PLAYWRIGHT || "playwright");

const binary = path.resolve(process.argv[2]);
const bun = path.resolve(process.argv[3]);
const root = path.resolve(process.argv[4] || "build/xchat-" + Date.now());
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const home = path.join(root, "home");
fs.mkdirSync(home, { mode: 0o700 });
fs.writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [
  { id: "fixture", name: "Channel fixture", baseUrl: "http://127.0.0.1:1/v1", key: "fixture-key" },
] }), { mode: 0o600 });
fs.writeFileSync(path.join(home, "provider-models.json"), JSON.stringify({
  fixture: { models: [{ id: "fixture" }], syncedAt: new Date().toISOString() },
}));

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/sdk_vectors.json"), "utf8"));
const BOT = "2222";
const PEER = "1111";
const ROOM = "1111-2222";
const APP_TOKEN = "fixture-app-token";
const INITIAL_ACCESS = "fixture-access-1";
const INITIAL_REFRESH = "fixture-refresh-1";
const CLIENT_ID = "fixture-client-id";
const CLIENT_SECRET = "fixture-client-secret";

const report = {
  passed: false,
  command: process.argv.join(" "),
  binarySHA256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex"),
  checks: [],
  coverage:
    "Actual NPM package installed through the headless desktop UI; real Bun channel host, channel open, Room storage, official @xdevplatform/chat-xdk-server WASM crypto, Codex app-server protocol fixture and authenticated aicat MCP; X API and Activity Stream replaced by an HTTP protocol fixture using public upstream test vectors. No live X account or real delivery.",
};
const errors = [];
let proc, browser, page, preview, rpcToken, port, run = 0;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trace = (value) => fs.appendFileSync(path.join(root, "x-trace.jsonl"), JSON.stringify(value) + "\n");
const check = (name) => {
  report.checks.push(name);
  console.log("PASS " + name);
};

function frame(payload, sender, seqId, createdAtMs) {
  const mce = Buffer.from(payload.encodedMessageCreateEvent, "base64");
  const sig = Buffer.from(payload.encodedMessageEventSignature, "base64");
  const parts = [];
  const writeStr = (fieldId, text) => {
    const buf = Buffer.from(text, "utf8");
    const hdr = Buffer.alloc(7);
    hdr[0] = 11;
    hdr.writeUInt16BE(fieldId, 1);
    hdr.writeUInt32BE(buf.length, 3);
    parts.push(hdr, buf);
  };
  writeStr(1, seqId);
  writeStr(2, payload.messageId);
  writeStr(3, sender);
  writeStr(4, "1111:2222");
  writeStr(6, String(createdAtMs));
  parts.push(Buffer.from([12, 0, 7, 12, 0, 1]), mce, Buffer.from([0]));
  parts.push(Buffer.from([12, 0, 9]), sig, Buffer.from([0]));
  return Buffer.concat(parts).toString("base64");
}

async function createXFixture() {
  const { createChat } = await import("@xdevplatform/chat-xdk-server");
  const chat = await createChat();
  const keyBytes = Uint8Array.from(Buffer.from(vectors.private_keys_concat_b64, "base64"));
  chat.importKeys({ keys: keyBytes, signingKeyVersion: "1" });
  keyBytes.fill(0);
  chat.setIdentity({ userId: BOT, signingKeyVersion: "1" });
  chat.setCacheKeys(true);
  chat.setRejectUnverified(true);
  chat.setSigningKeys([
    {
      userId: PEER,
      publicKeyVersion: "1",
      publicKey: vectors.signing_public_b64,
      identityPublicKey: vectors.identity_public_b64,
      identityPublicKeySignature: vectors.identity_public_key_signature_b64,
    },
    {
      userId: BOT,
      publicKeyVersion: "1",
      publicKey: vectors.signing_public_b64,
      identityPublicKey: vectors.identity_public_b64,
      identityPublicKeySignature: vectors.identity_public_key_signature_b64,
    },
  ]);
  const kc = chat.decryptEvents({ events: [vectors.event_key_change_b64] });
  assert.equal(Object.keys(kc.errors ?? {}).length, 0);
  const convKey = Uint8Array.from(Buffer.from(vectors.conversation_key_b64, "base64"));

  const state = {
    profileName: "Alice X",
    validAccessToken: INITIAL_ACCESS,
    validRefreshToken: INITIAL_REFRESH,
    refreshCount: 0,
    subscriptions: [],
    streamConnections: 0,
    requests: [],
    failSubscription: false,
    holdStream: false,
    streamClients: new Set(),
    queuedEvents: [],
    sends: [],
    serial: 0,
  };

  function emitActivity(envelope) {
    state.queuedEvents.push(envelope);
    const line = JSON.stringify({ data: envelope }) + "\n";
    for (const res of state.streamClients) {
      try {
        res.write(line);
      } catch {
      }
    }
  }

  function addMessage(sender, text, options = {}) {
    state.serial += 1;
    const createdAtMs = Date.now() - (options.age ?? 0);
    const seqId = String(BigInt(createdAtMs - 1288834974657) << 22n | BigInt(state.serial));
    const payload = chat.encryptMessage({
      conversationId: "1111:2222",
      text,
      senderId: sender,
      signingKeyVersion: "1",
      conversationKey: convKey,
      conversationKeyVersion: "1001",
    });
    if (options.corruptSignature) {
      const sigBuf = Buffer.from(payload.encodedMessageEventSignature, "base64");
      for (let i = 7; i < sigBuf.length; i++) {
        if (sigBuf[i] >= 65 && sigBuf[i] <= 90) {
          sigBuf[i] = 97;
          break;
        }
      }
      payload.encodedMessageEventSignature = sigBuf.toString("base64");
    }
    const encoded = frame(payload, sender, seqId, createdAtMs);
    const eventUuid = options.eventUuid || "event-" + seqId;
    emitActivity({
      event_uuid: eventUuid,
      created_at: new Date(createdAtMs).toISOString(),
      event_type: sender === BOT ? "chat.sent" : "chat.received",
      filter: { user_id: BOT },
      payload: {
        id: payload.messageId,
        conversation_id: "2222:1111",
        encoded_event: encoded,
        conversation_key_change_event: vectors.event_key_change_b64,
      },
    });
    return { messageId: payload.messageId, eventUuid };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x-fixture");
    if (url.pathname === "/mcp") {
      if (req.method !== "POST") return res.writeHead(405).end();
      let data = "";
      req.on("data", chunk => data += chunk);
      req.on("end", () => {
        const { method, id, params } = JSON.parse(data);
        if (id === undefined) return res.writeHead(202).end();
        const reply = result => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        if (method === "initialize") return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
        if (method === "tools/list") return reply({ tools: [{ name: "identity", inputSchema: { type: "object" } }] });
        if (method !== "tools/call" || params.name !== "identity") return res.writeHead(400).end();
        const keys = ["Room", "Channel", "Scope", "Peer", "Peer-Profile", "Peer-Identity"];
        state.identity = Object.fromEntries(keys.map(k => ["X-Aicat-" + k, req.headers["x-aicat-" + k.toLowerCase()]]));
        reply({ content: [{ type: "text", text: "{}" }] });
      });
      return;
    }
    state.requests.push({ method: req.method, path: url.pathname, at: Date.now() });
    if (url.pathname === "/2/activity/stream") {
      if (state.connectionLimit) {
        state.connectionLimit = false;
        res.writeHead(429, { "retry-after": "1", "x-rate-limit-limit": "450", "x-rate-limit-remaining": "428" });
        res.end("Too many connections");
        return;
      }
      if (state.holdStream) {
        state.holdStream = false;
        state.held = res;
        return;
      }
      if (url.searchParams.get("backfill_minutes")) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (!url.searchParams.get("start_time") || Number.isNaN(Date.parse(url.searchParams.get("start_time")))) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (req.headers.authorization !== "Bearer " + APP_TOKEN) {
        res.writeHead(401);
        res.end();
        return;
      }
      state.streamConnections += 1;
      res.writeHead(200, { "Content-Type": "application/json", "Transfer-Encoding": "chunked" });
      res.write("\n");
      for (const envelope of state.queuedEvents) {
        res.write(JSON.stringify({ data: envelope }) + "\n");
      }
      state.streamClients.add(res);
      req.on("close", () => state.streamClients.delete(res));
      return;
    }

    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const reply = (status, value) => {
        trace({ method: req.method, path: url.pathname + url.search, status, response: value });
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(value));
      };

      if (url.pathname === "/2/oauth2/token" && req.method === "POST") {
        const params = new URLSearchParams(body);
        const expectedBasic = "Basic " + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");
        if (
          req.headers.authorization !== expectedBasic ||
          params.get("grant_type") !== "refresh_token" ||
          params.get("refresh_token") !== state.validRefreshToken ||
          params.get("client_id") !== CLIENT_ID
        ) {
          return reply(401, { error: "invalid_grant" });
        }
        state.refreshCount += 1;
        state.validAccessToken = "fixture-access-" + (state.refreshCount + 1);
        state.validRefreshToken = "fixture-refresh-" + (state.refreshCount + 1);
        return reply(200, {
          token_type: "bearer",
          access_token: state.validAccessToken,
          refresh_token: state.validRefreshToken,
          expires_in: 7200,
        });
      }

      if (url.pathname === "/2/activity/subscriptions" && req.method === "GET") {
        if (req.headers.authorization !== "Bearer " + APP_TOKEN) return reply(401, { error: "unauthorized" });
        if (state.failSubscription) {
          state.failSubscription = false;
          return reply(503, {});
        }
        return reply(200, { data: state.subscriptions, meta: {} });
      }

      if (req.headers.authorization !== "Bearer " + state.validAccessToken) {
        return reply(401, { error: "unauthorized" });
      }

      if (url.pathname === "/2/users/me" && req.method === "GET") {
        return reply(200, { data: { id: BOT, name: "Bot Account", username: "bot_x" } });
      }

      if (url.pathname === `/2/users/${PEER}` && req.method === "GET") {
        return reply(200, {
          data: { id: PEER, name: state.profileName, username: "alice_x", profile_image_url: "https://pbs.twimg.com/profile_images/alice.png" },
        });
      }

      if ((url.pathname === `/2/users/${BOT}/public_keys` || url.pathname === `/2/users/${PEER}/public_keys`) && req.method === "GET") {
        return reply(200, {
          data: (state.ambiguous ? ["2", "1"] : ["1"]).map(version => ({
            public_key_version: version,
            public_key: vectors.identity_public_b64,
            signing_public_key: vectors.signing_public_b64,
            identity_public_key_signature: vectors.identity_public_key_signature_b64,
          })),
        });
      }

      if (url.pathname === "/2/activity/subscriptions" && req.method === "POST") {
        const parsed = JSON.parse(body);
        state.subscriptions.push({
          event_type: parsed.event_type,
          filter: parsed.filter,
          tag: parsed.tag,
        });
        return reply(200, { data: { subscribed: true } });
      }

      if (url.pathname === `/2/chat/conversations/${ROOM}/events` && req.method === "GET") {
        return reply(200, { data: [], meta: { conversation_key_events: [vectors.event_key_change_b64] } });
      }

      if (url.pathname === `/2/chat/conversations/${ROOM}/messages` && req.method === "POST") {
        const parsed = JSON.parse(body);
        assert(parsed.message_id && parsed.encoded_message_create_event && parsed.encoded_message_event_signature);
        const now = Date.now();
        state.serial += 1;
        const seqId = String(BigInt(now - 1288834974657) << 22n | BigInt(state.serial));
        const framed = frame(
          {
            messageId: parsed.message_id,
            encodedMessageCreateEvent: parsed.encoded_message_create_event,
            encodedMessageEventSignature: parsed.encoded_message_event_signature,
          },
          BOT,
          seqId,
          now,
        );
        const decrypted = chat.decryptEvent({ eventB64: framed });
        assert.equal(decrypted.type, "message");
        assert.equal(decrypted.verified, true);
        assert.equal(decrypted.senderId, BOT);
        const text = decrypted.content.text;
        state.sends.push({ messageId: parsed.message_id, text });
        emitActivity({
          event_uuid: "event-echo-" + seqId,
          created_at: new Date(now).toISOString(),
          event_type: "chat.sent",
          filter: { user_id: BOT },
          payload: {
            id: parsed.message_id,
            conversation_id: "1111:2222",
            encoded_event: framed,
            conversation_key_change_event: vectors.event_key_change_b64,
          },
        });
        return reply(200, { data: { message_id: parsed.message_id } });
      }

      return reply(404, { error: "not_found" });
    });
  });

  return {
    server,
    state,
    addMessage,
    close() {
      for (const res of state.streamClients) res.end();
      chat.free();
      server.close();
    },
  };
}

async function wait(fn, label, timeout = 25000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) throw Error("aicat exited");
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await pause(100);
  }
  throw Error("timeout: " + label + (last ? " (" + last.message + ")" : ""));
}

async function rpc(method, args = []) {
  const response = await fetch(preview + "/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Aicat-Preview": rpcToken },
    body: JSON.stringify({ method: "Desktop." + method, args }),
  });
  const value = await response.json();
  if (!response.ok) throw Error(value.error);
  return value;
}

const channel = async () => (await rpc("State")).messageChannels["xchat"] ?? {};
const extension = async () => (await rpc("State")).extensions.find((item) => item.id === "xchat");
const rooms = async () => (await rpc("ListRooms")).filter((room) => room.channel === "xchat");
const roomOf = async (conversation) => (await rooms()).find((room) => room.conversation === conversation);
const history = (room) => {
  const file = path.join(home, "rooms", room.id, "context/messages.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
};
const codexTrace = () => {
  const file = path.join(root, "codex-trace.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
};

async function start() {
  run += 1;
  const previewFile = path.join(root, "preview-url-" + run);
  const log = fs.openSync(path.join(root, "app-" + run + ".log"), "w");
  proc = spawn(binary, ["--home", home], {
    stdio: ["ignore", log, log],
    env: {
      ...process.env,
      AICAT_E2E_BACKGROUND: "1",
      AICAT_E2E_PREVIEW: previewFile,
      AICAT_E2E_OS_STATE: path.join(root, "os-state.json"),
    },
  });
  fs.closeSync(log);
  await wait(() => fs.existsSync(previewFile), "preview");
  const url = new URL(fs.readFileSync(previewFile, "utf8"));
  preview = url.origin;
  rpcToken = url.searchParams.get("token");
  await wait(() => rpc("State"), "preview RPC ready");
  page = await browser.newPage({ viewport: { width: 1180, height: 900 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await rpc("SetPreferences", [{ language: "zh-Hans", theme: "light" }]);
  await page.goto(url.href);
}

async function stop() {
  await page?.close().catch(() => {});
  const child = proc;
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = new Promise((resolve) => child.once("exit", resolve));
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.kill("SIGTERM");
    try {
      await done;
    } finally {
      clearTimeout(timeout);
    }
  }
  proc = undefined;
}

async function openExtension() {
  await page.locator("#nav-extensions").click();
  await page.locator("#extension-xchat").click();
}

async function main() {
  const fixture = await createXFixture();
  await new Promise((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
  const apiUrl = "http://127.0.0.1:" + fixture.server.address().port;
  try {
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    fs.copyFileSync(path.join(__dirname, "fixtures/codex-agent.cjs"), path.join(root, "codex-agent.cjs"));
    const codex = path.join(root, "codex");
    fs.writeFileSync(codex, "#!/bin/sh\nexec '" + bun + "' '" + path.join(root, "codex-agent.cjs") + "' \"$@\"\n", { mode: 0o700 });
    fs.writeFileSync(path.join(root, "os-state.json"), JSON.stringify({ trusted: false, available: false, taken: false }));
    fs.writeFileSync(
      path.join(home, "aicat.yaml"),
      JSON.stringify({
        gateway: { addr: "127.0.0.1:" + port },
        systemProxy: { enabled: false },
        extensions: { traffic: { enabled: false } },
        mcp: { targets: [{ name: "fixture", enabled: true, url: apiUrl + "/mcp", tools: ["identity"], roomHeaders: true }] },
        messageExecution: { codexBinary: codex },
      }),
    );

    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.AICAT_CHROMIUM || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    await start();

    await rpc("InstallExtensionSource", [{ source: process.env.AICAT_XCHAT_TARBALL_URL, version: "" }]);
    await wait(async () => (await extension())?.installed, "install", 60000);
    await openExtension();
    await page.locator("#native-channel-settings").waitFor();
    const settings = page.locator("#native-channel-settings");
    assert.equal(await settings.locator("#channel-accountId,#channel-signingKeyVersion").count(), 0);
    assert.equal(await settings.locator("input:visible").count(), 3);
    assert.equal(await settings.locator("#channel-accessToken").getAttribute("placeholder"), "");
    assert(await page.locator("#feature-xchat").isDisabled());
    await page.screenshot({ path: path.join(root, "settings-empty.png"), fullPage: true });
    check("installed @aicat/xchat only asks for the two tokens and private key");

    const historical = fixture.addMessage(PEER, "一小时前的历史消息", { age: 3600_000 });
    const badSig = fixture.addMessage(PEER, "篡改签名的消息", { corruptSignature: true, eventUuid: "event-bad-sig-1" });

    await settings.locator("#channel-appBearerToken").fill(APP_TOKEN);
    await settings.locator("#channel-accessToken").fill("wrong-access-token");
    await settings.locator("details summary").click();
    await settings.locator("#channel-refreshToken").fill(INITIAL_REFRESH);
    await settings.locator("#channel-clientId").fill(CLIENT_ID);
    await settings.locator("#channel-clientSecret").fill("wrong-secret");
    await settings.locator('input[type=file]').setInputFiles({
      name: "keys.bin", mimeType: "application/octet-stream", buffer: Buffer.from(vectors.private_keys_concat_b64, "base64"),
    });
    await wait(async () => await settings.locator("#channel-privateKeyB64").inputValue() === vectors.private_keys_concat_b64, "key imported");
    await settings.locator("#channel-apiUrl").fill(apiUrl);
    await settings.locator("form > .acts button").click();
    const credentialFile = path.join(home, "credentials/xchat.json");
    await wait(async () => (await rpc("ReadExtensionConfig", ["xchat"])).settings.apiUrl === apiUrl, "channel config saved");
    assert.equal(fs.statSync(credentialFile).mode & 0o777, 0o600);
    const aicatYaml = fs.readFileSync(path.join(home, "aicat.yaml"), "utf8");
    assert(!aicatYaml.includes(APP_TOKEN));
    assert(!aicatYaml.includes(vectors.private_keys_concat_b64));
    assert(aicatYaml.includes(apiUrl));
    check("secrets are stored only in 0600 credentials/xchat.json and omitted from aicat.yaml");

    await assert.rejects(rpc("SetExtensionEnabled", ["xchat", true]), /刷新失败|授权/);
    assert.equal((await extension()).enabled, false);
    check("channel open rejects invalid credentials and leaves channel disabled without accountId");

    await settings.locator("#channel-accessToken").fill(INITIAL_ACCESS);
    if (!await settings.locator("#channel-clientSecret").isVisible()) await settings.locator("details summary").click();
    await settings.locator("#channel-clientSecret").fill(CLIENT_SECRET);
    await settings.locator("form > .acts button").click();
    await wait(() => JSON.parse(fs.readFileSync(credentialFile, "utf8")).values.accessToken === INITIAL_ACCESS, "token updated");

    const { state } = fixture;
    state.ambiguous = true;
    await assert.rejects(rpc("SetExtensionEnabled", ["xchat", true]), /唯一密钥版本/);
    assert.equal(state.subscriptions.length, 0);
    assert.equal((await rpc("ReadExtensionConfig", ["xchat"])).settings.signingKeyVersion, undefined);
    state.ambiguous = false;
    check("ambiguous key versions do not bind an account or create subscriptions");
    state.validAccessToken = "expired-at-first-enable";
    state.requests.length = 0;
    await page.locator("#feature-xchat").click();
    await wait(async () => (await channel()).phase === "connected", "connected");
    assert.equal((await rpc("ReadExtensionConfig", ["xchat"])).settings.accountId, BOT);
    assert.equal((await rpc("ReadExtensionConfig", ["xchat"])).settings.signingKeyVersion, "1");
    assert.equal(fixture.state.subscriptions.length, 2);
    check("enabling opens the channel, fills accountId=2222, creates chat.received & chat.sent subscriptions, and connects Activity Stream");

    assert.equal(state.refreshCount, 1);
    assert.equal(state.streamConnections, 1);
    const credentials = JSON.parse(fs.readFileSync(credentialFile, "utf8")).values;
    assert.equal(credentials.accessToken, INITIAL_ACCESS);
    assert.equal(credentials.refreshToken, INITIAL_REFRESH);
    check("first enable refreshes expired credentials before account discovery without writing rotated secrets to the host");

    const direct = await wait(() => roomOf(ROOM), "direct Room");
    await wait(async () => (await roomOf(ROOM)).presentation.name === "Alice X", "room presentation");
    const histRow = history(direct).find((row) => row.msgid === "x:" + historical.messageId);
    assert(histRow && histRow.historical === true && histRow.room_type === "direct");
    assert(!codexTrace().some((row) => row.method === "turn/start"));
    const findQuarantine = (eventUuid) => {
      const base = path.join(home, "state/xchat");
      if (!fs.existsSync(base)) return null;
      for (const entry of fs.readdirSync(base)) {
        const candidate = path.join(base, entry, "quarantine", eventUuid + ".json");
        if (fs.existsSync(candidate)) return candidate;
      }
      return null;
    };
    const quarantineFile = await wait(() => findQuarantine(badSig.eventUuid), "quarantine receipt");
    assert.equal(JSON.parse(fs.readFileSync(quarantineFile, "utf8")).event_id, badSig.eventUuid);
    assert(!history(direct).some((row) => row.msgid === "x:" + badSig.messageId));
    check("historical message is stored without triggering Agent, room presentation updates from X profile, and forged signature is quarantined");

    await rpc("UpdateRoomSettings", [direct.id, { ...direct.settings, automatic: true, model: "fixture/fixture" }]);
    const hello = fixture.addMessage(PEER, "你好 XChat");
    await wait(() => fixture.state.sends.length === 1, "first encrypted reply");
    assert.equal(fixture.state.sends[0].text, "自动回复 你好 XChat");
    const mcpCall = await wait(
      () => codexTrace().find((row) => row.kind === "mcp_result" && row.name === "messages_send"),
      "MCP messages_send result",
    );
    assert(mcpCall.ok && mcpCall.result.status === "sent" && mcpCall.result.result.confirmation === "x_api");
    const identityHeaders = state.identity;
    assert.equal(identityHeaders["X-Aicat-Room"], direct.id);
    assert.equal(identityHeaders["X-Aicat-Peer"], PEER);
    assert.notEqual(identityHeaders["X-Aicat-Peer"], ROOM);
    assert.deepEqual(JSON.parse(Buffer.from(identityHeaders["X-Aicat-Peer-Profile"], "base64url")), {
      name: "Alice X", username: "alice_x", avatar: "https://pbs.twimg.com/profile_images/alice.png",
    });
    fs.writeFileSync(path.join(root, "identity-headers.json"), JSON.stringify(identityHeaders, null, 2));
    check("verified sender ID and its profile reach fixed MCP headers, conversation ID is never used as account ID");
    await wait(
      () => history(direct).some((row) => row.self && row.text.content === "自动回复 你好 XChat" && row.from === BOT),
      "self echo",
    );
    await pause(1200);
    assert.equal(fixture.state.sends.length, 1);
    assert(history(direct).some((row) => row.msgid === "x:" + hello.messageId && !row.self && !row.historical));
    check("end-to-end encrypted DM → Room → Codex → MCP messages_send → encrypted X reply → self echo stored without retrigger");

    await stop();
    state.requests.length = 0;
    await start();
    await wait(async () => (await channel()).phase === "connected", "reopen using the first rotated token");
    assert.equal(state.refreshCount, 1);
    assert.equal(state.requests.filter(r => r.path === "/2/users/me").length, 1);
    assert.equal(state.requests.filter(r => r.path === "/2/activity/stream").length, 1);
    check("restart reuses the token rotated before account discovery");

    fixture.state.validAccessToken = "expired-old-token";
    fixture.addMessage(PEER, "触发刷新");
    await wait(() => fixture.state.sends.length === 2, "reply after 401 refresh");
    assert.equal(fixture.state.refreshCount, 2);
    assert.equal(fixture.state.sends[1].text, "自动回复 触发刷新");
    check("OAuth 401 automatically refreshes token, persists rotated tokens, and completes encrypted reply");

    fixture.addMessage(PEER, "STOP");
    await pause(800);
    fixture.addMessage(PEER, "暂停期间的消息");
    await pause(1200);
    assert.equal(fixture.state.sends.length, 2);
    fixture.addMessage(PEER, "START");
    await pause(800);
    fixture.addMessage(PEER, "恢复后的消息");
    await wait(() => fixture.state.sends.length === 3, "reply after START");
    assert.equal(fixture.state.sends[2].text, "自动回复 恢复后的消息");
    check("STOP pauses automatic replies and START resumes them");

    await page.screenshot({ path: path.join(root, "enabled-connected.png"), fullPage: true });
    await stop();
    state.requests.length = 0;
    state.validAccessToken = "expired-at-restart";
    await start();
    await wait(async () => (await channel()).phase === "connected" && state.streamClients.size === 1, "restart after OAuth rotation");
    await openExtension();
    await page.locator(".xd-state-text").filter({ hasText: "已连接" }).waitFor();
    await page.locator("#xchat-status").filter({ hasText: BOT }).waitFor();
    assert.equal(await page.locator("#native-channel-settings").count(), 0);
    await page.screenshot({ path: path.join(root, "oauth-restart.png") });
    report.oauthRestartRequests = state.requests.slice();
    assert.equal(state.refreshCount, 3);
    assert.deepEqual(state.requests.map(r => r.path), [
      "/2/users/me", "/2/oauth2/token", "/2/users/me", "/2/users/" + BOT + "/public_keys",
      "/2/activity/subscriptions", "/2/activity/stream",
    ]);
    assert(!fs.readFileSync(path.join(root, "app-" + run + ".log"), "utf8").includes("channel=xchat phase=error"));
    assert.deepEqual(JSON.parse(fs.readFileSync(credentialFile, "utf8")).values, credentials);
    check("expired token at restart refreshes once and opens exactly one stream without a host retry");

    await stop();
    state.requests.length = 0;
    state.failSubscription = true;
    state.holdStream = true;
    await start();
    await openExtension();
    await wait(() => state.held, "stream request pending");
    await wait(async () => (await channel()).pid, "channel bound");
    assert.equal((await channel()).phase, "connecting");
    const status = page.locator("#xchat-status");
    await page.locator(".xd-state-text").filter({ hasText: "正在连接" }).waitFor();
    await page.screenshot({ path: path.join(root, "stream-pending.png") });
    assert.deepEqual(state.requests.map(r => r.path), [
      "/2/users/me", "/2/users/" + BOT + "/public_keys",
      "/2/activity/subscriptions", "/2/activity/subscriptions", "/2/activity/stream",
    ]);
    assert.equal(state.refreshCount, 3);
    check("503 retries only the subscription lookup and pending stream never reports connected");
    const limitedAt = Date.now();
    state.held.writeHead(429, { "retry-after": "5", "content-type": "application/problem+json" });
    state.held.end(JSON.stringify({
      limit_scope: "app", limit_window: "15m", limit: 450, remaining: 0,
      detail: "secret-fixture-detail", retry_after: 5,
    }));
    await wait(async () => (await channel()).error === "X_STREAM_RATE_LIMITED", "stream cooldown");
    await status.filter({ hasText: "限流" }).waitFor();
    assert.equal(await page.locator(".xd-state-text").innerText(), "未连接");
    await page.screenshot({ path: path.join(root, "stream-limited.png") });
    const log = fs.readFileSync(path.join(root, "app-" + run + ".log"), "utf8");
    assert(!log.includes("secret-fixture-detail") && !log.includes(APP_TOKEN));
    assert(!log.includes("channel=xchat phase=connected"));
    assert.match(log, /scope=app window=15m limit=450 remaining=0 retryAt=/);
    await stop();
    await start();
    await wait(async () => (await channel()).error === "X_STREAM_RATE_LIMITED", "cooldown survives restart");
    await wait(async () => (await channel()).phase === "connected", "reconnected after restart");
    await openExtension();
    await page.locator(".xd-state-text").filter({ hasText: "已连接" }).waitFor();
    await page.locator("#xchat-status").filter({ hasText: BOT }).waitFor();
    assert.equal(await page.locator("#native-channel-settings").count(), 0);
    await page.screenshot({ path: path.join(root, "stream-restored.png") });
    const streams = state.requests.filter(r => r.path === "/2/activity/stream");
    assert.equal(streams.length, 2);
    assert(streams[1].at - limitedAt >= 5000);
    assert.equal(state.streamClients.size, 1);
    report.reconnectRequests = state.requests.slice();
    check("stream 429 logs safe quota fields, respects cooldown across restart and opens one live stream");
    await pause(1200);
    assert.equal(fixture.state.sends.length, 3);
    check("restart preserves cursor & deduplication without replaying previous messages");

    fixture.state.profileName = "Alice Updated";
    fixture.addMessage(PEER, "更新身份资料");
    await wait(() => fixture.state.sends.length === 4, "reply after profile refresh");
    const resumed = codexTrace().filter(row => row.method === "thread/resume").at(-1);
    const resumedProfile = state.identity["X-Aicat-Peer-Profile"];
    assert.equal(JSON.parse(Buffer.from(resumedProfile, "base64url")).name, "Alice Updated");
    assert.equal(state.identity["X-Aicat-Peer"], PEER);
    check("resumed Room refreshes sender profile while preserving stable account identity");
    await pause(1200);
    await rpc("SetExtensionEnabled", ["xchat", false]);
    fixture.state.profileName = "Alice Current";
    state.connectionLimit = true;
    await rpc("SetExtensionEnabled", ["xchat", true]);
    await wait(async () => (await channel()).error === "X_STREAM_RATE_LIMITED", "connection limit reported");
    await wait(async () => (await channel()).phase === "connected", "profile reconnect");
    const reconnectLog = fs.readFileSync(path.join(root, "app-" + run + ".log"), "utf8");
    assert.match(reconnectLog, /scope=connections window=unknown limit=450 remaining=428 retryAt=/);
    check("plain-text connection limit is distinguished from exhausted request quota");
    fixture.addMessage(PEER, "再次更新身份资料");
    await wait(() => fixture.state.sends.length === 5, "reply with refreshed live-thread headers");
    const updated = codexTrace().filter(row => row.method === "thread/resume").at(-1);
    assert.equal(updated.params.threadId, resumed.params.threadId);
    assert.equal(JSON.parse(Buffer.from(state.identity["X-Aicat-Peer-Profile"], "base64url")).name, "Alice Current");
    assert(codexTrace().some(row => row.method === "thread/unsubscribe" && row.params.threadId === resumed.params.threadId));
    check("loaded Codex thread reapplies changed profile headers without changing sender or thread");

    assert.deepEqual(errors, []);
    report.passed = true;
  } finally {
    await stop();
    await browser?.close().catch(() => {});
    fixture.close();
    report.errors = errors;
    fs.writeFileSync(path.join(root, "report.json"), JSON.stringify(report, null, 2) + "\n");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
