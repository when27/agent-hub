import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readWindowRecord, windowPaths } from "../src/harness-hub/protocol.js";
import { saveSettings } from "../src/harness-hub/settings.js";

const WINDOW_BIN = fileURLToPath(new URL("./harness-hub.js", import.meta.url));
const INDEX = '<html lang="en"><head><title>tiny</title></head><body>tiny page</body></html>';
const APP_JS = "export const app = 1;\n";

async function waitFor(predicate, timeout = 10000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "AGENT_HUB_DEPTH", "AGENT_HUB_PARENT_CALL", "AGENT_HUB_WINDOW", "AGENT_HUB_READ_ONLY",
    "AGENT_HUB_STATE_DIR", "AGENT_HUB_CONFIG", "AGENT_HUB_NATIVE", "AGENT_HUB_NATIVE_UI",
    "AGENT_HUB_WINDOW_BROWSER", "NoDefaultCurrentDirectoryInExePath",
  ]) delete env[key];
  return { ...env, NODE_TEST_CONTEXT: "child-v8", ...extra };
}

function makePage(root) {
  const pageDir = join(root, "page");
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "index.html"), INDEX);
  writeFileSync(join(pageDir, "app.js"), APP_JS);
  return pageDir;
}

function makeFakeBrowser(root, argsFile, pidFile) {
  const script = join(root, "fake-browser.cjs");
  writeFileSync(script, `
const { mkdirSync, writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(argv));
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const profile = argv.find((arg) => arg.startsWith("--user-data-dir="));
if (profile) { try { mkdirSync(profile.slice("--user-data-dir=".length), { recursive: true }); } catch {} }
setInterval(() => {}, 1000);
`);
  if (process.platform === "win32") {
    const shim = join(root, "fake-browser.cmd");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0fake-browser.cjs" %*\r\n`);
    return shim;
  }
  chmodSync(script, 0o755);
  const wrapper = join(root, "fake-browser");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function makeFakeNative(root, logFile) {
  const script = join(root, "fake-native.cjs");
  writeFileSync(script, `
const { writeFileSync } = require("node:fs");
const http = require("node:http");
const logFile = ${JSON.stringify(logFile)};
const mode = process.env.FAKE_NATIVE_MODE || "connect";
const log = { argv: process.argv.slice(2), mode };
const writeLog = (extra = {}) => {
  Object.assign(log, extra);
  writeFileSync(logFile, JSON.stringify(log));
};
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  let startup = null;
  try { startup = JSON.parse(input.split(/\\r?\\n/)[0] || "null"); } catch { startup = null; }
  writeLog({ pid: process.pid, startup: startup && { port: startup.port, bounds: startup.bounds, alwaysOnTop: startup.alwaysOnTop, validCode: /^[0-9a-f]{32}$/.test(startup.code) } });
  if (mode === "fail") process.exit(1);
  if (!startup) process.exit(2);
  const body = "code=" + encodeURIComponent(startup.code);
  const req = http.request({
    host: "127.0.0.1", port: startup.port, method: "POST", path: "/open",
    headers: {
      Host: "127.0.0.1:" + startup.port,
      Origin: "null",
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": Buffer.byteLength(body),
    },
  }, (res) => {
    res.resume();
    res.on("end", () => {
      if (res.statusCode !== 200) process.exit(3);
      if (mode === "after-open") { writeLog({ opened: true }); process.exit(1); }
      const cookie = String(res.headers["set-cookie"] || "").split(";")[0];

      const stream = http.request({
        host: "127.0.0.1", port: startup.port, method: "GET", path: "/stream",
        headers: { Host: "127.0.0.1:" + startup.port, Cookie: cookie },
      }, (streamRes) => {
        streamRes.setEncoding("utf8");
        const lines = [];
        writeLog({ streamStatus: streamRes.statusCode });
        let buffer = "";
        streamRes.on("data", (chunk) => {
          buffer += chunk;
          let at;
          while ((at = buffer.indexOf("\\n")) >= 0) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 1);
            if (!line) continue;
            let message;
            try { message = JSON.parse(line); } catch { continue; }
            lines.push(message.type);
            if (message.type === "synced" && mode === "no-graphics") { writeLog({ lines }); process.exit(3); }
            if (message.type === "focus" && mode === "restart") {
              const origin = "http://127.0.0.1:" + startup.port;
              fetch(origin + "/restart", { method: "POST", headers: { Cookie: cookie, Origin: origin } })
                .catch(() => process.exit(5));
            }
            writeLog({ lines });
            if (message.type === "close") { streamRes.destroy(); process.exit(0); }
          }
        });
        streamRes.on("close", () => process.exit(0));
        streamRes.on("error", () => process.exit(0));
      });
      stream.on("error", () => process.exit(0));
      stream.end();
    });
  });
  req.on("error", () => process.exit(4));
  req.end(body);
});
process.on("SIGTERM", () => process.exit(0));
`);
  if (process.platform === "win32") {
    const shim = join(root, "fake-native.cmd");
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0fake-native.cjs" %*\r\n`);
    return shim;
  }
  chmodSync(script, 0o755);
  const wrapper = join(root, "fake-native");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function setup(t, { renderer = "auto", mode = "connect", bounds, settings, browser = true, native = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "harness-hub-native-"));
  const stateDir = join(root, "state");
  const runDir = join(stateDir, "run", "harness-hub");
  mkdirSync(runDir, { recursive: true });
  const pageDir = makePage(root);
  const configPath = join(root, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({ harnessHub: { enabled: true, renderer } }));
  if (bounds !== undefined) writeFileSync(join(runDir, "bounds.json"), JSON.stringify(bounds));
  if (settings !== undefined) saveSettings(stateDir, settings);
  const argsFile = join(root, "browser-args.json");
  const browserPidFile = join(root, "browser-pid.txt");
  const browserPath = browser ? makeFakeBrowser(root, argsFile, browserPidFile) : undefined;
  const logFile = join(root, "native-log.json");
  const nativePath = native ? makeFakeNative(root, logFile) : undefined;
  const children = [];
  t.after(async () => {
    for (const child of children) {
      try { child.kill(); } catch { /* already exited */ }
    }
    try {
      const record = readWindowRecord(stateDir);
      if (record?.pid && alive(record.pid)) process.kill(record.pid, "SIGKILL");
    } catch { /* already gone */ }
    for (const file of [browserPidFile, logFile]) {
      try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        const pid = file === logFile ? value.pid : Number(value);
        if (alive(pid)) process.kill(pid, "SIGKILL");
      } catch { /* no process to stop */ }
    }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* handles closing */ }
  });
  return {
    root, stateDir, runDir, pageDir, configPath, argsFile, browserPidFile, browserPath, logFile, nativePath, children,
    readLog() {
      try { return JSON.parse(readFileSync(logFile, "utf8")); } catch { return undefined; }
    },
    async waitForLog(predicate, label = "the fake native window") {
      return waitFor(() => {
        const log = this.readLog();
        return log && predicate(log) ? log : undefined;
      }, 10000, label);
    },
    spawnBin(id, extraEnv = {}) {
      const child = spawn(process.execPath, [
        WINDOW_BIN, "--state", stateDir, "--id", id, "--page", pageDir,
      ], {
        env: cleanEnv({
          AGENT_HUB_CONFIG: configPath,
          ...(browserPath ? { AGENT_HUB_WINDOW_BROWSER: browserPath } : {}),
          ...(nativePath ? { AGENT_HUB_NATIVE_UI: nativePath, FAKE_NATIVE_LOG: logFile, FAKE_NATIVE_MODE: mode } : {}),
          DISPLAY: process.env.DISPLAY || ":99",
          ...extraEnv,
        }),
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      });
      children.push(child);
      let exit = null;
      child.on("exit", (code, signal) => { exit = { code, signal }; });
      return { child, get exit() { return exit; } };
    },
  };
}

