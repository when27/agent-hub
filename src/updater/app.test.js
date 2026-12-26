import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import http from "node:http";
import { basename, join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import {
  APP_NAME, MANAGER_NAME, appPaths, appStatus, appWindowProgram, autoLaunchOn, installApp, openManager, openManagerApp,
  appLocationName, refreshApp, removeApp, saveAutoLaunch,
} from "./app.js";
import { iconPng } from "./app-icon.js";
import { desktopEntry, desktopExec, desktopExecArg, desktopString, escapeXml, infoPlist } from "./app-unix.js";
import { serveApp } from "./app-server.js";
import { openManagerForHarness } from "./autolaunch.js";
import { manage } from "./manager.js";
import { managerHome } from "./platform.js";
import { nativeUiFilename } from "../native-files.js";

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

/** A hub folder with the native window program of one platform and an empty home. */
function setupPlatform(t, platform, { program = "program one", home, env = {} } = {}) {
  const root = tempDir(t, "hub-app-root-");
  const native = join(root, "native", VERSION);
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(join(root, "package.json"), JSON.stringify({ name: "agent-hub", version: VERSION }));
  const name = nativeUiFilename(platform);
  fs.writeFileSync(join(native, name), program);
  const homeDir = home ?? tempDir(t, "hub-app-home-");
  const values = { ...env };
  if (platform === "linux" && !Object.hasOwn(values, "XDG_DATA_HOME")) {
    values.XDG_DATA_HOME = join(homeDir, ".local", "share");
  }
  return { root, home: homeDir, program: join(native, name), platform, env: values };
}

function platformPaths(env) {
  return appPaths(env.home, env.platform, env.env);
}

function installFor(env, extra = {}) {
  return installApp({ ...env, nodeCommand: process.execPath, env: env.env, spawnImpl: fakeSpawn([]), ...extra });
}

function refreshFor(env, extra = {}) {
  return refreshApp({ ...env, env: env.env, spawnImpl: fakeSpawn([]), ...extra });
}

function removeFor(env, extra = {}) {
  return removeApp({ ...env, env: env.env, spawnImpl: fakeSpawn([]), ...extra });
}

function snapshot(dir) {
  const out = {};
  const walk = (folder, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(folder, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out[key] = { dir: true, mtimeMs: stat.mtimeMs };
        walk(full, key);
      } else {
        out[key] = { text: fs.readFileSync(full, "utf8"), mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
      }
    }
  };
  walk(dir, "");
  return out;
}

function makeLink(target, link) {
  try {
    fs.mkdirSync(join(link, ".."), { recursive: true });
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") return false;
    throw error;
  }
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
  assert.match(calls[0].args.at(-1), /\$before = Join-Path \$start 'Agent Hub Manager\.lnk'.*Save-Link \$link .*; if .*Remove-Item -LiteralPath \$before/,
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

test("the app is refused without native files or on unsupported systems", async (t) => {
  const env = setup(t);
  await assert.rejects(installApp({ ...env, platform: "freebsd" }), /only available on Windows, macOS and Linux/);
  assert.deepEqual(appStatus({ ...env, platform: "freebsd" }), { supported: false, installed: false, current: false });
  fs.rmSync(env.program);
  assert.equal(appStatus(env).supported, false);
  await assert.rejects(installApp(env), /The Harness Hub app needs the native window files/);
  for (const platform of ["linux", "darwin"]) {
    const missing = setupPlatform(t, platform);
    fs.rmSync(missing.program);
    assert.deepEqual(appStatus(missing), { supported: false, installed: false, current: false });
    await assert.rejects(installFor(missing), /The Harness Hub app needs the native window files/);
    const paths = platformPaths(missing);
    assert.equal(fs.existsSync(paths.dir), false, "nothing is created without the native bundle");
  }
});

test("desktop entry values, Exec arguments and XML use their escaping rules", () => {
  assert.equal(desktopString("a\\b\nc\td"), "a\\\\b\\nc\\td");
  assert.equal(desktopExecArg("space here"), '"space here"');
  assert.equal(desktopExecArg('q"uote'), '"q\\\\"uote"');
  assert.equal(desktopExecArg("back\\slash"), '"back\\\\\\\\slash"');
  assert.equal(desktopExecArg("dollar$"), '"dollar\\\\$"');
  assert.equal(desktopExecArg("tick`"), '"tick\\\\`"');
  assert.equal(desktopExecArg("100%"), '"100%%"');
  assert.equal(desktopExecArg("amp&"), '"amp&"');
  assert.equal(desktopExecArg("it's"), '"it\'s"');
  assert.equal(escapeXml(`a&<>"'b`), "a&amp;&lt;&gt;&quot;&apos;b");
  const plist = infoPlist({ id: "a&b", name: "<n>", executable: '"x"', version: "1<2" });
  assert.ok(plist.includes("<string>a&amp;b</string>"));
  assert.ok(plist.includes("<string>&lt;n&gt;</string>"));
  assert.ok(plist.includes("<string>&quot;x&quot;</string>"));
  assert.ok(plist.includes("<string>1&lt;2</string>"));
  assert.ok(plist.includes("<key>LSMinimumSystemVersion</key>\n  <string>13.5</string>"));
  assert.ok(plist.includes("<key>NSHighResolutionCapable</key>\n  <true/>"));
  assert.ok(plist.includes("<key>CFBundlePackageType</key>\n  <string>APPL</string>"));
  const entry = desktopEntry({ name: "A\\B", comment: "C\nD", args: ["x y", "a=b"], icon: "/p q/%i.png", wmClass: "id" });
  for (const line of ["Name=A\\\\B", "Comment=C\\nD", 'Exec="x y" "a=b"', "Icon=/p q/%i.png"]) assert.ok(entry.split("\n").includes(line), line);
  assert.throws(() => desktopExec(["/a=b/program"]), /equals sign/);
});

test("the Linux app copies the program, writes two desktop entries, refreshes and removes them", async (t) => {
  const env = setupPlatform(t, "linux");
  const paths = platformPaths(env);
  assert.deepEqual(appStatus(env), { supported: true, installed: false, current: false });
  const calls = [];
  const { exe, shortcut } = await installApp({
    ...env, nodeCommand: process.execPath, env: env.env, spawnImpl: fakeSpawn(calls),
  });
  assert.equal(shortcut, true);
  assert.equal(exe, paths.exe);
  assert.equal(text(paths.exe), "program one");
  assert.equal(text(paths.manager), "program one");
  assert.deepEqual(JSON.parse(text(paths.settings)), { v: 1, node: process.execPath, root: env.root });
  const [harnessEntry, managerEntry] = paths.entries;
  const harnessText = text(harnessEntry.path);
  assert.match(harnessText, /^\[Desktop Entry\]\n/);
  assert.match(harnessText, /^Name=Harness Hub$/m);
  assert.match(harnessText, /^Comment=See your AI chats and their helpers$/m);
  assert.ok(harnessText.includes(`Exec=${desktopExec([paths.exe])}`));
  assert.match(harnessText, /^Terminal=false$/m);
  assert.match(harnessText, /^Categories=Utility;$/m);
  assert.match(harnessText, /^StartupWMClass=agent-hub-harness-hub$/m);
  assert.match(harnessText, /^X-Agent-Hub-Managed=true$/m);
  const managerText = text(managerEntry.path);
  assert.match(managerText, /^Name=Agent Hub Manager$/m);
  assert.ok(managerText.includes(`Exec=${desktopExec([paths.manager])}`));
  assert.match(managerText, /^StartupWMClass=agent-hub-manager$/m);
  assert.deepEqual(appStatus(env), { supported: true, installed: true, current: true });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(paths.exe).mode & 0o777, 0o755);
    assert.equal(fs.statSync(paths.manager).mode & 0o777, 0o755);
  }

  const beforeSecond = snapshot(env.env.XDG_DATA_HOME);
  assert.equal((await installFor(env)).shortcut, true);
  assert.deepEqual(snapshot(env.env.XDG_DATA_HOME), beforeSecond, "a second install changes nothing");

  const settingsBefore = text(paths.settings);
  fs.writeFileSync(env.program, "program two");
  assert.equal(appWindowProgram(env), paths.exe);
  assert.deepEqual([text(paths.exe), text(paths.manager)], ["program two", "program two"]);
  assert.equal(text(paths.settings), settingsBefore, "the window keeps the Node it was started with");

  const uuid = "00000000-0000-4000-8000-" + "000000000000";
  fs.writeFileSync(join(paths.dir, `${APP_NAME}.${uuid}.old`), "left by a running window");
  fs.writeFileSync(join(paths.dir, `${APP_NAME}.backup.old`), "the user's own copy");
  await refreshFor(env);
  assert.deepEqual(
    fs.readdirSync(paths.dir).sort(),
    [`${APP_NAME}.backup.old`, APP_NAME, MANAGER_NAME, `${MANAGER_NAME}.json`, "harness-hub.png"].sort(),
  );
  fs.writeFileSync(env.program, "program three");
  await refreshFor(env);
  assert.deepEqual([text(paths.exe), text(paths.manager)], ["program three", "program three"]);
  fs.rmSync(paths.exe);
  assert.equal(appStatus(env).installed, true);
  await refreshFor(env);
  assert.equal(text(paths.exe), "program three");

  assert.equal(await removeFor(env), true);
  assert.equal(fs.existsSync(paths.exe), false);
  assert.equal(fs.existsSync(paths.manager), false);
  assert.equal(fs.existsSync(paths.settings), false);
  for (const entry of paths.entries) assert.equal(fs.existsSync(entry.path), false);
  assert.deepEqual(fs.readdirSync(paths.dir), [`${APP_NAME}.backup.old`], "foreign files stay");
  assert.equal(await removeFor(env), false);
});

test("the macOS app makes two app bundles, refreshes and removes them", async (t) => {
  const env = setupPlatform(t, "darwin");
  const paths = platformPaths(env);
  assert.deepEqual(appStatus(env), { supported: true, installed: false, current: false });
  const { exe, shortcut } = await installFor(env);
  assert.equal(shortcut, true);
  assert.equal(exe, paths.exe);
  assert.equal(text(paths.exe), "program one");
  assert.equal(text(paths.manager), "program one");
  assert.ok(fs.readFileSync(paths.exe).equals(fs.readFileSync(env.program)), "the program copy stays byte-identical");
  assert.ok(fs.readFileSync(paths.manager).equals(fs.readFileSync(env.program)));
  assert.deepEqual(JSON.parse(text(paths.settings)), { v: 1, node: process.execPath, root: env.root });
  assert.equal(text(paths.launcherSettings), text(paths.settings));
  for (const bundle of paths.bundles) {
    const plist = text(join(bundle.contents, "Info.plist"));
    assert.ok(plist.includes(`<key>CFBundleIdentifier</key>\n  <string>${bundle.id}</string>`));
    assert.ok(plist.includes(`<key>CFBundleName</key>\n  <string>${bundle.name}</string>`));
    assert.ok(plist.includes(`<key>CFBundleExecutable</key>\n  <string>${bundle.executable}</string>`));
    assert.ok(plist.includes("<key>CFBundlePackageType</key>\n  <string>APPL</string>"));
    assert.ok(plist.includes(`<key>CFBundleShortVersionString</key>\n  <string>${VERSION}</string>`));
    assert.ok(plist.includes("<key>LSMinimumSystemVersion</key>\n  <string>13.5</string>"));
    assert.ok(plist.includes("<key>NSHighResolutionCapable</key>\n  <true/>"));
    assert.equal(text(bundle.settings), text(paths.settings));
  }
  if (process.platform !== "win32") {
    for (const program of [paths.exe, paths.manager]) assert.equal(fs.statSync(program).mode & 0o777, 0o755);
  }
  assert.deepEqual(appStatus(env), { supported: true, installed: true, current: true });

  const applications = join(env.home, "Applications");
  const beforeSecond = snapshot(applications);
  assert.equal((await installFor(env)).shortcut, true);
  assert.deepEqual(snapshot(applications), beforeSecond, "a second install changes nothing");

  const settingsBefore = text(paths.settings);
  fs.writeFileSync(env.program, "program two");
  await refreshFor(env);
  assert.deepEqual([text(paths.exe), text(paths.manager)], ["program two", "program two"]);
  assert.equal(text(paths.settings), settingsBefore);

  fs.writeFileSync(env.program, "program three");
  assert.equal(appWindowProgram(env), paths.exe);
  assert.deepEqual([text(paths.exe), text(paths.manager)], ["program three", "program three"]);
  assert.equal(text(paths.settings), settingsBefore);

  fs.rmSync(paths.bundles[1].root, { recursive: true, force: true });
  assert.equal(appStatus(env).installed, true);
  await refreshFor(env);
  assert.equal(text(paths.manager), "program three");

  assert.equal(await removeFor(env), true);
  for (const bundle of paths.bundles) assert.equal(fs.existsSync(bundle.root), false);
  assert.equal(await removeFor(env), false);
});

test("the app keeps foreign files, refuses links and belongs to the hub that added it", async (t) => {
  const linuxForeign = setupPlatform(t, "linux");
  const lp = platformPaths(linuxForeign);
  fs.mkdirSync(lp.dir, { recursive: true });
  fs.writeFileSync(lp.exe, "other program");
  await assert.rejects(installFor(linuxForeign), /Refusing to replace/);
  assert.equal(text(lp.exe), "other program");
  assert.equal(fs.existsSync(lp.settings), false);

  const linuxEntry = setupPlatform(t, "linux");
  const le = platformPaths(linuxEntry);
  const [harnessEntry, managerEntry] = le.entries;
  fs.mkdirSync(join(harnessEntry.path, ".."), { recursive: true });
  fs.writeFileSync(harnessEntry.path, "foreign entry\n");
  const extra = join(le.dir, "keep.txt");
  fs.mkdirSync(le.dir, { recursive: true });
  fs.writeFileSync(extra, "mine");
  const installed = await installFor(linuxEntry);
  assert.equal(installed.shortcut, false, "an entry of another program is reported");
  assert.equal(text(harnessEntry.path), "foreign entry\n");
  assert.equal(fs.existsSync(managerEntry.path), true);
  await refreshFor(linuxEntry);
  assert.equal(text(harnessEntry.path), "foreign entry\n");
  assert.equal(await removeFor(linuxEntry), true);
  assert.equal(text(harnessEntry.path), "foreign entry\n");
  assert.equal(fs.existsSync(managerEntry.path), false);
  assert.equal(text(extra), "mine");

  const linuxLink = setupPlatform(t, "linux");
  const ll = platformPaths(linuxLink);
  const elsewhere = tempDir(t, "hub-app-elsewhere-");
  if (makeLink(elsewhere, ll.dir)) {
    await assert.rejects(installFor(linuxLink), /Refusing linked/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  } else {
    t.diagnostic("links are unavailable on this computer");
  }

  const macForeign = setupPlatform(t, "darwin");
  const mp = platformPaths(macForeign);
  fs.mkdirSync(join(mp.bundles[0].root, "Contents"), { recursive: true });
  fs.writeFileSync(join(mp.bundles[0].root, "Contents", "keep.txt"), "foreign app");
  await assert.rejects(installFor(macForeign), /Refusing to replace/);
  assert.equal(text(join(mp.bundles[0].root, "Contents", "keep.txt")), "foreign app");
  assert.equal(fs.existsSync(mp.bundles[1].root), false);

  const macLink = setupPlatform(t, "darwin");
  const ml = platformPaths(macLink);
  const elsewhere2 = tempDir(t, "hub-app-elsewhere-");
  if (makeLink(elsewhere2, ml.dir)) {
    await assert.rejects(installFor(macLink), /Refusing linked/);
    assert.deepEqual(fs.readdirSync(elsewhere2), []);
  } else {
    t.diagnostic("links are unavailable on this computer");
  }

  const first = setupPlatform(t, "linux");
  const second = setupPlatform(t, "linux", { home: first.home });
  fs.writeFileSync(first.program, "program A");
  fs.writeFileSync(second.program, "program B");
  await installFor(first);
  await installFor(second);
  assert.deepEqual([appStatus(first).installed, appStatus(second).installed], [false, true]);
  assert.equal(text(platformPaths(second).exe), "program B");
});

test("odd characters in home and data paths work in desktop entries and app bundles", async (t) => {
  const base = tempDir(t, "hub-app-odd-");
  const odd = `hub home & 100% $ \` José${process.platform === "win32" ? "" : ' "'}`;
  const home = join(base, odd);
  fs.mkdirSync(home, { recursive: true });
  const linux = setupPlatform(t, "linux", { home });
  const lp = platformPaths(linux);
  await installFor(linux);
  const entry = text(lp.entries[0].path);
  assert.ok(entry.includes(`Exec=${desktopExec([lp.exe])}`));
  assert.ok(entry.includes("%%"), "percent signs are field-coded");
  assert.equal(fs.existsSync(lp.exe), true);
  assert.equal(await removeFor(linux), true);
  const mac = setupPlatform(t, "darwin", { home });
  await installFor(mac);
  const mp = platformPaths(mac);
  assert.ok(text(join(mp.bundles[0].root, "Contents", "Info.plist")).includes(`<string>${APP_NAME}</string>`));
  assert.equal(await removeFor(mac), true);
});

test("a failed install or update on Linux and macOS is rolled back", async (t) => {
  const platforms = [
    { platform: "linux", target: (paths) => paths.entries[1].path, updateTarget: (paths) => paths.manager },
    { platform: "darwin", target: (paths) => paths.bundles[1].root, updateTarget: (paths) => paths.bundles[1].root },
  ];
  for (const { platform, target, updateTarget } of platforms) {
    for (const updating of [false, true]) {
      const env = setupPlatform(t, platform);
      const paths = platformPaths(env);
      if (updating) {
        await installFor(env);
        fs.writeFileSync(env.program, "program two");
      }
      const original = fs.renameSync;
      const wanted = updating ? updateTarget(paths) : target(paths);
      let failed = false;
      Object.assign(fs, {
        renameSync(from, to) {
          if (!failed && to === wanted) {
            failed = true;
            throw Object.assign(new Error("simulated failure"), { code: "EIO" });
          }
          return original(from, to);
        },
      });
      try {
        await assert.rejects(
          updating ? refreshFor(env) : installFor(env),
          /simulated failure/,
          `${platform} ${updating ? "update" : "install"}`,
        );
      } finally {
        Object.assign(fs, { renameSync: original });
      }
      if (updating) {
        assert.deepEqual([text(paths.exe), text(paths.manager)], ["program one", "program one"], platform);
        assert.deepEqual(JSON.parse(text(paths.settings)), { v: 1, node: process.execPath, root: env.root });
        if (platform === "linux") assert.equal(fs.existsSync(paths.entries[0].path), true);
      } else {
        assert.deepEqual(fs.existsSync(paths.dir) ? fs.readdirSync(paths.dir) : [], [], `${platform} files`);
        if (platform === "linux") {
          assert.equal(fs.existsSync(paths.settings), false);
          for (const entry of paths.entries) assert.equal(fs.existsSync(entry.path), false);
        } else {
          for (const bundle of paths.bundles) assert.equal(fs.existsSync(bundle.root), false);
        }
      }
    }
  }
});

/** The pixels of a PNG as iconPng writes it, as [x, y] => "red,green,blue,alpha". */
function pngPixels(png) {
  assert.equal(png.subarray(0, 8).toString("latin1"), "\x89PNG\r\n\x1a\n");
  const chunks = {};
  for (let at = 8; at < png.length;) {
    const size = png.readUInt32BE(at);
    const body = png.subarray(at + 4, at + 8 + size);
    assert.equal(png.readUInt32BE(at + 8 + size), crc32(body), "the checksum of a chunk");
    chunks[body.toString("latin1", 0, 4)] = body.subarray(4);
    at += 12 + size;
  }
  const size = chunks.IHDR.readUInt32BE(0);
  const rows = inflateSync(chunks.IDAT);
  assert.deepEqual([...chunks.IHDR.subarray(4)], [0, 0, size >> 8, size & 255, 8, 6, 0, 0, 0]);
  assert.equal(rows.length, size * (1 + size * 4));
  return { size, at: (x, y) => [...rows.subarray(y * (1 + size * 4) + 1 + x * 4).subarray(0, 4)].join() };
}

test("both systems get the logo as the icon", async (t) => {
  const [blue, white, clear] = ["39,83,200,255", "246,250,255,255", "0,0,0,0"];
  // The same places as in rust/crates/harness-hub-ui/src/icon.rs, one on each side of every edge.
  const small = pngPixels(iconPng(64));
  for (const [x, y, color] of [
    [0, 0, clear], [62, 62, clear], [31, 0, blue], [0, 31, blue], [63, 31, clear], [4, 2, blue], [3, 2, clear],
    [8, 9, white], [7, 9, blue], [8, 8, blue], [55, 23, white], [56, 23, blue], [29, 24, blue], [30, 24, white],
    [16, 30, white], [15, 30, blue], [47, 33, white], [48, 33, blue], [16, 39, white], [20, 39, blue], [44, 39, white],
    [27, 54, white], [28, 54, blue], [35, 54, blue], [36, 54, white], [36, 55, blue],
  ]) assert.equal(small.at(x, y), color, `${x},${y}`);

  const linux = setupPlatform(t, "linux");
  await installFor(linux);
  const { icon, entries } = platformPaths(linux);
  assert.equal(pngPixels(fs.readFileSync(icon)).size, 256);
  for (const entry of entries) assert.ok(text(entry.path).split("\n").includes(`Icon=${desktopString(icon)}`));

  const mac = setupPlatform(t, "darwin");
  await installFor(mac);
  for (const bundle of platformPaths(mac).bundles) {
    const name = /<key>CFBundleIconFile<\/key>\s*<string>(.*)<\/string>/.exec(text(join(bundle.contents, "Info.plist")))[1];
    const icns = fs.readFileSync(join(bundle.contents, "Resources", name));
    assert.deepEqual([icns.toString("latin1", 0, 4), icns.readUInt32BE(4)], ["icns", icns.length]);
    const pictures = [];
    for (let at = 8; at < icns.length; at += icns.readUInt32BE(at + 4)) {
      pictures.push([icns.toString("latin1", at, at + 4), pngPixels(icns.subarray(at + 8, at + icns.readUInt32BE(at + 4))).size]);
    }
    assert.deepEqual(pictures, [["ic07", 128], ["ic08", 256], ["ic09", 512]]);
  }
});

test("an app with a missing or changed file is reported and put back", async (t) => {
  for (const platform of ["linux", "darwin"]) {
    const env = setupPlatform(t, platform);
    await installFor(env);
    const paths = platformPaths(env);
    const parts = platform === "linux"
      ? [paths.exe, paths.manager, paths.icon, ...paths.entries.map(({ path }) => path)]
      : paths.bundles.flatMap(({ contents, macos, executable }) => [join(macos, executable), join(contents, "Info.plist"), join(contents, "Resources", "AppIcon.icns")]);
    for (const part of parts) {
      const before = fs.readFileSync(part);
      fs.rmSync(part);
      assert.deepEqual(appStatus(env), { supported: true, installed: true, current: false }, part);
      await refreshFor(env);
      assert.ok(fs.readFileSync(part).equals(before), part);
      assert.equal(appStatus(env).current, true, part);
    }
  }
  const linux = setupPlatform(t, "linux");
  await installFor(linux);
  const [entry] = platformPaths(linux).entries;
  fs.writeFileSync(entry.path, text(entry.path).replace(/^Exec=.*$/m, "Exec=/old/place"));
  assert.equal(appStatus(linux).current, false);
  assert.deepEqual(await refreshFor(linux), { shortcut: true });
  fs.writeFileSync(entry.path, "[Desktop Entry]\nName=Somebody else's\n");
  assert.deepEqual(await refreshFor(linux), { shortcut: false }, "the entry of another program stays and is reported");
});

test("a settings file that is not the hub's keeps the app from being replaced", async (t) => {
  const node = process.execPath;
  for (const platform of ["linux", "darwin"]) {
    const env = setupPlatform(t, platform);
    await installFor(env);
    const paths = platformPaths(env);
    const files = platform === "linux" ? [paths.settings] : paths.bundles.map(({ settings }) => settings);
    for (const [name, content] of [
      ["no version", { node, root: env.root }], ["another version", { v: 2, node, root: env.root }],
      ["no node", { v: 1, root: env.root }], ["a relative node", { v: 1, node: "node", root: env.root }],
      ["a relative root", { v: 1, node, root: "hub" }], ["a list", []], ["nothing", null],
    ]) {
      for (const file of files) fs.writeFileSync(file, JSON.stringify(content));
      const before = snapshot(paths.dir);
      assert.equal(appStatus(env).installed, false, name);
      await assert.rejects(installFor(env), /Refusing to replace/, name);
      assert.equal(await removeFor(env), false, name);
      assert.deepEqual(snapshot(paths.dir), before, name);
    }
  }
  const alone = setupPlatform(t, "linux");
  const { dir, settings } = platformPaths(alone);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(settings, "notes");
  await assert.rejects(installFor(alone), /Refusing to replace/, "also when there is no program beside it");
  assert.deepEqual([text(settings), fs.readdirSync(dir).length], ["notes", 1]);
});

test("removing the macOS app takes both bundles or none", async (t) => {
  const env = setupPlatform(t, "darwin");
  await installFor(env);
  const { bundles, dir } = platformPaths(env);
  const before = snapshot(dir);
  const rename = fs.renameSync;
  t.after(() => Object.assign(fs, { renameSync: rename }));
  Object.assign(fs, { renameSync: (from, to) => {
    if (from === bundles[1].root) throw Object.assign(new Error("simulated failure"), { code: "EIO" });
    return rename(from, to);
  } });
  await assert.rejects(removeFor(env), /simulated failure/);
  Object.assign(fs, { renameSync: rename });
  assert.deepEqual(Object.keys(snapshot(dir)), Object.keys(before));
  assert.equal(appStatus(env).current, true);

  const remove = fs.rmSync;
  t.after(() => Object.assign(fs, { rmSync: remove }));
  Object.assign(fs, { rmSync: () => { throw Object.assign(new Error("in use"), { code: "EBUSY" }); } });
  assert.equal(await removeFor(env), true, "a program that still runs keeps only a renamed copy");
  Object.assign(fs, { rmSync: remove });
  assert.equal(appStatus(env).installed, false);
  assert.ok(fs.readdirSync(dir).every((name) => name.endsWith(".old")));
  await installFor(env);
  assert.deepEqual(fs.readdirSync(dir).sort(), bundles.map(({ root }) => basename(root)).sort(), "and the next install clears it");
});

test("a Linux app cannot be added below a folder with an equals sign, and nothing stays behind", async (t) => {
  const home = join(tempDir(t, "hub-app-equals-"), "a=b");
  const env = setupPlatform(t, "linux", { home });
  await assert.rejects(installFor(env), /equals sign/);
  assert.deepEqual(Object.values(snapshot(home)).filter((item) => !item.dir), []);
});

test("the app opens its manager window without a shell on Linux and macOS", async (t) => {
  const linux = setupPlatform(t, "linux");
  const lp = platformPaths(linux);
  const calls = [];
  assert.equal(await openManagerApp({ ...linux, env: linux.env, spawnImpl: fakeSpawn(calls) }), false);
  await installFor(linux);
  assert.equal(await openManagerApp({ ...linux, env: linux.env, spawnImpl: fakeSpawn(calls) }), true);
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].command, lp.manager);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.cwd, lp.dir);

  const mac = setupPlatform(t, "darwin");
  const mp = platformPaths(mac);
  const macCalls = [];
  await installFor(mac);
  assert.equal(await openManagerApp({ ...mac, env: mac.env, spawnImpl: fakeSpawn(macCalls) }), true);
  assert.equal(macCalls[0].command, "/usr/bin/open");
  assert.deepEqual(macCalls[0].args, ["-a", mp.bundles[1].root]);
  assert.equal(macCalls[0].options.detached, true);
  assert.equal(macCalls[0].options.cwd, mp.dir);
  assert.equal(await openManagerApp({ ...mac, env: mac.env, spawnImpl: fakeSpawn([], null) }), false);
  const failed = [];
  await openManager({ ...mac, env: mac.env, spawnImpl: fakeSpawn(failed, 1) });
  assert.deepEqual(failed.map(({ command }) => command), ["/usr/bin/open", process.execPath], "the browser opens when macOS refuses the app");
  assert.equal(await openManager({ ...mac, env: mac.env, spawnImpl: fakeSpawn([], null) }), false);

  assert.equal(appLocationName("win32"), "Start menu");
  assert.equal(appLocationName("darwin"), "Applications folder");
  assert.equal(appLocationName("linux"), "app menu");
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

test("manager actions name the app place of macOS and Linux", async (t) => {
  for (const [platform, place, added] of [
    ["darwin", "Applications folder", /^Added Harness Hub to the Applications folder\.$/],
    ["linux", "app menu", /^Added Harness Hub to the app menu\.$/],
  ]) {
    const env = setupPlatform(t, platform);
    const run = (action, setting, extra) =>
      manage({ action, setting, home: env.home, root: env.root, platform, env: env.env, spawnImpl: fakeSpawn([]), ...extra });
    assert.match((await run("app", "install", { dryRun: true }))[0].message, new RegExp(`Would add Harness Hub to the ${place}\\.`));
    assert.match((await run("app", "install"))[0].message, added);
    assert.match((await run("app", "remove"))[0].message, new RegExp(`^Removed Harness Hub from the ${place}\\.$`));
    assert.match((await run("app", "remove"))[0].message, new RegExp(`^Harness Hub is not in the ${place}\\.$`));
  }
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
