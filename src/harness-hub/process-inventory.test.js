import test from "node:test";
import assert from "node:assert/strict";
import {
  INVENTORY_LIMIT,
  appsOfChats,
  buildProcessInventory,
  mergeProcessInventory,
  sanitizeInventoryRecord,
} from "./process-inventory.js";

const proc = (overrides = {}) => ({ pid: 100, name: "", path: "", window: false, ...overrides });
const claude = (pid, overrides = {}) => proc({ pid, name: "claude", path: "C:\\tools\\claude.exe", ...overrides });
const session = (overrides = {}) => ({
  key: "claude:s1", harness: "claude", id: "s1", pid: 100, status: "working", updatedAt: 1000, ...overrides,
});
const call = (overrides = {}) => ({
  id: "c1", doing: "building the engine", running: true,
  origin: { harness: "claude", id: "s1", pid: 100 }, sessionKey: "claude:s1", ...overrides,
});
const FOREIGN = "Running externally · activity unavailable";
const RECORD_KEYS = ["description", "harness", "id", "lastSeenAt", "name", "pid", "source", "status"];

test("every matching AI process is a separate sanitized record, including same-harness instances", () => {
  const records = buildProcessInventory({
    processes: [
      claude(101),
      claude(102),
      proc({ pid: 201, name: "codex", path: "C:\\npm\\codex.exe" }),
      proc({ pid: 301, name: "ollama", path: "C:\\ollama\\ollama.exe" }),
      proc({ pid: 401, name: "LM Studio", path: "C:\\Program Files\\LM Studio\\LM Studio.exe", window: true }),
    ],
    isAlive: () => false,
    now: 5000,
  });
  assert.deepEqual(records.map((r) => [r.id, r.pid, r.harness, r.source, r.status, r.name]), [
    ["pid:101", 101, "claude", "foreign", "unknown", "Claude Code"],
    ["pid:102", 102, "claude", "foreign", "unknown", "Claude Code"],
    ["pid:201", 201, "codex", "foreign", "unknown", "OpenAI Codex"],
    ["pid:301", 301, "ollama", "foreign", "unknown", "Ollama"],
    ["pid:401", 401, "lmstudio", "foreign", "unknown", "LM Studio"],
  ]);
  for (const record of records) {
    assert.equal(record.description, FOREIGN);
    assert.equal(record.lastSeenAt, 5000);
    assert.deepEqual(Object.keys(record).sort(), RECORD_KEYS);
  }
});

test("only live hub evidence marks mcp; executable names alone stay foreign or unknown", () => {
  const alive = new Set([101, 900, 700]);
  const records = buildProcessInventory({
    processes: [
      claude(101),
      claude(102),
      proc({ pid: 900, name: "node", path: "/usr/bin/node" }),
      proc({ pid: 700, name: "mystery-ai-wrapper", path: "C:\\tools\\mystery-ai-wrapper.exe" }),
      proc({ pid: 701, name: "CodexHelper", path: "C:\\tools\\CodexHelper.exe", window: true }),
    ],
    sessions: [session({ pid: 101, status: "working" }), session({ key: "claude:node", id: "node", pid: 900, status: "idle" })],
    calls: [
      call({ id: "c1", doing: "building the engine", origin: { harness: "claude", id: "s1", pid: 101 } }),
      call({ id: "c2", doing: "planning", origin: { harness: "claude", id: "node", pid: 900 }, sessionKey: "claude:node" }),
    ],
    isAlive: (pid) => alive.has(pid),
    now: 7000,
  });
  const byPid = new Map(records.map((r) => [r.pid, r]));
  assert.equal(byPid.get(101).source, "mcp");
  assert.equal(byPid.get(101).status, "working");
  assert.equal(byPid.get(101).description, "Working · building the engine · 1 helper");
  assert.equal(byPid.get(102).source, "foreign", "same executable name without evidence is not mcp");
  assert.equal(byPid.get(102).status, "unknown");
  assert.equal(byPid.get(900).source, "mcp", "a node process tied to a live chat pid is mcp");
  assert.equal(byPid.get(900).harness, "claude");
  assert.equal(byPid.get(900).name, "Claude Code");
  assert.equal(byPid.get(900).description, "Working · planning · 1 helper", "a running call makes the chat working");
  assert.equal(byPid.get(700).source, "unknown");
  assert.equal(byPid.get(700).harness, "other");
  assert.equal(byPid.get(700).description, FOREIGN);
  assert.equal(byPid.has(701), false, "helper processes are ignored");

  const dead = buildProcessInventory({
    processes: [claude(101)],
    sessions: [session({ pid: 101 })],
    calls: [call()],
    isAlive: () => false,
    now: 1,
  });
  assert.equal(dead.length, 1);
  assert.equal(dead[0].source, "foreign", "dead pids never count as live hub evidence");
});