test("auto renderer starts the native window with stdin startup data and closes cleanly", async (t) => {
  const bounds = { x: 10, y: 20, w: 900, h: 600 };
  const fx = setup(t, { bounds, settings: { alwaysOnTop: true } });
  const id = randomUUID();
  const bin = fx.spawnBin(id);
  const record = await waitFor(async () => {
    const value = await readWindowRecord(fx.stateDir);
    return value?.state === "ready" && value.id === id ? value : undefined;
  }, 10000, "the ready window record");
  const log = await fx.waitForLog((value) => value.lines?.includes("synced"), "native connect");
  assert.deepEqual(log.argv, ["--window"], "the native command line carries no startup code");
  assert.equal(log.startup.validCode, true);
  assert.equal(log.startup.port, record.port);
  assert.deepEqual(log.startup.bounds, bounds);
  assert.equal(log.startup.alwaysOnTop, true);
  assert.equal(existsSync(fx.argsFile), false, "the browser is not started");
  assert.equal(existsSync(join(fx.runDir, `open-${id}.html`)), false, "no browser start page is written");
  assert.equal(existsSync(join(fx.runDir, `profile-${id}`)), false, "no browser profile folder is made");

  const response = await fetch(`http://127.0.0.1:${record.port}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${record.token}` },
    body: JSON.stringify({
      v: 2,
      session: { harness: "claude", id: "native-chat", event: "prompt", pid: process.pid, prompt: "hello", at: 1 },
    }),
  });
  assert.equal(response.status, 200);

  process.kill(log.pid, "SIGKILL");
  await waitFor(() => bin.exit !== null, 10000, "the window process to exit after the native window closed");
  assert.equal(bin.exit.code, 0);
  const closed = await readWindowRecord(fx.stateDir);
  assert.equal(closed.state, "closed");
  assert.equal(closed.id, id);
  assert.ok(closed.sessions.some((session) => session.harness === "claude" && session.id === "native-chat"));
});

