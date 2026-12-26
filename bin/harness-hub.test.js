import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WINDOW_VERSION, readWindowRecord, windowPaths, writeWindowRecord } from "../src/harness-hub/protocol.js";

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
    "AGENT_HUB_STATE_DIR", "AGENT_HUB_WINDOW_NEW_LOOK", "NoDefaultCurrentDirectoryInExePath",
  ]) delete env[key];
  return { ...env, NODE_TEST_CONTEXT: "child-v8", ...extra };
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

function makePage(root) {
  const pageDir = join(root, "page");
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "index.html"), INDEX);
  writeFileSync(join(pageDir, "app.js"), APP_JS);
  writeFileSync(join(pageDir, "app.test.js"), "throw new Error('test file');\n");
  return pageDir;
}

function setup(t, { browser = true, bounds, prewrite } = {}) {
  const root = mkdtempSync(join(tmpdir(), "harness-hub-bin-"));
  const stateDir = join(root, "state");
  const runDir = join(stateDir, "run", "harness-hub");
  mkdirSync(runDir, { recursive: true });
  const pageDir = makePage(root);
  const argsFile = join(root, "browser-args.json");
  const pidFile = join(root, "browser-pid.txt");
  const fakeBrowser = browser ? makeFakeBrowser(root, argsFile, pidFile) : undefined;
  if (bounds !== undefined) writeFileSync(join(runDir, "bounds.json"), JSON.stringify(bounds));
  if (prewrite) writeWindowRecord(stateDir, prewrite);
  const children = [];
  t.after(async () => {
    for (const child of children) {
      try { child.kill(); } catch { /* already exited */ }
    }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* handle closing */ }
  });
  return {
    root, stateDir, runDir, pageDir, argsFile, pidFile, fakeBrowser, children,
    spawnBin(id, { args = [], env = {}, report } = {}) {
      let stdinFd;
      if (report !== undefined) {
        const reportFile = join(root, `report-${randomUUID()}.json`);
        writeFileSync(reportFile, JSON.stringify(report));
        stdinFd = openSync(reportFile, "r");
      }
      let child;
      try {
        child = spawn(process.execPath, [
          WINDOW_BIN, "--state", stateDir, "--id", id, "--page", pageDir, ...args,
        ], {
          env: cleanEnv({
            ...(fakeBrowser ? { AGENT_HUB_WINDOW_BROWSER: fakeBrowser } : {}),
            DISPLAY: process.env.DISPLAY || ":99",
            ...env,
          }),
          stdio: [stdinFd ?? "ignore", "ignore", "ignore"],
          windowsHide: true,
        });
      } finally {
        if (stdinFd !== undefined) {
          try { closeSync(stdinFd); } catch { /* child has its own handle */ }
        }
      }
      children.push(child);
      let exit = null;
      child.on("exit", (code, signal) => { exit = { code, signal }; });
      return { child, get exit() { return exit; } };
    },
    async readRecord() {
      return readWindowRecord(stateDir);
    },
    async killBrowser() {
      await waitFor(() => existsSync(pidFile), 5000, "the fake browser pid");
      const pid = Number(readFileSync(pidFile, "utf8"));
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    },
  };
}

function openStream(t, port, cookie) {
  const lines = [];
  const req = http.request({
    host: "127.0.0.1", port, method: "GET", path: "/stream",
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookie },
  }, (res) => {
    res.setEncoding("utf8");
    let buffer = "";
    res.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        try { lines.push(JSON.parse(line)); } catch { /* not our line */ }
      }
    });
    res.on("error", () => {});
  });
  req.on("error", () => {});
  req.end();
  const close = () => { try { req.destroy(); } catch { /* gone */ } };
  t.after(close);
  return {
    lines,
    close,
    async waitFor(predicate, timeout = 5000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const found = lines.find(predicate);
        if (found !== undefined) return found;
        await delay(10);
      }
      throw new Error("timed out waiting for a stream line; got " + JSON.stringify(lines));
    },
  };
}

