import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SNAPSHOT_LIMITS,
  SNAPSHOT_TTL_MS,
  SNAPSHOT_VERSION,
  buildSnapshot,
  readSnapshot,
  removeSnapshot,
  snapshotPath,
  writeSnapshot,
} from "./snapshot.js";
import { snapshotSessionRecord } from "./sessions.js";

const tempState = (t) => {
  const root = mkdtempSync(join(tmpdir(), "harness-snapshot-"));
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* closing */ } });
  return join(root, "state");
};

const session = (overrides = {}) => ({
  key: "claude:s1",
  harness: "claude",
  id: "s1",
  pid: 100,
  hubId: null,
  title: "Claude Code",
  model: "claude-sonnet",
  effort: "high",
  folder: "work/alpha",
  status: "working",
  turn: 2,
  turnAt: 1000,
  startedAt: 900,
  updatedAt: 1000,
  lastReportAt: 1000,
  implicit: false,
  prompt: "SECRET PROMPT",
  transcript: "C:\\private\\transcript.jsonl",
  ...overrides,
});

const processRecord = (overrides = {}) => ({
  id: "pid:100",
  pid: 100,
  harness: "claude",
  name: "Claude Code",
  source: "foreign",
  status: "unknown",
  description: "Running externally · activity unavailable",
  lastSeenAt: 1000,
  ...overrides,
});

test("snapshot path lives under run/harness-hub and snapshots exclude sensitive fields", (t) => {
  const stateDir = tempState(t);
  assert.equal(snapshotPath(stateDir), join(stateDir, "run", "harness-hub", "snapshot.json"));
  const snapshot = buildSnapshot({
    sessions: [session()],
    processes: [processRecord({
      commandLine: "claude --api-key SECRET_TOKEN",
      path: "C:\\Users\\me\\private\\claude.exe",
      argv: ["SECRET_TOKEN"],
    })],
    now: 2000,
  });
  assert.equal(snapshot.v, SNAPSHOT_VERSION);
  assert.equal(snapshot.savedAt, 2000);
  assert.deepEqual(Object.keys(snapshot.sessions[0]).sort(), [
    "activeTurn", "effort", "folder", "harness", "hubId", "id", "implicit", "key", "lastReportAt", "model", "pid", "review",
    "startedAt", "status", "title", "turn", "turnAt", "updatedAt",
  ]);
  assert.deepEqual(Object.keys(snapshot.processes[0]).sort(), [
    "description", "harness", "id", "lastSeenAt", "name", "pid", "source", "status",
  ]);
  const text = JSON.stringify(snapshot);
  for (const secret of ["SECRET", "private", "transcript", "prompt", "commandLine", "argv", "path"]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(snapshot.sessions[0].prompt, undefined);
  assert.equal(snapshot.sessions[0].transcript, undefined);
});

test("snapshot building is bounded, deduplicated and drops malformed records", () => {
  const sessions = [];
  for (let index = 0; index < 40; index += 1) {
    sessions.push(session({ id: `s${index}`, key: `claude:s${index}`, updatedAt: 1000 + index }));
  }
  sessions.push(session({ id: "s0", key: "claude:s0", updatedAt: 2000 }));
  sessions.push({ key: "claude:bad", harness: "nope", status: "working", updatedAt: 1000 });
  const processes = [];
  for (let pid = 1; pid <= 80; pid += 1) processes.push(processRecord({ id: `pid:${pid}`, pid }));
  processes.push(processRecord({ id: "pid:1", pid: 1 }));
  processes.push({ id: "bad", source: "mcp", status: "working" });
  const snapshot = buildSnapshot({ sessions, processes, now: 3000 });
  assert.equal(snapshot.sessions.length, SNAPSHOT_LIMITS.sessions);
  assert.equal(snapshot.processes.length, SNAPSHOT_LIMITS.processes);
  assert.equal(new Set(snapshot.sessions.map((entry) => entry.key)).size, SNAPSHOT_LIMITS.sessions);
  assert.equal(new Set(snapshot.processes.map((entry) => entry.pid)).size, SNAPSHOT_LIMITS.processes);
});

test("write and read roundtrip, and expired, corrupt, missing or oversized snapshots are ignored", (t) => {
  const stateDir = tempState(t);
  assert.equal(readSnapshot(stateDir, { now: 2000 }), undefined, "missing file");
  const snapshot = buildSnapshot({ sessions: [session()], processes: [processRecord()], now: 2000 });
  writeSnapshot(stateDir, snapshot);
  const file = snapshotPath(stateDir);
  assert.equal(existsSync(file), true);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).v, SNAPSHOT_VERSION);
  assert.deepEqual(readSnapshot(stateDir, { now: 2100 }), {
    savedAt: 2000,
    sessions: snapshot.sessions,
    processes: snapshot.processes,
  });
  assert.equal(readSnapshot(stateDir, { now: 2000 + SNAPSHOT_TTL_MS + 1 }), undefined, "savedAt expired");
  assert.equal(readSnapshot(stateDir, { now: 2200, maxAgeMs: 100 }), undefined, "custom max age");
  assert.equal(readSnapshot(stateDir, { now: 2000 - 61_000 }), undefined, "future savedAt beyond skew");

  writeFileSync(file, "{broken");
  assert.equal(readSnapshot(stateDir, { now: 2100 }), undefined, "corrupt file");
  writeFileSync(file, JSON.stringify(snapshot));
  assert.equal(readSnapshot(stateDir, { now: 2100, limits: { bytes: 20 } }), undefined, "too large file");

  removeSnapshot(stateDir);
  assert.equal(existsSync(file), false);
  removeSnapshot(stateDir);
  removeSnapshot(undefined);
  assert.throws(() => writeSnapshot("", snapshot));
  assert.throws(() => writeSnapshot(stateDir, snapshot, { limits: { bytes: 10 } }), /too large/);
});