test("the native window is asked for the new look too", async (t) => {
  const fx = setup(t);
  mkdirSync(join(fx.pageDir, "new-look"));
  writeFileSync(join(fx.pageDir, "new-look", "index.html"), INDEX);
  const bin = fx.spawnBin(randomUUID(), { AGENT_HUB_WINDOW_NEW_LOOK: "1" });
  const log = await fx.waitForLog((value) => value.lines?.includes("synced"), "native connect");
  assert.deepEqual(log.argv, ["--window", "--new-look"]);
  process.kill(log.pid, "SIGKILL");
  await waitFor(() => bin.exit !== null, 10000, "the window process to exit after the native window closed");
});

for (const mode of ["fail", "after-open", "no-graphics"]) {
  test(`a native window that cannot show itself falls back to the browser (${mode})`, async (t) => {
    const bounds = { x: 5, y: 15, w: 960, h: 640 };
    const fx = setup(t, { bounds, mode });
    const id = randomUUID();
    const bin = fx.spawnBin(id);
    const log = await fx.waitForLog((value) => value.startup, "the failed native start");
    assert.equal(log.mode, mode);
    if (mode === "after-open") await fx.waitForLog(value => value.opened, "native used its code");
    if (mode === "no-graphics") await fx.waitForLog(value => value.lines?.includes("synced"), "native streamed first");
    assert.deepEqual(log.argv, ["--window"]);
    await waitFor(() => existsSync(fx.argsFile) && existsSync(fx.browserPidFile), 10000, "the browser fallback");
    const browserArgs = JSON.parse(readFileSync(fx.argsFile, "utf8"));
    assert.ok(browserArgs.includes("--window-size=960,640"));
    assert.ok(browserArgs.includes("--window-position=5,15"));
    const record = await waitFor(async () => {
      const value = await readWindowRecord(fx.stateDir);
      return value?.state === "ready" && value.id === id ? value : undefined;
    }, 10000, "the fallback window record");
    assert.equal(record.id, id);
    process.kill(Number(readFileSync(fx.browserPidFile, "utf8")), "SIGKILL");
    await waitFor(() => bin.exit !== null, 10000, "the fallback window to end");
    assert.equal((await readWindowRecord(fx.stateDir)).state, "none");
  });
}

test("browser renderer, AGENT_HUB_NATIVE=0 and a missing override skip the native window", async (t) => {
  for (const [label, renderer, extraEnv] of [
    ["renderer browser", "browser", () => ({})],
    ["AGENT_HUB_NATIVE=0", "auto", () => ({ AGENT_HUB_NATIVE: "0" })],
    ["missing native override", "auto", (fx) => ({ AGENT_HUB_NATIVE_UI: join(fx.root, "missing-native") })],
  ]) {
    const fx = setup(t, { renderer, native: label !== "renderer browser" });
    const id = randomUUID();
    const bin = fx.spawnBin(id, extraEnv(fx));
    await waitFor(() => existsSync(fx.argsFile) && existsSync(fx.browserPidFile), 10000, `${label} browser`);
    assert.equal(fx.readLog(), undefined, `${label} never starts native`);
    await waitFor(async () => (await readWindowRecord(fx.stateDir))?.id === id, 10000, `${label} ready`);
    process.kill(Number(readFileSync(fx.browserPidFile, "utf8")), "SIGKILL");
    await waitFor(() => bin.exit !== null, 10000, `${label} exit`);
  }
});

test("a restart hands the window to a new native process and keeps a ready record", async (t) => {
  const fx = setup(t, { renderer: "auto", browser: false, mode: "restart" });
  const id = randomUUID();
  const bin = fx.spawnBin(id);
  const first = await fx.waitForLog((value) => value.lines?.includes("synced"), "first native window");
  const firstRecord = await waitFor(async () => {
    const value = await readWindowRecord(fx.stateDir);
    return value?.state === "ready" && value.id === id ? value : undefined;
  }, 10000, "the first ready record");
  // The fake native client requests a restart when focused, keeping its view cookie in memory.
  const response = await fetch(`http://127.0.0.1:${firstRecord.port}/show`, {
    method: "POST", headers: { Authorization: `Bearer ${firstRecord.token}` },
  });
  assert.equal(response.status, 200);
  await waitFor(() => bin.exit !== null, 10000, "the old window process to exit");
  const second = await waitFor(async () => {
    const log = fx.readLog();
    return log?.pid && log.pid !== first.pid && log.lines?.includes("synced") ? log : undefined;
  }, 10000, "the replacement native window");
  const secondRecord = await waitFor(async () => {
    const value = await readWindowRecord(fx.stateDir);
    return value?.state === "ready" && value.id !== id ? value : undefined;
  }, 10000, "the replacement ready record");
  assert.equal(secondRecord.v, 2);
  assert.equal(second.startup.port, secondRecord.port);
  assert.notEqual(secondRecord.id, id);
  await waitFor(() => !alive(first.pid), 5000, "the old native process to exit");
  assert.equal(alive(second.pid), true, "the replacement native process is running");
  assert.equal(existsSync(windowPaths(fx.stateDir).record), true);
});
