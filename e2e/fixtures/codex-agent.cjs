const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const root = path.dirname(process.argv[1]);
const trace = (x) => fs.appendFileSync(path.join(root, "codex-trace.jsonl"), JSON.stringify({ ...x, pid: process.pid }) + "\n");
const emit = (x) => process.stdout.write(JSON.stringify(x) + "\n");
const threads = new Map();
const active = new Map();
let seq = 0;
let mcpID = 100;

function mcpURL() {
  for (const value of process.argv) {
    if (value.startsWith("mcp_servers.aicat.url=")) return JSON.parse(value.slice("mcp_servers.aicat.url=".length));
  }
  throw Error("missing aicat MCP URL");
}

async function tool(thread, name, args, token) {
  trace({ kind: "mcp_call", name, arguments: args });
  let status = 0;
  let payload = null;
  try {
    const prefix = "mcp_servers.aicat.http_headers.";
    const headers = {
      ...Object.fromEntries(Object.entries(threads.get(thread).config)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key.slice(prefix.length), value])),
      ...(token ? { Authorization: "Bearer " + token } : {}),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    const init = await fetch(mcpURL(), {
      method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpID, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "xchat-e2e", version: "1" } } }),
    });
    await init.text();
    const response = await fetch(mcpURL(), {
      method: "POST",
      headers: { ...headers, "Mcp-Session-Id": init.headers.get("mcp-session-id") },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpID, method: "tools/call", params: { name, arguments: args } }),
    });
    status = response.status;
    payload = await response.json().catch(() => null);
  } catch (error) {
    payload = { error: String(error) };
  }
  const ok = status === 200 && !payload?.error && !payload?.result?.isError;
  const result = ok ? (payload.result.structuredContent ?? JSON.parse(payload.result.content[0].text)) : null;
  trace({ kind: "mcp_result", name, status, ok, result, payload: ok ? undefined : payload });
  return result;
}

function finish(thread) {
  const turn = active.get(thread);
  if (!turn) return;
  emit({
    method: "item/completed",
    params: {
      threadId: thread,
      turnId: turn.id,
      item: { type: "agentMessage", id: "ordinary", phase: "final_answer", text: "ordinary output must not be forwarded" },
    },
  });
  emit({ method: "turn/completed", params: { threadId: thread, turn: { id: turn.id, status: "completed" } } });
  active.delete(thread);
}

async function processTurn(thread) {
  const turn = active.get(thread);
  if (!turn) return;
  const message = turn.messages.at(-1);
  const content = message.text.content;
  if (content === "forged-target") {
    await tool(thread, "messages_send", { target_room_id: "not-a-room", text: "forged" });
    return finish(thread);
  }
  if (content === "auth-error") {
    await tool(thread, "messages_send", { target_room_id: turn.room, text: "自动回复 " + content }, "wrong-token");
    return finish(thread);
  }
  await tool(thread, "fixture_identity", {});
  await tool(thread, "messages_send", { target_room_id: turn.room, text: "自动回复 " + content });
  finish(thread);
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  const p = m.params;
  trace(m);
  if (!m.method) return;
  if (m.method === "initialize") return emit({ id: m.id, result: { userAgent: "fixture" } });
  if (m.method === "initialized") return;
  if (m.method === "model/list") {
    return emit({ id: m.id, result: { data: [{ model: "fixture", displayName: "Fixture", isDefault: true }], nextCursor: null } });
  }
  if (["thread/start", "thread/resume"].includes(m.method)) {
    if (!p.developerInstructions || !p.developerInstructions.includes("context/messages.log")) {
      throw Error("missing message log policy");
    }
    const identity = /^roomid: ([0-9a-f]{64})$/.exec(p.developerInstructions.split("\n", 1)[0]);
    if (!identity) throw Error("missing stable Room ID in thread instructions");
    const id = p.threadId || "thread-" + process.pid + "-" + ++seq;
    threads.set(id, { ...p, roomID: identity[1] });
    return emit({ id: m.id, result: { thread: { id }, model: p.model || "fixture" } });
  }
  if (m.method === "turn/start") {
    const { trigger_messages: messages } = JSON.parse(p.input[0].text);
    const thread = threads.get(p.threadId);
    const history = fs.readFileSync(path.join(thread.cwd, "context/messages.log"), "utf8").trim().split("\n").map(JSON.parse);
    if (history.some((row) => row.event || row.status || !row.msgid)) throw Error("history is not plain platform messages");
    for (const message of messages) {
      if (!history.some((row) => row.msgid === message.msgid)) throw Error("trigger missing from history");
    }
    const id = "turn-" + ++seq;
    active.set(p.threadId, { id, messages, room: thread.roomID });
    emit({ id: m.id, result: { turn: { id } } });
    return setTimeout(() => processTurn(p.threadId), 100);
  }
  if (m.method === "turn/steer") {
    const turn = active.get(p.threadId);
    if (!turn || turn.id !== p.expectedTurnId) return emit({ id: m.id, error: { code: -1, message: "no active turn" } });
    turn.messages.push(...JSON.parse(p.input[0].text).trigger_messages);
    emit({ id: m.id, result: {} });
    return setTimeout(() => processTurn(p.threadId), 100);
  }
  if (m.method === "turn/interrupt") {
    active.delete(p.threadId);
    return emit({ id: m.id, result: {} });
  }
  if (m.method === "thread/unsubscribe") {
    threads.delete(p.threadId);
    return emit({ id: m.id, result: { status: "unsubscribed" } });
  }
  if (m.id) emit({ id: m.id, result: {} });
});
