import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import http from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  APP_NAME, MANAGER_NAME, appPaths, appStatus, appWindowProgram, autoLaunchOn, installApp, openManager, openManagerApp,
  refreshApp, removeApp, saveAutoLaunch,
} from "./app.js";
import { serveApp } from "./app-server.js";
import { openManagerForHarness } from "./autolaunch.js";
import { manage } from "./manager.js";
import { managerHome } from "./platform.js";

const VERSION = "1.2.3";
const ENV = { SystemRoot: "C:\\Windows" };

function tempDir(t, prefix = "hub-app-") {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** A hub folder with a native window program, and an empty home. */
function setup(t, program = "program one") {
  const root = tempDir(t, "hub-app-root-");
  const native = join(root, "native", VERSION);
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agent-hub", version: VERSION }));
  fs.writeFileSync(join(native, "harness-hub-ui.exe"), program);
  return { root, home: tempDir(t, "hub-app-home-"), program: join(native, "harness-hub-ui.exe"), platform: "win32" };
}

function fakeSpawn(calls, code = 0) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.unref = () => {};
    calls.push({ command, args, options });
    queueMicrotask(() => {
      if (code === null) return child.emit("error", new Error("ENOENT"));
      child.emit("spawn");
      child.emit("exit", code);
    });
    return child;
  };
}

const text = (path) => fs.readFileSync(path, "utf8");
const names = (home) => fs.readdirSync(appPaths(home).dir).sort();

/** What versions up to 0.8 left behind: only the manager, with its own Start entry. */
function managerOnlyApp(env) {
  const { dir, manager, settings } = appPaths(env.home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(manager, "program zero");
  fs.writeFileSync(settings, JSON.stringify({ v: 1, node: process.execPath, root: env.root }));
}

test("installing the app copies the program, writes its settings and adds a Start entry without command text", async (t) => {
  const env = setup(t);
  assert.deepEqual(appStatus(env), { supported: true, installed: false, current: false });
  const calls = [];
  const { exe, shortcut } = await installApp({ ...env, nodeCommand: "node", env: ENV, spawnImpl: fakeSpawn(calls) });
  assert.equal(shortcut, true);
  assert.equal(exe, join(appPaths(env.home).dir, "Harness Hub.exe"));
  assert.equal(text(exe), "program one");
  assert.equal(text(appPaths(env.home).manager), "program one", "the manager is the same program under its own name");
  assert.deepEqual(JSON.parse(text(appPaths(env.home).settings)), {
    v: 1, node: process.execPath, root: env.root, start: "Harness Hub",
  });
  assert.deepEqual(appStatus(env), { supported: true, installed: true, current: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(calls[0].args.join(" ").includes(env.home), false, "the path is no part of the command");
  assert.equal(calls[0].options.env.AGENT_HUB_APP_EXE, exe);
  assert.match(calls[0].args.at(-1), /\$link = Join-Path \$start 'Harness Hub\.lnk'/, "Harness Hub is the Start entry");
  assert.match(calls[0].args.at(-1), /\$before = Join-Path \$start 'Agent Hub Manager\.lnk'.*Save\(\); if .*Remove-Item -LiteralPath \$before/,
    "the manager's old entry goes only after the new one was saved");

  const failed = await installApp({ ...env, env: ENV, spawnImpl: fakeSpawn([], 1) });
  assert.equal(failed.shortcut, false, "a failed Start entry is reported");
});

test("a new hub version replaces the program at the same path and leaves nothing behind", async (t) => {
  const env = setup(t);
  await refreshApp(env);
  assert.equal(appStatus(env).installed, false, "refreshing never installs");
  await installApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) });
  const { dir, exe, manager } = appPaths(env.home);
  for (const name of [APP_NAME, MANAGER_NAME]) {
    fs.writeFileSync(join(dir, `${name}.${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.old`), "left by a running window");
  }
  fs.writeFileSync(join(dir, `${APP_NAME}.backup.old`), "the user's own copy");
  fs.writeFileSync(env.program, "program two");
  const calls = [];
  await refreshApp({ ...env, env: ENV, spawnImpl: fakeSpawn(calls) });
  assert.deepEqual([text(exe), text(manager)], ["program two", "program two"]);
  assert.deepEqual(names(env.home), [`${MANAGER_NAME}.exe`, `${MANAGER_NAME}.json`, `${APP_NAME}.backup.old`, `${APP_NAME}.exe`]);
  assert.equal(calls.length, 0, "a Start entry the user deleted does not come back");
  for (const lost of [[exe], [manager], [exe, manager]]) {
    for (const file of lost) fs.rmSync(file);
    assert.equal(appStatus(env).installed, lost.length < 2);
    await refreshApp(env);
    assert.deepEqual([text(exe), text(manager)], ["program two", "program two"], "a repair brings a lost program back");
  }
});

