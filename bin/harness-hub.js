#!/usr/bin/env node
// The Harness Hub window process: claims the window record, serves the page on 127.0.0.1,
// opens the browser at once, and ends by the rules of the window lifecycle.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isAlive, withMutex } from "../src/locks.js";
import { closeBrowser, findBrowser, launchBrowser, saneBounds } from "../src/harness-hub/browser.js";
import { chooseNativeUi, closeNativeUi, launchNativeUi, NATIVE_UI_CANNOT_START } from "../src/harness-hub/native-ui.js";
import { startHarnessWatcher } from "../src/harness-hub/harness-watch.js";
import {
  WINDOW_VERSION, closedFor, newerWindowRuns, normalizeSession, readAnyRecord, readWindowRecord, windowPaths, writeJsonFile,
  writeWindowRecord,
} from "../src/harness-hub/protocol.js";
import { createWindowServer, loadPageFiles, NEW_LOOK_INDEX } from "../src/harness-hub/server.js";
import { readSettings } from "../src/harness-hub/settings.js";
import { harnessHubSettings, loadConfig } from "../src/config.js";
import { appWindowProgram, openManager } from "../src/updater/app.js";
import { createUpdateStarter } from "../src/updater/app-use.js";
import { describeAutoUpdate, updateClientNow } from "../src/updater/auto-update.js";
import { managerHome } from "../src/updater/platform.js";
import { checkGitHubRelease, runUpdateSubprocess } from "../src/updater/release-check.js";
import { activeServers } from "../src/updater/runtime.js";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_PAGE_MS = 30000;
const PAGE_CONNECT_MS = 30000;
const WINDOW_SCRIPT_MS = 5000;
const WINDOW_SCRIPT_MAX_MS = 15000;
const RAISE_PAUSE_MS = 1000;
const REPORT_WAIT_MS = 2000;
const REPORT_MAX_BYTES = 64 * 1024;
const READY_REQUEST_MS = 2500;
const CONTACT_TRIES = 2;
const OWN_RECORD_CHECK_MS = 5000;
const STARTING_STALE_MS = 20000;
const STARTING_WAIT_MS = 15000;
const CLOSING_WAIT_MS = 15000;
const NONE_TTL_MS = 10 * 60 * 1000;
const POLL_MS = 100;

function parseArgs(argv) {
  const out = { report: false, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--report") {
      out.report = true;
    } else if (arg === "--force") {
      out.force = true;
    } else if (arg === "--state" || arg === "--id" || arg === "--page") {
      const value = argv[index + 1];
      if (value === undefined) return undefined;
      out[arg.slice(2)] = value;
      index += 1;
    } else {
      return undefined;
    }
  }
  if (typeof out.state !== "string" || !out.state || typeof out.id !== "string" || !UUID.test(out.id)) return undefined;
  return {
    stateDir: resolve(out.state),
    id: out.id,
    report: out.report,
    force: out.force,
    page: typeof out.page === "string" && out.page ? resolve(out.page) : undefined,
  };
}

const argv = process.argv.slice(2);
/** The new look in the browser, until it replaces today's window (`plan.md`). The window and its restarts inherit it. */
const NEW_LOOK_ENV = "AGENT_HUB_WINDOW_NEW_LOOK";
if (argv.length === 0 || (argv.length === 1 && argv[0] === "--new-look")) {
  const stateDir = resolve(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT);
  if (argv.length === 1) {
    const open = readAnyRecord(stateDir);
    if (open && isAlive(open.pid)) {
      console.log("Harness Hub is already open. Close it first, then run this again.");
      process.exit(1);
    }
    process.env[NEW_LOOK_ENV] = "1";
  }
  let code = 1;
  try {
    const { showWindow } = await import("../src/harness-hub/launch.js");
    if (await showWindow(stateDir)) code = 0;
  } catch { /* reported below */ }
  console.log(code === 0 ? "Harness Hub is open." : "Could not open the Harness Hub window.");
  process.exit(code);
}

const args = parseArgs(argv);
if (!args) process.exit(2);
const nativeOverride = process.env.AGENT_HUB_NATIVE_UI;
if (typeof nativeOverride === "string" && nativeOverride.trim() && !isAbsolute(nativeOverride)) {
  process.env.AGENT_HUB_NATIVE_UI = resolve(nativeOverride.trim());
}
try { process.chdir(tmpdir()); } catch { /* the temp folder is only a safety net */ }

