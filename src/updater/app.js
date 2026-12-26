// The Harness Hub app: a copy of the native window program at a fixed path plus a Start menu entry (Windows),
// app menu entries (Linux) or app bundles (macOS), so it can be opened by itself and still works after an update.
// The manager is a second copy, because the file name tells the program what to open. Next to them lies a small
// settings file that says which Node and which hub folder both use.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { isAbsolute, join, relative } from "node:path";
import { hubVersion, isInstalledNativeFile, nativeUiFilename } from "../native-files.js";
import { isTestRun, realHome, root as defaultRoot, windowsFile } from "./platform.js";
import { atomic, read } from "./transaction.js";
import { SHORTCUT_FUNCTIONS } from "./windows-shortcut.js";
import {
  APP_NAME, LEFTOVER, MANAGER_NAME, checkAppPath, installUnix, placeUnixPrograms, removeUnix, sameBytes, unixComplete, unixOwns,
  unixPaths, unixSettingsText,
} from "./app-unix.js";

export { APP_NAME, MANAGER_NAME };
const SHORTCUT_TIMEOUT_MS = 20_000;
const OPENER_TIMEOUT_MS = 20_000;
// The program path travels in the environment, never as command text. A shortcut of the same name that opens something
// else belongs to somebody else: it is never replaced or removed.
const SHORTCUTS = SHORTCUT_FUNCTIONS + "$start = [Environment]::GetFolderPath('Programs'); "
  + `$link = Join-Path $start '${APP_NAME}.lnk'; $before = Join-Path $start '${MANAGER_NAME}.lnk'; `
  + "$dir = [IO.Path]::GetDirectoryName($env:AGENT_HUB_APP_EXE); "
  + "function Test-Own($path) { if (-not (Test-Path -LiteralPath $path)) { return $false }; "
  + "$target = (Read-Link $path).Path; return [bool]$target -and ([IO.Path]::GetDirectoryName($target) -eq $dir) }; ";
// Up to version 0.8 the Start menu entry opened the manager.
const REMOVE_OLD_SHORTCUT = "if (Test-Own $before) { Remove-Item -LiteralPath $before }";
const SAVE_SHORTCUT = "if ((Test-Path -LiteralPath $link) -and -not (Test-Own $link)) { exit 1 }; "
  + "Save-Link $link $env:AGENT_HUB_APP_EXE '' $dir 'See your AI chats and their helpers'; " + REMOVE_OLD_SHORTCUT;
const ADD_SHORTCUT = SHORTCUTS + SAVE_SHORTCUT;
// Without the old entry, the user had deleted it and gets no new one.
const MOVE_SHORTCUT = SHORTCUTS + "if (-not (Test-Own $before)) { exit 0 }; " + SAVE_SHORTCUT;
const REMOVE_SHORTCUT = SHORTCUTS + "if (Test-Own $link) { Remove-Item -LiteralPath $link }; " + REMOVE_OLD_SHORTCUT;

/** Whether the manager opens by itself when an agent app starts. `dir` is the manager's state folder. */
export function autoLaunchOn(dir) {
  try {
    return read(join(dir, "autolaunch")) === "on";
  } catch {
    return false;
  }
}

export function saveAutoLaunch(dir, on) {
  atomic(join(dir, "autolaunch"), on ? "on" : "off");
}

export function appPaths(home, platform = "win32", env = process.env) {
  if (platform === "win32") {
    const dir = join(realHome(home), ".agent-hub", "bin");
    return {
      dir,
      exe: join(dir, APP_NAME + ".exe"),
      manager: join(dir, MANAGER_NAME + ".exe"),
      settings: join(dir, MANAGER_NAME + ".json"),
    };
  }
  if (platform === "darwin" || platform === "linux") return unixPaths(home, platform, env);
  throw new Error("Unsupported operating system: " + platform);
}

/** The installed native window program that the app is a copy of, or null. */
function appSource(root, platform = "win32") {
  const version = hubVersion(root);
  const name = nativeUiFilename(platform);
  return isInstalledNativeFile(root, version, name) ? join(root, "native", version, name) : null;
}

function readAppSettings(home) {
  try {
    return JSON.parse(read(appPaths(home).settings));
  } catch {
    return null; // missing or damaged
  }
}

/** Whether the app was added from this hub folder. Another hub on this computer may have added its own. */
function ownsApp(home, root, platform, env) {
  if (platform === "win32") {
    const { exe, manager } = appPaths(home);
    try {
      checkAppPath(exe);
      checkAppPath(manager);
    } catch {
      return false; // redirected
    }
    const owner = readAppSettings(home)?.root;
    return typeof owner === "string" && isAbsolute(owner) && relative(owner, root) === "";
  }
  if (platform === "darwin" || platform === "linux") return unixOwns(unixPaths(home, platform, env), root);
  return false;
}

/**
 * `supported`: the app can be added here. `installed`: it was added. `current`: as Harness Hub, not only as the manager,
 * and on macOS and Linux with all of its files.
 */
