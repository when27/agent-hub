import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonFile } from "../harness-hub/protocol.js";
import {
  MAX_TRIGGERS,
  readTriggerStates,
  readTriggers,
  removeTrigger,
  saveTrigger,
  setTriggerEnabled,
  settingsFile,
  triggerStateFile,
  triggerError,
  updateTriggerState,
} from "./store.js";

function makeState(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-triggers-store-"));
  const folder = join(dir, "project");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return { dir, folder };
}

test("valid triggers cover all four kinds and optional job fields", async (t) => {
  const { dir, folder } = makeState(t);
  mkdirSync(folder, { recursive: true });
  const valid = {
    schedule: { enabled: true, when: { schedule: "30 7 * * 1-5" }, task: "Review the logs", agent: "gemini", model: "m", effort: "high", role: "auditor", alibaba: true, timeoutSec: 600, folder },
    every: { enabled: false, when: { schedule: "every 30m" }, task: "Poll" },
    files: { enabled: true, when: { files: ["src/**/*.js", "docs/*.md"], settleSec: 15 }, task: "Review changes", folder },
    git: { enabled: true, when: { git: "branch", branch: "main" }, task: "Review branch", folder },
    remote: { enabled: true, when: { git: "branch", branch: "origin/main" }, task: "Review remote", folder },
    webhook: { enabled: true, when: { webhook: { secretEnv: "GITHUB_HOOK_SECRET", events: ["push"] } }, task: "Handle push" },
    catchup: { enabled: true, when: { schedule: "0 2 * * *" }, task: "Catch up on missed times", catchUp: true },
  };
  for (const [name, trigger] of Object.entries(valid)) {
    assert.equal(triggerError(name, trigger), undefined, name);
    await saveTrigger(dir, name, trigger);
  }
  const { triggers, problems } = readTriggers(dir);
  assert.deepEqual(problems, []);
  for (const [name, trigger] of Object.entries(valid)) assert.deepEqual(triggers[name], trigger);
  assert.equal(Object.keys(triggers).length, Object.keys(valid).length);
});

test("validation refuses unknown keys, two kinds, bad folders, secrets and missing agent", async (t) => {
  const { dir, folder } = makeState(t);
  mkdirSync(folder, { recursive: true });
  const base = { enabled: true, when: { schedule: "every 5m" }, task: "Do it" };
  const invalid = [
    ["Upper", base],
    ["-bad", base],
    ["has_under", base],
    ["x", { ...base, extra: 1 }],
    ["x", { ...base, enabled: "true" }],
    ["x", { ...base, task: "" }],
    ["x", { ...base, task: "x".repeat(20001) }],
    ["x", { ...base, task: "   " }],
    ["x", { ...base, when: {} }],
    ["x", { ...base, when: { schedule: "every 5m", files: ["*.js"] } }],
    ["x", { ...base, when: { schedule: "every 5m", extra: 1 } }],
    ["x", { ...base, when: { files: ["*.js"] } }],
    ["x", { ...base, when: { files: [] }, folder }],
    ["x", { ...base, when: { files: Array.from({ length: 21 }, (_, i) => `f${i}.js`) }, folder }],
    ["x", { ...base, when: { files: ["../*.js"] }, folder }],
    ["x", { ...base, when: { files: ["*.js"], settleSec: 0 }, folder }],
    ["x", { ...base, when: { files: ["*.js"], settleSec: 3601 }, folder }],
    ["x", { ...base, when: { git: "branch", branch: "-main" }, folder }],
    ["x", { ...base, when: { git: "branch", branch: "main" } }],
    ["x", { ...base, when: { git: "tag", branch: "main" }, folder }],
    ["x", { ...base, when: { webhook: { secretEnv: "not a name" } } }],
    ["x", { ...base, when: { webhook: { secretEnv: "HOOK", secret: "value" } } }],
    ["x", { ...base, when: { webhook: { secretEnv: "HOOK", events: [] } } }],
    ["x", { ...base, folder: "relative/folder" }],
    ["x", { ...base, folder: join(folder, "missing") }],
    ["x", { ...base, folder: join(folder, "file.txt") }],
    ["x", { ...base, model: "m" }],
    ["x", { ...base, effort: "high" }],
    ["x", { ...base, alibaba: true }],
    ["x", { ...base, role: "nope" }],
    ["x", { ...base, timeoutSec: 0 }],
    ["x", { ...base, timeoutSec: 5401 }],
    ["x", { ...base, catchUp: true }],
    ["x", { ...base, catchUp: false }],
    ["x", { enabled: true, when: { schedule: "*/5 * * * *" }, task: "x", catchUp: "yes" }],
    ["x", { enabled: true, when: { schedule: "*/5 * * * *" }, task: "x", catchUp: 1 }],
    ["x", { enabled: true, when: { files: ["*.js"] }, task: "x", folder, catchUp: true }],
    ["x", { enabled: true, when: { git: "branch", branch: "main" }, task: "x", folder, catchUp: true }],
    ["x", { enabled: true, when: { webhook: { secretEnv: "HOOK" } }, task: "x", catchUp: true }],
  ];
  writeFileSync(join(folder, "file.txt"), "x");
  for (const [name, trigger] of invalid) {
    const problem = triggerError(name, trigger);
    assert.equal(typeof problem, "string", `${name}: ${JSON.stringify(trigger)} should be refused`);
    assert.ok(problem.length > 0);
  }
});