async function openCookie(base, startPagePath) {
  const openHtml = readFileSync(startPagePath, "utf8");
  const code = openHtml.match(/name="code" value="([0-9a-f]+)"/)[1];
  const response = await fetch(`${base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: `code=${code}`,
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";")[0];
}

test("the window process writes ready, opens the browser at once, serves the page, and closes with a closed record", async (t) => {
  const env = setup(t);
  const runDir = env.runDir;
  mkdirSync(join(runDir, "profile-old"));
  writeFileSync(join(runDir, "open-old.html"), "old");
  const id = randomUUID();
  const bin = env.spawnBin(id);

  const record = await waitFor(async () => {
    const value = await env.readRecord();
    return value?.state === "ready" && value.id === id ? value : undefined;
  }, 10000, "the ready window record");
  assert.equal(record.v, WINDOW_VERSION);
  assert.equal(record.id, id);
  assert.equal(record.state, "ready");
  assert.equal(record.pid, bin.child.pid);
  assert.ok(Number.isInteger(record.port) && record.port > 0);
  assert.match(record.token, /^[0-9a-f]{64}$/);
  assert.equal(typeof record.at, "number");

  assert.equal(existsSync(join(runDir, "open-old.html")), false, "old open page removed");
  assert.equal(existsSync(join(runDir, "profile-old")), false, "old profile removed");
  const openPagePath = join(runDir, `open-${id}.html`);
  const profileDir = join(runDir, `profile-${id}`);
  await waitFor(() => existsSync(openPagePath) && existsSync(env.argsFile), 10000, "the browser to start at once");
  const browserArgs = JSON.parse(readFileSync(env.argsFile, "utf8"));
  assert.equal(browserArgs[0], `--app=${pathToFileURL(openPagePath).href}`);
  assert.equal(browserArgs[1], `--user-data-dir=${profileDir}`);
  for (const flag of [
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions",
    "--disable-background-networking", "--disable-background-mode", "--disable-crash-reporter",
  ]) {
    assert.ok(browserArgs.includes(flag), flag);
  }
  assert.deepEqual(browserArgs.filter((arg) => arg.startsWith("--window-")), ["--window-size=1180,760"],
    "default size, no position so the browser centres it");
  await waitFor(() => existsSync(profileDir), 5000, "the browser profile folder");

  const base = `http://127.0.0.1:${record.port}`;
  const cookie = await openCookie(base, openPagePath);
  assert.equal(existsSync(openPagePath), false, "the start page is deleted once used");
  const reload = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  assert.equal(reload.status, 200);
  assert.equal(await reload.text(), INDEX);
  const js = await fetch(`${base}/page/app.js`, { headers: { Cookie: cookie } });
  assert.equal(js.status, 200);
  assert.equal(await js.text(), APP_JS);
  assert.equal((await fetch(`${base}/page/app.test.js`, { headers: { Cookie: cookie } })).status, 404);

  const stream = openStream(t, record.port, cookie);
  await stream.waitFor((line) => line.type === "hello" && line.v === 2);
  const reportResponse = await fetch(`${base}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${record.token}` },
    body: JSON.stringify({
      v: 2,
      session: {
        harness: "claude", id: "s1", event: "prompt", pid: process.pid,
        folder: "C:\\work\\alpha", prompt: "hello", at: 1,
      },
    }),
  });
  assert.equal(reportResponse.status, 200);
  await stream.waitFor((line) => line.type === "session" && line.session.key === "claude:s1");
  const feedResponse = await fetch(`${base}/feed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${record.token}` },
    body: JSON.stringify({
      v: 2, hub: "hub-A", pid: process.pid,
      calls: [{
        id: "call-1", reset: true,
        info: {
          caller: "claude", agent: "codex", title: "Codex", folder: "work/alpha",
          origin: { harness: "claude", id: "s1", pid: process.pid },
          started: 2,
        },
      }],
    }),
  });
  assert.equal(feedResponse.status, 200);
  await stream.waitFor((line) => line.type === "change" && line.change.id === "call-1" && line.change.info.session === "claude:s1");

  stream.close();
  await waitFor(() => bin.exit !== null, 10000, "the window process to exit after the stream closed");
  assert.equal(bin.exit.code, 0);
  const closed = await env.readRecord();
  assert.equal(closed.v, WINDOW_VERSION);
  assert.equal(closed.state, "closed");
  assert.equal(closed.id, id);
  assert.equal(typeof closed.at, "number");
  assert.ok(closed.sessions.some((session) => session.harness === "claude" && session.id === "s1" && session.pid === process.pid));
  assert.ok(closed.hubs.includes("hub-A"));
  await waitFor(() => !existsSync(profileDir), 5000, "the profile folder to be removed");
  const browserPid = Number(readFileSync(env.pidFile, "utf8"));
  await waitFor(() => !alive(browserPid), 5000, "the fake browser process to be killed");
});