export function appStatus({ home, root = defaultRoot, platform = process.platform, env = process.env } = {}) {
  if (platform === "win32") {
    const { exe, manager } = appPaths(home);
    const installed = ownsApp(home, root, platform) && (fs.existsSync(exe) || fs.existsSync(manager));
    return {
      supported: appSource(root, platform) !== null,
      installed,
      current: installed && readAppSettings(home)?.start === APP_NAME,
    };
  }
  if (platform !== "darwin" && platform !== "linux") return { supported: false, installed: false, current: false };
  const paths = unixPaths(home, platform, env);
  const installed = unixOwns(paths, root) && (fs.existsSync(paths.exe) || fs.existsSync(paths.manager));
  return { supported: appSource(root, platform) !== null, installed, current: installed && unixComplete(paths) };
}

/** Copy a program over one that may be running: Windows lets that one be renamed, not overwritten. */
function placeProgram(source, target) {
  if (sameBytes(source, target)) return;
  const base = `${target.slice(0, -".exe".length)}.${randomUUID()}`;
  const [fresh, old] = [base + ".new", base + ".old"];
  fs.copyFileSync(source, fresh, fs.constants.COPYFILE_EXCL);
  const replaced = fs.existsSync(target);
  if (replaced) fs.renameSync(target, old);
  try {
    fs.renameSync(fresh, target);
  } catch (error) {
    if (replaced) fs.renameSync(old, target);
    throw error;
  }
  try { fs.rmSync(old, { force: true }); } catch { /* it still runs; the next start removes it */ }
}

/** Put the current program in place under both names. */
function placePrograms({ home, root, platform = "win32", env }) {
  const { dir, exe, manager } = appPaths(home);
  const source = appSource(root, platform);
  if (!source) throw new Error("The Harness Hub app needs the native window files, which are not installed here.");
  if (platform !== "win32") {
    const paths = unixPaths(home, platform, env);
    return placeUnixPrograms({
      paths,
      source,
      version: hubVersion(root),
      settingsText: platform === "darwin" ? unixSettingsText(paths) : undefined,
    });
  }
  checkAppPath(exe);
  checkAppPath(manager);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    if (LEFTOVER.test(name)) {
      try { fs.rmSync(join(dir, name), { force: true }); } catch { /* an old copy still runs */ }
    }
  }
  placeProgram(source, exe);
  placeProgram(source, manager);
  return exe;
}

/** `start` names the Start menu entry that was made or deleted by the user, so that it does not come back. */
function saveAppSettings({ home, root, nodeCommand, start = readAppSettings(home)?.start }) {
  const { settings } = appPaths(home);
  checkAppPath(settings);
  const node = nodeCommand && isAbsolute(nodeCommand) ? nodeCommand : process.execPath;
  const text = JSON.stringify({ v: 1, node, root, start }, null, 2) + "\n";
  if (read(settings) !== text) atomic(settings, text);
}

function unixSettings({ root, nodeCommand }) {
  const node = nodeCommand && isAbsolute(nodeCommand) ? nodeCommand : process.execPath;
  return JSON.stringify({ v: 1, node, root }, null, 2) + "\n";
}

async function addShortcut({ home, root, nodeCommand, env, spawnImpl }, command = ADD_SHORTCUT) {
  const added = await runShortcut(command, { exe: appPaths(home).exe, env, spawnImpl });
  if (added) saveAppSettings({ home, root, nodeCommand, start: APP_NAME });
  return added;
}

/**
 * Renew or repair an app that was added from this hub. A running window keeps its old program until it closes.
 * On macOS and Linux it returns `shortcut` like installApp.
 */
export async function refreshApp({
  home, root = defaultRoot, platform = process.platform, nodeCommand, env = process.env, spawnImpl,
} = {}) {
  if (platform !== "win32") {
    if (platform !== "darwin" && platform !== "linux") return;
    const paths = unixPaths(home, platform, env);
    const source = appSource(root, platform);
    if (!unixOwns(paths, root) || !source) return;
    return installUnix({ paths, source, version: hubVersion(root), settingsText: unixSettings({ root, nodeCommand }) });
  }
  if (!ownsApp(home, root, platform) || !appSource(root, platform)) return;
  placePrograms({ home, root });
  saveAppSettings({ home, root, nodeCommand });
  if (readAppSettings(home)?.start !== APP_NAME) await addShortcut({ home, root, nodeCommand, env, spawnImpl }, MOVE_SHORTCUT);
}

/**
 * The app's own program for the Harness Hub window, or null when the app was not added from this hub. The window
 * runs from it so that its taskbar button is the one that Start and a pin open.
 */
export function appWindowProgram({ home, root = defaultRoot, platform = process.platform, env = process.env } = {}) {
  try {
    const isOwn = platform === "win32" ? ownsApp(home, root, platform) : unixOwns(unixPaths(home, platform, env), root);
    return isOwn ? placePrograms({ home, root, platform, env }) : null;
  } catch {
    return null; // the window also works from the hub folder
  }
}

