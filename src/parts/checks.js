// Runs the two commands that the user saved for a project, in the copies of a run. They start code that workers wrote, with
// the user's own permissions, so they get no keys, no hub settings and no SSH agent, and they end with all they started.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { evaluateActionGates } from "../delegation/policy.js";
import { expandedExecutablePath } from "../executable-lookup.js";
import { loadNativeSearch } from "../native-search.js";
import { maskKeys } from "../progress.js";
import { killTree, trackChild } from "../workers.js";
import { projectCommands, resolveWorkspace } from "../workspaces/overlay.js";

const COMMAND_LIMIT_MS = 30 * 60_000;
const TAIL_CHARS = 6000;
const PIPE_GRACE_MS = 2000;

// What programs need to find themselves, their folders and their settings. Anything else could hold a key.
const PASSED_ON = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR",
  "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROGRAMW6432", "COMMONPROGRAMFILES", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
  "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "NVM_DIR", "VOLTA_HOME", "PNPM_HOME", "BUN_INSTALL", "DENO_DIR",
  "PYENV_ROOT", "VIRTUAL_ENV", "CONDA_PREFIX", "DOTNET_ROOT", "ANDROID_HOME", "ANDROID_SDK_ROOT", "GRADLE_USER_HOME", "PLAYWRIGHT_BROWSERS_PATH",
]);

/** Behind a company proxy, packages load only with these. One with a login in its address is a secret and stays here. */
const isOpenProxy = (name, value) => /^(?:https?|all|no)_proxy$/i.test(name) && !value.includes("@");

/** The environment of a command. CI=1 makes test tools run once and end instead of waiting for changes. */
export function commandEnvironment(source = process.env) {
  const kept = Object.entries(source).filter(([name, value]) => PASSED_ON.has(name.toUpperCase()) || isOpenProxy(name, value));
  return { ...Object.fromEntries(kept), PATH: expandedExecutablePath({ env: source }), CI: "1", NO_COLOR: "1" };
}

/**
 * The saved commands of a run's project as { commands: { prepare, test, folder } }, with the folder inside a copy, or
 * { problem } when there are some that the hub must not or cannot run.
 */
export function commandsOfRun({ config, stateDir }, { project, subfolder }) {
  const folder = join(project, subfolder);
  const saved = projectCommands(stateDir, folder);
  if (!saved) return {};
  const { config: settings, problem } = resolveWorkspace(stateDir, config, folder);
  if (problem) return { problem };
  const { blocked } = evaluateActionGates(settings, { readOnly: false });
  if (blocked.length) {
    return { problem: `The hub does not run the saved test command, because approvalGates (${blocked.join(", ")}) take the shell away from helpers here.` };
  }
  const place = relative(project, saved.path);
  if (isAbsolute(place) || place.split(sep)[0] === "..") {
    return { problem: `The hub does not run the saved test command, because it belongs to ${saved.path}, and a run copies only ${project}.` };
  }
  return { commands: { prepare: saved.prepare, test: saved.test, folder: place } };
}

/**
 * Runs one command through the system's shell: { exitCode, report, leftBehind }. The exit code is null when it was stopped.
 * Rejects when `signal` ends it, or when it cannot start.
 */
export function runCommand(command, { cwd, signal, timeoutMs = COMMAND_LIMIT_MS }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    if (!existsSync(cwd)) throw new Error(`The folder ${cwd} for the saved command is gone.`);
    // Windows has no process groups. The addon can hold a program with all that it starts, also when their starter is gone.
    // It is ready before the command starts, because only what starts afterwards is held too.
    const holder = process.platform === "win32" ? loadNativeSearch() : null;
    const child = spawn(command, {
      cwd, env: commandEnvironment(), shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    const held = child.pid && holder?.holdProcess(child.pid);
    trackChild(child); // ends with the hub
    const endHeld = () => held && holder.endHeldProcess(held);
    let output = "", isTimedOut = false, graceTimer;
    const add = (text) => { output = (output + text).slice(-4 * TAIL_CHARS); };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", add);
    const stop = () => {
      killTree(child);
      endHeld();
      for (const stream of [child.stdout, child.stderr]) stream.destroy();
    };
    const timer = setTimeout(() => { isTimedOut = true; stop(); }, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    const end = (action) => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", stop);
      action();
    };
    // A program that the command left running keeps the pipes open, so "close" alone could take forever.
    let leftBehind = false;
    child.on("exit", () => {
      graceTimer = setTimeout(() => { leftBehind = true; stop(); }, PIPE_GRACE_MS);
    });
    child.on("error", (error) => end(() => reject(new Error(`The command could not start: ${error.message}`))));
    child.on("close", (code) => end(() => {
      // Whatever is left of its group. On Windows the id of the command can already belong to another program.
      if (process.platform === "win32") endHeld();
      else killTree(child);
      if (signal?.aborted) return reject(signal.reason);
      const text = maskKeys(stripVTControlCharacters(output)).trim();
      const shown = text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text;
      const ending = isTimedOut ? `was stopped after ${Math.round(timeoutMs / 1000)} seconds` : `ended with exit code ${code}`;
      return resolve({ exitCode: isTimedOut ? null : code, report: `\`${command}\` ${ending}.\n${shown}`.trim(), leftBehind });
    }));
  });
}