test("an app from before, which was only the manager, becomes Harness Hub once", async (t) => {
  const env = setup(t);
  managerOnlyApp(env);
  assert.equal(appStatus(env).installed, true);
  const { exe, manager, settings } = appPaths(env.home);

  await refreshApp({ ...env, env: ENV, spawnImpl: fakeSpawn([], 1) });
  assert.deepEqual([text(exe), text(manager)], ["program one", "program one"]);
  assert.equal(JSON.parse(text(settings)).start, undefined, "without a new Start entry the next start tries again");
  const calls = [];
  await refreshApp({ ...env, env: ENV, spawnImpl: fakeSpawn(calls) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.AGENT_HUB_APP_EXE, exe);
  assert.equal(JSON.parse(text(settings)).start, "Harness Hub");
  await refreshApp({ ...env, env: ENV, spawnImpl: fakeSpawn(calls) });
  assert.equal(calls.length, 1);
});

test("the Start entries of others stay, and an entry the user deleted does not come back (real PowerShell)", {
  skip: process.platform !== "win32" && "Windows only",
}, async (t) => {
  const env = setup(t);
  managerOnlyApp(env);
  const { exe, manager, settings } = appPaths(env.home);
  const start = tempDir(t, "hub-app-start [1] ");
  const elsewhere = join(process.env.SystemRoot, "System32", "where.exe");
  const [link, before] = [APP_NAME, MANAGER_NAME].map((name) => join(start, name + ".lnk"));
  const power = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = (command, variables) => {
    const done = spawnSync(power, ["-NoProfile", "-NonInteractive", "-Command", command], {
      env: { ...process.env, ...variables }, encoding: "utf8", windowsHide: true,
    });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  const point = (path, target) => run(
    "$l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:T_LINK); $l.TargetPath = $env:T_TARGET; $l.Save()",
    { T_LINK: path, T_TARGET: target },
  );
  const targetOf = (path) => fs.existsSync(path) && run(
    "(New-Object -ComObject WScript.Shell).CreateShortcut($env:T_LINK).TargetPath", { T_LINK: path },
  ).toLowerCase();
  // The real commands, on a folder of this test instead of the real Start menu.
  const spawnImpl = (command, args, options) => {
    const own = args.at(-1).replace("[Environment]::GetFolderPath('Programs')", "$env:T_START");
    assert.notEqual(own, args.at(-1));
    return spawn(command, [...args.slice(0, -1), own], { ...options, env: { ...options.env, T_START: start } });
  };
  const app = { ...env, env: process.env, spawnImpl };
  const forgetStart = () => managerOnlyApp(env);

  await refreshApp(app);
  assert.deepEqual(fs.readdirSync(start), [], "the user had deleted the manager's entry");
  assert.equal(JSON.parse(text(settings)).start, APP_NAME);

  forgetStart();
  point(before, manager);
  await refreshApp(app);
  assert.deepEqual([targetOf(link), targetOf(before)], [exe.toLowerCase(), false], "the entry moves to Harness Hub");

  point(link, elsewhere);
  point(before, elsewhere);
  assert.equal((await installApp(app)).shortcut, false, "the name is taken, and that is reported");
  assert.equal(await removeApp(app), true);
  assert.deepEqual([targetOf(link), targetOf(before)], [elsewhere.toLowerCase(), elsewhere.toLowerCase()]);

  fs.rmSync(link);
  assert.equal((await installApp(app)).shortcut, true);
  assert.deepEqual([targetOf(link), targetOf(before)], [exe.toLowerCase(), elsewhere.toLowerCase()]);
  await removeApp(app);
  assert.deepEqual(fs.readdirSync(start), [MANAGER_NAME + ".lnk"]);
});

test("the window runs from the app's program only when this hub added the app", async (t) => {
  const env = setup(t);
  assert.equal(appWindowProgram(env), null);
  assert.deepEqual(fs.readdirSync(env.home), [], "looking installs nothing");
  await installApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) });
  const before = text(appPaths(env.home).settings);
  fs.writeFileSync(env.program, "program two");
  assert.equal(appWindowProgram(env), appPaths(env.home).exe);
  assert.equal(text(appPaths(env.home).exe), "program two", "an updated hub never shows its old window");
  assert.equal(text(appPaths(env.home).settings), before, "the Node of an agent app does not become the app's Node");
  assert.equal(appWindowProgram({ ...setup(t), home: env.home }), null, "the app of another hub");
  assert.equal(appWindowProgram({ ...env, platform: "linux" }), null);
  fs.rmSync(env.program);
  assert.equal(appWindowProgram(env), null, "without native files the window falls back");
});

