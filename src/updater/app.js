// The Agent Hub Manager app on Windows: a copy of the native window program at a fixed path plus a Start
// menu entry, so it can be pinned to the taskbar and still work after an update. Next to the copy lies a small
// settings file that says which Node and which hub folder the window uses.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";
import { hubVersion, isInstalledNativeFile, nativeUiFilename } from "../native-files.js";
import { realHome, root as defaultRoot } from "./platform.js";
import { atomic, checkPath, read } from "./transaction.js";

export const APP_NAME = "Agent Hub Manager";
const LEFTOVER = new RegExp(`^${APP_NAME}\\.[a-f0-9-]{36}\\.(?:old|new)$`);
const SHORTCUT_TIMEOUT_MS = 20_000;
// The program path travels in the environment, never as command text.
const SHORTCUT_PATH = "$ErrorActionPreference = 'Stop'; $link = Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Hub Manager.lnk'; ";
const ADD_SHORTCUT = SHORTCUT_PATH
  + "$entry = (New-Object -ComObject WScript.Shell).CreateShortcut($link); $entry.TargetPath = $env:AGENT_HUB_APP_EXE; "
  + "$entry.WorkingDirectory = Split-Path $env:AGENT_HUB_APP_EXE; $entry.Description = 'Set up, update and repair Agent Hub'; $entry.Save()";
const REMOVE_SHORTCUT = SHORTCUT_PATH + "if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link }";

function systemFile(env, ...parts) {
  const base = env?.SystemRoot || env?.windir || "C:\\Windows";
  if (!win32.isAbsolute(base)) throw new Error("The Windows folder could not be found.");
  return win32.join(base, ...parts);
}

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

export function appPaths(home) {
  const dir = join(realHome(home), ".agent-hub", "bin");
  return { dir, exe: join(dir, APP_NAME + ".exe"), settings: join(dir, APP_NAME + ".json") };
}

/** The installed native window program that the app is a copy of, or null. */
function appSource(root) {
  const version = hubVersion(root);
  const name = nativeUiFilename("win32");
  return isInstalledNativeFile(root, version, name) ? join(root, "native", version, name) : null;
}

/** Whether the app was added from this hub folder. Another hub on this computer may have added its own. */
function ownsApp(home, root) {
  const { exe, settings } = appPaths(home);
  try {
    checkPath(exe);
    const owner = JSON.parse(read(settings))?.root;
    return typeof owner === "string" && isAbsolute(owner) && relative(owner, root) === "";
  } catch {
    return false; // missing, damaged or redirected
  }
}

function appInstalled(home, root, platform) {
  return platform === "win32" && ownsApp(home, root) && fs.existsSync(appPaths(home).exe);
}

/** `supported`: the app can be added here. `installed`: it was added. */
export function appStatus({ home, root = defaultRoot, platform = process.platform } = {}) {
  return {
    supported: platform === "win32" && appSource(root) !== null,
    installed: appInstalled(home, root, platform),
  };
}

function sameFile(a, b) {
  try {
    return fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** Put the current program and settings in place. Windows lets a running program be renamed, not overwritten. */
function placeApp({ home, root, nodeCommand }) {
  const { dir, exe, settings } = appPaths(home);
  const source = appSource(root);
  if (!source) throw new Error("The manager app needs the native window files, which are not installed here.");
  checkPath(exe);
  checkPath(settings);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(dir)) {
    if (LEFTOVER.test(name)) {
      try { fs.rmSync(join(dir, name), { force: true }); } catch { /* an old copy still runs */ }
    }
  }
  if (!sameFile(source, exe)) {
    const id = randomUUID();
    const fresh = join(dir, `${APP_NAME}.${id}.new`);
    const old = join(dir, `${APP_NAME}.${id}.old`);
    fs.copyFileSync(source, fresh, fs.constants.COPYFILE_EXCL);
    const replaced = fs.existsSync(exe);
    if (replaced) fs.renameSync(exe, old);
    try {
      fs.renameSync(fresh, exe);
    } catch (error) {
      if (replaced) fs.renameSync(old, exe);
      throw error;
    }
    try { fs.rmSync(old, { force: true }); } catch { /* it still runs; the next start removes it */ }
  }
  const node = nodeCommand && isAbsolute(nodeCommand) ? nodeCommand : process.execPath;
  const text = JSON.stringify({ v: 1, node, root }, null, 2) + "\n";
  if (read(settings) !== text) atomic(settings, text);
  return exe;
}

/** Renew or repair an app that was added from this hub. A running window keeps its old program until it closes. */
export function refreshApp({ home, root = defaultRoot, platform = process.platform, nodeCommand } = {}) {
  if (platform === "win32" && ownsApp(home, root) && appSource(root)) placeApp({ home, root, nodeCommand });
}

function runShortcut(command, { exe = "", env = process.env, spawnImpl = spawn }) {
  // A test without its own spawn must not touch the real Start menu.
  if (process.env.NODE_TEST_CONTEXT && spawnImpl === spawn) return Promise.resolve(false);
  return new Promise((done) => {
    try {
      const child = spawnImpl(
        systemFile(env, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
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
export async function installApp({ home, root = defaultRoot, platform = process.platform, nodeCommand, env, spawnImpl } = {}) {
  if (platform !== "win32") throw new Error("The manager app is only available on Windows.");
  const exe = placeApp({ home, root, nodeCommand });
  return { exe, shortcut: await runShortcut(ADD_SHORTCUT, { exe, env, spawnImpl }) };
}

/** Remove the app and its Start menu entry. Returns false when this hub did not add it. */
export async function removeApp({ home, root = defaultRoot, platform = process.platform, env, spawnImpl } = {}) {
  const { exe, settings } = appPaths(home);
  if (platform !== "win32" || !ownsApp(home, root)) return false;
  // The files go last, so a failed attempt can be repeated.
  if (!await runShortcut(REMOVE_SHORTCUT, { env, spawnImpl }))
    throw new Error("The manager app could not be removed from the Start menu. Try again.");
  fs.rmSync(settings, { force: true });
  try {
    fs.rmSync(exe, { force: true });
  } catch {
    // The window that asked for this still runs from it; a later install removes the renamed file.
    fs.renameSync(exe, join(dirname(exe), `${APP_NAME}.${randomUUID()}.old`));
  }
  return true;
}

/** Start a program on its own. False when it could not start. */
function start(command, args, { cwd, spawnImpl = spawn }) {
  if (process.env.NODE_TEST_CONTEXT && spawnImpl === spawn) return Promise.resolve(false);
  return new Promise((done) => {
    // Not in the folder of the project that an agent app works on: programs there must not be picked up.
    const child = spawnImpl(command, args, { cwd, detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", () => done(false));
    child.once("spawn", () => done(true));
    child.unref();
  });
}

/**
 * Open the installed app. Explorer starts it, so the window does not belong to the agent app that asked:
 * it survives when that app closes, and it sees the real AppData folder that packaged apps are kept away from.
 */
export async function openApp({ home, root = defaultRoot, platform = process.platform, env = process.env, spawnImpl } = {}) {
  if (!appInstalled(home, root, platform)) return false;
  const { dir, exe } = appPaths(home);
  return start(systemFile(env, "explorer.exe"), [exe], { cwd: dir, spawnImpl });
}

/** Open the manager: the app when it is installed, else the page in the browser. */
export async function openManager({ home, root = defaultRoot, platform, env, spawnImpl } = {}) {
  return await openApp({ home, root, platform, env, spawnImpl })
    || start(process.execPath, [join(root, "bin", "updater.js"), "gui", "--browser"], { cwd: root, spawnImpl });
}