function runShortcut(command, { exe, env = process.env, spawnImpl = spawn }) {
  // A test without its own spawn must not touch the real Start menu.
  if (isTestRun() && spawnImpl === spawn) return Promise.resolve(false);
  return new Promise((done) => {
    try {
      const child = spawnImpl(
        windowsFile(env, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", command],
        { stdio: "ignore", windowsHide: true, timeout: SHORTCUT_TIMEOUT_MS, env: { ...env, AGENT_HUB_APP_EXE: exe } },
      );
      child.once("error", () => done(false));
      child.once("exit", (code) => done(code === 0));
    } catch {
      done(false);
    }
  });
}

/** Add the app or renew it. Returns { exe, shortcut } where `shortcut` is false when Start has no entry. */
export async function installApp({
  home, root = defaultRoot, platform = process.platform, nodeCommand, env = process.env, spawnImpl,
} = {}) {
  if (platform !== "win32") {
    if (platform !== "darwin" && platform !== "linux") {
      throw new Error("The Harness Hub app is only available on Windows, macOS and Linux.");
    }
    const source = appSource(root, platform);
    if (!source) throw new Error("The Harness Hub app needs the native window files, which are not installed here.");
    const paths = unixPaths(home, platform, env);
    const { shortcut } = installUnix({
      paths,
      source,
      version: hubVersion(root),
      settingsText: unixSettings({ root, nodeCommand }),
    });
    return { exe: paths.exe, shortcut };
  }
  const exe = placePrograms({ home, root });
  saveAppSettings({ home, root, nodeCommand });
  return { exe, shortcut: await addShortcut({ home, root, nodeCommand, env, spawnImpl }) };
}

/** Remove the app and its Start menu entry. Returns false when this hub did not add it. */
export async function removeApp({
  home, root = defaultRoot, platform = process.platform, env = process.env, spawnImpl,
} = {}) {
  if (platform !== "win32") {
    if (platform !== "darwin" && platform !== "linux") return false;
    const paths = unixPaths(home, platform, env);
    if (!unixOwns(paths, root)) return false;
    removeUnix({ paths });
    return true;
  }
  const { exe, manager, settings } = appPaths(home);
  if (!ownsApp(home, root, platform)) return false;
  // The files go last, so a failed attempt can be repeated.
  if (!await runShortcut(REMOVE_SHORTCUT, { exe, env, spawnImpl }))
    throw new Error("The Harness Hub app could not be removed from the Start menu. Try again.");
  for (const program of [exe, manager]) {
    try {
      fs.rmSync(program, { force: true });
    } catch {
      // A window still runs from it; a later install removes the renamed file.
      fs.renameSync(program, `${program.slice(0, -".exe".length)}.${randomUUID()}.old`);
    }
  }
  fs.rmSync(settings, { force: true }); // last, because it says that the app is this hub's to remove
  return true;
}

/**
 * Start a program on its own. False when it could not start. `isOpener`: the program only passes the request on and
 * ends, so its exit code says whether that worked.
 */
function start(command, args, { cwd, spawnImpl = spawn, isOpener = false }) {
  if (isTestRun() && spawnImpl === spawn) return Promise.resolve(false);
  return new Promise((done) => {
    // Not in the folder of the project that an agent app works on: programs there must not be picked up.
    const child = spawnImpl(command, args, {
      cwd, detached: true, stdio: "ignore", windowsHide: true, ...(isOpener ? { timeout: OPENER_TIMEOUT_MS } : {}),
    });
    child.once("error", () => done(false));
    if (isOpener) return child.once("exit", (code) => done(code === 0));
    child.once("spawn", () => done(true));
    child.unref();
  });
}

/**
 * Open the manager in its own window. Explorer starts it, so the window does not belong to the agent app that asked:
 * it survives when that app closes, and it sees the real AppData folder that packaged apps are kept away from.
 */
export async function openManagerApp({
  home, root = defaultRoot, platform = process.platform, env = process.env, spawnImpl,
} = {}) {
  if (platform !== "win32") {
    if (platform !== "darwin" && platform !== "linux") return false;
    const paths = unixPaths(home, platform, env);
    if (!unixOwns(paths, root) || !fs.existsSync(paths.manager)) return false;
    if (platform === "darwin") {
      const bundle = paths.bundles.find((item) => item.name === MANAGER_NAME).root;
      return start("/usr/bin/open", ["-a", bundle], { cwd: paths.dir, spawnImpl, isOpener: true });
    }
    return start(paths.manager, [], { cwd: paths.dir, spawnImpl });
  }
  const { dir, manager } = appPaths(home);
  if (!ownsApp(home, root, platform) || !fs.existsSync(manager)) return false;
  return start(windowsFile(env, "explorer.exe"), [manager], { cwd: dir, spawnImpl });
}

/** Open the manager: its own window when the app is installed, else the page in the browser. */
export async function openManager({ home, root = defaultRoot, platform, env, spawnImpl } = {}) {
  return await openManagerApp({ home, root, platform, env, spawnImpl })
    || start(process.execPath, [join(root, "bin", "updater.js"), "gui", "--browser"], { cwd: root, spawnImpl });
}

/** What the manager calls the place the app entry lives in on this system. */
export function appLocationName(platform = process.platform) {
  if (platform === "darwin") return "Applications folder";
  if (platform === "linux") return "app menu";
  return "Start menu";
}