test("a broken entry is left out and named while other entries still load", async (t) => {
  const { dir, folder } = makeState(t);
  mkdirSync(folder, { recursive: true });
  writeJsonFile(settingsFile(dir), {
    version: 1,
    triggers: {
      good: { enabled: true, when: { schedule: "every 5m" }, task: "ok" },
      bad: { enabled: true, when: { files: ["../x"] }, task: "bad", folder },
    },
  });
  const { triggers, problems } = readTriggers(dir);
  assert.deepEqual(Object.keys(triggers), ["good"]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /"bad"/);
});

test("a broken settings file is never overwritten by save, remove or enable", async (t) => {
  const { dir } = makeState(t);
  const file = settingsFile(dir);
  mkdirSync(join(dir, "local"), { recursive: true });
  const brokenText = "{ this is not json";
  writeFileSync(file, brokenText);
  assert.equal(readTriggers(dir).problems.length, 1);
  await assert.rejects(saveTrigger(dir, "x", { enabled: true, when: { schedule: "every 5m" }, task: "x" }), /broken/i);
  await assert.rejects(removeTrigger(dir, "x"), /broken/i);
  await assert.rejects(setTriggerEnabled(dir, "x", false), /broken/i);
  assert.equal(readFileSync(file, "utf8"), brokenText);
});

test("save, remove, enable and state updates share one state file and enforce limits", async (t) => {
  const { dir } = makeState(t);
  const trigger = { enabled: true, when: { schedule: "every 5m" }, task: "first" };
  await saveTrigger(dir, "first", trigger);
  assert.equal(await removeTrigger(dir, "missing"), false);
  assert.equal(await removeTrigger(dir, "first"), true);
  assert.equal(readTriggers(dir).triggers.first, undefined);
  await saveTrigger(dir, "first", trigger);
  const disabled = await setTriggerEnabled(dir, "first", false);
  assert.equal(disabled.enabled, false);
  assert.equal(readTriggers(dir).triggers.first.enabled, false);
  await assert.rejects(setTriggerEnabled(dir, "missing", true), /not found/);

  const states = await updateTriggerState(dir, "first", { lastKey: "abc", lastJobId: "work_0123456789abcdef" });
  assert.equal(states.lastKey, "abc");
  assert.equal(readTriggerStates(dir).states.first.lastJobId, "work_0123456789abcdef");
  const cleared = await updateTriggerState(dir, "first", { lastKey: undefined, lastError: "bad\nstack\nat x" });
  assert.equal(cleared.lastKey, undefined);
  assert.equal(cleared.lastError, "bad stack");

  const many = {};
  for (let index = 0; index < MAX_TRIGGERS; index += 1) {
    many[`t${index}`] = { enabled: true, when: { schedule: "every 5m" }, task: `task ${index}` };
  }
  writeJsonFile(settingsFile(dir), { version: 1, triggers: many });
  await assert.rejects(
    saveTrigger(dir, "overflow", { enabled: true, when: { schedule: "every 5m" }, task: "too many" }),
    /at most 50/i,
  );
  assert.equal(Object.keys(readTriggers(dir).triggers).length, MAX_TRIGGERS);
});