test("entries stale relative to the snapshot are dropped on read, and a directory is not mistaken for a snapshot", (t) => {
  const stateDir = tempState(t);
  const old = buildSnapshot({
    sessions: [
      session(),
      snapshotSessionRecord({
        key: "codex:old", harness: "codex", id: "old", pid: 200, title: "OpenAI Codex", folder: "work/beta",
        status: "idle", turn: 1, turnAt: 100, startedAt: 100, updatedAt: 100, lastReportAt: 100, implicit: false,
      }),
    ],
    processes: [processRecord(), processRecord({ id: "pid:200", pid: 200, harness: "codex", name: "OpenAI Codex", lastSeenAt: 100 })],
    now: 2000,
  });
  writeSnapshot(stateDir, old);
  const fresh = readSnapshot(stateDir, { now: 2100, maxAgeMs: 1500 });
  assert.deepEqual(fresh.sessions.map((entry) => entry.key), ["claude:s1"]);
  assert.deepEqual(fresh.processes.map((entry) => entry.pid), [100], "stale process dropped by lastSeenAt");

  const file = snapshotPath(stateDir);
  removeSnapshot(stateDir);
  mkdirSync(file, { recursive: true });
  assert.equal(readSnapshot(stateDir, { now: 2100 }), undefined);
});

test("snapshotSessionRecord keeps only public metadata even from a full live session", () => {
  const record = snapshotSessionRecord(session());
  const text = JSON.stringify(record);
  assert.equal(text.includes("SECRET"), false);
  assert.equal(text.includes("transcript"), false);
  assert.equal(text.includes("prompt"), false);
});

test("snapshot persistence replaces live activity descriptions with generic status text", () => {
  const snapshot = buildSnapshot({
    processes: [processRecord({
      source: "mcp",
      status: "working",
      description: "Working · running: ls /example/folder/file · 1 helper",
      lastSeenAt: 1000,
    })],
    now: 1000,
  });
  assert.equal(snapshot.processes[0].description, "Working · connected to Hub");
  assert.equal(JSON.stringify(snapshot).includes("/example"), false);
  assert.equal(JSON.stringify(snapshot).includes("ls "), false);
});

test("snapshot persistence drops the chats and calls that link a live process record", () => {
  const snapshot = buildSnapshot({
    processes: [processRecord({ source: "mcp", chats: ["claude:s1"], calls: ["c1"] })],
    now: 1000,
  });
  assert.equal("chats" in snapshot.processes[0], false);
  assert.equal("calls" in snapshot.processes[0], false);
});
