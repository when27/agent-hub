// Finds a Chromium-based browser for the window, builds its app-window arguments and closes it.
import { spawn } from "cross-spawn";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { isTestRun } from "../updater/platform.js";
import { killTree } from "../workers.js";

const DEFAULT_SIZE = { w: 1180, h: 760 }; // until the user's own size is saved

function isRunnable(path) {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Candidate browser paths or Linux executable names, in preference order. */
export function browserCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === "win32") {
    const join = win32.join;
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || env.LocalAppData || join(home, "AppData", "Local");
    return [
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(programFiles, "Chromium", "Application", "chrome.exe"),
      join(localAppData, "Chromium", "Application", "chrome.exe"),
    ];
  }
  if (platform === "darwin") {
    const join = posix.join;
    const apps = [
      ["Google Chrome.app", "Google Chrome"],
      ["Microsoft Edge.app", "Microsoft Edge"],
      ["Brave Browser.app", "Brave Browser"],
      ["Chromium.app", "Chromium"],
    ];
    const out = [];
    for (const base of ["/Applications", join(home, "Applications")]) {
      for (const [app, binary] of apps) out.push(join(base, app, "Contents", "MacOS", binary));
    }
    return out;
  }
  return [
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
    "microsoft-edge", "microsoft-edge-stable", "brave-browser", "brave",
  ];
}

/** The first browser that exists, or undefined. `exists` is injectable for tests. */
export function findBrowser({ platform = process.platform, env = process.env, exists = isRunnable, home = homedir() } = {}) {
  const candidates = browserCandidates({ platform, env, home });
  const paths = platform === "win32" ? win32 : posix;
  const delimiter = platform === "win32" ? ";" : ":";
  const checked = (path) => {
    try { return Boolean(exists(path)); } catch { return false; }
  };
  if (platform === "win32" || platform === "darwin") {
    for (const candidate of candidates) if (checked(candidate)) return candidate;
    return undefined;
  }
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const directories = String(pathValue).split(delimiter).filter(Boolean);
  for (const name of candidates) {
    for (const directory of directories) {
      const full = paths.join(directory, name);
      if (checked(full)) return full;
    }
  }
  return undefined;
}

/** A window size and position that is safe to pass to the browser. */
export function saneBounds(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { x, y, w, h } = value;
  if (![x, y, w, h].every((number) => typeof number === "number" && Number.isFinite(number))) return undefined;
  if (w < 200 || w > 6000 || h < 150 || h > 6000) return undefined;
  if (x < -20000 || x > 20000 || y < -20000 || y > 20000) return undefined;
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/** Browser arguments for one app window. */
export function browserArgs({ appUrl, profileDir, bounds } = {}) {
  const args = [
    `--app=${appUrl}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-background-mode",
    "--disable-crash-reporter",
  ];
  const clean = saneBounds(bounds);
  const { w, h } = clean ?? DEFAULT_SIZE;
  args.push(`--window-size=${w},${h}`);
  if (clean) args.push(`--window-position=${clean.x},${clean.y}`);
  return args;
}

/**
 * Start the app window. `browser` is an explicit command (tests use a fake one); without it
 * a real browser is looked up, and during the Node test runner a real browser is never started.
 */
export function launchBrowser({
  openPage,
  profileDir,
  bounds,
  browser,
  platform = process.platform,
  env = process.env,
  exists = isRunnable,
  home = homedir(),
  spawnImpl = spawn,
  testContext = isTestRun(),
  allowInTest = false,
  onExit,
} = {}) {
  if (testContext && !allowInTest) {
    throw new Error("refusing to start a real browser during tests");
  }
  const command = browser || findBrowser({ platform, env, exists, home });
  if (!command) return undefined;
  const appUrl = pathToFileURL(openPage).href;
  const args = browserArgs({ appUrl, profileDir, bounds });
  // The fake browser of a Windows test is a console program, which would flash and take the focus.
  const hidden = testContext && platform === "win32";
  const child = spawnImpl(command, args, { detached: !hidden, stdio: "ignore", windowsHide: hidden, env });
  try { child.unref?.(); } catch { /* the child may be a test double */ }
  if (typeof onExit === "function" && typeof child?.once === "function") {
    child.once("exit", onExit);
    child.once("error", onExit);
  }
  return { child, command, args, pid: child?.pid };
}

/** Stop a browser process tree started by launchBrowser. */
export function closeBrowser(browser) {
  const child = browser?.child ?? browser;
  if (!child) return;
  try { killTree(child); } catch { /* already gone */ }
}