test("saved bounds are passed to the browser and insane ones are ignored", async (t) => {
  const sane = setup(t, { bounds: { x: 10, y: 20, w: 900, h: 600 } });
  const first = sane.spawnBin(randomUUID());
  await waitFor(async () => (await sane.readRecord())?.state === "ready", 10000, "first ready");
  await waitFor(() => existsSync(sane.argsFile) && existsSync(sane.pidFile), 10000, "first browser");
  const firstArgs = JSON.parse(readFileSync(sane.argsFile, "utf8"));
  assert.ok(firstArgs.includes("--window-size=900,600"));
  assert.ok(firstArgs.includes("--window-position=10,20"));
  await sane.killBrowser();
  await waitFor(() => first.exit !== null, 10000, "first window to record none and exit");
  assert.equal((await sane.readRecord()).state, "none");

  const insane = setup(t, { bounds: { x: 999999, y: -999999, w: 1, h: 2 } });
  const second = insane.spawnBin(randomUUID());
  await waitFor(async () => (await insane.readRecord())?.state === "ready", 10000, "second ready");
  await waitFor(() => existsSync(insane.argsFile) && existsSync(insane.pidFile), 10000, "second browser");
  const secondArgs = JSON.parse(readFileSync(insane.argsFile, "utf8"));
  assert.deepEqual(secondArgs.filter((arg) => arg.startsWith("--window-")), ["--window-size=1180,760"]);
  await insane.killBrowser();
  await waitFor(() => second.exit !== null, 10000, "second window to exit");
});

test("a browser that stops before loading the page writes none and leaves no page or profile", async (t) => {
  const windows = process.platform === "win32";
  const env = setup(t, { browser: false });
  const broken = join(env.root, windows ? "broken.cmd" : "broken");
  writeFileSync(broken, windows ? "@exit /b 3\r\n" : "#!/bin/sh\nexit 3\n");
  chmodSync(broken, 0o755);
  const id = randomUUID();
  const bin = env.spawnBin(id, { env: { AGENT_HUB_WINDOW_BROWSER: broken } });
  await waitFor(() => bin.exit !== null, 10000, "the window process to exit while nothing loaded");
  assert.equal(bin.exit.code, 0);
  const record = await env.readRecord();
  assert.equal(record.v, WINDOW_VERSION);
  assert.equal(record.state, "none");
  assert.equal(record.id, id);
  assert.equal(typeof record.at, "number");
  assert.deepEqual(readdirSync(env.runDir), ["window.json"], "no page or profile left");
});

test("without a browser the entry point records none and exits at once", async (t) => {
  const env = setup(t, { browser: false });
  const id = randomUUID();
  const bin = env.spawnBin(id);
  await waitFor(() => bin.exit !== null, 10000, "the process to exit");
  assert.equal(bin.exit.code, 0);
  const record = await env.readRecord();
  assert.equal(record.v, WINDOW_VERSION);
  assert.equal(record.state, "none");
  assert.equal(record.id, id);
  assert.equal(typeof record.at, "number");
});

