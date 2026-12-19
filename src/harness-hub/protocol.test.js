import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  CLOSED_MAX_AGE_MS, WINDOW_VERSION, closedFor, folderLabel, normalizeOrigin, normalizeSession,
  readWindowRecord, windowPaths, writeWindowRecord,
} from "./protocol.js";
import { DEFAULT_SETTINGS, readSettings, saveSettings, settingsError, settingsPath } from "./settings.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "harness-hub-protocol-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a session report keeps known fields and refuses unusable ones", () => {
  const good = { harness: "Claude", id: "s1", event: "prompt", pid: 12, folder: "a/b", model: "m", effort: "high", prompt: "hi", transcript: "/t.jsonl", at: 5, token: "no" };
  assert.deepEqual(normalizeSession(good), {
    harness: "claude", id: "s1", pid: 12, event: "prompt", folder: "a/b", model: "m", effort: "high", prompt: "hi", transcript: "/t.jsonl", at: 5,
  });
  for (const bad of [null, [], "x", {}, { ...good, harness: "terminal" }, { ...good, harness: "__proto__" }, { ...good, id: "" },
    { ...good, id: "x".repeat(129) }, { ...good, event: "delete" }]) {
    assert.equal(normalizeSession(bad), undefined);
  }
  const odd = normalizeSession({ ...good, pid: -1, model: 7, effort: "  ", prompt: "p".repeat(30000), transcript: "t".repeat(5000), at: NaN });
  assert.equal(odd.prompt.length, 20000);
  for (const key of ["pid", "model", "effort", "transcript", "at"]) assert.equal(Object.hasOwn(odd, key), false);
});

test("an origin may be incomplete but always names a harness", () => {
  assert.deepEqual(normalizeOrigin({ harness: "codex" }), { harness: "codex" });
  assert.equal(normalizeOrigin({ id: "x" }), undefined);
  assert.equal(normalizeOrigin({ harness: "../x" }), undefined);
  assert.equal(folderLabel("C:\\Users\\me\\code\\hub\\"), "code/hub");
  assert.equal(folderLabel(undefined), "");
});

test("the state file is read back, and a broken or foreign one is ignored", (t) => {
  const dir = tempDir(t);
  assert.equal(readWindowRecord(dir), undefined);
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "a", state: "ready" });
  assert.equal(readWindowRecord(dir).id, "a");
  assert.deepEqual(readdirSync(windowPaths(dir).dir), ["window.json"]);
  for (const body of ["{", "[]", "null", JSON.stringify({ v: 1, id: "old", state: "ready" })]) {
    writeFileSync(windowPaths(dir).record, body);
    assert.equal(readWindowRecord(dir), undefined);
  }
});

test("a window closed by hand stays closed for the chats it knew, not for new ones", () => {
  const now = 1_000_000_000;
  const record = { v: 2, state: "closed", at: now - 1000, hubs: ["h1"], sessions: [{ harness: "codex", id: "s1", pid: 40 }] };
  const ask = (who, options = {}) => closedFor(record, who, { kind: "call", reopen: "new-chat", now, ...options });
  assert.equal(ask({ harness: "codex", id: "s1" }), true);
  assert.equal(ask({ harness: "codex", id: "s2", pid: 40 }), false, "another chat of the same app is new");
  assert.equal(ask({ harness: "codex", pid: 40 }), true, "without a chat id the process decides");
  assert.equal(ask({ harness: "claude", id: "s1" }), false);
  assert.equal(ask({ harness: "claude", hub: "h1" }), true);
  assert.equal(ask({ harness: "claude", hub: "h1", id: "new" }), false, "a new chat served by a known hub is new");
  assert.equal(ask({ harness: "codex", id: "s1" }, { kind: "prompt" }), true);
  assert.equal(ask({ harness: "codex", id: "s1" }, { kind: "prompt", reopen: "prompt" }), false);
  assert.equal(ask({ harness: "codex", id: "s1" }, { kind: "call", reopen: "prompt" }), true, "a running call never reopens it");
  assert.equal(ask({ harness: "codex", id: "s1" }, { now: now + CLOSED_MAX_AGE_MS }), false);
  const claude = { ...record, sessions: [{ harness: "claude", id: "after-clear", pid: 50 }] };
  const askClaude = (who, kind) => closedFor(claude, { harness: "claude", ...who }, { kind, reopen: "new-chat", now });
  assert.equal(askClaude({ id: "before-clear", pid: 50 }, "call"), true, "after /clear the hub still names the old chat");
  assert.equal(askClaude({ id: "before-clear", pid: 51 }, "call"), false, "another Claude process");
  assert.equal(askClaude({ id: "next-chat", pid: 50 }, "prompt"), false, "a prompt names the right chat: this one is new");
  assert.equal(closedFor({ state: "ready" }, { harness: "codex", id: "s1" }), false);
  assert.equal(closedFor(undefined, { harness: "codex" }), false);
});

test("settings fall back one by one and refuse unknown changes", (t) => {
  const dir = tempDir(t);
  assert.deepEqual(readSettings(dir), { ...DEFAULT_SETTINGS });
  assert.equal(saveSettings(dir, { theme: "dark", alwaysOnTop: true }).theme, "dark");
  assert.equal(saveSettings(dir, { open: "never" }).alwaysOnTop, true, "other settings stay");
  assert.equal(readSettings(dir).open, "never");
  const saved = readFileSync(settingsPath(dir), "utf8");
  for (const bad of [null, [], { theme: "pink" }, { minimap: "yes" }, { command: "x" }, { __proto__: null, constructor: 1 }]) {
    assert.ok(settingsError(bad));
    assert.throws(() => saveSettings(dir, bad));
  }
  assert.equal(readFileSync(settingsPath(dir), "utf8"), saved);
  mkdirSync(dirname(settingsPath(dir)), { recursive: true });
  writeFileSync(settingsPath(dir), JSON.stringify({ theme: "pink", show: "all", extra: 1 }));
  assert.deepEqual(readSettings(dir), { ...DEFAULT_SETTINGS, show: "all" });
  writeFileSync(settingsPath(dir), "{");
  assert.deepEqual(readSettings(dir), { ...DEFAULT_SETTINGS });
});

test("the state file can be replaced while other processes keep reading it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "harness-protocol-busy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "w0", state: "starting" });
  const file = windowPaths(dir).record;
  // Several times busier than hubs and windows ever are: they wait at least 5 ms between two looks.
  const reader = `const { readFileSync } = require("node:fs"); const cell = new Int32Array(new SharedArrayBuffer(4));
    process.stdout.write("on"); for (;;) { try { readFileSync(process.argv[1]); } catch {} Atomics.wait(cell, 0, 0, 1); }`;
  const readers = Array.from({ length: 4 }, () => spawn(process.execPath, ["-e", reader, file], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }));
  t.after(() => readers.forEach((child) => child.kill()));
  await Promise.all(readers.map((child) => once(child.stdout, "data")));
  for (let i = 1; i <= 200; i += 1) {
    writeWindowRecord(dir, { v: WINDOW_VERSION, id: `w${i}`, state: "starting" });
    assert.equal(readWindowRecord(dir)?.id, `w${i}`);
  }
});
