import test from "node:test";
import assert from "node:assert/strict";
import { Script } from "node:vm";
import fs from "node:fs";
import os from "node:os";
import { EventEmitter } from "node:events";
import { join, resolve, win32 } from "node:path";
import { launch } from "./gui.js";
import { manage } from "./manager.js";
import { nativeSearchFilename, nativeUiFilename } from "../native-files.js";
import { readRuntimeMode, writeRuntimeMode } from "../runtime-mode.js";

function tempDir(t, prefix = "hub-gui-runtime-") {
  const dir = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function client(origin, authorization) {
  return (body) =>
    fetch(origin + "/run", {
      method: "POST",
      headers: { "content-type": "application/json", origin, authorization },
      body: JSON.stringify(body),
    });
}

test("manager HTML exposes the runtime variant and terminal controls with a valid CSP script", async (t) => {
  const home = tempDir(t, "hub-gui-html-home-");
  const appRoot = tempDir(t, "hub-gui-html-root-");
  fs.writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  const { url, server } = await launch(false, async () => [], false, {
    home,
    env: {},
    root: appRoot,
    commandExists: () => false,
  });
  t.after(() => server.close());
  const origin = new URL(url).origin;
  const page = await (await fetch(origin)).text();
  new Script(page.match(/<script>([\s\S]+)<\/script>/)[1]);
  for (const id of [
    "runtime-section",
    "runtime-heading",
    "runtime-auto",
    "runtime-js",
    "runtime-rust",
    "runtime-current",
    "runtime-effective",
    "runtime-unavailable",
    "runtime-restart",
    "runtime-save",
    "terminal-section",
    "terminal-heading",
    "terminal-dir",
    "terminal-open",
    "terminal-note",
  ]) {
    assert.ok(page.includes(`id="${id}"`), `missing #${id}`);
  }
  const text = page.replace(/\s+/g, " ");
  assert.match(text, /Runtime variant/);
  assert.match(text, /Auto/);
  assert.match(text, /JavaScript \(browser window, JavaScript search\)/);
  assert.match(text, /Rust \(native window, native search\)/);
  assert.match(text, /Restart open agent apps and the Harness Hub window/);
  assert.match(text, /Open terminal/);
  assert.match(text, /terminal folder/i);
  assert.match(page, /name="runtime-mode"/);
  assert.match(page, /role="status" aria-live="polite"/);
});

test("GUI /run authenticates variant and terminal actions, persists the variant and rejects invalid input", async (t) => {
  const home = tempDir(t, "hub-gui-run-home-");
  const appRoot = tempDir(t, "hub-gui-run-root-");
  const projects = tempDir(t, "hub-gui-run-projects-");
  const file = join(projects, "not-a-folder.txt");
  fs.writeFileSync(file, "x");
  fs.writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  const stateBase = tempDir(t, "hub-gui-run-state-");
  const calls = [];
  const spawnCalls = [];
  let gate = null;
  const run = async (payload) => {
    calls.push(payload);
    if (gate) await gate;
    return manage({
      ...payload,
      home,
      env: {},
      stateBase,
      root: appRoot,
      local: true,
      commandExists: () => false,
      platform: "win32",
      exists: () => true,
      spawnImpl: (command, args, options) => {
        spawnCalls.push({ command, args, options });
        const child = new EventEmitter();
        child.pid = 99;
        child.unref = () => {};
        queueMicrotask(() => child.emit("exit", 0));
        return child;
      },
    });
  };
  const { url, server } = await launch(false, run, false, {
    home,
    env: {},
    root: appRoot,
    stateBase,
    commandExists: () => false,
  });
  t.after(() => server.close());
  const { origin, hash } = new URL(url);
  const authorization = "Bearer " + hash.slice(1);
  const post = client(origin, authorization);

  const initial = await (await post({ action: "status" })).json();
  assert.equal(initial.runtimeMode.requested, "auto");
  assert.equal(initial.runtimeMode.window.effective, "browser");
  assert.equal(initial.runtimeMode.search.effective, "js");
  assert.equal(initial.runtimeMode.window.fallback, true);
  assert.equal(initial.runtimeMode.search.fallback, true);
  assert.equal(initial.runtimeMode.rust.window.available, false);
  assert.equal(initial.runtimeMode.rust.search.available, false);
  assert.equal(initial.runtimeMode.restartRequired, true);
  assert.equal(initial.runtimeMode.js.available, true);
  assert.equal(initial.runtimeMode.env.nativeDisabled, false);

  const unauthorized = await fetch(origin + "/run", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ action: "variant", setting: "js" }),
  });
  assert.equal(unauthorized.status, 403);
  assert.equal(calls.length, 0);

  const invalid = await post({ action: "variant", setting: "native" });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error, /Choose Auto, JavaScript or Rust/);
  const missing = await post({ action: "variant" });
  assert.equal(missing.status, 400);
  assert.equal(calls.length, 0);
  assert.equal(readRuntimeMode(stateBase), "auto");

  const saved = await post({ action: "variant", setting: "js" });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json())[0].mode, "js");
  assert.equal(readRuntimeMode(stateBase), "js");
  const afterJs = await (await post({ action: "status" })).json();
  assert.equal(afterJs.runtimeMode.requested, "js");
  assert.equal(afterJs.runtimeMode.window.effective, "browser");
  assert.equal(afterJs.runtimeMode.search.effective, "js");
  assert.equal(afterJs.runtimeMode.window.preferred, "browser");
  assert.equal(afterJs.runtimeMode.search.preferred, "js");

  const invalidTerminal = await post({ action: "terminal", projectsDir: join(projects, "missing") });
  assert.equal(invalidTerminal.status, 400);
  assert.equal((await invalidTerminal.json()).error, "Expected a projects folder.");
  const fileTerminal = await post({ action: "terminal", projectsDir: file });
  assert.equal(fileTerminal.status, 400);
  assert.equal(spawnCalls.length, 0);

  const opened = await post({
    action: "terminal",
    projectsDir: projects,
    command: "calc.exe",
    args: ["/c", "whoami"],
    shell: true,
  });
  assert.equal(opened.status, 200);
  const terminalEvents = await opened.json();
  assert.equal(terminalEvents[0].id, "terminal");
  assert.equal(terminalEvents[0].folder, resolve(projects));
  assert.match(terminalEvents[0].message, /Opened a terminal window in /);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, win32.join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  assert.match(spawnCalls[0].args.at(-1), /^\$ErrorActionPreference = .Stop.; Start-Process /);
  assert.equal(spawnCalls[0].options.cwd, resolve(projects));
  assert.equal(spawnCalls[0].options.shell, false);
  const terminalPayload = calls.find((call) => call.action === "terminal");
  assert.deepEqual(Object.keys(terminalPayload).sort(), ["action", "dryRun", "embeddings", "local", "projectsDir", "setting"]);
  assert.equal("command" in terminalPayload, false);
  assert.equal("args" in terminalPayload, false);
  assert.equal("shell" in terminalPayload, false);

  const atRoot = await post({ action: "terminal" });
  assert.equal(atRoot.status, 200);
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[1].options.cwd, resolve(appRoot));
});