test("a report is handed to a live ready window, which then exits without opening a second browser", async (t) => {
  const env = setup(t);
  const firstId = randomUUID();
  const first = env.spawnBin(firstId);
  const record = await waitFor(async () => {
    const value = await env.readRecord();
    return value?.state === "ready" && value.id === firstId ? value : undefined;
  }, 10000, "the first ready record");
  const openPagePath = join(env.runDir, `open-${firstId}.html`);
  await waitFor(() => existsSync(openPagePath), 5000, "the start page");
  const base = `http://127.0.0.1:${record.port}`;
  const cookie = await openCookie(base, openPagePath);
  const stream = openStream(t, record.port, cookie);
  await stream.waitFor((line) => line.type === "hello");

  const secondId = randomUUID();
  const second = env.spawnBin(secondId, {
    args: ["--report"],
    report: { harness: "codex", id: "reported", event: "prompt", pid: process.pid, prompt: "from a hook", at: 1 },
  });
  await waitFor(() => second.exit !== null, 10000, "the reporting process to exit");
  assert.equal(second.exit.code, 0);
  const reported = await stream.waitFor((line) => line.type === "session" && line.session.key === "codex:reported");
  assert.equal(reported.session.prompt, "from a hook");
  assert.equal((await env.readRecord()).id, firstId, "the first window is still the owner");
  assert.equal(existsSync(join(env.runDir, `open-${secondId}.html`)), false);
  assert.equal(existsSync(join(env.runDir, `profile-${secondId}`)), false);

  stream.close();
  await waitFor(() => first.exit !== null, 10000, "the first window to close");
  assert.equal(first.exit.code, 0);
});

test("a ready record whose pid lives but does not answer is claimed; a fresh none record blocks", async (t) => {
  const env = setup(t);
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const deadPort = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const oldId = randomUUID();
  writeWindowRecord(env.stateDir, {
    v: WINDOW_VERSION, id: oldId, state: "ready", pid: process.pid, port: deadPort, token: "token", at: Date.now(),
  });
  const newId = randomUUID();
  const bin = env.spawnBin(newId);
  const claimed = await waitFor(async () => {
    const value = await env.readRecord();
    return value?.state === "ready" && value.id === newId ? value : undefined;
  }, 10000, "the stale ready record to be claimed");
  assert.equal(claimed.id, newId);
  await env.killBrowser();
  await waitFor(() => bin.exit !== null, 10000, "the window to exit");

  const blocked = setup(t, {
    prewrite: { v: WINDOW_VERSION, id: randomUUID(), state: "none", at: Date.now() },
  });
  const blockedId = randomUUID();
  const blockedBin = blocked.spawnBin(blockedId);
  await waitFor(() => blockedBin.exit !== null, 10000, "the blocked process to exit");
  assert.equal(blockedBin.exit.code, 0);
  assert.equal((await blocked.readRecord()).state, "none");
  assert.equal(existsSync(blocked.argsFile), false, "no browser is started");
});

