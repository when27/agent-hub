// Runs one program of a project that the hub did not write: a saved command or a test run. It gets no keys and no hub
// settings, and it ends with everything it started.
import { spawn } from "node:child_process";
import { expandedExecutablePath } from "./executable-lookup.js";
import { loadNativeSearch } from "./native-search.js";
import { killTree, trackChild } from "./workers.js";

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
 * Runs a program until it ends, `timeoutMs` is over or `signal` aborts: { exitCode, stopped, leftBehind, mayStillRun }. `stopped` is
 * "timeout", "cancelled" or null, and the exit code is null when it was stopped. `leftBehind` says that something
 * was still running after the command had ended, and `mayStillRun` that it could not be stopped: on Windows only the addon can.
 * `onText(stream, text)` gets the output.
 * Rejects only when the program cannot start. With `shell`, `command` is a line for the system's shell.
 */
export function runSupervised(command, args, { cwd, signal, timeoutMs, onText, shell = false }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return resolve({ exitCode: null, stopped: "cancelled", leftBehind: false, mayStillRun: false });
    // Windows has no process groups. The addon can hold a program with all that it starts, also when their starter is gone.
    // It is ready before the command starts, because only what starts afterwards is held too.
    const holder = process.platform === "win32" ? loadNativeSearch() : null;
    const child = spawn(command, args, {
      cwd, env: commandEnvironment(), shell, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    const held = child.pid && holder?.holdProcess(child.pid);
    trackChild(child); // ends with the hub
    const endHeld = () => held && holder.endHeldProcess(held);
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => onText(name, text));
    let stopped = null, hasExited = false, leftBehind = false, graceTimer;
    const stop = () => {
      leftBehind ||= hasExited; // it is over, and something still holds its output
      killTree(child);
      endHeld();
      for (const stream of [child.stdout, child.stderr]) stream.destroy();
    };
    const timer = setTimeout(() => { stopped = "timeout"; stop(); }, timeoutMs);
    const onAbort = () => { stopped ??= "cancelled"; stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const end = (action) => {
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener("abort", onAbort);
      action();
    };
    // A program that the command left running keeps the pipes open, so "close" alone could take forever.
    child.on("exit", () => {
      hasExited = true;
      graceTimer = setTimeout(stop, PIPE_GRACE_MS);
    });
    child.on("error", (error) => end(() => reject(new Error(`The command could not start: ${error.message}`))));
    child.on("close", (code) => end(() => {
      // Whatever is left of its group. On Windows the id of the command can already belong to another program.
      if (process.platform === "win32") endHeld();
      else killTree(child);
      resolve({ exitCode: stopped ? null : code, stopped, leftBehind, mayStillRun: leftBehind && process.platform === "win32" && !held });
    }));
  });
}
