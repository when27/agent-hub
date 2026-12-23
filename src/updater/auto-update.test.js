import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managerHome, root } from "./platform.js";
import { lock } from "./transaction.js";
import { manage } from "./manager.js";
import { createUpdateStarter, isInUse } from "./app-use.js";
import {
  autoUpdateOn, describeAutoUpdate, dueAutoUpdate, lastAutoUpdate, saveAutoUpdate, startDueClientUpdate,
} from "./auto-update.js";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
const HOUR_MS = 60 * 60 * 1000;
const NOTHING_OPEN = { processes: [], servers: [] };
const CLAUDE_CLI = { pid: 7, name: "claude", path: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" };
const CLAUDE_APP = { pid: 8, name: "Claude", path: "C:\\Program Files\\WindowsApps\\Claude_1_x64__pz\\app\\Claude.exe", window: true };
const CLAUDE_IN_APP = { pid: 9, name: "claude", path: "C:\\Users\\me\\AppData\\Local\\Claude-Data\\c\\claude-code\\2.1.355\\a\\claude.exe" };
const updated = (id) => ({ id, updated: true, message: `${id} was updated.` });
const client = (id, extra = {}) => ({ id, title: `The ${id} app`, installed: true, canInstall: true, ...extra });

function fixture(t, { isNew = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-autoupdate-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const dir = managerHome(home);
  if (!isNew) fs.mkdirSync(dir, { recursive: true });
  const asked = [];
  const options = {
    home, env: {}, now: NOW, stateBase: join(home, "hub"),
    listClients: async () => [client("claude")],
    findClientProgram: async (id) => (id === "deepseek" ? "C:\\Programs\\DeepSeek Harness\\resources\\dsh.cmd" : undefined),
    listRunning: async () => NOTHING_OPEN,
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

test("automatic updates are on until they are turned off, are saved, and a preview writes nothing", async (t) => {
  const { home, dir } = fixture(t, { isNew: true });
  const run = (setting, extra = {}) => manage({ action: "autoupdate", setting, home, env: {}, ...extra });
  assert.equal(autoUpdateOn(dir), true);
  assert.equal((await run("off", { dryRun: true }))[0].status, "planned");
  assert.equal(fs.existsSync(dir), false);

  assert.match((await run("on"))[0].message, /updated when Harness Hub opens/);
  assert.equal(autoUpdateOn(dir), true);
  await assert.rejects(run("maybe"), /Use autoupdate on or off/);
  assert.equal(autoUpdateOn(dir), true);
  assert.match((await run("off"))[0].message, /no longer updated/);
  assert.equal(autoUpdateOn(dir), false);
  fs.writeFileSync(join(dir, "autoupdate"), "damaged");
  assert.equal(autoUpdateOn(dir), false, "an unclear setting never starts an installer");
});

test("an update is due after an hour, and also after the clock or the saved file was wrong", (t) => {
  const { dir, file } = fixture(t);
  assert.equal(dueAutoUpdate(dir, NOW), "all", "never updated");
  for (const [at, due] of [[NOW, null], [NOW - HOUR_MS + 1, null], [NOW - HOUR_MS, "all"], [NOW + 60_000, null], [NOW + HOUR_MS, "all"]]) {
    fs.writeFileSync(file, JSON.stringify({ at, results: [] }));
    assert.equal(dueAutoUpdate(dir, NOW), due, String(at - NOW));
  }
  fs.writeFileSync(file, JSON.stringify({ at: NOW, results: [], waiting: [{ id: "claude", isApp: false }] }));
  assert.equal(dueAutoUpdate(dir, NOW), "waiting");
  fs.writeFileSync(file, JSON.stringify({ at: NOW, results: [], waiting: [null, 3, {}] }));
  assert.equal(dueAutoUpdate(dir, NOW), null, "damaged entries");
  for (const damaged of ["{broken", "[]", "null", JSON.stringify({ at: "yesterday", results: [] }), JSON.stringify({ at: NOW })]) {
    fs.writeFileSync(file, damaged);
    assert.equal(dueAutoUpdate(dir, NOW), "all", damaged);
  }
  saveAutoUpdate(dir, false);
  assert.equal(dueAutoUpdate(dir, NOW), null, "off");
});

test("nothing is updated or written when it is off, removed, not due, previewed, or a helper runs", async (t) => {
  const off = fixture(t);
  saveAutoUpdate(off.dir, false);
  assert.deepEqual(await off.run(), []);

  const removed = fixture(t);
  fs.writeFileSync(join(removed.dir, "state.json"), JSON.stringify({ schema: 1, uninstalled: true }));
  await removed.run();
  const previewed = fixture(t);
  await previewed.run({ dryRun: true });
  const helping = fixture(t);
  fs.mkdirSync(join(helping.home, "hub", "run"), { recursive: true });
  fs.writeFileSync(join(helping.home, "hub", "run", `${process.pid}-x.json`), "{}");
  await helping.run();
  for (const { asked, file } of [off, removed, previewed, helping]) {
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
  assert.deepEqual(during, { at: NOW, results: [], waiting: [], startedAt: NOW });
  assert.deepEqual(lastAutoUpdate(dir), { at: NOW, results: [updated("claude")], waiting: [], startedAt: undefined });
  assert.equal(fs.existsSync(join(dir, "manager.lock")), false);
});

test("an app is checked right before its own update, and one in use waits until it closes", async (t) => {
  const { dir, asked, run } = fixture(t);
  const codexOpen = { processes: [{ pid: 5, name: "codex", path: "/usr/local/bin/codex" }], servers: [] };
  const opened = [NOTHING_OPEN, codexOpen, NOTHING_OPEN];
  const events = await run({
    listClients: async () => [
      client("claude"), client("missing", { installed: false }), client("codex"), client("manual", { canInstall: false }), client("deepseek"),
    ],
    listRunning: async () => opened.shift(),
  });
  assert.deepEqual(asked, ["claude", "deepseek"]);
  assert.deepEqual(lastAutoUpdate(dir).results, [
    updated("claude"), { id: "codex", updated: false, message: "The codex app is in use and gets its turn when you close it." }, updated("deepseek"),
  ]);
  assert.deepEqual(lastAutoUpdate(dir).waiting, [{ id: "codex", isApp: false }]);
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
  const lists = [async () => NOTHING_OPEN, async () => { throw new Error("The running programs could not be listed."); }];
  const events = await run({
    listClients: async () => [client("claude"), client("codex"), client("deepseek")],
    listRunning: () => lists.shift()(),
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

test("only the program that gets replaced counts as in use, not the desktop app beside it", () => {
  const claude = { id: "claude", isApp: false };
  const server = (ppid) => ({ caller: "claude", pid: 100, ppid });
  const cases = [
    ["nothing", [], [], false],
    ["the command line program", [CLAUDE_CLI], [], true],
    ["the desktop app and its own copy", [CLAUDE_APP, CLAUDE_IN_APP], [server(CLAUDE_IN_APP.pid)], false],
    ["both", [CLAUDE_APP, CLAUDE_CLI], [], true],
    ["the macOS app", [{ pid: 3, name: "/Applications/Claude.app/Contents/MacOS/Claude", path: "/Applications/Claude.app/Contents/MacOS/Claude" }], [], false],
    ["a command that runs through Node.js", [], [server(55)], true],
    ["another agent", [{ pid: 5, name: "codex", path: "/usr/bin/codex" }], [{ caller: "codex", pid: 6, ppid: 5 }], false],
    ["the Claude app from the web on Windows", [
      { pid: 10, name: "claude", path: "C:\\Users\\me\\AppData\\Roaming\\Claude\\claude-code\\2.1.1\\claude.exe" },
    ], [], false],
    ["the Claude desktop app installed by the web installer", [
      { pid: 11, name: "claude", path: "C:\\Users\\me\\AppData\\Local\\AnthropicClaude\\app-1.0\\claude.exe" },
    ], [], false],
    ["the Claude app from the web on macOS", [
      { pid: 12, name: "claude", path: "/Users/me/Library/Application Support/Claude/claude-code/2.1.1/claude" },
    ], [], false],
    ["a connection with an unlisted parent while the Claude app is open", [CLAUDE_APP], [server(999)], false],
    ["a connection with an unlisted parent and no Claude program", [], [server(999)], true],
  ];
  for (const [name, processes, servers, expected] of cases) assert.equal(isInUse(claude, { processes, servers }), expected, name);
  assert.equal(isInUse({ id: "claude", isApp: true }, { processes: [CLAUDE_APP], servers: [] }), true, "a command that belongs to the app");
});

test("a command that comes with a desktop app waits for that app", async (t) => {
  const { dir, asked, run } = fixture(t);
  const app = { pid: 4, name: "DeepSeek Harness", path: "C:\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe", window: false };
  await run({ listClients: async () => [client("deepseek")], listRunning: async () => ({ processes: [app], servers: [] }) });
  assert.deepEqual([asked, lastAutoUpdate(dir).waiting], [[], [{ id: "deepseek", isApp: true }]]);
});

test("a waiting app is updated alone, and what is known about the others stays", async (t) => {
  const { dir, asked, run, file } = fixture(t);
  const earlier = NOW - 5 * 60_000;
  fs.writeFileSync(file, JSON.stringify({
    at: earlier, waiting: [{ id: "codex", isApp: false }],
    results: [updated("claude"), { id: "codex", updated: false, message: "in use" }],
  }));
  await run({ listClients: async () => [client("claude"), client("codex")] });
  assert.deepEqual(asked, ["codex"]);
  const last = lastAutoUpdate(dir);
  assert.deepEqual([last.at, last.waiting, last.results], [earlier, [], [updated("claude"), updated("codex")]]);
});

test("the window starts the update that belongs to its opening, and again once a waiting app has closed, at most once a minute", (t) => {
  const { dir, file, home } = fixture(t);
  const save = (waiting) => fs.writeFileSync(file, JSON.stringify({ at: NOW, results: [], waiting }));
  let clock = NOW;
  let starts = 0;
  const look = createUpdateStarter({ dir, stateBase: home, now: () => clock, start: () => Boolean(++starts), listServers: () => [] });
  assert.equal(look(null), true, "opening does not wait for the process list");
  clock += 59_999;
  assert.equal(look([]), false);
  clock += 1;
  assert.equal(look([]), true, "nothing was recorded, so the first try did not get through");
  clock += 60_000;
  save([]);
  assert.equal(look([]), false, "nobody waits");
  save([{ id: "claude", isApp: false }]);
  assert.equal(look(null), false, "unknown programs");
  assert.equal(look([CLAUDE_CLI]), false, "still open");
  assert.equal(look([CLAUDE_APP]), true, "closed; its desktop app does not matter");
  assert.equal(starts, 3);
});

test("the last update is described in one line", (t) => {
  const { dir, file } = fixture(t);
  const save = (extra) => fs.writeFileSync(file, JSON.stringify({ at: NOW, results: [updated("claude")], ...extra }));
  assert.equal(describeAutoUpdate(dir, NOW), "");
  save({ startedAt: NOW });
  assert.equal(describeAutoUpdate(dir, NOW + 60_000), "Looking for updates…");
  assert.match(describeAutoUpdate(dir, NOW + HOUR_MS), /^Last check .+: claude was updated\.$/, "an interrupted round");
  save({ results: [] });
  assert.match(describeAutoUpdate(dir, NOW), /: nothing to update\.$/);
  saveAutoUpdate(dir, false);
  assert.equal(describeAutoUpdate(dir, NOW), "Turned off in the manager.");
});

test("a waiting round that breaks off keeps the apps that had no turn yet", async (t) => {
  const earlier = NOW - 5 * 60_000;
  const apps = [client("claude"), client("codex"), client("deepseek")];
  const earlierResults = [
    updated("claude"),
    { id: "codex", updated: false, message: "in use" },
    { id: "deepseek", updated: false, message: "earlier deepseek" },
    { id: "clients", updated: false, message: "old warning" },
  ];
  const waiting = [{ id: "codex", isApp: false }, { id: "deepseek", isApp: false }];

  const interrupted = fixture(t);
  fs.writeFileSync(interrupted.file, JSON.stringify({ at: earlier, waiting, results: earlierResults }));
  const lists = [async () => NOTHING_OPEN, async () => { throw new Error("The running programs could not be listed."); }];
  await interrupted.run({ listClients: async () => apps, listRunning: () => lists.shift()() });
  const saved = JSON.parse(fs.readFileSync(interrupted.file, "utf8"));
  assert.equal("startedAt" in saved, false);
  assert.deepEqual(saved.waiting, [{ id: "deepseek", isApp: false }]);
  assert.deepEqual(saved.results.find(({ id }) => id === "deepseek"), { id: "deepseek", updated: false, message: "earlier deepseek" });
  assert(saved.results.some(({ id, message }) => id === "clients" && /No more agent apps were updated/.test(message)));
  assert.equal(saved.results.some(({ message }) => message === "old warning"), false);
  assert.deepEqual(interrupted.asked, ["codex"]);

  await interrupted.run({ listClients: async () => apps });
  const next = lastAutoUpdate(interrupted.dir);
  assert.deepEqual(next.waiting, []);
  assert.deepEqual(next.results, [updated("claude"), updated("codex"), updated("deepseek")]);
  assert.equal(next.results.some(({ id }) => id === "clients"), false, "the old warning is gone");
  assert.deepEqual(interrupted.asked, ["codex", "deepseek"]);

  const unlisted = fixture(t);
  fs.writeFileSync(unlisted.file, JSON.stringify({ at: earlier, waiting, results: earlierResults }));
  await assert.rejects(
    unlisted.run({ listClients: async () => { throw new Error("cannot list clients"); } }),
    /cannot list clients/,
  );
  const unlistedSaved = JSON.parse(fs.readFileSync(unlisted.file, "utf8"));
  assert.equal("startedAt" in unlistedSaved, false);
  assert.deepEqual(unlistedSaved.waiting, waiting);
  assert.deepEqual(unlistedSaved.results, earlierResults.slice(0, 3));
  assert.deepEqual(unlisted.asked, []);
  assert.equal(dueAutoUpdate(unlisted.dir, NOW), "waiting");
});

test("a waiting app that was removed or disconnected leaves waiting", async (t) => {
  const cases = [
    ["removed", [client("codex")], undefined],
    ["disconnected", [client("codex"), client("deepseek")], { schema: 1, disabled: ["deepseek"] }],
  ];
  for (const [name, list, state] of cases) {
    const { dir, asked, run, file } = fixture(t);
    if (state) fs.writeFileSync(join(dir, "state.json"), JSON.stringify(state));
    fs.writeFileSync(file, JSON.stringify({
      at: NOW - 5 * 60_000, waiting: [{ id: "codex", isApp: false }, { id: "deepseek", isApp: false }], results: [],
    }));
    await run({ listClients: async () => list });
    assert.deepEqual(asked, ["codex"], name);
    assert.deepEqual(lastAutoUpdate(dir).waiting, [], name);
    assert.equal(dueAutoUpdate(dir, NOW), null, name);
  }
});

test("a helper that starts during a round holds the next app for its turn", async (t) => {
  const { dir, asked, run, home } = fixture(t);
  await run({
    listClients: async () => [client("claude"), client("codex")],
    updateClients: async (ids) => {
      fs.mkdirSync(join(home, "hub", "run"), { recursive: true });
      fs.writeFileSync(join(home, "hub", "run", `${process.pid}-x.json`), "{}");
      asked.push(...ids);
      return ids.map(updated);
    },
  });
  assert.deepEqual(asked, ["claude"]);
  const last = lastAutoUpdate(dir);
  assert.deepEqual(last.waiting, [{ id: "codex", isApp: false }]);
  assert.deepEqual(last.results, [
    updated("claude"),
    { id: "codex", updated: false, message: "The codex app gets its turn when the running helpers are done." },
  ]);
});

test("an app that downloaded a whole program is left alone for a day, with its message kept", async (t) => {
  const { dir, asked, run, file } = fixture(t);
  await run({
    listClients: async () => [client("claude"), client("codex")],
    updateClients: async (ids) => {
      asked.push(...ids);
      return ids.map((id) => (id === "claude" ? { ...updated(id), isCostly: true } : updated(id)));
    },
  });
  const saved = lastAutoUpdate(dir).results.find(({ id }) => id === "claude");
  assert.deepEqual(saved, { id: "claude", updated: true, message: "claude was updated.", costlyAt: NOW });
  assert.equal("isCostly" in saved, false);
  assert.deepEqual(asked, ["claude", "codex"]);

  asked.length = 0;
  await run({ now: NOW + 2 * HOUR_MS, listClients: async () => [client("claude"), client("codex")] });
  assert.deepEqual(asked, ["codex"]);
  const kept = lastAutoUpdate(dir).results;
  assert.deepEqual(kept.find(({ id }) => id === "claude"), saved);
  assert.deepEqual(kept.find(({ id }) => id === "codex"), updated("codex"));

  asked.length = 0;
  await run({ now: NOW + 24 * HOUR_MS });
  assert.deepEqual(asked, ["claude"]);
  assert.deepEqual(lastAutoUpdate(dir).results, [updated("claude")]);
  assert.equal("costlyAt" in lastAutoUpdate(dir).results[0], false);
});

test("a running round keeps the next out, an uninstalled manager does nothing, and damaged results are dropped", (t) => {
  const { dir, file } = fixture(t);
  const at = NOW - 2 * HOUR_MS;
  fs.writeFileSync(file, JSON.stringify({ at, results: [], startedAt: NOW - 19 * 60_000 }));
  assert.equal(dueAutoUpdate(dir, NOW), null);
  assert.equal(dueAutoUpdate(dir, NOW + 59_999), null);
  assert.equal(dueAutoUpdate(dir, NOW + 60_000), "all", "20 minutes after it started");

  fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ schema: 1, uninstalled: true }));
  assert.equal(dueAutoUpdate(dir, NOW + 2 * HOUR_MS), null, "removed from this computer");
  fs.rmSync(join(dir, "state.json"));

  fs.writeFileSync(file, JSON.stringify({
    at,
    results: [null, 3, "text", { id: "claude" }, { message: "no id" }, { id: "codex", message: "codex is fine." }, updated("claude")],
  }));
  assert.deepEqual(lastAutoUpdate(dir).results, [{ id: "codex", message: "codex is fine." }, updated("claude")]);
  assert.match(describeAutoUpdate(dir, NOW), /codex is fine\. claude was updated\.$/);
  assert.equal(dueAutoUpdate(dir, NOW), "all");
});

test("the window waits for helpers and recent rounds and does not retry a full round in the same opening", (t) => {
  const blocked = fixture(t);
  const runDir = join(blocked.home, "hub", "run");
  fs.mkdirSync(runDir, { recursive: true });
  const helper = join(runDir, `${process.pid}-x.json`);
  fs.writeFileSync(helper, "{}");
  let starts = 0;
  const look = createUpdateStarter({
    dir: blocked.dir, stateBase: join(blocked.home, "hub"), now: () => NOW, start: () => Boolean(++starts), listServers: () => [],
  });
  assert.equal(look(null), false, "a helper is running");
  fs.rmSync(helper);
  assert.equal(look(null), true, "it starts once the helper is done");
  assert.equal(starts, 1);

  const recent = fixture(t);
  fs.writeFileSync(recent.file, JSON.stringify({ at: NOW - 30 * 60_000, results: [] }));
  let recentClock = NOW;
  let recentStarts = 0;
  const recentLook = createUpdateStarter({
    dir: recent.dir,
    stateBase: join(recent.home, "hub"),
    now: () => recentClock,
    start: () => Boolean(++recentStarts),
    listServers: () => [],
  });
  assert.equal(recentLook(null), false, "a round was recorded less than an hour ago");
  recentClock = NOW + 40 * 60_000;
  assert.equal(recentLook(null), false, "nobody waits, and the opening already saw a recent round");
  assert.equal(recentStarts, 0);
});