test("the app of another hub folder, or a damaged one, is not used, renewed or removed", async (t) => {
  const mine = setup(t);
  const other = { ...setup(t, "other program"), home: mine.home };
  await installApp({ ...other, env: ENV, spawnImpl: fakeSpawn([]) });
  const { dir, exe, settings } = appPaths(mine.home);
  const calls = [];
  const spawnImpl = fakeSpawn(calls);
  for (const damage of [() => {}, () => fs.writeFileSync(settings, "{broken"), () => fs.writeFileSync(settings, "null")]) {
    damage();
    assert.deepEqual(appStatus(mine), { supported: true, installed: false, current: false });
    await refreshApp(mine);
    assert.equal(await removeApp({ ...mine, env: ENV, spawnImpl }), false);
    assert.equal(text(exe), "other program");
    calls.length = 0;
    await openManager({ ...mine, env: ENV, spawnImpl });
    assert.equal(calls[0].command, process.execPath, "the browser manager of this hub opens instead");
  }
  await installApp({ ...mine, env: ENV, spawnImpl });
  assert.deepEqual([appStatus(mine).installed, appStatus(other).installed], [true, false], "adding it again takes it over");

  const elsewhere = tempDir(t);
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(elsewhere, dir, "junction");
  await assert.rejects(installApp({ ...mine, env: ENV, spawnImpl }), /Refusing linked/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("the app is refused without native files or on other systems", async (t) => {
  const env = setup(t);
  await assert.rejects(installApp({ ...env, platform: "linux" }), /The Harness Hub app is only available on Windows/);
  assert.deepEqual(appStatus({ ...env, platform: "darwin" }), { supported: false, installed: false, current: false });
  fs.rmSync(env.program);
  assert.equal(appStatus(env).supported, false);
  await assert.rejects(installApp(env), /The Harness Hub app needs the native window files/);
});

test("removing the app deletes its files and Start entry only when it was installed", async (t) => {
  const env = setup(t);
  const calls = [];
  assert.equal(await removeApp({ ...env, env: ENV, spawnImpl: fakeSpawn(calls) }), false);
  assert.equal(calls.length, 0);
  await installApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) });
  assert.equal(await removeApp({ ...env, env: ENV, spawnImpl: fakeSpawn(calls) }), true);
  assert.match(calls[0].args.at(-1), /Remove-Item -LiteralPath \$link .*Remove-Item -LiteralPath \$before/, "also an entry from before");
  await installApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) });
  await assert.rejects(removeApp({ ...env, env: ENV, spawnImpl: fakeSpawn([], 1) }), /could not be removed from the Start menu/);
  assert.equal(appStatus(env).installed, true, "a failed removal can be tried again");
  const { exe } = appPaths(env.home);
  const { rmSync, renameSync } = fs;
  const inUse = (original) => (path, ...rest) => {
    if (path === exe) throw Object.assign(new Error("in use"), { code: "EBUSY" });
    return original(path, ...rest);
  };
  t.after(() => Object.assign(fs, { rmSync, renameSync }));
  Object.assign(fs, { rmSync: inUse(rmSync), renameSync: inUse(renameSync) });
  await assert.rejects(removeApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) }), /in use/);
  Object.assign(fs, { rmSync, renameSync });
  assert.equal(appStatus(env).installed, true, "also when a program could not be deleted");
  await removeApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) });
  assert.deepEqual(names(env.home), []);
});

test("the manager opens as the app through Explorer, or in the browser when there is no app", async (t) => {
  const env = setup(t);
  const calls = [];
  const spawnImpl = fakeSpawn(calls);
  assert.equal(await openManagerApp({ ...env, env: ENV, spawnImpl }), false);
  assert.equal(await openManager({ ...env, env: ENV, spawnImpl }), true);
  assert.equal(calls[0].options.cwd, env.root, "never the folder of the user's project");
  assert.deepEqual([calls[0].command, ...calls[0].args], [process.execPath, join(env.root, "bin", "updater.js"), "gui", "--browser"]);
  await installApp({ ...env, env: ENV, spawnImpl: fakeSpawn([]) });
  assert.equal(await openManager({ ...env, env: ENV, spawnImpl }), true);
  assert.deepEqual([calls[1].command, ...calls[1].args], ["C:\\Windows\\explorer.exe", appPaths(env.home).manager]);
  assert.equal(await openManagerApp({ ...env, env: ENV, spawnImpl: fakeSpawn([], null) }), false, "a program that cannot start is not open");
  assert.equal(await openManager(env), false, "a test never starts a real program");
});