test("descriptions reuse sanitized doing text, helper counts and session status", () => {
  const alive = new Set([100, 101, 102]);
  const records = buildProcessInventory({
    processes: [claude(100), claude(101), claude(102)],
    sessions: [
      session({ key: "claude:working", id: "working", pid: 100, status: "working" }),
      session({ key: "claude:helpers", id: "helpers", pid: 101, status: "working" }),
      session({ key: "claude:idle", id: "idle", pid: 102, status: "idle" }),
    ],
    calls: [
      call({ id: "h1", doing: "", origin: { harness: "claude", id: "helpers", pid: 101 }, sessionKey: "claude:helpers" }),
      call({ id: "h2", doing: "", origin: { harness: "claude", id: "helpers", pid: 101 }, sessionKey: "claude:helpers" }),
    ],
    isAlive: (pid) => alive.has(pid),
    now: 10,
  });
  const byPid = new Map(records.map((r) => [r.pid, r]));
  assert.deepEqual([byPid.get(100).status, byPid.get(100).description], ["working", "Working · connected to Hub"]);
  assert.deepEqual([byPid.get(101).status, byPid.get(101).description], ["working", "Working · 2 helpers"]);
  assert.deepEqual([byPid.get(102).status, byPid.get(102).description], ["idle", "Idle · connected to Hub"]);

  const withDoing = buildProcessInventory({
    processes: [claude(100)],
    sessions: [session({ pid: 100, status: "working" })],
    calls: [call({ doing: "line one\nline two\twith   spaces" }), call({ id: "c2", doing: "second" })],
    isAlive: () => true,
    now: 10,
  });
  assert.equal(withDoing[0].description, "Working · second · 2 helpers");
  assert.equal(withDoing[0].status, "working");
});

test("sessions without a pid and calls without a process still appear as connected records", () => {
  const records = buildProcessInventory({
    processes: [],
    sessions: [session({ key: "claude:s1", id: "s1", pid: null, status: "idle" })],
    calls: [
      call({ id: "c1", doing: "planning", origin: { harness: "codex", id: "c9" }, sessionKey: "codex:c9" }),
    ],
    isAlive: () => true,
    now: 500,
  });
  assert.deepEqual(records.map((r) => [r.id, r.pid, r.harness, r.source, r.status, r.description]), [
    ["session:claude:s1", null, "claude", "mcp", "idle", "Idle · connected to Hub"],
    ["session:codex:c9", null, "codex", "mcp", "working", "Working · planning · 1 helper"],
  ]);

  // Once a call supplies a pid for the pid-less session, it is still one record.
  const merged = buildProcessInventory({
    processes: [proc({ pid: 777, name: "node", path: "/usr/bin/node" })],
    sessions: [session({ key: "claude:s1", id: "s1", pid: null, status: "idle" })],
    calls: [call({ origin: { harness: "claude", id: "s1", pid: 777 }, sessionKey: "claude:s1" })],
    isAlive: () => true,
    now: 600,
  });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].pid, 777);
  assert.equal(merged[0].source, "mcp");
});

