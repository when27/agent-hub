import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import {
  CLOSED_MAX_AGE_MS, REVIEW_STATES, WINDOW_VERSION, closedFor, folderLabel, normalizeOrigin, normalizeSession,
  readWindowRecord, windowPaths, writeWindowRecord,
} from "./protocol.js";
import { DEFAULT_SETTINGS, readSettings, saveSettings, settingsError, settingsPath, updateSettings } from "./settings.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "harness-hub-protocol-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Replaces a node:fs function for one test, also for modules that imported it by name. */
function fakeFs(t, name, wrap) {
  const original = fs[name];
  fs[name] = wrap(original);
  syncBuiltinESMExports();
  t.after(() => {
    fs[name] = original;
    syncBuiltinESMExports();
  });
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

test("a write replaces a record another reader still has open", (t) => {
  const dir = tempDir(t);
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "old", state: "ready" });
  const fd = openSync(windowPaths(dir).record, "r");
  t.after(() => closeSync(fd));
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "new", state: "ready" });
  assert.equal(readWindowRecord(dir)?.id, "new");
  assert.deepEqual(readdirSync(windowPaths(dir).dir), ["window.json"]);
});

test("a reader waits for a record being replaced, but not for one a killed writer left aside", { skip: process.platform !== "win32" }, (t) => {
  const dir = tempDir(t);
  const { dir: folder } = windowPaths(dir);
  mkdirSync(folder, { recursive: true });
  const timeRead = () => {
    const started = performance.now();
    assert.equal(readWindowRecord(dir), undefined);
    return performance.now() - started;
  };
  const stale = join(folder, `.window.json.${Date.now() - 60_000}.1.abcd.old`);
  writeFileSync(stale, "{}");
  // Waiting for a replacement takes the whole 250 ms busy budget, so anything shorter means no wait.
  assert.ok(timeRead() < 240, "a stale file aside does not make every read wait");
  rmSync(stale);
  writeFileSync(join(folder, `.window.json.${Date.now()}.1.abcd.old`), "{}");
  assert.ok(timeRead() >= 200, "a record moved aside just now is waited for");
});

test("a read that misses the record tries again when a writer has just put the new one in place", { skip: process.platform !== "win32" }, (t) => {
  const dir = tempDir(t);
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "new", state: "ready" });
  const file = windowPaths(dir).record;
  let reads = 0;
  // The writer has already removed the old record it moved aside, so no marker is left to find.
  fakeFs(t, "readFileSync", (original) => (path, ...rest) => {
    if (path === file && reads++ === 0) throw Object.assign(new Error("moved aside"), { code: "ENOENT" });
    return original(path, ...rest);
  });
  assert.equal(readWindowRecord(dir)?.id, "new");
  assert.equal(reads, 2);
});

test("only the window record is moved aside to replace it, so saved settings never go missing", { skip: process.platform !== "win32" }, (t) => {
  const dir = tempDir(t);
  saveSettings(dir, { theme: "light" });
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "old", state: "ready" });
  const files = [settingsPath(dir), windowPaths(dir).record];
  const busyOnce = new Set(files);
  const movedAside = [];
  fakeFs(t, "renameSync", (original) => (from, to) => {
    if (files.includes(from)) movedAside.push(basename(from));
    // The first rename onto each file fails, as when a reader holds it open.
    if (busyOnce.delete(to)) throw Object.assign(new Error("in use"), { code: "EPERM" });
    return original(from, to);
  });
  saveSettings(dir, { minimap: false });
  writeWindowRecord(dir, { v: WINDOW_VERSION, id: "new", state: "ready" });
  assert.deepEqual(movedAside, ["window.json"]);
  assert.deepEqual([readSettings(dir).theme, readSettings(dir).minimap], ["light", false]);
  assert.equal(readWindowRecord(dir)?.id, "new");
});

test("programs that save different settings at the same moment lose nothing", async (t) => {
  const dir = tempDir(t);
  // Each one switches its own setting back and forth, and ends on the value that is not the default.
  const mine = { theme: "dark", show: "all", minimap: false, preset: "low" };
  const saver = `const { updateSettings } = await import(process.argv[1]);
    const [, , dir, key, last, other] = process.argv.map((part, i) => i > 3 ? JSON.parse(part) : part);
    process.stdout.write("on"); process.stdin.once("data", async () => {
      for (let i = 0; i < 15; i += 1) { await updateSettings(dir, { [key]: other }); await updateSettings(dir, { [key]: last }); }
      process.exit(0);
    });`;
  const savers = Object.entries(mine).map(([key, last]) => spawn(process.execPath,
    ["--input-type=module", "-e", saver, new URL("./settings.js", import.meta.url).href, dir, key, JSON.stringify(last), JSON.stringify(DEFAULT_SETTINGS[key])],
    { stdio: ["pipe", "pipe", "inherit"], windowsHide: true }));
  t.after(() => savers.forEach((child) => child.kill()));
  await Promise.all(savers.map((child) => once(child.stdout, "data")));
  const ended = Promise.all(savers.map((child) => once(child, "exit")));
  savers.forEach((child) => child.stdin.write("go"));
  assert.deepEqual((await ended).map(([code]) => code), [0, 0, 0, 0]);
  assert.deepEqual(readSettings(dir), { ...DEFAULT_SETTINGS, ...mine });
});

test("settings are not saved when they changed since they were looked at", async (t) => {
  const dir = tempDir(t);
  saveSettings(dir, { theme: "dark" });
  assert.equal(await updateSettings(dir, { minimap: false }, (now) => now.theme === "light"), undefined);
  assert.deepEqual(readSettings(dir), { ...DEFAULT_SETTINGS, theme: "dark" });
  assert.equal((await updateSettings(dir, { minimap: false }, (now) => now.theme === "dark")).minimap, false);
  assert.deepEqual(readSettings(dir), { ...DEFAULT_SETTINGS, theme: "dark", minimap: false });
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

test("a report keeps only the known review steps and states", () => {
  const base = { harness: "claude", id: "s1", event: "stop" };
  const review = (value) => normalizeSession({ ...base, review: value })?.review;
  assert.deepEqual(REVIEW_STATES, ["done", "missing", "skipped"]);
  assert.ok(Object.isFrozen(REVIEW_STATES));
  assert.deepEqual(review({ audit: "done", debloat: "skipped" }), { audit: "done", debloat: "skipped" });
  assert.deepEqual(review({ debloat: "missing" }), { debloat: "missing" });
  assert.deepEqual(review({ audit: "failed", debloat: "done", tests: "done" }), { debloat: "done" });
  for (const bad of [undefined, null, "done", 1, ["done"], Object.assign([], { audit: "done" }), {}, { audit: "DONE" }, { audit: ["done"] },
    { audit: "constructor", debloat: "toString" }, { constructor: "done", ["__proto__"]: "done", toString: "done" },
    JSON.parse('{"__proto__":{"audit":"done"}}'), Object.create({ audit: "done" })]) {
    const out = normalizeSession({ ...base, review: bad });
    assert.equal(Object.hasOwn(out, "review"), false, JSON.stringify(bad));
  }
});