test("removing a trigger forgets what it did, so a new one with its name starts from nothing", async (t) => {
  const { dir } = makeState(t);
  const trigger = { enabled: true, when: { schedule: "every 5m" }, task: "first" };
  await saveTrigger(dir, "first", trigger);
  await saveTrigger(dir, "second", trigger);
  await updateTriggerState(dir, "first", {
    lastFiredAt: 5,
    lastKey: "abc",
    scheduleSeen: { schedule: "every 5m", at: 10 },
  });
  await updateTriggerState(dir, "second", { lastFiredAt: 6 });
  await removeTrigger(dir, "first");
  assert.deepEqual(readTriggerStates(dir).states, { second: { lastFiredAt: 6 } });
  await saveTrigger(dir, "first", trigger);
  assert.equal(readTriggerStates(dir).states.first?.scheduleSeen, undefined);
});

test("a trigger whose folder is gone can still be switched off, but not on", async (t) => {
  const { dir } = makeState(t);
  const folder = join(dir, "gone");
  mkdirSync(folder);
  await saveTrigger(dir, "watch", { enabled: true, when: { files: ["*.txt"] }, task: "look", folder });
  rmSync(folder, { recursive: true });
  assert.equal((await setTriggerEnabled(dir, "watch", false)).enabled, false);
  assert.equal(JSON.parse(readFileSync(settingsFile(dir), "utf8")).triggers.watch.enabled, false);
  await assert.rejects(setTriggerEnabled(dir, "watch", true), /folder/i);
});

test("a state file that cannot be read for a moment is not written over", async (t) => {
  const { dir } = makeState(t);
  await updateTriggerState(dir, "first", { lastKey: "abc" });
  const original = fs.readFileSync;
  const setRead = (read) => { fs.readFileSync = read; syncBuiltinESMExports(); };
  t.after(() => setRead(original));
  setRead((file, ...rest) => {
    if (String(file).endsWith("triggers-state.json")) throw Object.assign(new Error("in use"), { code: "EIO" });
    return original(file, ...rest);
  });
  await assert.rejects(updateTriggerState(dir, "second", { lastKey: "def" }), /Could not read trigger state file \(EIO\)/);
  setRead(original);
  assert.deepEqual(readTriggerStates(dir).states, { first: { lastKey: "abc" } });
});

test("scheduleSeen keeps only a valid schedule and time, and damaged markers count as none", async (t) => {
  const { dir } = makeState(t);
  await saveTrigger(dir, "tick", { enabled: true, when: { schedule: "* * * * *" }, task: "Tick", catchUp: true });
  const saved = await updateTriggerState(dir, "tick", { scheduleSeen: { schedule: "* * * * *", at: 1234 } });
  assert.deepEqual(saved.scheduleSeen, { schedule: "* * * * *", at: 1234 });
  assert.deepEqual(readTriggerStates(dir).states.tick.scheduleSeen, { schedule: "* * * * *", at: 1234 });
  const cleared = await updateTriggerState(dir, "tick", { scheduleSeen: undefined });
  assert.equal(cleared.scheduleSeen, undefined);

  writeJsonFile(triggerStateFile(dir), {
    version: 1,
    triggers: {
      badtype: { scheduleSeen: "nope", lastKey: "a" },
      badschedule: { scheduleSeen: { schedule: 5, at: 1 } },
      badtime: { scheduleSeen: { schedule: "x", at: "later" } },
      emptyschedule: { scheduleSeen: { schedule: "", at: 1 } },
      good: { scheduleSeen: { schedule: "*/5 * * * *", at: 99, extra: true }, lastFiredAt: 5 },
    },
  });
  const { states } = readTriggerStates(dir);
  for (const name of ["badtype", "badschedule", "badtime", "emptyschedule"]) {
    assert.equal("scheduleSeen" in states[name], false, name);
  }
  assert.equal(states.badtype.lastKey, "a");
  assert.deepEqual(states.good.scheduleSeen, { schedule: "*/5 * * * *", at: 99 });
  assert.equal(states.good.lastFiredAt, 5);
});