test("deduplicates by pid, filters desktop helpers, and handles external GUI processes", () => {
  const claudeApp = "C:\\Program Files\\WindowsApps\\Claude_19\\app\\Claude.exe";
  const records = buildProcessInventory({
    processes: [
      proc({ pid: 10, name: "Claude", path: claudeApp, window: false }),
      proc({ pid: 11, name: "Claude", path: claudeApp, window: true }),
      proc({ pid: 20, name: "Cursor", path: "C:\\Apps\\Cursor\\Cursor.exe", window: false }),
      proc({ pid: 21, name: "Cursor", path: "C:\\Apps\\Cursor\\Cursor.exe", window: true }),
      proc({ pid: 22, name: "Cursor", path: "C:\\Apps\\Cursor\\Cursor.exe", window: false }),
      proc({ pid: 30, name: "Windsurf", path: "C:\\Apps\\Windsurf\\Windsurf.exe", window: false }),
      proc({ pid: 31, name: "Windsurf", path: "C:\\Apps\\Windsurf\\Windsurf.exe", window: false }),
      claude(40),
      claude(40, { window: true }),
    ],
    isAlive: () => false,
    now: 1,
  });
  assert.deepEqual(records.map((r) => [r.pid, r.harness]), [
    [11, "claude"], [40, "claude"], [21, "cursor"], [30, "windsurf"],
  ], "tray-only Claude is hidden, one Cursor window process is kept, tray-only Windsurf has one representative, and pid 40 is deduplicated");
});

