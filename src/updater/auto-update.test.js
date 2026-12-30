import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managerHome, root } from "./platform.js";
import { isLocked, lock } from "./transaction.js";
import { manage } from "./manager.js";
import { createUpdateStarter, isInUse } from "./app-use.js";
import {
  autoUpdateOn, describeAutoUpdate, dueAutoUpdate, lastAutoUpdate, saveAutoUpdate, startDueClientUpdate,
  updateClientNow,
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

test("clients updates use clients.lock without blocking a manager lock", async (t) => {
  const { dir, asked, run } = fixture(t);
  const releaseClients = lock(dir, "clients.lock");
  try {
    assert.equal(isLocked(dir, "manager.lock"), false);
    await assert.rejects(run(), /Another agent app update is running\./);
    const releaseManager = lock(dir, "manager.lock");
    try {
      assert.equal(isLocked(dir, "manager.lock"), true);
      assert.equal(isLocked(dir, "clients.lock"), true);
    } finally {
      releaseManager();
    }
  } finally {
    releaseClients();
  }
  assert.deepEqual(asked, []);
  await run();
  assert.deepEqual(asked, ["claude"]);
});

test("an automatic round re-checks settings and connections before each app while named updates keep going", async (t) => {
  const twoApps = async () => [client("claude"), client("codex")];

  const off = fixture(t);
  const offEvents = await off.run({
    listClients: twoApps,
    updateClients: async (ids) => {
      off.asked.push(...ids);
      saveAutoUpdate(off.dir, false);
      return ids.map(updated);
    },
  });
  assert.deepEqual(off.asked, ["claude"]);
  assert.deepEqual(offEvents, []);
  assert.deepEqual(lastAutoUpdate(off.dir).results, [updated("claude")]);

  const disconnected = fixture(t);
  await disconnected.run({
    listClients: twoApps,
    updateClients: async (ids) => {
      disconnected.asked.push(...ids);
      fs.writeFileSync(join(disconnected.dir, "state.json"), JSON.stringify({ schema: 1, disabled: ["codex"] }));
      return ids.map(updated);
    },
  });
  assert.deepEqual(disconnected.asked, ["claude"]);
  assert.deepEqual(lastAutoUpdate(disconnected.dir).results, [updated("claude")]);

  const explicit = fixture(t);
  await explicit.run({
    clientIds: ["claude", "codex"],
    listClients: twoApps,
    updateClients: async (ids) => {
      explicit.asked.push(...ids);
      saveAutoUpdate(explicit.dir, false);
      fs.writeFileSync(join(explicit.dir, "state.json"), JSON.stringify({ schema: 1, disabled: ["codex"] }));
      return ids.map(updated);
    },
  });
  assert.deepEqual(explicit.asked, ["claude", "codex"]);
  assert.deepEqual(lastAutoUpdate(explicit.dir).results, [updated("claude"), updated("codex")]);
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

function fakeUpdateSpawn({ stdout = "", stderr = "", code = 0, error, hold = false } = {}) {
  const calls = [];
  const unrefs = { child: 0, stdout: 0, stderr: 0 };
  const kills = [];
  const child = new EventEmitter();
  const out = new EventEmitter();
  const err = new EventEmitter();
  child.stdout = out;
  child.stderr = err;
  child.unref = () => { unrefs.child++; };
  out.unref = () => { unrefs.stdout++; };
  err.unref = () => { unrefs.stderr++; };
  child.kill = (...args) => { kills.push(args); };
  const write = (stream, value) => {
    for (const chunk of Array.isArray(value) ? value : [value]) {
      if (typeof chunk !== "string" && !Buffer.isBuffer(chunk)) continue;
      if (chunk.length) stream.emit("data", Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  };
  const spawnImpl = (...args) => {
    calls.push(args);
    setImmediate(() => {
      if (error) {
        child.emit("error", error);
        return;
      }
      write(out, stdout);
      write(err, stderr);
      if (!hold) child.emit("close", code);
    });
    return child;
  };
  return { spawnImpl, calls, unrefs, kills, child };
}

test("a named app is updated right away, even after a round, with updates off, or after a costly download", async (t) => {
  const recent = fixture(t);
  const earlier = NOW - 5 * 60_000;
  fs.writeFileSync(recent.file, JSON.stringify({ at: earlier, results: [updated("codex")], waiting: [] }));
  await recent.run({ clientIds: ["claude"], listClients: async () => [client("claude"), client("codex")] });
  assert.deepEqual(recent.asked, ["claude"]);
  const kept = lastAutoUpdate(recent.dir);
  assert.deepEqual([kept.at, kept.results], [earlier, [updated("codex"), updated("claude")]]);

  const off = fixture(t);
  saveAutoUpdate(off.dir, false);
  await off.run({ clientIds: ["claude"], listClients: async () => [client("claude")] });
  assert.deepEqual(off.asked, ["claude"]);
  assert.equal(lastAutoUpdate(off.dir).at, NOW);
  assert.deepEqual(lastAutoUpdate(off.dir).results, [updated("claude")]);

  const costly = fixture(t);
  fs.writeFileSync(costly.file, JSON.stringify({
    at: NOW - 2 * HOUR_MS,
    results: [{ ...updated("claude"), costlyAt: NOW - HOUR_MS }],
  }));
  await costly.run({ clientIds: ["claude"], listClients: async () => [client("claude")] });
  assert.deepEqual(costly.asked, ["claude"]);
  assert.deepEqual(lastAutoUpdate(costly.dir).results, [updated("claude")]);

  const preview = fixture(t);
  await preview.run({ clientIds: ["claude"], dryRun: true, listClients: async () => [client("claude")] });
  assert.deepEqual(preview.asked, []);
  assert.equal(fs.existsSync(preview.file), false);
});

test("a named app in use joins waiting once and keeps the other apps", async (t) => {
  const { dir, asked, run, file } = fixture(t);
  const earlier = NOW - 5 * 60_000;
  const otherResult = { id: "deepseek", updated: false, message: "deepseek was left alone." };
  fs.writeFileSync(file, JSON.stringify({
    at: earlier,
    waiting: [{ id: "codex", isApp: false }],
    results: [updated("codex"), otherResult],
  }));
  const claudeOpen = { processes: [CLAUDE_CLI], servers: [] };
  const listClients = async () => [client("claude"), client("codex"), client("deepseek")];
  const events = await run({ clientIds: ["claude"], listClients, listRunning: async () => claudeOpen });
  const waitingMessage = "The claude app is in use and gets its turn when you close it.";
  assert.deepEqual(asked, []);
  assert.deepEqual(events.map(({ id, status, message }) => [id, status, message]), [
    ["claude", "info", waitingMessage],
  ]);
  const first = lastAutoUpdate(dir);
  assert.equal(first.at, earlier);
  assert.deepEqual(first.waiting, [{ id: "claude", isApp: false }, { id: "codex", isApp: false }]);
  assert.deepEqual(first.results, [
    updated("codex"), otherResult, { id: "claude", updated: false, message: waitingMessage },
  ]);

  await run({ clientIds: ["claude"], listClients, listRunning: async () => claudeOpen });
  assert.deepEqual(lastAutoUpdate(dir).waiting, [{ id: "claude", isApp: false }, { id: "codex", isApp: false }]);
  assert.deepEqual(lastAutoUpdate(dir).results, first.results);
});

test("a named app in use does not join waiting with updates off or disconnected from the hub", async (t) => {
  const claudeOpen = { processes: [CLAUDE_CLI], servers: [] };
  const message = "The claude app is in use. Close it and update again.";
  const cases = [
    ["off", ({ dir }) => saveAutoUpdate(dir, false)],
    ["disabled", ({ dir }) => fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ schema: 1, disabled: ["claude"] }))],
    ["not selected", ({ dir }) => fs.writeFileSync(join(dir, "state.json"), JSON.stringify({ schema: 1, selected: ["codex"], disabled: [] }))],
  ];
  for (const [name, prepare] of cases) {
    const { dir, asked, run } = fixture(t);
    prepare({ dir });
    const events = await run({
      clientIds: ["claude"],
      listClients: async () => [client("claude")],
      listRunning: async () => claudeOpen,
    });
    assert.deepEqual(asked, [], name);
    assert.deepEqual(events.map(({ id, status, message: text }) => [id, status, text]), [["claude", "info", message]], name);
    assert.deepEqual(lastAutoUpdate(dir).waiting, [], name);
    assert.deepEqual(lastAutoUpdate(dir).results, [{ id: "claude", updated: false, message }], name);
  }
});

test("a running helper holds a named app, but leaves it out of waiting when updates are off", async (t) => {
  const makeHelper = (home) => {
    fs.mkdirSync(join(home, "hub", "run"), { recursive: true });
    fs.writeFileSync(join(home, "hub", "run", `${process.pid}-x.json`), "{}");
  };
  const on = fixture(t);
  makeHelper(on.home);
  const events = await on.run({ clientIds: ["claude"], listClients: async () => [client("claude")] });
  assert.deepEqual(on.asked, []);
  assert.deepEqual(events.map(({ id, status, message }) => [id, status, message]), [
    ["claude", "info", "The claude app gets its turn when the running helpers are done."],
  ]);
  assert.deepEqual(lastAutoUpdate(on.dir).waiting, [{ id: "claude", isApp: false }]);

  const off = fixture(t);
  makeHelper(off.home);
  saveAutoUpdate(off.dir, false);
  const offEvents = await off.run({ clientIds: ["claude"], listClients: async () => [client("claude")] });
  assert.deepEqual(offEvents.map(({ message }) => message), [
    "The claude app can be updated when the running helpers are done.",
  ]);
  assert.deepEqual(lastAutoUpdate(off.dir).waiting, []);
});

test("a named app is not updated when the running programs cannot be listed", async (t) => {
  const { dir, asked, run } = fixture(t);
  const events = await run({
    clientIds: ["claude"],
    listClients: async () => [client("claude"), client("codex")],
    listRunning: async () => { throw new Error("The running programs could not be listed."); },
  });
  assert.deepEqual(asked, []);
  assert.equal(events.at(-1).status, "warning");
  assert.equal(events.at(-1).message, "The running programs could not be listed. No more agent apps were updated.");
  const last = lastAutoUpdate(dir);
  assert.equal(last.results.at(-1).id, "clients");
  assert.match(last.results.at(-1).message, /could not be listed\. No more agent apps were updated/);
});

test("a named app that is not installed or cannot be updated is passed to updateClients", async (t) => {
  const cases = [["not installed", client("claude", { installed: false })], ["no updater", client("claude", { canInstall: false })]];
  for (const [name, info] of cases) {
    const { dir, asked, run } = fixture(t);
    const message = `${info.title} cannot be updated here.`;
    const events = await run({
      clientIds: ["claude"],
      listClients: async () => [info],
      updateClients: async (ids, ctx) => {
        asked.push(...ids);
        ctx.report("claude", message, "warning");
        return [{ id: "claude", updated: false, message }];
      },
    });
    assert.deepEqual(asked, ["claude"], name);
    assert.deepEqual(events.map(({ id, message: text, status }) => [id, text, status]), [["claude", message, "warning"]], name);
    assert.deepEqual(lastAutoUpdate(dir).results, [{ id: "claude", updated: false, message }], name);
  }
});

test("a named app update refuses unknown ids the way updateClients does", async (t) => {
  const { dir, asked, run, file } = fixture(t);
  await assert.rejects(run({ clientIds: ["nope"] }), /Unknown client selection\./);
  await assert.rejects(run({ clientIds: ["claude", "claude"] }), /Unknown client selection\./);
  assert.deepEqual(asked, []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(dueAutoUpdate(dir, NOW), "all", "nothing was written");
});

test("a named app round leaves no startedAt behind when it fails", async (t) => {
  const { dir, run, file } = fixture(t);
  let during;
  await assert.rejects(run({
    clientIds: ["claude"],
    listClients: async () => [client("claude")],
    updateClients: async () => {
      during = lastAutoUpdate(dir);
      throw new Error("the update failed");
    },
  }), /the update failed/);
  assert.equal(during.startedAt, NOW);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal("startedAt" in saved, false);
  assert.equal(saved.at, NOW);

  const listed = fixture(t);
  const earlier = NOW - HOUR_MS;
  fs.writeFileSync(listed.file, JSON.stringify({ at: earlier, results: [updated("codex")], waiting: [] }));
  await assert.rejects(listed.run({
    clientIds: ["claude"],
    listClients: async () => { throw new Error("cannot list clients"); },
  }), /cannot list clients/);
  const listedSaved = JSON.parse(fs.readFileSync(listed.file, "utf8"));
  assert.equal("startedAt" in listedSaved, false);
  assert.deepEqual([listedSaved.at, listedSaved.results], [earlier, [updated("codex")]]);
});

test("clients update --due without ids keeps the old automatic round", async (t) => {
  const { dir, asked, run, file, home } = fixture(t);
  fs.mkdirSync(join(home, "hub", "run"), { recursive: true });
  fs.writeFileSync(join(home, "hub", "run", `${process.pid}-x.json`), "{}");
  assert.deepEqual(await run({ clientIds: [] }), []);
  assert.deepEqual([asked, fs.existsSync(file)], [[], false]);
  fs.rmSync(join(home, "hub", "run"), { recursive: true, force: true });

  await run({ clientIds: [] });
  assert.deepEqual(asked, ["claude"]);
  const last = lastAutoUpdate(dir);
  assert.deepEqual([last.at, last.results], [NOW, [updated("claude")]]);
  assert.equal(last.startedAt, undefined);
});

test("the window updates one named app in its own program and reads its events", async () => {
  const eventList = [
    { id: "clients", message: "Client changes are not recorded in the update journal.", status: "info" },
    { id: "claude", message: "The claude app was updated.", status: "info" },
  ];
  const spawn = fakeUpdateSpawn({ stdout: JSON.stringify(eventList) });
  const result = await updateClientNow("claude", { env: { A: "1" }, spawnImpl: spawn.spawnImpl });
  assert.deepEqual(result, { ok: true, message: "The claude app was updated." });
  const [[command, args, options]] = spawn.calls;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [join(root, "bin", "updater.js"), "clients", "update", "claude", "--due", "--json"]);
  assert.deepEqual(
    [options.cwd, options.detached, options.windowsHide, options.stdio, options.env],
    [tmpdir(), true, true, ["ignore", "pipe", "pipe"], { A: "1" }],
  );
  assert.deepEqual(spawn.unrefs, { child: 1, stdout: 1, stderr: 1 });
});

test("an update that reports a warning or an error is not ok and joins its messages", async () => {
  const events = [
    { id: "claude", message: "The claude app could not be updated.", status: "warning" },
    { id: "codex", message: "The codex app is already up to date.", status: "info" },
  ];
  const spawn = fakeUpdateSpawn({ stdout: JSON.stringify(events) });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: spawn.spawnImpl }), {
    ok: false, message: "The claude app could not be updated. The codex app is already up to date.",
  });
  const error = fakeUpdateSpawn({ stdout: JSON.stringify([{ id: "claude", message: "Broke.", status: "error" }]) });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: error.spawnImpl }), { ok: false, message: "Broke." });
});