test("a claim with this process id is ours; a stale starting record is dead; another starting is waited for", async (t) => {
  const own = setup(t, {
    prewrite: { v: WINDOW_VERSION, id: "placeholder", state: "starting", pid: process.pid, at: Date.now() - 25000 },
  });
  const ownId = randomUUID();
  writeWindowRecord(own.stateDir, {
    v: WINDOW_VERSION, id: ownId, state: "starting", pid: process.pid, at: Date.now(),
  });
  const ownBin = own.spawnBin(ownId);
  await waitFor(async () => {
    const value = await own.readRecord();
    return value?.state === "ready" && value.id === ownId ? value : undefined;
  }, 10000, "our own starting claim to be used");
  await own.killBrowser();
  await waitFor(() => ownBin.exit !== null, 10000, "own window to exit");

  const stale = setup(t, {
    prewrite: { v: WINDOW_VERSION, id: randomUUID(), state: "starting", pid: process.pid, at: Date.now() - 25000 },
  });
  const staleId = randomUUID();
  const staleBin = stale.spawnBin(staleId);
  await waitFor(async () => {
    const value = await stale.readRecord();
    return value?.state === "ready" && value.id === staleId ? value : undefined;
  }, 10000, "the stale starting record to be replaced");
  await stale.killBrowser();
  await waitFor(() => staleBin.exit !== null, 10000, "stale window to exit");

  const waiting = setup(t, {
    prewrite: { v: WINDOW_VERSION, id: randomUUID(), state: "starting", pid: process.pid, at: Date.now() },
  });
  const waitId = randomUUID();
  const waiter = waiting.spawnBin(waitId);
  await delay(250);
  assert.notEqual((await waiting.readRecord()).id, waitId, "it waits for the other starter");
  assert.equal(waiter.exit, null);
  writeWindowRecord(waiting.stateDir, {
    v: WINDOW_VERSION, id: waitId, state: "starting", pid: waiter.child.pid, at: Date.now(),
  });
  await waitFor(async () => {
    const value = await waiting.readRecord();
    return value?.state === "ready" && value.id === waitId ? value : undefined;
  }, 10000, "the waiting process to use its own claim");
  await waiting.killBrowser();
  await waitFor(() => waiter.exit !== null, 10000, "waiting window to exit");
});

test("a closed record blocks its chats unless forced or configured to reopen on a prompt", async (t) => {
  const closedRecord = (id) => ({
    v: WINDOW_VERSION,
    id,
    state: "closed",
    at: Date.now(),
    sessions: [{ harness: "claude", id: "s1", pid: 123 }],
    hubs: ["hub-1"],
  });
  const env = setup(t, { prewrite: closedRecord(randomUUID()) });
  const report = { harness: "claude", id: "s1", event: "prompt", pid: 123, prompt: "hi", at: 1 };
  const blocked = env.spawnBin(randomUUID(), { args: ["--report"], report });
  await waitFor(() => blocked.exit !== null, 10000, "the closed-chat process to exit");
  assert.equal(blocked.exit.code, 0);
  assert.equal((await env.readRecord()).state, "closed", "the closed record stays");
  const lost = env.spawnBin(randomUUID(), { args: ["--report"], report: null });
  await waitFor(() => lost.exit !== null, 10000, "the process whose report got lost");
  assert.equal((await env.readRecord()).state, "closed", "a lost report does not open it either");
  assert.equal(existsSync(env.argsFile), false, "no browser was opened");

  const forcedId = randomUUID();
  const forced = env.spawnBin(forcedId, { args: ["--force", "--report"], report });
  await waitFor(async () => {
    const value = await env.readRecord();
    return value?.state === "ready" && value.id === forcedId ? value : undefined;
  }, 10000, "the forced window to open");
  await env.killBrowser();
  await waitFor(() => forced.exit !== null, 10000, "forced window to exit");

  const reopen = setup(t, { prewrite: closedRecord(randomUUID()) });
  mkdirSync(join(reopen.stateDir, "local"), { recursive: true });
  writeFileSync(join(reopen.stateDir, "local", "harness-hub.json"), JSON.stringify({ reopen: "prompt" }));
  const reopenId = randomUUID();
  const reopened = reopen.spawnBin(reopenId, { args: ["--report"], report });
  await waitFor(async () => {
    const value = await reopen.readRecord();
    return value?.state === "ready" && value.id === reopenId ? value : undefined;
  }, 10000, "the reopened window");
  await reopen.killBrowser();
  await waitFor(() => reopened.exit !== null, 10000, "reopened window to exit");
});
test("a slow but living window is asked again instead of being replaced", async (t) => {
  const fx = setup(t);
  let asked = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    asked += 1;
    if (asked === 1) return; // a busy computer: the first request gets no answer in time
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise((resolvePromise) => { server.listen(0, "127.0.0.1", resolvePromise); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const other = randomUUID();
  writeWindowRecord(fx.stateDir, {
    v: WINDOW_VERSION, id: other, state: "ready", pid: process.pid,
    port: server.address().port, token: "slow", at: Date.now(),
  });
  const run = fx.spawnBin(randomUUID(), { args: ["--report"], report: { harness: "claude", id: "s", event: "prompt" } });
  await waitFor(() => run.exit, 10000, "the second process");
  assert.equal(asked, 2);
  assert.equal((await fx.readRecord()).id, other);
  assert.equal(existsSync(fx.argsFile), false, "no second browser");
});

test("a window that another one replaced ends by itself and leaves the record alone", async (t) => {
  const fx = setup(t);
  const run = fx.spawnBin(randomUUID());
  await waitFor(async () => (await fx.readRecord())?.state === "ready", 10000, "the first window");
  const other = { v: WINDOW_VERSION, id: randomUUID(), state: "ready", pid: process.pid, port: 1, token: "x", at: Date.now() };
  writeWindowRecord(fx.stateDir, other);
  await waitFor(() => run.exit, 10000, "the replaced window");
  assert.deepEqual(await fx.readRecord(), other);
});

test("a window gives way to one of a later version and does not open next to it", async (t) => {
  const fx = setup(t);
  const file = windowPaths(fx.stateDir).record;
  const later = { v: WINDOW_VERSION + 1, id: randomUUID(), state: "ready", pid: process.pid, at: Date.now() };
  const run = fx.spawnBin(randomUUID());
  await waitFor(async () => (await fx.readRecord())?.state === "ready", 10000, "the first window");
  writeWindowRecord(fx.stateDir, later);
  await waitFor(() => run.exit, 10000, "the older window");
  rmSync(fx.argsFile, { force: true });
  const next = fx.spawnBin(randomUUID(), { args: ["--force"] });
  await waitFor(() => next.exit, 10000, "the second older window");
  assert.equal(existsSync(fx.argsFile), false, "no browser was opened");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), later);
});