const { stateDir, id, force, page } = args;
const { dir: runDir, record: recordPath, bounds: boundsPath, lock: lockDir } = windowPaths(stateDir);
const profileDir = join(runDir, `profile-${id}`);
const openPagePath = join(runDir, `open-${id}.html`);
const pageDir = page ?? join(HUB_ROOT, "src", "harness-hub", "page");
const hasNewLook = process.env[NEW_LOOK_ENV] === "1";

function ensureRunDir() {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  try { chmodSync(runDir, 0o700); } catch { /* Windows ignores folder modes */ }
}

function readSavedBounds() {
  try {
    return saneBounds(JSON.parse(readFileSync(boundsPath, "utf8")));
  } catch {
    return undefined;
  }
}

/** Only after claiming the window, when no other window can still be using these files. */
function cleanLeftovers() {
  let names = [];
  try { names = readdirSync(runDir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith("open-") && !name.startsWith("profile-")) continue;
    try { rmSync(join(runDir, name), { recursive: true, force: true, maxRetries: 3 }); } catch { /* another window owns it */ }
  }
}

function readReportFromStdin() {
  return new Promise((resolvePromise) => {
    let buffer = "";
    let total = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      try { process.stdin.destroy(); } catch { /* already closed */ }
      finish(undefined);
    }, REPORT_WAIT_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > REPORT_MAX_BYTES) {
        try { process.stdin.destroy(); } catch { /* already closed */ }
        return finish(undefined);
      }
      buffer += chunk;
    });
    process.stdin.on("end", () => {
      if (!buffer.trim()) return finish(undefined);
      try { return finish(JSON.parse(buffer)); } catch { return finish(undefined); }
    });
    process.stdin.on("error", () => finish(undefined));
  });
}

let normalizedReport;
if (args.report) {
  const raw = await readReportFromStdin();
  if (raw !== undefined) normalizedReport = normalizeSession(raw);
}

ensureRunDir();
const savedBounds = readSavedBounds();

function removeRecordIfOurs() {
  const record = readWindowRecord(stateDir);
  if (record && record.id === id) {
    try { rmSync(recordPath, { force: true }); } catch { /* best effort */ }
  }
}

async function removeStartingIfOurs() {
  try {
    await withMutex(lockDir, () => {
      const record = readWindowRecord(stateDir);
      if (record && record.id === id && record.state === "starting") {
        try { rmSync(recordPath, { force: true }); } catch { /* best effort */ }
      }
    });
  } catch { /* best effort */ }
}

async function postToWindow(record, path, body, timeoutMs = READY_REQUEST_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const headers = { Authorization: `Bearer ${record.token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`http://127.0.0.1:${record.port}${path}`, {
      method: "POST",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    return { status: response.status };
  } catch (err) {
    return { status: 0, refused: err?.cause?.code === "ECONNREFUSED" };
  } finally {
    clearTimeout(timer);
  }
}

async function contactReady(record, report) {
  const path = report ? "/session" : "/show";
  const body = report ? { v: WINDOW_VERSION, session: report } : undefined;
  // A busy computer can make a healthy window slow: only several silent tries count as dead.
  for (let attempt = 0; attempt < CONTACT_TRIES; attempt += 1) {
    const result = await postToWindow(record, path, body);
    if (result.status === 200 || result.status === 400) return "alive";
    if (result.status === 410) return "closing";
    if (result.status !== 0 || result.refused || !isAlive(record.pid)) return "dead";
  }
  return "dead";
}

function chatWho(report) {
  return { harness: report.harness, id: report.id, pid: report.pid };
}

