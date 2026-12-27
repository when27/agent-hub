// Finds and starts the native Harness Hub window, and closes it.
import { spawn } from "cross-spawn";
import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import {
  HUB_ROOT,
  NATIVE_TARGETS,
  hubVersion,
  isInstalledNativeFile,
  nativeUiFilename,
} from "../native-files.js";
import { effectiveRuntimeMode } from "../runtime-mode.js";
import { isTestRun } from "../updater/platform.js";
import { killTree } from "../workers.js";

const SUPPORTED_PLATFORMS = new Set(NATIVE_TARGETS.map((target) => target.split("-")[0]));
const RENDERERS = new Set(["auto", "native", "browser"]);
const VERSION_PATTERN = /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.+-]+)?$/;
/** The window's exit code when it could not show anything, for example without a usable graphics device. */
export const NATIVE_UI_CANNOT_START = 3;

function uiOverride(env) {
  return typeof env?.AGENT_HUB_NATIVE_UI === "string" && env.AGENT_HUB_NATIVE_UI.trim()
    ? env.AGENT_HUB_NATIVE_UI.trim()
    : "";
}

function isRunnable(path, platform = process.platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Candidate native window paths, in preference order. */
export function nativeUiCandidates({
  platform = process.platform,
  env = process.env,
  hubRoot = HUB_ROOT,
  version = hubVersion(hubRoot),
} = {}) {
  const override = env?.AGENT_HUB_NATIVE_UI;
  if (typeof override === "string" && override.trim()) return [override.trim()];
  if (!SUPPORTED_PLATFORMS.has(platform)) return [];
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) return [];
  const join = platform === "win32" ? win32.join : posix.join;
  return [join(hubRoot, "native", version, nativeUiFilename(platform))];
}

/** The first runnable native window binary, or undefined. `exists` is injectable for tests. */
export function findNativeUi({
  platform = process.platform,
  env = process.env,
  hubRoot = HUB_ROOT,
  version = hubVersion(hubRoot),
  exists,
  mode,
  stateDir,
} = {}) {
  if (String(env?.AGENT_HUB_NATIVE ?? "") === "0") return undefined;
  const override = uiOverride(env);
  const selectedMode = override ? "override" : effectiveRuntimeMode({ mode, env, hubRoot, stateDir });
  // An explicit window path is a developer override and still wins for this component.
  // Saved mode "js" otherwise forces the browser window.
  if (selectedMode === "js" && !override) return undefined;
  exists ??= (path) =>
    isRunnable(path, platform) && (override || isInstalledNativeFile(hubRoot, version, nativeUiFilename(platform)));
  if (env?.NODE_TEST_CONTEXT && !override) return undefined;
  const checked = (path) => {
    try { return Boolean(exists(path)); } catch { return false; }
  };
  for (const candidate of nativeUiCandidates({ platform, env, hubRoot, version })) {
    if (checked(candidate)) return candidate;
  }
  return undefined;
}

/** Which renderer the hub should try, according to the setting, env and binary availability. */
export function chooseNativeUi({
  renderer = "auto",
  platform = process.platform,
  env = process.env,
  hubRoot = HUB_ROOT,
  version,
  exists,
  mode,
  stateDir,
} = {}) {
  if (String(env?.AGENT_HUB_NATIVE ?? "") === "0") return undefined;
  const override = uiOverride(env);
  const selectedMode = override ? "override" : effectiveRuntimeMode({ mode, env, hubRoot, stateDir });
  if (selectedMode === "js") {
    return override
      ? findNativeUi({ platform, env, hubRoot, version, exists, mode: selectedMode, stateDir })
      : undefined;
  }
  if (selectedMode === "rust" || override) {
    return findNativeUi({ platform, env, hubRoot, version, exists, mode: selectedMode, stateDir });
  }
  const choice = RENDERERS.has(renderer) ? renderer : "auto";
  if (choice === "browser") return undefined;
  return findNativeUi({ platform, env, hubRoot, version, exists, mode: selectedMode, stateDir });
}

/**
 * Start the native app window. The one-time open code goes only over stdin, never on the command
 * line. Without an explicit command and during the test runner, a real window is never started.
 */
export function launchNativeUi({
  binary,
  port,
  code,
  bounds,
  alwaysOnTop = false,
  hasNewLook = false,
  platform = process.platform,
  env = process.env,
  hubRoot = HUB_ROOT,
  mode,
  stateDir,
  spawnImpl = spawn,
  testContext = isTestRun(),
  allowInTest = false,
  onExit,
} = {}) {
  if (testContext && !allowInTest) {
    throw new Error("refusing to start a real native window during tests");
  }
  const command = binary || findNativeUi({ platform, env, hubRoot, mode, stateDir });
  if (!command) return undefined;
  const startup = `${JSON.stringify({
    port,
    code,
    bounds: bounds ?? null,
    alwaysOnTop: Boolean(alwaysOnTop),
  })}\n`;
  // The fake window of a Windows test is a console program, which would flash and take the focus.
  const hidden = testContext && platform === "win32";
  // Without this the Start menu copy of the program asks the hub for a window instead of showing one.
  // An older program does not know the new look and shows today's window.
  const args = hasNewLook ? ["--window", "--new-look"] : ["--window"];
  const child = spawnImpl(command, args, {
    detached: !hidden,
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: hidden,
    env,
  });
  try { child.stdin?.on?.("error", () => { /* the window may exit before it reads */ }); } catch { /* nothing to clean */ }
  try { child.stdin?.end?.(startup); } catch { /* the window may have exited already */ }
  try { child.unref?.(); } catch { /* the child may be a test double */ }
  if (typeof onExit === "function" && typeof child?.once === "function") {
    child.once("exit", onExit);
    child.once("error", onExit);
  }
  return { child, command, args, pid: child?.pid };
}

/** Stop a native window process tree started by launchNativeUi. */
export function closeNativeUi(native) {
  const child = native?.child ?? native;
  if (!child) return;
  try { killTree(child); } catch { /* already gone */ }
}