test("status reports native availability, config fallback, saved rust and environment precedence", async (t) => {
  const home = tempDir(t, "hub-gui-status-home-");
  const appRoot = tempDir(t, "hub-gui-status-root-");
  const stateBase = tempDir(t, "hub-gui-status-state-");
  const version = "1.2.3";
  fs.writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "agent-hub", version }));
  fs.writeFileSync(
    join(appRoot, "agents.config.json"),
    JSON.stringify({ harnessHub: { enabled: true, renderer: "browser" } }),
  );
  const searchName = nativeSearchFilename(process.platform, process.arch);
  const uiName = nativeUiFilename(process.platform);
  const nativeDir = join(appRoot, "native", version);
  fs.mkdirSync(nativeDir, { recursive: true });
  let nativeFiles = false;
  if (searchName) {
    const addon = join(nativeDir, searchName);
    fs.writeFileSync(addon, "fake addon");
    const ui = join(nativeDir, uiName);
    fs.writeFileSync(ui, "fake window");
    if (process.platform !== "win32") fs.chmodSync(ui, 0o755);
    nativeFiles = true;
  }
  writeRuntimeMode(stateBase, "auto");
  const statusFor = async (env = {}) => {
    const { url, server } = await launch(false, async () => [], false, {
      home,
      env,
      root: appRoot,
      stateBase,
      commandExists: () => false,
    });
    try {
      const { origin, hash } = new URL(url);
      const response = await client(origin, "Bearer " + hash.slice(1))({ action: "status" });
      return await response.json();
    } finally {
      server.close();
    }
  };
  if (nativeFiles) {
    const configBrowser = await statusFor();
    assert.equal(configBrowser.runtimeMode.requested, "auto");
    assert.equal(configBrowser.runtimeMode.rust.window.available, true);
    assert.equal(configBrowser.runtimeMode.rust.search.available, true);
    assert.equal(configBrowser.runtimeMode.window.configRenderer, "browser");
    assert.equal(configBrowser.runtimeMode.window.preferred, "browser");
    assert.equal(configBrowser.runtimeMode.window.effective, "browser");
    assert.equal(configBrowser.runtimeMode.search.effective, "native");

    writeRuntimeMode(stateBase, "rust");
    const rust = await statusFor();
    assert.equal(rust.runtimeMode.requested, "rust");
    assert.equal(rust.runtimeMode.window.effective, "native");
    assert.equal(rust.runtimeMode.search.effective, "native");
    assert.equal(rust.runtimeMode.window.fallback, false);

    const forcedJs = await statusFor({ AGENT_HUB_NATIVE: "0" });
    assert.equal(forcedJs.runtimeMode.requested, "rust");
    assert.equal(forcedJs.runtimeMode.env.nativeDisabled, true);
    assert.equal(forcedJs.runtimeMode.window.effective, "browser");
    assert.equal(forcedJs.runtimeMode.search.effective, "js");
    assert.equal(forcedJs.runtimeMode.window.forcedByEnv, true);
    assert.equal(forcedJs.runtimeMode.search.forcedByEnv, true);
  } else {
    assert.equal(searchName, null);
  }
  fs.rmSync(join(appRoot, "native"), { recursive: true, force: true });
  writeRuntimeMode(stateBase, "rust");
  const missing = await statusFor();
  assert.equal(missing.runtimeMode.requested, "rust");
  assert.equal(missing.runtimeMode.rust.search.platformSupported, Boolean(searchName));
  assert.equal(missing.runtimeMode.window.effective, "browser");
  assert.equal(missing.runtimeMode.search.effective, "js");
  assert.equal(missing.runtimeMode.window.fallback, true);
  assert.equal(missing.runtimeMode.search.fallback, true);
});

