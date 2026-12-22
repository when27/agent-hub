import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managerHome, root } from "./platform.js";
import { lock } from "./transaction.js";
import { manage } from "./manager.js";
import { autoUpdateOn, isAutoUpdateDue, lastAutoUpdate, saveAutoUpdate, startDueClientUpdate } from "./auto-update.js";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const DAY_MS = 24 * 60 * 60 * 1000;
const updated = (id) => ({ id, updated: true, message: `${id} was updated.` });
const client = (id, extra = {}) => ({ id, title: `The ${id} app`, installed: true, canInstall: true, ...extra });

function fixture(t, { on = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-autoupdate-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const dir = managerHome(home);
  if (on) saveAutoUpdate(dir, true);
  const asked = [];
  const options = {
    home, env: {}, now: NOW, stateBase: join(home, "hub"),
    listClients: async () => [client("claude")],
    listOpenApps: async () => [],
    updateClients: async (ids) => {
      asked.push(...ids);
      return ids.map(updated);
    },
  };
  return {
    dir, asked, home,
    run: (extra = {}) => manage({ action: "clients", clientUpdate: true, due: true, ...options, ...extra }),
    file: join(dir, "autoupdate-last"),
  };
}

test("automatic updates are off by default, are saved, and a preview writes nothing", async (t) => {
  const { home, dir } = fixture(t, { on: false });
  const run = (setting, extra = {}) => manage({ action: "autoupdate", setting, home, env: {}, ...extra });
  assert.equal(autoUpdateOn(dir), false);
  assert.equal((await run("on", { dryRun: true }))[0].status, "planned");
  assert.equal(fs.existsSync(dir), false);

  assert.match((await run("on"))[0].message, /once a day when Harness Hub opens/);
  assert.equal(autoUpdateOn(dir), true);
  await assert.rejects(run("maybe"), /Use autoupdate on or off/);
  assert.equal(autoUpdateOn(dir), true);
  assert.match((await run("off"))[0].message, /no longer updated/);
  assert.equal(autoUpdateOn(dir), false);
});

test("an update is due once a day, and also after the clock or the saved file was wrong", (t) => {
  const { dir, file } = fixture(t);
  assert.equal(isAutoUpdateDue(dir, NOW), true, "never updated");
  for (const [at, isDue] of [[NOW, false], [NOW - DAY_MS + 1, false], [NOW - DAY_MS, true], [NOW + 60_000, false], [NOW + DAY_MS, true]]) {
    fs.writeFileSync(file, JSON.stringify({ at, results: [] }));
    assert.equal(isAutoUpdateDue(dir, NOW), isDue, String(at - NOW));
  }
  for (const damaged of ["{broken", "[]", "null", JSON.stringify({ at: "yesterday", results: [] }), JSON.stringify({ at: NOW })]) {
    fs.writeFileSync(file, damaged);
    assert.equal(isAutoUpdateDue(dir, NOW), true, damaged);
  }
  saveAutoUpdate(dir, false);
  assert.equal(isAutoUpdateDue(dir, NOW), false, "off");
});

test("nothing is updated or written when it is off, removed, not due, previewed, or a helper runs", async (t) => {
  const off = fixture(t, { on: false });
  assert.deepEqual(await off.run(), []);

  const removed = fixture(t);
  fs.writeFileSync(join(removed.dir, "state.json"), JSON.stringify({ schema: 1, uninstalled: true }));
  await removed.run();
  const previewed = fixture(t);
  await previewed.run({ dryRun: true });
  for (const { asked, file } of [off, removed, previewed]) {
    assert.deepEqual(asked, []);
    assert.equal(fs.existsSync(file), false);
  }

  const recent = fixture(t);
  fs.writeFileSync(recent.file, JSON.stringify({ at: NOW - 1, results: [] }));
  await recent.run();
  assert.deepEqual(recent.asked, []);
});

test("the time is saved before the work and the results after it", async (t) => {
  const { dir, run } = fixture(t);
  let during;
  await run({
    updateClients: async (ids) => {
      during = lastAutoUpdate(dir);
      return ids.map(updated);
    },
  });
  assert.deepEqual(during, { at: NOW, results: [] });
  assert.deepEqual(lastAutoUpdate(dir), { at: NOW, results: [updated("claude")] });
  assert.equal(fs.existsSync(join(dir, "manager.lock")), false);
});

test("an app is checked right before its own update, and an open one is left alone", async (t) => {
  const { dir, asked, run } = fixture(t);
  const opened = [[], ["codex"], []];
  const events = await run({
    listClients: async () => [
      client("claude"), client("missing", { installed: false }), client("codex"), client("manual", { canInstall: false }), client("deepseek"),
    ],
    listOpenApps: async () => opened.shift(),
  });
  assert.deepEqual(asked, ["claude", "deepseek"]);
  assert.deepEqual(lastAutoUpdate(dir).results, [
    updated("claude"), { id: "codex", updated: false, message: "The codex app is open and was left alone." }, updated("deepseek"),
  ]);
  assert.deepEqual(events.map(({ id, status }) => [id, status]), [["codex", "info"]]);
});

test("an app that was disconnected from the hub is not updated", async (t) => {
  const listClients = async () => [client("claude"), client("codex"), client("deepseek")];
  const some = fixture(t);
  fs.writeFileSync(join(some.dir, "state.json"), JSON.stringify({ schema: 1, disabled: ["codex"] }));
  await some.run({ listClients });
  assert.deepEqual(some.asked, ["claude", "deepseek"]);
  const one = fixture(t);
  fs.writeFileSync(join(one.dir, "state.json"), JSON.stringify({ schema: 1, selected: ["codex"], disabled: [] }));
  await one.run({ listClients });
  assert.deepEqual(one.asked, ["codex"]);
});

test("--due belongs to the update alone", async (t) => {
  const { dir, asked, home } = fixture(t);
  await assert.rejects(manage({ action: "clients", clientIds: ["claude"], due: true, home, env: {} }), /--due only works with clients update/);
  assert.deepEqual([asked, lastAutoUpdate(dir)], [[], null]);
});

test("nothing more is updated when the running programs cannot be listed", async (t) => {
  const { dir, asked, run } = fixture(t);
  const lists = [async () => [], async () => { throw new Error("The running programs could not be listed."); }];
  const events = await run({
    listClients: async () => [client("claude"), client("codex"), client("deepseek")],
    listOpenApps: () => lists.shift()(),
  });
  assert.deepEqual(asked, ["claude"]);
  assert.equal(events.at(-1).status, "warning");
  assert.match(lastAutoUpdate(dir).results.at(-1).message, /could not be listed\. No more agent apps were updated/);
});

test("a manager that is already working keeps the update out", async (t) => {
  const { dir, asked, run, file } = fixture(t);
  const release = lock(dir);
  try {
    await assert.rejects(run());
  } finally {
    release();
  }
  assert.deepEqual(asked, []);
  assert.equal(fs.existsSync(file), false);
});

test("Harness Hub starts a due update as a program of its own and otherwise nothing", (t) => {
  const { dir, file } = fixture(t);
  const starts = [];
  const spawnImpl = (...args) => {
    starts.push(args);
    return Object.assign(new EventEmitter(), { unref: () => starts.push("unref") });
  };
  assert.equal(startDueClientUpdate(dir, { env: { A: "1" }, spawnImpl }), true);
  const [[command, args, options], unref] = starts;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [join(root, "bin", "updater.js"), "clients", "update", "--due"]);
  assert.deepEqual([options.detached, options.stdio, options.windowsHide, options.env], [true, "ignore", true, { A: "1" }]);
  assert.equal(unref, "unref");

  fs.writeFileSync(file, JSON.stringify({ at: Date.now(), results: [] }));
  assert.equal(startDueClientUpdate(dir, { spawnImpl }), false);
  assert.equal(starts.length, 2);
  fs.rmSync(file);
  assert.equal(startDueClientUpdate(dir), false, "tests never start the real program");
});