test("prompts, transcripts, command lines and paths never appear in records", () => {
  const records = buildProcessInventory({
    processes: [{
      pid: 100, name: "claude", path: "C:\\Users\\me\\secret-folder\\claude.exe", window: false,
      commandLine: "claude --api-key SECRET_TOKEN", argv: ["--token", "SECRET_TOKEN"],
    }],
    sessions: [{
      ...session({ pid: 100 }),
      prompt: "SECRET PROMPT", transcript: "C:\\secret\\transcript.jsonl", title: "SECRET TITLE",
    }],
    calls: [{
      ...call(),
      info: { prompt: "SECRET CALL PROMPT", transcript: "C:\\secret\\call.jsonl", command: "SECRET COMMAND" },
      items: [{ text: "SECRET TRANSCRIPT" }],
    }],
    isAlive: () => true,
    now: 42,
  });
  const text = JSON.stringify(records);
  for (const secret of ["SECRET", "secret-folder", "transcript.jsonl", "commandLine", "argv", "items", "path"]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(records[0].source, "mcp");
  assert.deepEqual(Object.keys(records[0]).sort(), [...RECORD_KEYS, "chats"].sort());
});

test("the inventory is bounded and keeps connected instances first", () => {
  const processes = [];
  for (let pid = 1; pid <= 90; pid += 1) processes.push(claude(pid));
  const records = buildProcessInventory({
    processes,
    sessions: [session({ pid: 90, id: "s90", key: "claude:s90", status: "working" })],
    isAlive: () => true,
    now: 100,
  });
  assert.equal(records.length, INVENTORY_LIMIT);
  assert.equal(records[0].pid, 90);
  assert.equal(records[0].source, "mcp");
  assert.equal(new Set(records.map((r) => r.pid)).size, INVENTORY_LIMIT);
  assert.equal(records.every((r) => r.pid !== null), true);
  const smaller = buildProcessInventory({ processes, isAlive: () => false, limit: 5 });
  assert.equal(smaller.length, 5);
});

test("merging restored inventory keeps live records first and drops stale, dead or unverified mcp entries", () => {
  const live = [{
    id: "pid:1", pid: 1, harness: "claude", name: "Claude Code", source: "mcp", status: "working",
    description: "Working · connected to Hub", lastSeenAt: 1000,
  }];
  const cached = [
    { id: "pid:2", pid: 2, harness: "ollama", name: "Ollama", source: "foreign", status: "unknown", description: FOREIGN, lastSeenAt: 900, commandLine: "SECRET" },
    { id: "pid:3", pid: 3, harness: "claude", name: "Claude Code", source: "foreign", status: "unknown", description: FOREIGN, lastSeenAt: 900 },
    { id: "pid:4", pid: 4, harness: "codex", name: "OpenAI Codex", source: "foreign", status: "unknown", description: FOREIGN, lastSeenAt: 100 },
    { id: "pid:1", pid: 1, harness: "claude", name: "Claude Code", source: "foreign", status: "unknown", description: FOREIGN, lastSeenAt: 900 },
    { id: "pid:5", pid: 5, harness: "claude", name: "Claude Code", source: "mcp", status: "working", description: "Working · old", lastSeenAt: 900 },
    { id: "pid:6", pid: 6, harness: "claude", name: "Claude Code", source: "foreign", status: "unknown", description: FOREIGN },
  ];
  const merged = mergeProcessInventory(live, cached, {
    isAlive: (pid) => pid !== 3,
    now: 1000,
    maxAgeMs: 500,
  });
  assert.deepEqual(merged.map((r) => r.pid), [1, 2]);
  assert.equal(merged[0].source, "mcp");
  assert.equal(merged[1].source, "foreign");
  assert.deepEqual(Object.keys(merged[1]).sort(), RECORD_KEYS);
  assert.equal(JSON.stringify(merged).includes("SECRET"), false);
});

test("sanitizeInventoryRecord validates fields and strips everything else", () => {
  const clean = sanitizeInventoryRecord({
    id: "pid:9", pid: 9, harness: "claude", name: "Claude Code", source: "foreign", status: "unknown",
    description: "x".repeat(300), lastSeenAt: 123, commandLine: "SECRET", path: "C:\\secret\\claude.exe",
  });
  assert.deepEqual(Object.keys(clean).sort(), RECORD_KEYS);
  assert.equal(clean.description.length, 200);
  assert.equal(JSON.stringify(clean).includes("SECRET"), false);
  assert.equal(sanitizeInventoryRecord({ ...clean, source: "evil" }), undefined);
  assert.equal(sanitizeInventoryRecord({ ...clean, status: "busy" }), undefined);
  assert.equal(sanitizeInventoryRecord({ ...clean, harness: "Bad Harness" }), undefined);
  assert.equal(sanitizeInventoryRecord({ ...clean, id: "" }), undefined);
  assert.equal(sanitizeInventoryRecord(null), undefined);
  assert.equal(sanitizeInventoryRecord({ ...clean, pid: -1 }).pid, null);
});

test("unknown AI processes use a bare display name and never expose full executable paths", () => {
  const records = buildProcessInventory({
    processes: [proc({ pid: 500, name: "/example/private/qwen-local", path: "/example/private/qwen-local" })],
    isAlive: () => false,
    now: 100,
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].source, "unknown");
  assert.equal(records[0].name, "qwen-local");
  assert.equal(JSON.stringify(records).includes("/example"), false);
});

test("a reused PID with a conflicting executable rejects stale MCP evidence and stays foreign", () => {
  const records = buildProcessInventory({
    processes: [proc({ pid: 44, name: "ollama", path: "C:\\ollama\\ollama.exe", window: false })],
    sessions: [session({ key: "codex:s1", id: "s1", harness: "codex", pid: 44, status: "idle" })],
    calls: [],
    isAlive: () => true,
    now: 100,
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].pid, 44);
  assert.equal(records[0].harness, "ollama");
  assert.equal(records[0].source, "foreign");
  assert.equal(records.some((record) => record.harness === "codex" && record.source === "mcp"), false);
});

// Process trees as they were seen on a real Windows machine.
const CLAUDE_APP = "C:\\Program Files\\WindowsApps\\Claude_1.0_x64__pz\\app\\Claude.exe";
const CODEX_APP = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1_x64__2p\\app\\ChatGPT.exe";
const AGY = "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe";
const byPid = (records) => new Map(records.map((record) => [record.pid, record]));

test("an app whose hub server runs is connected before its first prompt, and an app without one is not", () => {
  const records = byPid(buildProcessInventory({
    processes: [
      proc({ pid: 10, name: "ChatGPT", path: CODEX_APP, window: true, parents: [1] }),
      proc({ pid: 11, name: "codex", path: "C:\\codex\\codex.exe", parents: [10, 1] }),
      proc({ pid: 20, name: "Antigravity", path: "C:\\Antigravity\\Antigravity.exe", window: true, parents: [1] }),
      claude(30, { parents: [2] }),
    ],
    // Codex starts its server through codex.exe; Antigravity's starter is not in the list.
    servers: [{ pid: 500, ppid: 11, harness: "codex" }, { pid: 501, ppid: 999, harness: "antigravity" }],
    isAlive: () => true, now: 1,
  }));
  for (const pid of [10, 20]) {
    assert.equal(records.get(pid).source, "mcp", String(pid));
    assert.equal(records.get(pid).status, "unknown", "a connection does not prove work");
    assert.equal(records.get(pid).description, "Connected to Hub · its chats appear once they get a prompt");
  }
  assert.equal(records.get(10).name, "OpenAI Codex");
  assert.equal(records.has(11), false, "the app's own codex.exe is part of the app");
  assert.equal(records.get(30).source, "foreign");
});

test("with two open apps of one harness an unlisted starter does not say which is connected", () => {
  const records = buildProcessInventory({
    processes: [claude(30, { parents: [2] }), claude(31, { parents: [2] })],
    servers: [{ pid: 500, ppid: 999, harness: "claude" }, null, { pid: "x" }],
    isAlive: () => true, now: 1,
  });
  assert.deepEqual(records.map((record) => record.source), ["foreign", "foreign"]);
});

test("a server that another listed program started does not mark an unrelated app as connected", () => {
  const records = byPid(buildProcessInventory({
    processes: [proc({ pid: 7, name: "codex", path: "C:\\codex\\codex.exe", parents: [1] }), claude(8, { parents: [2] })],
    servers: [{ pid: 500, ppid: 7, harness: "claude" }],
    isAlive: () => true, now: 1,
  }));
  assert.deepEqual([records.get(7).source, records.get(8).source], ["foreign", "foreign"]);
});

test("helpers that a hub server started are MCP native, one card each", () => {
  const records = byPid(buildProcessInventory({
    processes: [
      proc({ pid: 40, name: "agy", path: AGY, parents: [500, 30] }),
      proc({ pid: 41, name: "agy", path: AGY, parents: [40, 500, 30] }),
      proc({ pid: 42, name: "agy", path: AGY, parents: [501, 30] }),
      proc({ pid: 43, name: "agy", path: AGY, parents: [7] }),
    ],
    servers: [{ pid: 500, ppid: 30, harness: "claude" }],
    calls: [call({ hubPid: 501, sessionKey: null, origin: { harness: "claude", id: null, pid: null } })],
    isAlive: () => true, now: 1,
  }));
  for (const pid of [40, 42]) {
    assert.equal(records.get(pid).source, "mcp", String(pid));
    assert.equal(records.get(pid).status, "working");
    assert.equal(records.get(pid).description, "Helper started by the Hub");
  }
  assert.equal(records.has(41), false, "the second process of one helper is not another card");
  assert.equal(records.get(43).source, "foreign", "the user's own agy is not a hub helper");
});

test("programs that only sound like AI are unknown; parts of a listed AI app are not cards", () => {
  const records = buildProcessInventory({
    processes: [
      proc({ pid: 60, name: "llama-server", path: "C:\\llama\\llama-server.exe", parents: [1] }),
      proc({ pid: 61, name: "claude-tray-ai", path: "C:\\x\\claude-tray-ai.exe", parents: [30] }),
      proc({ pid: 62, name: "openai-updater", path: "C:\\x\\openai-updater.exe", parents: [1] }),
      claude(30, { parents: [2] }),
    ],
    isAlive: () => true, now: 1,
  });
  assert.deepEqual(records.map((record) => [record.pid, record.source]), [[30, "foreign"], [60, "unknown"]]);
});

test("Gemini's many processes are one card", () => {
  const gemini = (pid, overrides = {}) => proc({ pid, name: "Gemini", path: "C:\\Gemini\\Gemini.exe", ...overrides });
  const records = buildProcessInventory({
    processes: [gemini(70, { window: true, parents: [1] }), gemini(71, { parents: [70, 1] }), gemini(72, { parents: [70, 1] })],
    isAlive: () => true, now: 1,
  });
  assert.deepEqual(records.map((record) => [record.pid, record.harness, record.source]), [[70, "gemini", "foreign"]]);
});

test("the desktop app is not shown beside its own chats, and a chat without a pid joins its app", () => {
  const app = proc({ pid: 10, name: "claude", path: CLAUDE_APP, window: true, parents: [1] });
  const chat = proc({ pid: 12, name: "claude", path: "C:\\u\\Claude-Data\\claude-code\\2\\claude.exe", parents: [10, 1] });
  const servers = [{ pid: 500, ppid: 12, harness: "claude" }];
  const shown = buildProcessInventory({ processes: [app, chat], servers, sessions: [session({ pid: 12 })], isAlive: () => true, now: 1 });
  assert.deepEqual(shown.map((record) => [record.pid, record.source, record.status]), [[12, "mcp", "working"]]);

  const antigravity = proc({ pid: 20, name: "Antigravity", path: "C:\\Antigravity\\Antigravity.exe", window: true, parents: [1] });
  const joined = buildProcessInventory({
    processes: [antigravity],
    servers: [{ pid: 501, ppid: 20, harness: "antigravity" }],
    sessions: [session({ key: "antigravity:s", harness: "antigravity", id: "s", pid: null, status: "idle" })],
    isAlive: () => true, now: 1,
  });
  assert.deepEqual(joined.map((record) => [record.id, record.status]), [["pid:20", "idle"]], "one card, not two");

  // With two connected Antigravity windows the chat cannot say which one it belongs to.
  const second = proc({ pid: 21, name: "Antigravity", path: "C:\\Antigravity\\Antigravity.exe", window: true, parents: [1] });
  const ambiguous = buildProcessInventory({
    processes: [antigravity, second, claude(30, { parents: [2] })],
    servers: [
      { pid: 501, ppid: 20, harness: "antigravity" },
      { pid: 502, ppid: 21, harness: "antigravity" },
      { pid: 503, ppid: 30, harness: "claude" },
    ],
    sessions: [session({ key: "antigravity:s", harness: "antigravity", id: "s", pid: null, status: "idle" })],
    isAlive: () => true, now: 1,
  });
  const ids = ambiguous.map((record) => record.id);
  assert.ok(ids.includes("pid:20") && ids.includes("pid:21"), ids.join());
  assert.equal(ambiguous.find((record) => record.id === "pid:20").status, "unknown", "not given the chat's status");
  assert.equal(ambiguous.find((record) => record.id === "pid:21").status, "unknown");
  assert.equal(ambiguous.filter((record) => record.status === "idle").length, 1, "the chat keeps a card of its own");
});

test("a second call without a pid does not split a session that another call tied to a process", () => {
  const records = buildProcessInventory({
    processes: [claude(80)],
    sessions: [session({ pid: null })],
    calls: [
      call({ id: "c1", origin: { harness: "claude", id: "s1", pid: 80 } }),
      call({ id: "c2", origin: { harness: "claude", id: "s1", pid: null } }),
    ],
    isAlive: () => true, now: 1,
  });
  assert.deepEqual(records.map((record) => record.id), ["pid:80"]);
  assert.match(records[0].description, /2 helpers$/);
});

test("a record names the chats and helper calls that its process runs", () => {
  const records = byPid(buildProcessInventory({
    processes: [
      proc({ pid: 10, name: "Claude", path: CLAUDE_APP, window: true, parents: [1] }),
      claude(12, { parents: [10, 1] }),
      claude(13, { parents: [10, 1] }),
      proc({ pid: 60, name: "agy", path: AGY, parents: [59, 500, 13] }), // started through a shell
      proc({ pid: 61, name: "agy", path: AGY, parents: [500, 13] }),
    ],
    sessions: [session({ pid: 12 }), session({ pid: 13, key: "claude:s2", id: "s2" })],
    calls: [
      call({ id: "c1", hubPid: 500, pid: 59, origin: { harness: "claude", id: "s2", pid: 13 }, sessionKey: "claude:s2" }),
      call({ id: "c2", hubPid: 500, pid: 61, origin: { harness: "claude", id: "s2", pid: 13 }, sessionKey: "claude:s2" }),
      call({ id: "c3", hubPid: 500, origin: { harness: "claude", id: "s2", pid: 13 }, sessionKey: "claude:s2" }),
    ],
    servers: [{ pid: 500, ppid: 13, harness: "claude" }],
    isAlive: () => true, now: 1,
  }));
  assert.deepEqual(records.get(12).chats, ["claude:s1"]);
  assert.deepEqual(records.get(13).chats, ["claude:s2"], "the chat's calls name it again, but it is listed once");
  assert.deepEqual([60, 61].map((pid) => records.get(pid).calls), [["c1"], ["c2"]]);
  assert.equal("calls" in records.get(13), false);
});

test("chats and calls without a process of their own still name their chat", () => {
  const records = buildProcessInventory({
    sessions: [session({ pid: null })],
    calls: [call({ id: "c9", origin: { harness: "codex", id: "x1", pid: null }, sessionKey: "codex:x1" })],
    isAlive: () => false, now: 1,
  });
  assert.deepEqual(records.map((record) => [record.harness, record.pid, record.chats]), [
    ["claude", null, ["claude:s1"]], ["codex", null, ["codex:x1"]],
  ]);
});

test("an open app names its closed chats and says that they are closed", () => {
  const app = proc({ pid: 10, name: "Claude", path: CLAUDE_APP, window: true, parents: [1] });
  const closedChats = [{ key: "claude:s1", pid: 10 }, { key: "claude:s2", pid: 10 }, { key: "claude:s3", pid: 99 }];
  const connected = buildProcessInventory({
    processes: [app], closedChats, servers: [{ pid: 500, ppid: 10, harness: "claude" }], isAlive: () => true, now: 1,
  });
  assert.deepEqual(connected.map((record) => [record.pid, record.source, record.description, record.chats]), [
    [10, "mcp", "Open · its chats are closed right now", ["claude:s1", "claude:s2"]],
  ]);
  const alone = buildProcessInventory({ processes: [app], closedChats, isAlive: () => true, now: 1 });
  assert.deepEqual(alone.map(({ lastSeenAt, ...record }) => record), connected.map(({ lastSeenAt, ...record }) => record),
    "an app that ran a chat of the hub is no stranger, even without a hub server of its own");
});

test("an app with a running and a closed chat keeps a card for the closed one", () => {
  const processes = [proc({ pid: 10, name: "Claude", path: CLAUDE_APP, window: true, parents: [1] }), claude(12, { parents: [10, 1] })];
  const cards = (closedChats) => buildProcessInventory({
    processes, closedChats, sessions: [session({ pid: 12 })], isAlive: () => true, now: 1,
  }).map((record) => [record.pid, record.source, record.description, record.chats]);
  const running = cards([]);
  assert.deepEqual(running.map(([pid, , , chats]) => [pid, chats]), [[12, ["claude:s1"]]]);
  assert.deepEqual(cards([{ key: "claude:s2", pid: 10 }]), [
    [10, "mcp", "Open · its other chats are closed right now", ["claude:s2"]], ...running,
  ]);
});

test("the app behind a chat is the outermost open one of the same harness", () => {
  const processes = [
    proc({ pid: 10, name: "Claude", path: CLAUDE_APP, window: true, parents: [1] }),
    claude(11, { parents: [10, 1] }),
    claude(12, { parents: [11, 10, 1] }),
    claude(30, { parents: [2] }),
    proc({ pid: 40, name: "codex", path: "C:\\codex\\codex.exe", parents: [10, 1] }),
  ];
  const chat = (key, harness, pid) => ({ key, harness, pid });
  assert.deepEqual([...appsOfChats(processes, [
    chat("claude:s1", "claude", 12), chat("claude:terminal", "claude", 30), chat("claude:gone", "claude", 77),
    chat("claude:wrong", "claude", 40), chat("codex:x", "codex", 40), null,
  ])], [["claude:s1", 10]]);
  assert.equal(appsOfChats(null, null).size, 0);
});

test("links of a restored record are cleaned and limited", () => {
  const record = { id: "pid:1", pid: 1, harness: "claude", name: "Claude Code", source: "mcp", status: "idle", description: "x" };
  const many = Array.from({ length: 40 }, (_, index) => `claude:${index}`);
  const clean = sanitizeInventoryRecord({ ...record, chats: ["claude:s1", "claude:s1", "", 5, "a\u0007b", "x".repeat(500), ...many], calls: "c1" });
  assert.deepEqual(clean.chats, ["claude:s1", ...many.slice(0, 29)]);
  assert.equal("calls" in clean, false);
  assert.equal("chats" in sanitizeInventoryRecord({ ...record, chats: [7] }), false);
});

test("only an MCP record keeps chats and calls", () => {
  const record = {
    id: "pid:1", pid: 1, harness: "claude", name: "Claude Code", source: "mcp", status: "idle", description: "x",
    chats: ["claude:s1"], calls: ["c1"],
  };
  const kept = sanitizeInventoryRecord(record);
  assert.deepEqual(kept.chats, ["claude:s1"]);
  assert.deepEqual(kept.calls, ["c1"]);
  for (const source of ["foreign", "unknown"]) {
    const clean = sanitizeInventoryRecord({ ...record, source });
    assert.equal("chats" in clean, false, source);
    assert.equal("calls" in clean, false, source);
  }
});