async function claimWindow() {
  let deadRecord;
  let waiting;
  for (;;) {
    let step;
    try {
      step = await withMutex(lockDir, () => {
        const record = readWindowRecord(stateDir);
        const t = Date.now();
        const claim = () => {
          writeWindowRecord(stateDir, {
            v: WINDOW_VERSION, id, state: "starting", pid: process.pid, at: Date.now(),
          });
          return { action: "claimed" };
        };
        if (newerWindowRuns(stateDir, isAlive)) return { action: "blocked" };
        if (!force) {
          if (record?.state === "none" && t - Number(record.at ?? 0) <= NONE_TTL_MS) return { action: "blocked" };
          // A report that got lost on the way cannot say which chat it was: the user's choice stays.
          if (record?.state === "closed" && args.report && !normalizedReport) return { action: "blocked" };
          if (record?.state === "closed" && normalizedReport) {
            const settings = readSettings(stateDir);
            const blocked = closedFor(record, chatWho(normalizedReport), {
              kind: normalizedReport.event === "prompt" ? "prompt" : "call",
              reopen: settings.reopen,
              now: t,
            });
            if (blocked) return { action: "blocked" };
          }
        }
        if (record?.state === "starting") {
          if (record.id === id) return { action: "claimed" };
          const pidAlive = isAlive(record.pid);
          const stale = t - Number(record.at ?? 0) > STARTING_STALE_MS;
          const waitedOut = waiting && waiting.id === record.id && waiting.at === record.at && t >= waiting.until;
          if (!pidAlive || stale || waitedOut) return claim();
          if (!waiting || waiting.id !== record.id || waiting.at !== record.at) {
            waiting = { id: record.id, at: record.at, until: t + STARTING_WAIT_MS };
          }
          return { action: "wait" };
        }
        waiting = undefined;
        if (record?.state === "ready" && record.id !== id) {
          const valid = Number.isSafeInteger(record.port) && record.port > 0
            && typeof record.token === "string" && Boolean(record.token);
          const deadKnown = deadRecord && deadRecord.id === record.id;
          if (valid && isAlive(record.pid) && !deadKnown) return { action: "send", record };
          return claim();
        }
        return claim();
      });
    } catch {
      return { blocked: true };
    }
    if (step.action === "blocked") return { blocked: true };
    if (step.action === "claimed") return { claimed: true };
    if (step.action === "send") {
      const outcome = await contactReady(step.record, normalizedReport);
      if (outcome === "alive") return { handed: true };
      if (outcome === "closing") {
        const deadline = Date.now() + CLOSING_WAIT_MS;
        let gone = false;
        while (Date.now() < deadline) {
          await delay(POLL_MS);
          const current = readWindowRecord(stateDir);
          if (!current || current.id !== step.record.id || current.at !== step.record.at || current.state !== "ready") {
            gone = true;
            break;
          }
        }
        if (!gone) deadRecord = { id: step.record.id };
        continue;
      }
      deadRecord = { id: step.record.id };
      continue;
    }
    if (step.action === "wait") await delay(POLL_MS);
  }
}

const claimed = await claimWindow();
if (claimed.blocked || claimed.handed) process.exit(0);
cleanLeftovers();

const chosenBrowser = process.env.AGENT_HUB_WINDOW_BROWSER || "";
// Only a full path: a bare name could pick up a file from the current folder on Windows.
const browserOverride = isAbsolute(chosenBrowser) && existsSync(chosenBrowser) ? chosenBrowser : undefined;
const testContext = Boolean(process.env.NODE_TEST_CONTEXT);
const linuxDisplay = process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
const browserPath = browserOverride ?? (testContext ? undefined : findBrowser({ platform: process.platform, env: process.env }));
let renderer = "auto";
try { renderer = harnessHubSettings(loadConfig()).renderer; } catch { /* the default renderer still works */ }
let nativeBinary = linuxDisplay && !hasNewLook
  ? chooseNativeUi({ renderer, env: process.env, platform: process.platform, stateDir })
  : undefined;
if (nativeBinary && !testContext && !process.env.AGENT_HUB_NATIVE_UI?.trim()) nativeBinary = appWindowProgram() ?? nativeBinary;

let hubWindow;
let browserState = null;
let browserPid;
let browserStarted = false;
let nativeState = null;
let windowStarted = false;
let shuttingDown = false;
let finishing = false;
let watcher = null;
let openPageTimer = null;
let pageConnectTimer = null;
let preserveSnapshot = false;
const scripts = new Set();

function deleteOpenPage() {
  if (openPageTimer) clearTimeout(openPageTimer);
  openPageTimer = null;
  try { rmSync(openPagePath, { force: true }); } catch { /* already deleted */ }
}

