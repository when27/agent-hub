import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { historyCommand } from "./cli.js";
import { beginCheckpoint, finishCheckpoint } from "./checkpoints.js";
import { historyPaths, readHistorySettings, saveHistorySettings } from "./settings.js";
import { createHistory } from "./store.js";
import { takeEditLock } from "../locks.js";

function setup(t, settings = { enabled: true }) {
  const base = mkdtempSync(join(tmpdir(), "agent-hub-history-cli-"));
  const stateDir = join(base, "state");
  const folder = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(folder, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  if (Object.keys(settings).length > 0) saveHistorySettings(stateDir, settings);
  return { base, stateDir, folder };
}

function streams() {
  const make = () => ({ text: "", writes: 0, write(chunk) { this.text += String(chunk); this.writes += 1; return true; } });
  return { stdout: make(), stderr: make() };
}

function makeRun(folder, overrides = {}) {
  const id = overrides.id ?? randomUUID();
  return {
    v: 1, id, parent: null, panel: null, at: "2026-12-23T10:00:00.000Z", ms: 100, caller: "claude",
    agent: "codex", model: "gpt", effort: "high", role: null, readOnly: false, alibaba: false, provider: null,
    profile: null, skills: [], timeoutSec: 60, folder, prompt: "hello", status: "done", answer: "done",
    error: null, handoff: null, steps: [], checkpoint: null, ...overrides, id,
  };
}

async function run(stateDir, args, extra = {}) {
  const out = streams();
  const code = await historyCommand(args, { config: { agents: {} }, stateDir, cwd: extra.cwd ?? stateDir, ...extra, ...out });
  return { code, stdout: out.stdout.text, stderr: out.stderr.text };
}

function blobFile(stateDir, hash) {
  return join(historyPaths(stateDir).blobs, hash.slice(0, 2), hash);
}

function ageBlob(stateDir, hash, ageMs) {
  const file = blobFile(stateDir, hash);
  if (!existsSync(file)) return;
  const when = new Date(Date.now() - ageMs);
  utimesSync(file, when, when);
}

function runningCallSlot(stateDir) {
  const dir = join(stateDir, "run");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${process.pid}-test-call.json`);
  writeFileSync(file, "{}", "utf8");
  return file;
}

test("on, off and status report what is stored and where", async (t) => {
  const { stateDir } = await setup(t, {});
  const on = await run(stateDir, ["on"]);
  assert.equal(on.code, 0);
  assert.match(on.stdout, /History is on\./);
  assert.ok(on.stdout.includes(historyPaths(stateDir).root));
  assert.equal(readHistorySettings(stateDir).enabled, true);
  assert.equal(readHistorySettings(stateDir).checkpoints, true);
  const onNoCp = await run(stateDir, ["on", "--no-checkpoints"]);
  assert.equal(onNoCp.code, 0);
  assert.equal(readHistorySettings(stateDir).checkpoints, false);
  const bad = await run(stateDir, ["on", "--bogus"]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /Usage: agent-hub history on/);
  const status = await run(stateDir, ["status"]);
  assert.equal(status.code, 0);
  assert.match(status.stdout, /History: on/);
  assert.match(status.stdout, /Checkpoints: off/);
  assert.match(status.stdout, /Stored: 0 run\(s\)/);
  const off = await run(stateDir, ["off"]);
  assert.equal(off.code, 0);
  assert.match(off.stdout, /History is off\./);
  assert.equal(readHistorySettings(stateDir).enabled, false);
});

test("list, show and compare work in text and JSON, with filters, tree and prefix ids", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  const other = join(folder, "other");
  const base = makeRun(folder, { at: "2026-12-23T10:00:00.000Z", prompt: "hello\u0000world", agent: "codex" });
  const second = makeRun(folder, { at: "2026-12-23T11:00:00.000Z", agent: "claude", status: "failed", answer: "longer" });
  const child = makeRun(folder, { parent: base.id, at: "2026-12-23T10:30:00.000Z", agent: "codex" });
  const elsewhere = makeRun(other, { at: "2026-12-23T09:00:00.000Z", agent: "claude" });
  for (const item of [base, second, child, elsewhere]) await history.saveRun(item);

  const list = await run(stateDir, ["list"]);
  assert.equal(list.code, 0);
  assert.equal(list.stdout.trim().split("\n").length, 4);
  assert.doesNotMatch(list.stdout, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
  assert.match(list.stdout, /hello world/);
  const byAgent = await run(stateDir, ["list", "--agent", "codex"]);
  assert.equal(byAgent.stdout.trim().split("\n").length, 2);
  const here = await run(stateDir, ["list", "--here"], { cwd: folder });
  assert.equal(here.stdout.trim().split("\n").length, 3);
  const json = await run(stateDir, ["list", "--json"]);
  assert.equal(JSON.parse(json.stdout).length, 4);
  const tree = await run(stateDir, ["list", "--tree"]);
  const treeLines = tree.stdout.trim().split("\n");
  const parentIndex = treeLines.findIndex((line) => line.startsWith(base.id));
  const childIndex = treeLines.findIndex((line) => line.startsWith(`  ${child.id}`));
  assert.ok(parentIndex >= 0 && childIndex > parentIndex);
  assert.equal((await run(stateDir, ["list", "--nope"])).code, 2);
  assert.equal((await run(stateDir, ["list", "extra"])).code, 2);

  const show = await run(stateDir, ["show", base.id.slice(0, 6)]);
  assert.equal(show.code, 0);
  assert.match(show.stdout, new RegExp(base.id));
  assert.doesNotMatch(show.stdout, /\u0000/);
  const showJson = await run(stateDir, ["show", base.id, "--json"]);
  assert.deepEqual(JSON.parse(showJson.stdout), base);
  const missing = await run(stateDir, ["show", "ffffffff-1111-4111-8111-111111111111"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Run not found/);
  assert.equal((await run(stateDir, ["show"])).code, 2);

  const cmp = await run(stateDir, ["compare", base.id, second.id.slice(0, 8)]);
  assert.equal(cmp.code, 0);
  assert.match(cmp.stdout, /Settings that differ:/);
  assert.match(cmp.stdout, /agent: codex -> claude/);
  const cmpJson = await run(stateDir, ["compare", base.id, second.id, "--json"]);
  assert.equal(cmpJson.code, 0);
  assert.equal(JSON.parse(cmpJson.stdout).status.a, "done");
  assert.equal((await run(stateDir, ["compare", base.id, "eeeeeeee-1111-4111-8111-111111111111"])).code, 1);
  assert.equal((await run(stateDir, ["compare", base.id])).code, 2);
});

test("replay asks the same prompt as a fresh conversation and keeps options only for the same agent", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  const config = { agents: { codex: {} } };
  const run0 = makeRun(folder, {
    agent: "codex", model: "gpt", effort: "high", provider: "prov", profile: "desktop", alibaba: true,
    asked: { model: "sol", effort: null }, skills: ["testing"], timeoutSec: 90, role: "implementor", readOnly: false, prompt: "redo it",
    status: "done", at: "2026-12-23T10:00:00.000Z",
  });
  await history.saveRun(run0);
  const calls = [];
  const ask = async (cfg, agent, options) => {
    calls.push({ cfg, agent, options });
    return "answer\u0000text";
  };
  const same = await run(stateDir, ["replay", run0.id], { config, ask });
  assert.equal(same.code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cfg, config);
  assert.equal(calls[0].agent, "codex");
  assert.deepEqual(calls[0].options, {
    prompt: "redo it", cwd: folder, fresh: true, readOnly: true, skills: ["testing"], timeoutSec: 90,
    role: "implementor", model: "sol", provider: "prov", profile: "desktop", alibaba: true,
  }, "what was asked for, not the model and effort that the defaults added");
  assert.doesNotMatch(same.stdout, /\u0000/);
  assert.match(same.stdout, /answertext/);

  const edit = await run(stateDir, ["replay", run0.id, "--edit"], { config, ask });
  assert.equal(edit.code, 0);
  assert.equal(calls.at(-1).options.readOnly, false);

  const other = await run(stateDir, ["replay", run0.id, "--agent", "claude", "--model", "opus", "--effort", "low"], { config, ask });
  assert.equal(other.code, 0);
  assert.equal(calls.at(-1).agent, "claude");
  assert.equal(calls.at(-1).options.model, "opus");
  assert.equal(calls.at(-1).options.effort, "low");
  assert.equal("provider" in calls.at(-1).options, false);
  assert.equal("profile" in calls.at(-1).options, false);
  assert.equal("alibaba" in calls.at(-1).options, false);
  assert.equal(calls.at(-1).options.readOnly, true);

  const conflict = await run(stateDir, ["replay", run0.id, "--read-only", "--edit"], { config, ask });
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /Choose either --read-only or --edit/);
  const failing = await run(stateDir, ["replay", run0.id], { config, ask: async () => { throw new Error("refused"); } });
  assert.equal(failing.code, 1);
  assert.match(failing.stderr, /Replay failed: refused/);
  assert.equal((await run(stateDir, ["replay", "ffffffff-1111-4111-8111-111111111111"], { config, ask })).code, 1);
  assert.equal((await run(stateDir, ["replay", run0.id, "--bogus"], { config, ask })).code, 2);
});

test("undo dry-run prints the plan and apply restores files and marks the checkpoint undone", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old", "utf8");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "new", "utf8");
  const checkpoint = finishCheckpoint(token);
  const run0 = makeRun(folder, { readOnly: false, checkpoint });
  await history.saveRun(run0);

  const dry = await run(stateDir, ["undo", run0.id, "--dry-run"]);
  assert.equal(dry.code, 0);
  assert.match(dry.stdout, /restore\s+a\.txt/);
  assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "new");
  assert.equal(history.readRun(run0.id).checkpoint.state, "ready");

  const applied = await run(stateDir, ["undo", run0.id, "--apply"]);
  assert.equal(applied.code, 0);
  assert.match(applied.stdout, /Undo complete/);
  assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "old");
  assert.equal(history.readRun(run0.id).checkpoint.state, "undone");
  const again = await run(stateDir, ["undo", run0.id, "--apply"]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /Checkpoint is undone/);

  assert.equal((await run(stateDir, ["undo", run0.id])).code, 2);
  assert.equal((await run(stateDir, ["undo", run0.id, "--dry-run", "--apply"])).code, 2);
  assert.match((await run(stateDir, ["undo"])).stderr, /Usage: agent-hub history undo/);
  const noCp = makeRun(folder);
  await history.saveRun(noCp);
  const noCheckpoint = await run(stateDir, ["undo", noCp.id, "--dry-run"]);
  assert.equal(noCheckpoint.code, 1);
  assert.match(noCheckpoint.stderr, /no checkpoint/i);
});

test("undo apply leaves a conflict alone and --force overwrites it", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old", "utf8");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "run result", "utf8");
  const checkpoint = finishCheckpoint(token);
  const run0 = makeRun(folder, { readOnly: false, checkpoint });
  await history.saveRun(run0);
  writeFileSync(join(folder, "a.txt"), "changed by someone", "utf8");
  const conflict = await run(stateDir, ["undo", run0.id, "--apply"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stdout, /conflict\s+a\.txt/);
  assert.match(conflict.stdout, /Undo incomplete/);
  assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "changed by someone");
  const forced = await run(stateDir, ["undo", run0.id, "--apply", "--force"]);
  assert.equal(forced.code, 0);
  assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "old");
});

test("remove takes an id or --all, and --all needs --yes or an allowed confirmation", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  const one = makeRun(folder, { at: "2026-12-23T10:00:00.000Z" });
  const two = makeRun(folder, { at: "2026-12-23T11:00:00.000Z" });
  await history.saveRun(one);
  await history.saveRun(two);

  const removed = await run(stateDir, ["remove", one.id]);
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /Removed run/);
  assert.equal((await run(stateDir, ["remove", one.id])).code, 1);

  const noConfirm = await run(stateDir, ["remove", "--all"]);
  assert.equal(noConfirm.code, 1);
  assert.equal(history.listRuns().length, 1);

  let asked = 0;
  const declined = await run(stateDir, ["remove", "--all"], {
    askYesNo: async () => { asked += 1; return false; },
  });
  assert.equal(asked, 1);
  assert.equal(declined.code, 0);
  assert.match(declined.stdout, /Cancelled/);
  assert.equal(history.listRuns().length, 1);

  const confirmed = await run(stateDir, ["remove", "--all"], { askYesNo: async () => true });
  assert.equal(confirmed.code, 0);
  assert.equal(history.listRuns().length, 0);

  await history.saveRun(makeRun(folder));
  let askCalls = 0;
  const forced = await run(stateDir, ["remove", "--all", "--yes"], {
    askYesNo: async () => { askCalls += 1; return false; },
  });
  assert.equal(forced.code, 0);
  assert.equal(askCalls, 0);
  assert.equal(history.listRuns().length, 0);
  assert.equal((await run(stateDir, ["remove", "--all", "extra", "--yes"])).code, 2);
  assert.equal((await run(stateDir, ["remove"])).code, 2);
  assert.equal((await run(stateDir, ["remove", "id", "--yes"])).code, 2);
});

test("remove by id prunes unused copies and cache entries", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "new");
  const checkpoint = finishCheckpoint(token);
  const saved = makeRun(folder, { checkpoint });
  await history.saveRun(saved);
  const cacheDir = historyPaths(stateDir).cache;
  assert.ok(readdirSync(cacheDir).length > 0);
  const hashes = [...new Set(checkpoint.files.flatMap((change) => [change.before, change.after]).filter(Boolean))];
  assert.ok(hashes.length >= 2);
  for (const hash of hashes) ageBlob(stateDir, hash, 3 * 60 * 60 * 1000);
  const removed = await run(stateDir, ["remove", saved.id]);
  assert.equal(removed.code, 0);
  assert.equal(history.listRuns().length, 0);
  for (const hash of hashes) assert.equal(existsSync(blobFile(stateDir, hash)), false, hash);
  assert.equal(readdirSync(cacheDir).length, 0);
});

test("remove --all deletes runs, cache and copies when no call is running", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "new");
  const checkpoint = finishCheckpoint(token);
  await history.saveRun(makeRun(folder, { checkpoint }));
  const cacheDir = historyPaths(stateDir).cache;
  const hashes = checkpoint.files.flatMap((change) => [change.before, change.after]).filter(Boolean);
  const removed = await run(stateDir, ["remove", "--all", "--yes"]);
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /Removed 1 run/);
  assert.doesNotMatch(removed.stdout, /Copies of files from the last two hours stay/);
  assert.equal(history.listRuns().length, 0);
  assert.equal(existsSync(cacheDir), false);
  for (const hash of hashes) assert.equal(existsSync(blobFile(stateDir, hash)), false, hash);
  assert.equal((await history.usage()).blobs, 0);
});

test("remove --all keeps recent copies while a call may own them and says what deletes them", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "new");
  const checkpoint = finishCheckpoint(token);
  await history.saveRun(makeRun(folder, { checkpoint }));
  const hashes = checkpoint.files.flatMap((change) => [change.before, change.after]).filter(Boolean);
  const slot = runningCallSlot(stateDir);
  const removed = await run(stateDir, ["remove", "--all", "--yes"]);
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /Removed 1 run/);
  assert.match(removed.stdout, /Copies of files from the last two hours stay/);
  assert.equal(history.listRuns().length, 0);
  for (const hash of hashes) assert.equal(existsSync(blobFile(stateDir, hash)), true, hash);
  rmSync(slot, { force: true });
});

test("history off keeps stored copies and removes unused ones when no call can own them", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "new");
  const checkpoint = finishCheckpoint(token);
  const saved = makeRun(folder, { checkpoint });
  await history.saveRun(saved);
  const orphanHash = createHash("sha256").update("orphan").digest("hex");
  const orphan = blobFile(stateDir, orphanHash);
  mkdirSync(dirname(orphan), { recursive: true });
  writeFileSync(orphan, "orphan", "utf8");
  const off = await run(stateDir, ["off"]);
  assert.equal(off.code, 0);
  assert.equal(existsSync(orphan), false);
  for (const change of checkpoint.files) {
    for (const hash of [change.before, change.after]) {
      if (hash) assert.equal(existsSync(blobFile(stateDir, hash)), true, hash);
    }
  }
  assert.equal(history.readRun(saved.id)?.id, saved.id);
});

test("history off and removing one run leave the other runs alone, even over the limit", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  const runs = [1, 2, 3, 4].map((day) => makeRun(folder, { at: `2026-12-0${day}T10:00:00.000Z` }));
  for (const saved of runs) await history.saveRun(saved);
  saveHistorySettings(stateDir, { maxRuns: 1 });
  assert.equal((await run(stateDir, ["off"])).code, 0);
  assert.equal(history.listRuns({ limit: 10 }).length, 4);
  assert.equal((await run(stateDir, ["remove", runs[3].id])).code, 0);
  assert.equal(history.listRuns({ limit: 10 }).length, 3);
});

test("history off says so when its setting can't be saved", async (t) => {
  const { stateDir } = await setup(t);
  const file = historyPaths(stateDir).settings;
  rmSync(file, { force: true });
  mkdirSync(join(file, "in the way"), { recursive: true });
  const off = await run(stateDir, ["off"]);
  assert.equal(off.code, 1);
  assert.notEqual(off.stderr, "");
});

test("history off keeps recent unused copies and warns while a call may own them", async (t) => {
  const { stateDir, folder } = await setup(t);
  const history = createHistory({ stateDir });
  writeFileSync(join(folder, "a.txt"), "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "new");
  const checkpoint = finishCheckpoint(token);
  await history.saveRun(makeRun(folder, { checkpoint }));
  await history.removeRun(history.listRuns()[0].id);
  const hashes = checkpoint.files.flatMap((change) => [change.before, change.after]).filter(Boolean);
  const slot = runningCallSlot(stateDir);
  const off = await run(stateDir, ["off"]);
  assert.equal(off.code, 0);
  assert.match(off.stdout, /Copies of files from the last two hours stay/);
  assert.match(off.stdout, /Run history off after it ends/);
  for (const hash of hashes) assert.equal(existsSync(blobFile(stateDir, hash)), true, hash);
  rmSync(slot, { force: true });
  const again = await run(stateDir, ["off"]);
  assert.equal(again.code, 0);
  for (const hash of hashes) assert.equal(existsSync(blobFile(stateDir, hash)), false, hash);
});

test("unknown commands and wrong usage return 2 with usage lines", async (t) => {
  const { stateDir } = await setup(t);
  const none = await run(stateDir, []);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /^Usage: agent-hub history /);
  const unknown = await run(stateDir, ["frobnicate"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /^Unknown history command/);
  for (const command of ["on", "off", "status", "list", "show", "compare", "replay", "undo", "remove"]) {
    const result = await run(stateDir, [command, "--definitely-unknown"]);
    assert.equal(result.code, 2, `${command} should reject an unknown option`);
    assert.match(result.stderr, /Usage: agent-hub history /, `${command} should print a usage line`);
  }
});

test("a forced undo keeps the content it replaced, says where, and cleaning up does not remove it", async (t) => {
  const { stateDir, folder } = setup(t);
  const file = join(folder, "a.txt");
  writeFileSync(file, "before");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(file, "after");
  const saved = makeRun(folder, { checkpoint: finishCheckpoint(token) });
  let time = Date.now();
  const history = createHistory({ stateDir, now: () => time });
  await history.saveRun(saved);
  writeFileSync(file, "my own later work");
  const undone = await run(stateDir, ["undo", saved.id, "--apply", "--force"]);
  assert.equal(undone.code, 0, undone.stderr);
  assert.equal(readFileSync(file, "utf8"), "before");
  const copy = /kept with the run: (.+)$/m.exec(undone.stdout)?.[1];
  assert.equal(readFileSync(copy, "utf8"), "my own later work");
  time += 24 * 60 * 60 * 1000;
  await history.prune();
  assert.equal(readFileSync(copy, "utf8"), "my own later work");
  assert.equal(history.readRun(saved.id).checkpoint.state, "undone");
});

test("show prints the whole prompt and answer without control characters", async (t) => {
  const { stateDir, folder } = setup(t);
  const saved = makeRun(folder, { prompt: "line one\nline two", answer: `first${String.fromCharCode(27)}[2J\nsecond` });
  await createHistory({ stateDir }).saveRun(saved);
  const { stdout } = await run(stateDir, ["show", saved.id]);
  assert.match(stdout, /Prompt:\nline one\nline two\n\nAnswer:\nfirst\[2J\nsecond\n$/);
});

test("undo waits for its turn while a helper edits the folder", async (t) => {
  const { stateDir, folder } = setup(t);
  writeFileSync(join(folder, "a.txt"), "before");
  const token = beginCheckpoint({ stateDir, folder });
  writeFileSync(join(folder, "a.txt"), "after");
  const saved = await createHistory({ stateDir }).saveRun(makeRun(folder, { checkpoint: finishCheckpoint(token) }));
  const lock = await takeEditLock({ lockDir: historyPaths(stateDir).locks, folder, info: { caller: "claude", agent: "codex", callId: "call" } });
  const refused = await run(stateDir, ["undo", saved.id, "--apply"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /codex \(asked by claude\) has been editing/);
  assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "after");
  assert.equal((await run(stateDir, ["undo", saved.id, "--dry-run"])).code, 0, "looking is always allowed");
  lock.release();
  assert.equal((await run(stateDir, ["undo", saved.id, "--apply"])).code, 0);
  assert.equal(readFileSync(join(folder, "a.txt"), "utf8"), "before");
  const next = await takeEditLock({ lockDir: historyPaths(stateDir).locks, folder, info: { caller: "claude", agent: "codex", callId: "next" } });
  assert.ok(next.release, "undo gives its lock back");
  next.release();
});