test("manager actions save automatic opening, change the app and preview without writing", async (t) => {
  const env = setup(t);
  const run = (action, setting, extra) =>
    manage({ action, setting, home: env.home, root: env.root, platform: "win32", env: ENV, spawnImpl: fakeSpawn([]), ...extra });
  const dir = managerHome(env.home);
  assert.equal(autoLaunchOn(dir), false, "off unless chosen");
  assert.equal((await run("autolaunch", "on", { dryRun: true }))[0].status, "planned");
  assert.equal(autoLaunchOn(dir), false);
  await run("autolaunch", "on");
  assert.equal(autoLaunchOn(dir), true);
  await run("autolaunch", "off");
  assert.equal(autoLaunchOn(dir), false);
  await assert.rejects(run("autolaunch", "yes"), /Use autolaunch on or off/);
  await assert.rejects(run("app", "pin"), /Use app install or remove/);
  assert.equal((await run("app", "install", { dryRun: true }))[0].status, "planned");
  assert.equal(appStatus(env).installed, false);
  assert.match((await run("app", "install"))[0].message, /Added Harness Hub to the Start menu\..*Pin to taskbar/);
  assert.equal(appStatus(env).installed, true);
  assert.match((await run("app", "remove"))[0].message, /Removed/);
});

/** serveApp with a fake window on the other end of its pipes. */
function appWindow(t, home, extra = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) if (line) lines.push(JSON.parse(line));
  });
  t.after(() => input.end());
  return { input, lines, served: serveApp({ input, output, home, isAlive: () => true, ...extra }) };
}

async function until(check) {
  // A clock deadline, not a count of timers: Windows timers tick coarser, which stretched 200 waits to 3 s.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
  if (!check()) assert.fail("timed out");
}