function killWindowScripts() {
  for (const child of [...scripts]) {
    try { child.kill(); } catch { /* already gone */ }
  }
  scripts.clear();
}

function spawnWindowScript({ mode = "raise", topmost = false } = {}) {
  if (process.platform !== "win32" || process.env.NODE_TEST_CONTEXT) return Promise.resolve(null);
  return new Promise((resolvePromise) => {
    let finished = false;
    let child;
    let timer;
    let maxTimer;
    const done = (handle) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolvePromise(handle);
    };
    try {
      const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
      const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const script = join(HUB_ROOT, "src", "harness-hub", "window.ps1");
      if (!existsSync(powershell) || !existsSync(script)) return done(null);
      const scriptArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Mode", mode];
      if (topmost) scriptArgs.push("-Topmost");
      child = spawn(powershell, scriptArgs, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      scripts.add(child);
      try { child.unref?.(); } catch { /* ignore */ }
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        done(null);
      }, WINDOW_SCRIPT_MS);
      timer.unref?.();
      maxTimer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
      }, WINDOW_SCRIPT_MAX_MS);
      maxTimer.unref?.();
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (maxTimer) clearTimeout(maxTimer);
        scripts.delete(child);
      };
      child.once("exit", () => { cleanup(); done(null); });
      child.once("error", () => { cleanup(); done(null); });
      child.stdin.on("error", () => { /* the script stopped early */ });
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.includes("ready")) {
          done({
            sendPid(pid) {
              try {
                child.stdin.write(String(pid) + "\n");
                child.stdin.end();
              } catch { /* the script already stopped */ }
            },
          });
        }
      });
    } catch {
      done(null);
    }
  });
}

const AGENT_APPS_MS = 10_000;
let runningPrograms = null;
let lastRaiseAt = -Infinity;

function runWindowJob({ mode, topmost = false }) {
  if (process.platform !== "win32" || process.env.NODE_TEST_CONTEXT) return;
  if (mode === "raise") {
    // Opening by hand asks ten times a second until the page is there. One script waits for the window itself.
    if (performance.now() - lastRaiseAt < RAISE_PAUSE_MS) return;
    lastRaiseAt = performance.now();
  }
  const pid = browserState?.pid ?? browserPid;
  if (!pid) return;
  void spawnWindowScript({ mode, topmost }).then((handle) => {
    if (handle) handle.sendPid(pid);
  });
}

function startWatcher() {
  if (process.env.NODE_TEST_CONTEXT || watcher || shuttingDown) return;
  try {
    watcher = startHarnessWatcher({
      platform: process.platform,
      env: process.env,
      isAlive,
      getChats: () => {
        try { return hubWindow ? hubWindow.openChats() : []; } catch { return []; }
      },
      onOpen: (open) => {
        if (shuttingDown) return;
        try { hubWindow.setHarnesses(open); } catch { /* ignore */ }
      },
      onProcesses: (processes) => {
        if (shuttingDown) return;
        runningPrograms = processes;
        try { hubWindow.setProcesses(processes); } catch { /* ignore */ }
      },
    });
  } catch {
    try { hubWindow.setHarnesses(null); } catch { /* ignore */ }
    try { hubWindow.setProcesses(null); } catch { /* ignore */ }
  }
}

function stopBrowser() {
  if (!browserState) return;
  const state = browserState;
  browserState = null;
  try { closeBrowser(state); } catch { /* already gone */ }
}

function stopNative() {
  if (!nativeState) return;
  const state = nativeState;
  nativeState = null;
  try { closeNativeUi(state); } catch { /* already gone */ }
}

async function finishExit(code = 0) {
  if (finishing) return;
  finishing = true;
  shuttingDown = true;
  if (openPageTimer) clearTimeout(openPageTimer);
  if (pageConnectTimer) clearTimeout(pageConnectTimer);
  openPageTimer = null;
  pageConnectTimer = null;
  deleteOpenPage();
  try { watcher?.stop(); } catch { /* already stopped */ }
  watcher = null;
  if (!preserveSnapshot) {
    try { hubWindow?.clearSnapshot(); } catch { /* snapshot failure never blocks exit */ }
  }
  killWindowScripts();
  stopBrowser();
  stopNative();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(profileDir, { recursive: true, force: true });
      if (!existsSync(profileDir)) break;
    } catch { /* browser still exiting */ }
    await delay(50);
  }
  try { await hubWindow?.close(); } catch { /* not listening */ }
  process.exit(code);
}