test("switching a catch-up trigger on removes its missed-time marker", async (t) => {
  const { dir } = makeState(t);
  const trigger = { enabled: false, when: { schedule: "* * * * *" }, task: "Tick", catchUp: true };
  await saveTrigger(dir, "tick", trigger);
  await updateTriggerState(dir, "tick", {
    lastFiredAt: 7,
    scheduleSeen: { schedule: "* * * * *", at: 1234 },
  });
  const enabled = await setTriggerEnabled(dir, "tick", true);
  assert.equal(enabled.enabled, true);
  const state = readTriggerStates(dir).states.tick;
  assert.equal(state.scheduleSeen, undefined);
  assert.equal(state.lastFiredAt, 7, "other state stays");

  await setTriggerEnabled(dir, "tick", false);
  await updateTriggerState(dir, "tick", { scheduleSeen: { schedule: "* * * * *", at: 5555 } });
  await setTriggerEnabled(dir, "tick", true);
  assert.equal(readTriggerStates(dir).states.tick.scheduleSeen, undefined);
});

test("saving a disabled or non-catch-up trigger as enabled catch-up removes its marker", async (t) => {
  const { dir } = makeState(t);
  const cron = { when: { schedule: "* * * * *" }, task: "Tick" };
  const marker = { schedule: "* * * * *", at: 1234 };

  await saveTrigger(dir, "fromoff", { enabled: false, ...cron, catchUp: true });
  await updateTriggerState(dir, "fromoff", { lastFiredAt: 7, lastKey: "k", scheduleSeen: marker });
  await saveTrigger(dir, "fromoff", { enabled: true, ...cron, catchUp: true });
  const fromOff = readTriggerStates(dir).states.fromoff;
  assert.equal(fromOff.scheduleSeen, undefined);
  assert.deepEqual([fromOff.lastFiredAt, fromOff.lastKey], [7, "k"]);

  await saveTrigger(dir, "without", { enabled: true, ...cron });
  await updateTriggerState(dir, "without", { lastFiredAt: 8, lastKey: "w", scheduleSeen: marker });
  await saveTrigger(dir, "without", { enabled: true, ...cron, catchUp: true });
  const without = readTriggerStates(dir).states.without;
  assert.equal(without.scheduleSeen, undefined);
  assert.deepEqual([without.lastFiredAt, without.lastKey], [8, "w"]);
});

test("saving or enabling a trigger that already catches up keeps its marker", async (t) => {
  const { dir } = makeState(t);
  const cron = { enabled: true, when: { schedule: "* * * * *" }, task: "Tick", catchUp: true };
  const marker = { schedule: "* * * * *", at: 1234 };

  await saveTrigger(dir, "saved", cron);
  await updateTriggerState(dir, "saved", { lastFiredAt: 7, scheduleSeen: marker });
  await saveTrigger(dir, "saved", { ...cron, task: "Tick again" });
  const saved = readTriggerStates(dir).states.saved;
  assert.deepEqual(saved.scheduleSeen, marker);
  assert.equal(saved.lastFiredAt, 7);

  await saveTrigger(dir, "enabled", cron);
  await updateTriggerState(dir, "enabled", { lastFiredAt: 8, scheduleSeen: marker });
  await setTriggerEnabled(dir, "enabled", true);
  const enabled = readTriggerStates(dir).states.enabled;
  assert.deepEqual(enabled.scheduleSeen, marker);
  assert.equal(enabled.lastFiredAt, 8);
});