test("without arguments the command shows the running window and says so", async (t) => {
  const fx = setup(t);
  const shown = [];
  const server = http.createServer((req, res) => {
    shown.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise((resolvePromise) => { server.listen(0, "127.0.0.1", resolvePromise); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const runCommand = (...args) => new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [WINDOW_BIN, ...args], {
      env: cleanEnv({ AGENT_HUB_STATE_DIR: fx.stateDir }), stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("close", (code) => resolvePromise({ code, out: out.trim() }));
  });
  writeWindowRecord(fx.stateDir, {
    v: WINDOW_VERSION, id: randomUUID(), state: "ready", pid: process.pid,
    port: server.address().port, token: "show", at: Date.now(),
  });
  assert.deepEqual(await runCommand(), { code: 0, out: "Harness Hub is open." });
  assert.deepEqual(shown, ["/show"]);
  assert.deepEqual(await runCommand("--new-look"),
    { code: 1, out: "Harness Hub is already open. Close it first, then run this again." });
  assert.deepEqual(shown, ["/show"], "today's window is not brought to the front as if it were the new one");
  rmSync(windowPaths(fx.stateDir).record);
  assert.deepEqual(await runCommand(), { code: 1, out: "Could not open the Harness Hub window." }, "tests never start a real window");
});

test("the new look is served in the browser only when it was asked for", async (t) => {
  const pageOf = async (env) => {
    const fx = setup(t);
    mkdirSync(join(fx.pageDir, "new-look"));
    writeFileSync(join(fx.pageDir, "new-look", "index.html"), INDEX.replace("tiny page", "new page"));
    const id = randomUUID();
    fx.spawnBin(id, { env });
    const record = await waitFor(async () => {
      const found = await fx.readRecord();
      return found?.state === "ready" && found;
    }, 10000, "the window");
    const base = `http://127.0.0.1:${record.port}`;
    const cookie = await openCookie(base, join(fx.runDir, `open-${id}.html`));
    const page = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();
    await fx.killBrowser();
    return page;
  };
  assert.match(await pageOf({ AGENT_HUB_WINDOW_NEW_LOOK: "1" }), /new page/);
  assert.match(await pageOf({}), /tiny page/);
});