async function shutdownWindowFailed() {
  if (shuttingDown) return;
  let closing = false;
  try {
    await withMutex(lockDir, () => {
      if (hubWindow?.exiting()) return;
      shuttingDown = true;
      const record = readWindowRecord(stateDir);
      if (record && record.id === id) {
        writeWindowRecord(stateDir, {
          v: WINDOW_VERSION, id, state: "none", at: Date.now(),
        });
      }
      hubWindow?.markExiting();
      closing = true;
    });
  } catch {
    shuttingDown = true;
    closing = true;
  }
  if (closing) await finishExit(0);
}

async function startBrowser() {
  if (browserStarted || shuttingDown) return;
  browserStarted = true;
  try {
    if (!browserPath || !linuxDisplay) {
      await shutdownWindowFailed();
      return;
    }
    const code = hubWindow.armOpen();
    const port = hubWindow.server.address()?.port;
    const startHtml = "<!doctype html><meta charset=\"utf-8\"><title>Harness Hub</title>"
      + `<form method="post" action="http://127.0.0.1:${port}/open">`
      + `<input type="hidden" name="code" value="${code}">`
      + "<button type=\"submit\">Open Harness Hub</button></form>"
      + "<script>document.forms[0].submit();</script>";
    ensureRunDir();
    writeFileSync(openPagePath, startHtml, { mode: 0o600 });
    try { chmodSync(openPagePath, 0o600); } catch { /* Windows ignores file modes */ }
    openPageTimer = setTimeout(deleteOpenPage, OPEN_PAGE_MS);
    openPageTimer.unref?.();

    const placementJob = await spawnWindowScript({
      mode: "raise",
      topmost: hubWindow.settings().alwaysOnTop === true,
    });
    if (shuttingDown) {
      placementJob?.sendPid(0);
      return;
    }
    let launched;
    try {
      launched = launchBrowser({
        openPage: openPagePath,
        profileDir,
        bounds: savedBounds,
        browser: browserPath,
        allowInTest: Boolean(browserOverride),
        env: process.env,
      });
    } catch {
      launched = undefined;
    }
    if (!launched) {
      placementJob?.sendPid(0);
      await shutdownWindowFailed();
      return;
    }
    browserState = launched;
    browserPid = launched.pid;
    placementJob?.sendPid(launched.pid ?? 0);
    pageConnectTimer = setTimeout(() => {
      if (browserState && !hubWindow.isPageConnected()) void shutdownWindowFailed();
    }, PAGE_CONNECT_MS);
    pageConnectTimer.unref?.();
    const child = launched.child;
    if (child && typeof child.once === "function") {
      const gone = () => {
        if (browserState !== launched) return;
        browserState = null;
        if (shuttingDown) return;
        if (!hubWindow.isPageConnected()) void shutdownWindowFailed();
        else hubWindow.noteBrowserExited();
      };
      child.once("exit", gone);
      child.once("error", gone);
    }
  } catch {
    await shutdownWindowFailed();
  }
}

async function nativeStartupFailed(launched) {
  if (nativeState !== launched || shuttingDown) return;
  nativeState = null;
  if (pageConnectTimer) {
    clearTimeout(pageConnectTimer);
    pageConnectTimer = null;
  }
  try { closeNativeUi(launched); } catch { /* already gone */ }
  if (shuttingDown) return;
  await startBrowser();
}