test("GUI status shows progress with a percentage only for update", async (t) => {
  const home = tempDir(t, "hub-gui-progress-home-");
  const appRoot = tempDir(t, "hub-gui-progress-root-");
  fs.writeFileSync(join(appRoot, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  const cases = [
    {
      action: "update",
      stage: "Downloading Agent Hub 2.0.0…",
      percent: 40,
      expected: "Downloading Agent Hub 2.0.0… 40%",
    },
    { action: "install", stage: "Installing integrations", percent: 40, expected: "Installing integrations" },
    { action: "repair", stage: "Repairing integrations", percent: 40, expected: "Repairing integrations" },
  ];
  for (const { action, stage, percent, expected } of cases) {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const startedPromise = new Promise((resolve) => {
      started = resolve;
    });
    let runError;
    const { url, server } = await launch(false, async (options, onProgress) => {
      try {
        assert.equal(options.action, action);
        if (typeof onProgress !== "function") throw new Error("progress callback missing");
        onProgress({ stage, percent });
      } catch (error) {
        runError = error;
      }
      started();
      await gate;
      return [];
    }, false, { home, env: {}, root: appRoot, commandExists: () => false });
    try {
      const { origin, hash } = new URL(url);
      const post = client(origin, "Bearer " + hash.slice(1));
      const pending = post({ action });
      await startedPromise;
      assert.equal(runError, undefined, action);
      const status = await (await post({ action: "status" })).json();
      assert.equal(status.progress.step, expected, action);
      release();
      assert.equal((await pending).status, 200, action);
    } finally {
      release();
      server.close();
    }
  }
});
