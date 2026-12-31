import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import {
  chooseNativeUi, closeNativeUi, findNativeUi, launchNativeUi, nativeUiCandidates,
} from "./native-ui.js";
import { writeRuntimeMode } from "../runtime-mode.js";
import { windowPaths } from "./protocol.js";

test("native window lookup uses the packaged path or the explicit override", () => {
  assert.deepEqual(
    nativeUiCandidates({ platform: "win32", env: {}, hubRoot: "C:\\hub", version: "1.2.3" }),
    ["C:\\hub\\native\\1.2.3\\harness-hub-ui.exe"],
  );
  assert.deepEqual(
    nativeUiCandidates({ platform: "linux", env: {}, hubRoot: "/hub", version: "1.2.3" }),
    ["/hub/native/1.2.3/harness-hub-ui"],
  );
  assert.deepEqual(
    nativeUiCandidates({ platform: "darwin", env: {}, hubRoot: "/hub", version: "1.2.3" }),
    ["/hub/native/1.2.3/harness-hub-ui"],
  );
  assert.deepEqual(
    nativeUiCandidates({
      platform: "linux", env: { AGENT_HUB_NATIVE_UI: "/dev/fake-window" }, hubRoot: "/hub",
      version: "1.2.3",
    }),
    ["/dev/fake-window"],
  );
  assert.deepEqual(
    nativeUiCandidates({ platform: "freebsd", env: {}, hubRoot: "/hub", version: "1.2.3" }),
    [],
  );
  assert.deepEqual(
    nativeUiCandidates({ platform: "linux", env: {}, hubRoot: "/hub" }),
    [],
    "without a hub version there are no packaged candidates",
  );
  assert.deepEqual(
    nativeUiCandidates({ platform: "linux", env: {}, hubRoot: "/hub", version: "../bad" }),
    [],
  );
  const dir = fs.mkdtempSync(join(os.tmpdir(), "hub native ui version "));
  try {
    fs.writeFileSync(join(dir, "package.json"), '{"version":"2.0.0"}');
    assert.deepEqual(
      nativeUiCandidates({ platform: "linux", env: {}, hubRoot: dir }),
      [dir + "/native/2.0.0/harness-hub-ui"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }

  const candidates = nativeUiCandidates({ platform: "linux", env: {}, hubRoot: "/hub", version: "1.2.3" });
  assert.equal(
    findNativeUi({
      platform: "linux", env: {}, hubRoot: "/hub", version: "1.2.3",
      exists: (path) => path === candidates[0],
    }),
    candidates[0],
  );
  assert.equal(
    findNativeUi({ platform: "linux", env: {}, hubRoot: "/hub", version: "1.2.3", exists: () => false }),
    undefined,
  );
  assert.equal(
    findNativeUi({
      platform: "linux", env: { NODE_TEST_CONTEXT: "child-v8" }, hubRoot: "/hub", version: "1.2.3",
      exists: () => true,
    }),
    undefined,
    "tests do not pick up a packaged binary without an explicit override",
  );
  assert.equal(
    findNativeUi({
      platform: "linux", env: { AGENT_HUB_NATIVE: "0" }, hubRoot: "/hub", version: "1.2.3", exists: () => true,
    }),
    undefined,
  );
  assert.equal(
    findNativeUi({
      platform: "freebsd", env: { AGENT_HUB_NATIVE_UI: "/opt/window" }, hubRoot: "/hub", version: "1.2.3",
      exists: (path) => path === "/opt/window",
    }),
    "/opt/window",
    "an explicit override still works on an unsupported platform",
  );
});

test("a relative AGENT_HUB_NATIVE_UI path is resolved against the current folder", () => {
  const relative = join("some-folder", "window-program");
  const expected = resolve(relative);
  assert.deepEqual(
    nativeUiCandidates({ platform: process.platform, env: { AGENT_HUB_NATIVE_UI: relative }, hubRoot: "/hub", version: "1.2.3" }),
    [expected],
  );
  assert.equal(
    findNativeUi({
      platform: process.platform, env: { AGENT_HUB_NATIVE_UI: relative }, hubRoot: "/hub", version: "1.2.3",
      exists: (path) => path === expected,
    }),
    expected,
  );
});

test("renderer choice respects the setting, environment and test runner", () => {
  const options = {
    platform: "linux", hubRoot: "/hub", version: "1.2.3", env: {},
    exists: (path) => path === "/hub/native/1.2.3/harness-hub-ui",
  };
  assert.equal(chooseNativeUi(options), "/hub/native/1.2.3/harness-hub-ui");
  assert.equal(chooseNativeUi({ ...options, renderer: "auto" }), "/hub/native/1.2.3/harness-hub-ui");
  assert.equal(chooseNativeUi({ ...options, renderer: "native" }), "/hub/native/1.2.3/harness-hub-ui");
  assert.equal(chooseNativeUi({ ...options, renderer: "browser" }), undefined);
  assert.equal(chooseNativeUi({ ...options, exists: () => false }), undefined);
  assert.equal(
    chooseNativeUi({ ...options, env: { AGENT_HUB_NATIVE: "0" } }),
    undefined,
    "AGENT_HUB_NATIVE=0 disables the native window",
  );
  assert.equal(
    chooseNativeUi({ ...options, env: { NODE_TEST_CONTEXT: "child-v8" } }),
    undefined,
    "tests never pick up a packaged native window without an explicit override",
  );
  assert.equal(
    chooseNativeUi({
      ...options,
      env: { NODE_TEST_CONTEXT: "child-v8", AGENT_HUB_NATIVE_UI: "/dev/fake-window" },
      exists: (path) => path === "/dev/fake-window",
    }),
    "/dev/fake-window",
  );
  assert.equal(
    chooseNativeUi({ ...options, renderer: "another", exists: () => true, env: {} }),
    "/hub/native/1.2.3/harness-hub-ui",
    "an unknown renderer falls back to auto",
  );
});

test("saved runtime mode chooses browser or native window with explicit env overrides winning", (t) => {
  const state = fs.mkdtempSync(join(os.tmpdir(), "hub-native-ui-mode-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true, maxRetries: 5 }));
  const candidate = "/hub/native/1.2.3/harness-hub-ui";
  const options = {
    platform: "linux",
    hubRoot: "/hub",
    version: "1.2.3",
    env: {},
    stateDir: state,
    exists: (path) => path === candidate,
  };
  writeRuntimeMode(state, "auto");
  assert.equal(chooseNativeUi(options), candidate);
  assert.equal(chooseNativeUi({ ...options, env: { AGENT_HUB_NATIVE: "1" } }), candidate);
  assert.equal(chooseNativeUi({ ...options, renderer: "browser" }), undefined);
  assert.equal(
    chooseNativeUi({
      ...options,
      renderer: "browser",
      env: { AGENT_HUB_NATIVE_UI: "/dev/override" },
      exists: (path) => path === "/dev/override",
    }),
    "/dev/override",
    "a usable explicit window override wins over the browser renderer preference in auto mode",
  );

  writeRuntimeMode(state, "js");
  assert.equal(chooseNativeUi(options), undefined, "js forces the browser window");
  assert.equal(chooseNativeUi({ ...options, renderer: "native" }), undefined);
  assert.equal(findNativeUi({ ...options, mode: "js" }), undefined);
  assert.equal(
    chooseNativeUi({ ...options, env: { AGENT_HUB_STATE_DIR: state } }),
    undefined,
    "AGENT_HUB_STATE_DIR is consulted when no explicit mode or stateDir is given",
  );
  assert.equal(
    chooseNativeUi({
      ...options,
      env: { AGENT_HUB_NATIVE_UI: "/dev/override" },
      exists: (path) => path === "/dev/override",
    }),
    "/dev/override",
    "an explicit window override wins over saved js",
  );
  assert.equal(
    chooseNativeUi({
      ...options,
      env: { AGENT_HUB_NATIVE: "0", AGENT_HUB_NATIVE_UI: "/dev/override" },
      exists: (path) => path === "/dev/override",
    }),
    undefined,
    "AGENT_HUB_NATIVE=0 still forces the browser",
  );

  writeRuntimeMode(state, "rust");
  assert.equal(chooseNativeUi({ ...options, renderer: "browser" }), candidate, "rust overrides browser config");
  assert.equal(chooseNativeUi({ ...options, renderer: "browser", exists: () => false }), undefined);
  assert.equal(
    chooseNativeUi({ ...options, renderer: "browser", env: { AGENT_HUB_NATIVE: "0" } }),
    undefined,
  );
  assert.equal(chooseNativeUi({ ...options, mode: "js" }), undefined, "explicit mode option wins over saved mode");
  assert.equal(
    chooseNativeUi({
      ...options,
      renderer: "browser",
      mode: "rust",
      exists: (path) => path === candidate,
    }),
    candidate,
  );
});

test("launchNativeUi refuses a real window in tests unless explicitly allowed", () => {
  let spawned = 0;
  assert.throws(
    () => launchNativeUi({
      binary: "/dev/fake-window", port: 1234, code: "a".repeat(32),
      testContext: true,
      spawnImpl: () => { spawned += 1; return {}; },
    }),
    /refusing to start a real native window/,
  );
  assert.equal(spawned, 0);
  // An empty hub folder: a checkout may hold installed native files.
  const emptyHub = fs.mkdtempSync(join(os.tmpdir(), "hub-native-ui-empty-"));
  try {
    fs.writeFileSync(join(emptyHub, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
    assert.equal(
      launchNativeUi({
        port: 1234, code: "a".repeat(32), platform: process.platform, env: {}, hubRoot: emptyHub, testContext: false,
        spawnImpl: () => { spawned += 1; return {}; },
      }),
      undefined,
      "without a binary nothing is started",
    );
  } finally {
    fs.rmSync(emptyHub, { recursive: true, force: true, maxRetries: 5 });
  }
  assert.equal(spawned, 0);
});

test("launchNativeUi passes the startup line on stdin and never on the command line", () => {
  const calls = [];
  const stdin = {
    errorHandler: null,
    ended: [],
    on(event, handler) { if (event === "error") this.errorHandler = handler; },
    end(text) { this.ended.push(text); },
  };
  let unrefCalled = 0;
  const handlers = {};
  const child = {
    pid: 4321,
    stdin,
    unref() { unrefCalled += 1; },
    once(event, handler) { handlers[event] = handler; },
  };
  const result = launchNativeUi({
    binary: "/opt/fake/harness-hub-ui",
    port: 54321,
    code: "0123456789abcdef0123456789abcdef",
    bounds: { x: 10, y: 20, w: 900, h: 600 },
    alwaysOnTop: true,
    platform: "linux",
    env: { FAKE: "1" },
    testContext: false,
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return child;
    },
    onExit: () => {},
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/opt/fake/harness-hub-ui");
  assert.deepEqual(calls[0].args, ["--window"], "the one-time code is not visible in the process list");
  assert.deepEqual(calls[0].options.stdio, ["pipe", "ignore", "ignore"]);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.windowsHide, false);
  assert.deepEqual(calls[0].options.env, { FAKE: "1" });
  assert.equal(stdin.ended.length, 1);
  assert.ok(stdin.ended[0].endsWith("\n"));
  assert.deepEqual(JSON.parse(stdin.ended[0]), {
    port: 54321,
    code: "0123456789abcdef0123456789abcdef",
    bounds: { x: 10, y: 20, w: 900, h: 600 },
    alwaysOnTop: true,
  });
  assert.equal(typeof stdin.errorHandler, "function");
  assert.doesNotThrow(() => stdin.errorHandler(new Error("EPIPE")));
  assert.equal(unrefCalled, 1);
  assert.equal(result.child, child);
  assert.equal(result.command, "/opt/fake/harness-hub-ui");
  assert.deepEqual(result.args, ["--window"]);
  assert.equal(result.pid, 4321);
  assert.equal(typeof handlers.exit, "function");
  assert.equal(typeof handlers.error, "function");

  const second = [];
  const child2 = { pid: 7, stdin: { on() {}, end() {} }, unref() {}, once() {} };
  launchNativeUi({
    binary: "/opt/fake/harness-hub-ui", port: 1, code: "b".repeat(32),
    testContext: true, allowInTest: true, platform: "win32", env: {},
    spawnImpl(command, args, options) { second.push({ command, args, options }); return child2; },
  });
  assert.equal(second.length, 1);
  assert.equal(second[0].options.windowsHide, true, "a fake Windows console window stays hidden in tests");
  assert.equal(second[0].options.detached, false);
});

test("closeNativeUi accepts missing or incomplete handles", () => {
  assert.doesNotThrow(() => {
    closeNativeUi(null);
    closeNativeUi({ child: { pid: 0 } });
    closeNativeUi({ child: { pid: undefined } });
  });
});

test("a packaged window is used only from folders reached without a link", (t) => {
  const hub = fs.mkdtempSync(join(os.tmpdir(), "hub-native-ui-links-"));
  t.after(() => fs.rmSync(hub, { recursive: true, force: true, maxRetries: 5 }));
  fs.writeFileSync(join(hub, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  const name = process.platform === "win32" ? "harness-hub-ui.exe" : "harness-hub-ui";
  const real = join(hub, "elsewhere");
  fs.mkdirSync(real);
  fs.writeFileSync(join(real, name), "program");
  fs.chmodSync(join(real, name), 0o755);
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.mkdirSync(join(hub, "native"));
  fs.symlinkSync(real, join(hub, "native", "1.2.3"), linkType);
  assert.equal(chooseNativeUi({ hubRoot: hub, env: {} }), undefined, "a linked version folder is refused");
  assert.equal(
    chooseNativeUi({ hubRoot: hub, env: { AGENT_HUB_NATIVE_UI: join(hub, "native", "1.2.3", name) } }),
    join(hub, "native", "1.2.3", name),
    "an explicit override is the developer's choice",
  );
  fs.rmSync(join(hub, "native", "1.2.3"), { recursive: true, force: true });
  fs.mkdirSync(join(hub, "native", "1.2.3"));
  fs.copyFileSync(join(real, name), join(hub, "native", "1.2.3", name));
  fs.chmodSync(join(hub, "native", "1.2.3", name), 0o755);
  assert.equal(chooseNativeUi({ hubRoot: hub, env: {} }), join(hub, "native", "1.2.3", name), "a real folder is used");
  assert.equal(fs.existsSync(join(real, name)), true, "removing the link leaves its target alone");
});

test("launchNativeUi sends what the window writes to stderr into the window log", (t) => {
  const stateDir = fs.mkdtempSync(join(os.tmpdir(), "hub-native-ui-log-"));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 }));
  const text = "graphics: Test Card through Vulkan, driver 1.2\n";
  let logFd;
  const result = launchNativeUi({
    binary: "/opt/fake/harness-hub-ui",
    port: 1234,
    code: "c".repeat(32),
    platform: "linux",
    env: {},
    testContext: true,
    allowInTest: true,
    logDir: stateDir,
    spawnImpl(command, args, options) {
      assert.deepEqual(options.stdio.slice(0, 2), ["pipe", "ignore"]);
      logFd = options.stdio[2];
      assert.equal(typeof logFd, "number", "the window gets the open log file as stderr");
      fs.writeSync(logFd, text);
      return { pid: 22, stdin: { on() {}, end() {} }, unref() {}, once() {} };
    },
  });
  assert.equal(result.pid, 22);
  assert.equal(fs.readFileSync(windowPaths(stateDir).log, "utf8"), text);
});