function startNative() {
  if (!nativeBinary || shuttingDown) return false;
  let launched;
  try {
    launched = launchNativeUi({
      binary: nativeBinary,
      port: hubWindow.server.address()?.port,
      code: hubWindow.armOpen(),
      bounds: savedBounds,
      alwaysOnTop: hubWindow.settings().alwaysOnTop === true,
      env: process.env,
      allowInTest: Boolean(process.env.AGENT_HUB_NATIVE_UI),
    });
  } catch {
    launched = undefined;
  }
  if (!launched?.child) return false;
  nativeState = launched;
  pageConnectTimer = setTimeout(() => {
    if (nativeState === launched && !hubWindow.isPageConnected()) void nativeStartupFailed(launched);
  }, PAGE_CONNECT_MS);
  pageConnectTimer.unref?.();
  const child = launched.child;
  if (child && typeof child.once === "function") {
    let goneReported = false;
    // The exit code, or the error of a window that could not be started.
    const gone = (code) => {
      if (goneReported) return;
      goneReported = true;
      if (nativeState !== launched) return;
      if (shuttingDown) {
        nativeState = null;
        return;
      }
      // A window that connected and then found no graphics device never showed anything.
      if (code === NATIVE_UI_CANNOT_START) hubWindow.forgetPage();
      if (!hubWindow.isPageConnected()) {
        void nativeStartupFailed(launched);
      } else {
        nativeState = null;
        hubWindow.noteBrowserExited();
      }
    };
    child.once("exit", gone);
    child.once("error", gone);
  }
  return true;
}

async function startWindow() {
  if (windowStarted || shuttingDown) return;
  windowStarted = true;
  if (nativeBinary && startNative()) return;
  await startBrowser();
}

const hubToken = randomBytes(32).toString("hex");

let ownRecordCheckedAt = Date.now();
/** Another window took over, for example while this one hung: nobody can reach this one any more. */
function leaveWhenReplaced() {
  if (shuttingDown || Date.now() - ownRecordCheckedAt < OWN_RECORD_CHECK_MS) return;
  ownRecordCheckedAt = Date.now();
  const record = readAnyRecord(stateDir); // also a window of another version
  if (record?.state !== "ready" || record.id === id || !isAlive(record.pid)) return;
  preserveSnapshot = true;
  hubWindow.markExiting();
  void finishExit(0);
}

async function spawnReplacementWindow() {
  let previousRecord = null;
  let started = false;
  try {
    await withMutex(lockDir, () => {
      if (shuttingDown || finishing) return;
      const current = readWindowRecord(stateDir);
      if (current && current.id === id) previousRecord = current;
      shuttingDown = true;
      // The replacement reads the snapshot, so write it before the record is free and never delete it here.
      preserveSnapshot = true;
      try { hubWindow?.flushSnapshot(); } catch { /* snapshot failure never blocks a restart */ }
      removeRecordIfOurs();
      started = true;
    });
  } catch {
    started = false;
  }
  if (!started) return false;

  const restoreOnFailure = async () => {
    preserveSnapshot = false;
    try {
      await withMutex(lockDir, () => {
        if (finishing) return;
        const current = readAnyRecord(stateDir);
        if (!current && previousRecord) writeWindowRecord(stateDir, previousRecord);
        shuttingDown = false;
      });
    } catch {
      if (!finishing) shuttingDown = false;
    }
  };

  const nextId = randomUUID();
  const scriptPath = fileURLToPath(import.meta.url);
  const nextArgs = [scriptPath, "--state", stateDir, "--id", nextId, "--force"];
  if (page) nextArgs.push("--page", page);
  let child;
  try {
    child = spawn(process.execPath, nextArgs, {
      cwd: tmpdir(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    });
  } catch {
    await restoreOnFailure();
    return false;
  }

  const spawned = await new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };
    const timer = setTimeout(() => finish(Boolean(child.pid)), 2000);
    timer.unref?.();
    child.once("spawn", () => finish(true));
    child.once("error", () => finish(false));
  });
  if (!spawned) {
    await restoreOnFailure();
    return false;
  }
  child.on("error", () => {});
  child.unref?.();
  hubWindow?.markExiting();
  setTimeout(() => { void finishExit(0); }, 150).unref?.();
  return true;
}

async function performUpdateAndRestart() {
  if (testContext) return { ok: false, error: "Updates are disabled during tests." };
  const result = await runUpdateSubprocess({ hubRoot: HUB_ROOT });
  if (!result.ok) return { ok: false, error: result.error || "Update failed." };
  const restarted = await spawnReplacementWindow();
  if (!restarted) {
    return {
      ok: false,
      error: "Update finished, but Harness Hub could not restart automatically. Please reopen Harness Hub.",
    };
  }
  return { ok: true, restarting: true };
}

