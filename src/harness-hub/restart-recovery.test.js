// Integration coverage for the window process: a replacement window reads the snapshot, and a
// clean manual close removes it so old chats are not resurrected on the next open.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { snapshotPath } from "./snapshot.js";

const WINDOW_BIN = fileURLToPath(new URL("../../bin/harness-hub.js", import.meta.url));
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
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [
    "AGENT_HUB_DEPTH", "AGENT_HUB_PARENT_CALL", "AGENT_HUB_WINDOW", "AGENT_HUB_READ_ONLY",
    "AGENT_HUB_STATE_DIR", "NoDefaultCurrentDirectoryInExePath",
  ]) delete env[key];
  return { ...env, NODE_TEST_CONTEXT: "child-v8", ...extra };
}

function makeFakeBrowser(root) {
  const script = join(root, "fake-browser.cjs");
  writeFileSync(script, [
    'const { mkdirSync } = require("node:fs");',
    "const argv = process.argv.slice(2);",
    'const profile = argv.find((arg) => arg.startsWith("--user-data-dir="));',
    "if (profile) { try { mkdirSync(profile.slice(\"--user-data-dir=\".length), { recursive: true }); } catch {} }",
    "setInterval(() => {}, 1000);",
  ].join("\n"));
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

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "harness-restart-bin-"));
  const stateDir = join(root, "state");
  const runDir = join(stateDir, "run", "harness-hub");
  mkdirSync(runDir, { recursive: true });
  const pageDir = join(root, "page");
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "index.html"), INDEX);
  writeFileSync(join(pageDir, "app.js"), APP_JS);
  const fakeBrowser = makeFakeBrowser(root);
  const children = [];
  const extraPids = [];
  t.after(async () => {
    for (const pid of extraPids) { try { process.kill(pid); } catch { /* gone */ } }
    for (const child of children) { try { child.kill(); } catch { /* exited */ } }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); } catch { /* handle closing */ }
  });
  return {
    root, stateDir, runDir, pageDir, extraPids,
    spawnBin(id, { args = [] } = {}) {
      const child = spawn(process.execPath, [
        WINDOW_BIN, "--state", stateDir, "--id", id, "--page", pageDir, ...args,
      ], {
        env: cleanEnv({
          AGENT_HUB_WINDOW_BROWSER: fakeBrowser,
          DISPLAY: process.env.DISPLAY || ":99",
        }),
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      });
      children.push(child);
      let exit = null;
      child.on("exit", (code, signal) => { exit = { code, signal }; });
      return { child, get exit() { return exit; } };
    },
    async readRecord() {
      try { return JSON.parse(readFileSync(join(runDir, "window.json"), "utf8")); } catch { return undefined; }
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
  // The page exists for a moment before its text is written.
  const code = await waitFor(() => /name="code" value="([0-9a-f]+)"/.exec(readFileSync(startPagePath, "utf8"))?.[1], 5000, "the start page code");
  const response = await fetch(`${base}/open`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null" },
    body: `code=${code}`,
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";")[0];
}

async function connect(t, env, id) {
  const record = await waitFor(async () => {
    const value = await env.readRecord();
    return value?.state === "ready" && value.id === id ? value : undefined;
  }, 15000, "the ready window record");
  const openPage = join(env.runDir, `open-${id}.html`);
  await waitFor(() => existsSync(openPage), 15000, "the start page");
  const base = `http://127.0.0.1:${record.port}`;
  const cookie = await openCookie(base, openPage);
  const stream = openStream(t, record.port, cookie);
  await stream.waitFor((line) => line.type === "synced", 10000);
  return { record, base, cookie, stream };
}

async function sendReport(base, token, session) {
  const response = await fetch(`${base}/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ v: 2, session }),
  });
  assert.equal(response.status, 200);
}

test("a clean manual close removes the snapshot and the next window does not resurrect old sessions", async (t) => {
  const env = setup(t);
  const firstId = randomUUID();
  const first = env.spawnBin(firstId);
  const { record, base, stream } = await connect(t, env, firstId);
  await sendReport(base, record.token, {
    harness: "claude", id: "s1", event: "prompt", pid: process.pid, prompt: "SECRET PROMPT", at: Date.now(),
  });
  const file = snapshotPath(env.stateDir);
  await waitFor(() => existsSync(file), 10000, "the debounced snapshot");
  const saved = readFileSync(file, "utf8");
  assert.equal(saved.includes("claude:s1"), true);
  assert.equal(saved.includes("SECRET"), false);

  stream.close();
  await waitFor(() => first.exit !== null, 15000, "the manually closed window to exit");
  assert.equal(first.exit.code, 0);
  assert.equal(existsSync(file), false, "a clean manual close clears the snapshot");
  assert.equal((await env.readRecord()).state, "closed");

  const secondId = randomUUID();
  const second = env.spawnBin(secondId, { args: ["--force"] });
  const reopened = await connect(t, env, secondId);
  assert.equal(reopened.stream.lines.some((line) => line.type === "session" && line.session.key === "claude:s1"), false,
    "the manually closed chat is not restored");
  assert.equal(reopened.stream.lines.some((line) => line.type === "processes"), true);
  reopened.stream.close();
  await waitFor(() => second.exit !== null, 15000, "the reopened window to exit");
});

test("the replacement window spawned by /restart reads the flushed snapshot", async (t) => {
  const env = setup(t);
  const firstId = randomUUID();
  const first = env.spawnBin(firstId);
  const { record, base, cookie, stream } = await connect(t, env, firstId);
  await sendReport(base, record.token, {
    harness: "claude", id: "s1", event: "prompt", pid: process.pid, prompt: "SECRET PROMPT", at: Date.now(),
  });
  const response = await fetch(`${base}/restart`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: base },
    body: "{}",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, restarting: true });
  await waitFor(() => first.exit !== null, 15000, "the old window to exit");
  stream.close();

  const next = await waitFor(async () => {
    const value = await env.readRecord();
    return value?.state === "ready" && value.id !== firstId ? value : undefined;
  }, 20000, "the replacement window record");
  env.extraPids.push(next.pid);
  const openPage = join(env.runDir, `open-${next.id}.html`);
  await waitFor(() => existsSync(openPage), 15000, "the replacement start page");
  const nextBase = `http://127.0.0.1:${next.port}`;
  const nextCookie = await openCookie(nextBase, openPage);
  const nextStream = openStream(t, next.port, nextCookie);
  await nextStream.waitFor((line) => line.type === "synced", 10000);
  const restored = nextStream.lines.find((line) => line.type === "session" && line.session.key === "claude:s1");
  assert.ok(restored, "the replacement window restores the session from the snapshot");
  assert.equal(restored.session.prompt, null);
  assert.equal(JSON.stringify(nextStream.lines).includes("SECRET"), false);
  nextStream.close();
  await waitFor(() => !alive(next.pid), 15000, "the replacement window to exit cleanly");
});