test("a failed update program shows the last error line, cleaned and short", async () => {
  const failed = fakeUpdateSpawn({ code: 1, stderr: "first line\n\nError: The updater failed.\n\n" });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: failed.spawnImpl }),
    { ok: false, message: "The updater failed." });
  const messy = fakeUpdateSpawn({ code: 1, stderr: "Error: " + "x".repeat(300) + "\u0007" });
  const short = await updateClientNow("claude", { spawnImpl: messy.spawnImpl });
  assert.equal(short.ok, false);
  assert.equal(short.message.length, 200);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(short.message), false);
  const blank = fakeUpdateSpawn({ code: 1, stderr: " \n\t\n" });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: blank.spawnImpl }),
    { ok: false, message: "The update could not be started." });
});

test("an update program that cannot start says so", async () => {
  const failed = fakeUpdateSpawn({ error: new Error("spawn ENOENT") });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: failed.spawnImpl }),
    { ok: false, message: "The update could not be started." });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: () => { throw new Error("boom"); } }),
    { ok: false, message: "The update could not be started." });
});

test("unclear or too much output does not break the answer", async () => {
  const garbage = fakeUpdateSpawn({ stdout: "not json" });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: garbage.spawnImpl }),
    { ok: true, message: "The update finished without a message." });
  const empty = fakeUpdateSpawn({ stdout: "[]" });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: empty.spawnImpl }),
    { ok: true, message: "The update finished without a message." });
  const message = "The claude app was updated.";
  const big = JSON.stringify([{ id: "claude", message, status: "info" }]) + " ".repeat(70 * 1024);
  const huge = fakeUpdateSpawn({ stdout: big });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: huge.spawnImpl }), { ok: true, message });
});

test("an update that runs too long answers without stopping it", async () => {
  const spawn = fakeUpdateSpawn({ hold: true });
  assert.deepEqual(await updateClientNow("claude", { spawnImpl: spawn.spawnImpl, timeoutMs: 20 }),
    { ok: false, message: "The update is still running." });
  assert.deepEqual(spawn.kills, []);
});

test("tests never start a real update program for the window", async () => {
  assert.deepEqual(await updateClientNow("claude"), { ok: false, message: "Tests do not start updates." });
});