try {
  hubWindow = createWindowServer({
    pageDir,
    pages: hasNewLook ? loadPageFiles(pageDir, NEW_LOOK_INDEX) : undefined,
    hubRoot: HUB_ROOT,
    stateDir,
    hubToken,
    onOpenUsed: () => deleteOpenPage(),
    onBounds: (bounds) => {
      const clean = saneBounds(bounds);
      if (!clean) return;
      try { writeJsonFile(boundsPath, clean); } catch { /* the window keeps working */ }
    },
    onShow: () => {
      if (nativeState) return true;
      runWindowJob({ mode: "raise", topmost: hubWindow?.settings().alwaysOnTop === true });
    },
    onSettings: (next, change, previous) => {
      if (Object.hasOwn(change, "alwaysOnTop") && next.alwaysOnTop !== previous.alwaysOnTop) {
        runWindowJob({ mode: next.alwaysOnTop ? "topmost-on" : "topmost-off" });
      }
    },
    onCheck: () => {
      try { watcher?.refresh(); } catch { /* ignore */ }
      leaveWhenReplaced();
    },
    onPageConnected: () => {
      if (pageConnectTimer) clearTimeout(pageConnectTimer);
      pageConnectTimer = null;
    },
    onExitRequest: async (reason) => {
      let allow = false;
      try {
        await withMutex(lockDir, () => {
          if (shuttingDown || hubWindow.exiting() || !hubWindow.canEnd(reason)) return;
          shuttingDown = true;
          if (reason === "window-closed") {
            const known = hubWindow.knownInfo();
            const current = readWindowRecord(stateDir);
            if (current && current.id === id) {
              writeWindowRecord(stateDir, {
                v: WINDOW_VERSION,
                id,
                state: "closed",
                at: Date.now(),
                sessions: known.sessions,
                hubs: known.hubs,
              });
            }
          } else {
            removeRecordIfOurs();
          }
          hubWindow.markExiting();
          allow = true;
        });
      } catch {
        allow = false;
      }
      return allow;
    },
    onExit: () => { void finishExit(0); },
    readServers: () => activeServers(managerHome())
      .map(({ pid, ppid, caller }) => ({ pid, ppid, harness: caller })),
    checkUpdate: testContext ? undefined : () => checkGitHubRelease({ hubRoot: HUB_ROOT }),
    checkUpdateOnLaunch: !testContext,
    onRestart: () => spawnReplacementWindow(),
    onUpdate: () => performUpdateAndRestart(),
    onClientUpdate: testContext ? undefined : async (clientId) => {
      const result = await updateClientNow(clientId);
      hubWindow.setAgentApps(describeAutoUpdate(managerHome()));
      return result;
    },
    onManager: testContext ? undefined : () => openManager(),
  });
} catch {
  await removeStartingIfOurs();
  process.exit(1);
}

let address;
try {
  address = await hubWindow.listen();
} catch {
  await removeStartingIfOurs();
  process.exit(1);
}

let readyWritten = false;
try {
  await withMutex(lockDir, () => {
    const record = readAnyRecord(stateDir); // a window of a later version may have come meanwhile
    if (record && record.id !== id) return;
    writeWindowRecord(stateDir, {
      v: WINDOW_VERSION,
      id,
      state: "ready",
      pid: process.pid,
      port: address.port,
      token: hubToken,
      at: Date.now(),
    });
    readyWritten = true;
  });
} catch {
  readyWritten = false;
}
if (!readyWritten) {
  try { await hubWindow.close(); } catch { /* not listening */ }
  process.exit(0);
}

if (normalizedReport) {
  const outbox = [];
  hubWindow.applySessionReport(normalizedReport, outbox);
}

startWatcher();
void startWindow();
if (!testContext) {
  // The update runs as its own program and leaves its result in a small file.
  const startUpdate = createUpdateStarter({ stateBase: stateDir });
  const updateAgentApps = () => {
    try {
      startUpdate(runningPrograms);
      hubWindow.setAgentApps(describeAutoUpdate(managerHome()));
    } catch { /* tried again in a few seconds */ }
  };
  updateAgentApps();
  setInterval(updateAgentApps, AGENT_APPS_MS).unref();
}