test("one manager window runs at a time: a second start raises the first and ends", async (t) => {
  const home = tempDir(t);
  const file = join(managerHome(home), "app.json");
  const first = appWindow(t, home);
  const server = await first.served;
  const [ready] = first.lines;
  assert.equal(ready.type, "ready");
  assert.match(ready.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(ready.key, /^[a-f0-9]{64}$/);
  assert.equal(text(file).includes(ready.key), false, "the key that may change things is never written down");

  const second = appWindow(t, home);
  assert.equal(await second.served, null);
  assert.deepEqual(second.lines, [{ type: "running" }]);
  assert.deepEqual(first.lines.slice(1), [{ type: "raise" }]);

  const raise = (authorization) => fetch(ready.origin + "/raise", { method: "POST", headers: { authorization } });
  assert.equal((await raise("Bearer " + "0".repeat(64))).status, 403);
  assert.equal((await raise("Bearer " + ready.key)).status, 403, "each key opens one door");
  const run = (body) => fetch(ready.origin + "/run", {
    method: "POST",
    headers: { origin: ready.origin, authorization: "Bearer " + ready.key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const status = await (await run({ action: "status" })).json();
  assert.equal(status.autoLaunch, false);
  assert.equal(typeof status.app.supported, "boolean");

  first.input.end();
  await until(() => !server.listening);
  const third = appWindow(t, home);
  assert.ok(await third.served, "after closing, a new window starts");
});

test("a record of a manager that no longer answers does not block a new window", async (t) => {
  const home = tempDir(t);
  const file = join(managerHome(home), "app.json");
  fs.mkdirSync(managerHome(home), { recursive: true });
  for (const record of ["{broken", JSON.stringify({ pid: 1, port: 1, raiseKey: "a".repeat(64) }), JSON.stringify({ pid: 1, port: 99999 })]) {
    fs.writeFileSync(file, record);
    const window = appWindow(t, home);
    const server = await window.served;
    assert.equal(window.lines[0].type, "ready", record);
    window.input.end();
    await until(() => !server.listening);
  }
});

test("another program on the port of a crashed manager does not pass for it", async (t) => {
  const home = tempDir(t);
  const stranger = http.createServer((req, res) => res.end("{}"));
  await new Promise((done) => stranger.listen(0, "127.0.0.1", done));
  t.after(() => stranger.close());
  fs.mkdirSync(managerHome(home), { recursive: true });
  fs.writeFileSync(join(managerHome(home), "app.json"),
    JSON.stringify({ pid: 1, port: stranger.address().port, raiseKey: "a".repeat(64) }));
  const window = appWindow(t, home);
  assert.ok(await window.served);
  assert.equal(window.lines[0].type, "ready");
});

test("a window that closes while its server starts leaves no server behind", async (t) => {
  const window = appWindow(t, tempDir(t));
  window.input.destroy();
  const server = await window.served;
  await until(() => !server.listening);
});

test("a running action finishes after the window closed", async (t) => {
  let finish;
  const window = appWindow(t, tempDir(t), { run: () => new Promise((done) => { finish = done; }) });
  const server = await window.served;
  let closed = false;
  server.once("close", () => { closed = true; });
  const { origin, key } = window.lines[0];
  const answer = fetch(origin + "/run", {
    method: "POST",
    headers: { origin, authorization: "Bearer " + key, "content-type": "application/json" },
    body: JSON.stringify({ action: "doctor" }),
  });
  await until(() => finish);
  window.input.end();
  await delay(30);
  assert.equal(closed, false);
  finish([{ id: "x", message: "done", status: "info" }]);
  assert.equal((await answer).status, 200);
  await until(() => closed);
});

const DESKTOP = { pid: 10, name: "claude", path: "C:\\Program Files\\WindowsApps\\Claude_1\\app\\Claude.exe", window: true, parents: [1] };
const chat = (pid) => ({ pid, name: "claude", path: "C:\\u\\Claude-Data\\claude-code\\2\\claude.exe", window: false, parents: [10, 1] });

const watching = (processes) => ({ onProcesses }) => {
  queueMicrotask(() => onProcesses(processes));
  return { stop() {} };
};

test("the manager opens once per start of an agent app, not once per chat", async (t) => {
  const home = tempDir(t);
  const dir = managerHome(home);
  let opened = 0;
  const processes = [DESKTOP, chat(11), chat(12), { pid: 30, name: "claude", path: "C:\\bin\\claude.exe", window: false, parents: [2] }];
  const server = (pid, ppid, started, caller = "claude") => ({ pid, ppid, started, caller });
  const start = (own, others = [], extra = {}) => openManagerForHarness({
    home, caller: own.caller, depth: 0, pid: own.pid, ppid: own.ppid, servers: [own, ...others], watch: watching(processes),
    isAlive: () => true, open: () => { opened += 1; return true; }, ...extra,
  });
  const first = server(101, 11, 1000);
  assert.equal(await start(first), false, "off by default");
  saveAutoLaunch(dir, true);
  const second = server(102, 12, 1000);
  const both = await Promise.all([start(second, [first]), start(first, [second])]);
  assert.deepEqual(both.sort(), [false, true], "two chats at once open one window");
  assert.equal(await start(server(103, 11, 5000)), false, "a new chat of the same running app does not");
  assert.equal(await start(server(104, 30, 6000), [first]), true, "another Claude program does");
  assert.equal(await start(first, [], { isAlive: (pid) => pid !== 10 }), true, "the app was closed and started again");
  const seen = join(dir, "autolaunch-seen", "10");
  fs.utimesSync(seen, 1000, 1000);
  assert.equal(await start(first), true, "after a restart of the computer another app may get the same id");
  assert.equal(opened, 4);
  assert.equal(await start(server(103, 11, 5000), [first], { servers: [first] }), false, "an app that was open before is not a start");

  assert.equal(await start(server(105, 40, 1, "codex"), [], { depth: 1 }), false, "helpers never do");
  assert.equal(await start(server(106, 41, 1, "someone-else")), false);
  assert.equal(await start(server(107, 42, 1, "codex"), [], { open: () => { throw new Error("no window"); } }), false, "errors stay inside");
});

test("an open manager is left alone", async (t) => {
  const home = tempDir(t);
  saveAutoLaunch(managerHome(home), true);
  let opened = 0;
  const start = (pid) => openManagerForHarness({
    home, caller: "codex", depth: 0, pid, ppid: pid + 1, servers: [], watch: watching([]), isAlive: () => true,
    open: () => { opened += 1; return true; },
  });
  const window = appWindow(t, home);
  const server = await window.served;
  assert.equal(await start(5), false);
  assert.equal(opened, 0);
  window.input.end();
  await until(() => !server.listening);
  assert.equal(await start(7), true, "the same call opens it once no manager is open");
});
