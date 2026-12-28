import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  collectGuiStatus,
  collectHubStatus,
  formatGuiStatus,
  formatHubStatus,
  GUI_STATUS_SCHEMA,
  HUB_STATUS_SCHEMA,
  HUB_STATUS_VERSION,
} from "./status.js";
import { launch } from "./gui.js";
import { managerHome, root } from "./platform.js";
import { MANAGER_GUI_SCHEMA, managerPresenceDir, readManagerPresence } from "./presence.js";
import { windowPaths, writeWindowRecord } from "../harness-hub/protocol.js";
import { writeRuntimeMode } from "../runtime-mode.js";
import { LOCK_MAX_AGE_MS } from "../locks.js";

function tempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function writeJson(path, value) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(value));
}

function appFixture(t, { version = "1.2.3", config = { maxInFlight: 4, agents: {} } } = {}) {
  const rootDir = tempDir(t, "hub-status-root-");
  writeJson(join(rootDir, "package.json"), { name: "agent-hub", version });
  writeJson(join(rootDir, "agents.config.json"), config);
  return rootDir;
}

test("status reports a versioned empty snapshot without creating state directories", (t) => {
  const rootDir = appFixture(t, {
    version: "9.8.7",
    config: { maxInFlight: 4, agents: {} },
  });
  const home = tempDir(t, "hub-status-home-");
  const stateBase = join(home, "state-not-created");
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  const status = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now,
    isAlive: () => false,
    commandExists: () => false,
  });
  assert.equal(status.schema, HUB_STATUS_SCHEMA);
  assert.equal(status.version, HUB_STATUS_VERSION);
  assert.equal(status.generatedAt, new Date(now).toISOString());
  assert.equal(status.runtime.installedVersion, "9.8.7");
  assert.equal(status.runtime.packaged, false);
  assert.equal(status.runtime.variant.requested, "auto");
  assert.equal(status.runtime.variant.window.effective, "browser");
  assert.equal(status.runtime.variant.search.effective, "js");
  assert.deepEqual(status.runtime.agents, {
    state: "ready",
    configured: 0,
    enabled: [],
    available: [],
    unavailable: [],
    api: [],
    disabled: [],
  });
  assert.deepEqual(status.servers, {
    state: "stopped",
    count: 0,
    byCaller: {},
    instances: [],
  });
  assert.equal(status.window.state, "stopped");
  assert.equal(status.manager.state, "stopped");
  assert.equal(status.manager.running, 0);
  assert.equal(status.manager.stale, 0);
  assert.deepEqual(status.manager.instances, []);
  assert.deepEqual(status.inFlight, {
    state: "stopped",
    count: 0,
    active: 0,
    stale: 0,
    max: 4,
    remaining: 4,
  });
  assert.deepEqual(status.warnings, []);
  assert.equal(fs.existsSync(stateBase), false, "status must not create the state directory");
  assert.equal(fs.existsSync(managerHome(home)), false, "status must not create the manager directory");

  writeJson(join(rootDir, ".agent-hub-package.json"), { version: "10.0.0", status: "complete" });
  const packaged = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now,
    isAlive: () => false,
    commandExists: () => false,
  });
  assert.equal(packaged.runtime.installedVersion, "10.0.0");
  assert.equal(packaged.runtime.packaged, true);

  writeJson(join(rootDir, ".agent-hub-package.json"), { version: "bad version <script>" });
  writeJson(join(rootDir, "package.json"), {});
  const unknown = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now,
    isAlive: () => false,
    commandExists: () => false,
  });
  assert.equal(unknown.runtime.installedVersion, "unknown");
});

test("status reports saved runtime variant, environment precedence and safe agent availability", (t) => {
  const config = {
    maxInFlight: 5,
    preamble: "SECRET_PREAMBLE_TOKEN",
    agents: {
      alpha: {
        enabled: true,
        command: "alpha-cli",
        args: ["--token", "SECRET_ARG_TOKEN"],
        promptNote: "https://user:pass@example.invalid/secret",
      },
      beta: { enabled: true, command: "beta-cli", notes: "SECRET_NOTE" },
      cloud: { enabled: true, provider: "gemini", title: "Cloud" },
      gamma: { enabled: false, command: "gamma-cli" },
    },
  };
  const rootDir = appFixture(t, { version: "1.2.3", config });
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  writeRuntimeMode(stateBase, "rust");
  const seen = [];
  const commandExists = (command) => {
    seen.push(command);
    return command === "alpha-cli";
  };
  const status = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now: 1000,
    isAlive: () => true,
    processStartedAt: () => null,
    commandExists,
  });
  assert.equal(status.runtime.variant.requested, "rust");
  assert.equal(status.runtime.variant.window.effective, "browser");
  assert.equal(status.runtime.variant.search.effective, "js");
  assert.equal(status.runtime.variant.window.fallback, true);
  assert.equal(status.runtime.variant.search.fallback, true);
  assert.deepEqual(status.runtime.agents, {
    state: "ready",
    configured: 4,
    enabled: ["alpha", "beta", "cloud"],
    available: ["alpha"],
    unavailable: ["beta"],
    api: ["cloud"],
    disabled: ["gamma"],
  });
  assert.ok(seen.includes("alpha-cli") && seen.includes("beta-cli"));
  assert.equal(status.inFlight.max, 5);
  const serialized = JSON.stringify(status);
  for (const secret of [
    "SECRET_PREAMBLE_TOKEN",
    "SECRET_ARG_TOKEN",
    "SECRET_NOTE",
    "alpha-cli",
    "beta-cli",
    "gamma-cli",
    "https://",
    "user:pass",
    rootDir,
    stateBase,
    home,
    managerHome(home),
  ]) {
    assert.equal(serialized.includes(secret), false, "status leaked " + secret);
  }

  const forced = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: { AGENT_HUB_NATIVE: "0" },
    now: 1000,
    isAlive: () => true,
    processStartedAt: () => null,
    commandExists,
  });
  assert.equal(forced.runtime.variant.env.nativeDisabled, true);
  assert.equal(forced.runtime.variant.requested, "rust");
  assert.equal(forced.runtime.variant.window.effective, "browser");
  assert.equal(forced.runtime.variant.search.effective, "js");

  const envState = tempDir(t, "hub-status-env-state-");
  writeRuntimeMode(envState, "js");
  const fromEnv = collectHubStatus({
    root: rootDir,
    home,
    env: { AGENT_HUB_STATE_DIR: envState },
    now: 1000,
    isAlive: () => true,
    processStartedAt: () => null,
    commandExists,
  });
  assert.equal(fromEnv.runtime.variant.requested, "js");
  assert.equal(fromEnv.runtime.variant.search.effective, "js");

  const fromOption = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: { AGENT_HUB_STATE_DIR: envState },
    now: 1000,
    isAlive: () => true,
    processStartedAt: () => null,
    commandExists,
  });
  assert.equal(fromOption.runtime.variant.requested, "rust");

  const customConfig = join(tempDir(t, "hub-status-config-"), "custom.json");
  writeJson(customConfig, {
    agents: { custom: { enabled: true, command: "custom-cli" } },
  });
  const custom = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: { AGENT_HUB_CONFIG: customConfig },
    now: 1000,
    isAlive: () => true,
    processStartedAt: () => null,
    commandExists: (command) => command === "custom-cli",
  });
  assert.deepEqual(custom.runtime.agents.enabled, ["custom"]);
  assert.deepEqual(custom.runtime.agents.available, ["custom"]);
});

test("a home folder that cannot be resolved makes the manager state unavailable instead of throwing", () => {
  assert.equal(readManagerPresence(Symbol("no home")).state, "unavailable");
});

test("status treats missing or malformed configuration as unavailable with safe warnings", (t) => {
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  const missingRoot = tempDir(t, "hub-status-missing-root-");
  const missing = collectHubStatus({
    root: missingRoot,
    home,
    stateBase,
    env: {},
    now: 1000,
    isAlive: () => false,
  });
  assert.equal(missing.runtime.installedVersion, "unknown");
  assert.equal(missing.runtime.agents.state, "unavailable");
  assert.deepEqual(missing.runtime.agents.enabled, []);
  assert.equal(missing.inFlight.max, 3);
  assert.ok(missing.warnings.includes("Agents configuration could not be read."));

  const badRoot = tempDir(t, "hub-status-bad-root-");
  writeJson(join(badRoot, "package.json"), { version: "2.0.0" });
  fs.writeFileSync(join(badRoot, "agents.config.json"), "{ not json SECRET_CONFIG_TEXT");
  const bad = collectHubStatus({
    root: badRoot,
    home,
    stateBase,
    env: {},
    now: 1000,
    isAlive: () => false,
  });
  assert.equal(bad.runtime.agents.state, "unavailable");
  assert.equal(JSON.stringify(bad).includes("SECRET_CONFIG_TEXT"), false);
  assert.ok(bad.warnings.every((warning) => !warning.includes(badRoot)));
});

test("status reads agents.config.json that starts with a byte order mark", (t) => {
  const rootDir = appFixture(t, {
    version: "1.2.3",
    config: { maxInFlight: 5, harnessHub: { renderer: "browser" }, agents: {} },
  });
  fs.writeFileSync(
    join(rootDir, "agents.config.json"),
    "\uFEFF" + JSON.stringify({
      maxInFlight: 5,
      harnessHub: { renderer: "browser" },
      agents: { alpha: { enabled: true, command: "alpha-cli" } },
    }),
  );
  const status = collectHubStatus({
    root: rootDir,
    home: tempDir(t, "hub-status-bom-home-"),
    stateBase: tempDir(t, "hub-status-bom-state-"),
    env: {},
    now: 1000,
    isAlive: () => false,
    commandExists: (command) => command === "alpha-cli",
  });
  assert.deepEqual(status.warnings, []);
  assert.equal(status.runtime.agents.state, "ready");
  assert.deepEqual(status.runtime.agents.available, ["alpha"]);
  assert.equal(status.inFlight.max, 5);
  assert.equal(status.runtime.variant.window.preferred, "browser");
  assert.equal(status.runtime.variant.window.configRenderer, "browser");
});

test("status reports active full MCP servers by caller and ignores stale, dead, malformed and non-full records", (t) => {
  const rootDir = appFixture(t, { config: { maxInFlight: 2, agents: {} } });
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  const serversDir = join(managerHome(home), "servers");
  fs.mkdirSync(serversDir, { recursive: true });
  const now = Date.now();
  const writeServer = (name, value, mtime = now) => {
    const file = join(serversDir, name);
    fs.writeFileSync(file, JSON.stringify(value));
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
  };
  writeServer("a.json", {
    pid: 501,
    mode: "full",
    caller: "claude",
    started: now - 5000,
    version: "fingerprint-secret",
    extra: "SECRET_SERVER_FIELD",
  });
  writeServer("b.json", { pid: 502, mode: "full", caller: "claude", started: now - 4000, version: "x" });
  writeServer("c.json", { pid: 503, mode: "full", caller: "codex", started: now - 3000, version: "x" });
  writeServer("dead.json", { pid: 504, mode: "full", caller: "codex", started: now - 1000, version: "x" });
  writeServer(
    "stale.json",
    { pid: 505, mode: "full", caller: "claude", started: now - 1000, version: "x" },
    0,
  );
  writeServer("skills.json", { pid: 506, mode: "skills-only", caller: "claude", started: now - 1000 });
  fs.writeFileSync(join(serversDir, "bad.json"), "{");
  const isAlive = (pid) => pid !== 504;
  const status = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now,
    isAlive,
    processStartedAt: () => null,
    commandExists: () => false,
  });
  assert.equal(status.servers.state, "running");
  assert.equal(status.servers.count, 3);
  assert.deepEqual(status.servers.byCaller, { claude: 2, codex: 1 });
  assert.deepEqual(status.servers.instances.map((instance) => instance.pid), [501, 502, 503]);
  for (const instance of status.servers.instances) {
    assert.deepEqual(Object.keys(instance).sort(), ["caller", "pid", "startedAt"]);
  }
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes("fingerprint-secret"), false);
  assert.equal(serialized.includes("SECRET_SERVER_FIELD"), false);

  const emptyHome = tempDir(t, "hub-status-home-empty-");
  const empty = collectHubStatus({
    root: rootDir,
    home: emptyHome,
    stateBase,
    env: {},
    now,
    isAlive,
    processStartedAt: () => null,
    commandExists: () => false,
  });
  assert.equal(empty.servers.state, "stopped");
  assert.equal(empty.servers.count, 0);
  assert.deepEqual(empty.servers.byCaller, {});
});

test("status classifies Harness Hub window records and never exposes tokens, ports or URLs", (t) => {
  const rootDir = appFixture(t, { config: { agents: {} } });
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  const now = Date.now();
  const collect = (isAlive = () => true) =>
    collectHubStatus({
      root: rootDir,
      home,
      stateBase,
      env: {},
      now,
      isAlive,
      processStartedAt: () => null,
      commandExists: () => false,
    });
  assert.equal(collect().window.state, "stopped");

  writeWindowRecord(stateBase, {
    v: 2,
    id: "w1",
    state: "starting",
    pid: 601,
    port: null,
    token: null,
    at: now - 1000,
  });
  const starting = collect();
  assert.equal(starting.window.state, "starting");
  assert.equal(starting.window.pid, 601);
  assert.equal(starting.window.recordState, "starting");

  writeWindowRecord(stateBase, { v: 2, id: "w1", state: "starting", pid: 601, at: now - 30000 });
  assert.equal(collect().window.state, "stale");
  writeWindowRecord(stateBase, { v: 2, id: "w1", state: "starting", pid: 601, at: now - 1000 });
  assert.equal(collect((pid) => pid !== 601).window.state, "stale");

  writeWindowRecord(stateBase, {
    v: 2,
    id: "w2",
    state: "ready",
    pid: 602,
    port: 54321,
    token: "OPEN_CODE_SECRET_TOKEN_123",
    at: now - 3600000,
  });
  const running = collect((pid) => pid === 602);
  assert.equal(running.window.state, "running");
  assert.equal(running.window.pid, 602);
  assert.equal(running.window.recordState, "ready");
  assert.equal(running.window.startedAt, new Date(now - 3600000).toISOString());
  const serialized = JSON.stringify(running);
  for (const secret of ["OPEN_CODE_SECRET_TOKEN_123", "54321", "http://", "127.0.0.1", "/#"]) {
    assert.equal(serialized.includes(secret), false, "status leaked " + secret);
  }

  writeWindowRecord(stateBase, { v: 2, id: "w2", state: "ready", pid: 602, at: now });
  assert.equal(collect(() => false).window.state, "stale");
  writeWindowRecord(stateBase, { v: 2, id: "w2", state: "closed", at: now });
  const closed = collect();
  assert.equal(closed.window.state, "stopped");
  assert.equal(closed.window.recordState, "closed");
  writeWindowRecord(stateBase, { v: 2, id: "w3", state: "none", at: now });
  assert.equal(collect().window.state, "unavailable");

  const recordPath = windowPaths(stateBase).record;
  fs.writeFileSync(recordPath, "{ malformed SECRET_WINDOW_TOKEN http://127.0.0.1/#abc");
  const malformed = collect();
  assert.equal(malformed.window.state, "unavailable");
  assert.ok(malformed.warnings.includes("The Harness Hub window record could not be read."));
  assert.equal(JSON.stringify(malformed).includes("SECRET_WINDOW_TOKEN"), false);

  fs.writeFileSync(
    recordPath,
    JSON.stringify({ v: 2, id: "w4", state: "example.invalid/private-path", token: "SECRET", at: now }),
  );
  const unknown = collect();
  assert.equal(unknown.window.state, "unavailable");
  assert.ok(unknown.warnings.includes("The Harness Hub window record has an unknown state."));
  assert.equal(Object.hasOwn(unknown.window, "recordState"), false);
  assert.equal(JSON.stringify(unknown).includes("example.invalid"), false);
  assert.equal(JSON.stringify(unknown).includes("private-path"), false);
});

test("default agent availability uses the runner's expanded PATH without spawning", (t) => {
  const command = process.platform === "win32" ? "node.exe" : "node";
  const rootDir = appFixture(t, {
    config: { maxInFlight: 3, agents: { runtime: { enabled: true, command } } },
  });
  const home = tempDir(t, "hub-status-path-home-");
  const status = collectHubStatus({
    root: rootDir,
    home,
    stateBase: tempDir(t, "hub-status-path-state-"),
    env: { PATH: "" },
    isAlive: () => false,
  });
  assert.equal(status.runtime.agents.state, "ready");
  assert.deepEqual(status.runtime.agents.available, ["runtime"],
    "the executable directory appended by buildHubPath is considered");
  assert.equal(status.runtime.agents.unavailable.includes("runtime"), false);
});

test("status reports multiple manager GUI instances, stale heartbeats, dead PIDs and malformed records", (t) => {
  const rootDir = appFixture(t, { config: { agents: {} } });
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  const guiDir = managerPresenceDir(home);
  fs.mkdirSync(guiDir, { recursive: true });
  const now = Date.now();
  const writePresence = (name, value) =>
    fs.writeFileSync(join(guiDir, name), JSON.stringify(value));
  const record = (pid, heartbeatAt, extra = {}) => ({
    schema: MANAGER_GUI_SCHEMA,
    pid,
    startedAt: now - 10000,
    heartbeatAt,
    version: "1.2.3",
    ...extra,
  });
  writePresence(
    "101-aaaa.json",
    record(101, now - 1000, {
      token: "SECRET_MANAGER_TOKEN",
      url: "http://127.0.0.1:9999/#secret",
    }),
  );
  const collect = (alive = [101]) =>
    collectHubStatus({
      root: rootDir,
      home,
      stateBase,
      env: {},
      now,
      isAlive: (pid) => alive.includes(pid),
      commandExists: () => false,
    });
  const first = collect([101]);
  assert.equal(first.manager.state, "running");
  assert.equal(first.manager.running, 1);
  assert.equal(first.manager.stale, 0);
  assert.equal(first.manager.instances.length, 1);
  assert.deepEqual(first.manager.instances[0], {
    state: "running",
    pid: 101,
    startedAt: new Date(now - 10000).toISOString(),
    heartbeatAt: new Date(now - 1000).toISOString(),
    version: "1.2.3",
  });
  const serialized = JSON.stringify(first);
  for (const secret of ["SECRET_MANAGER_TOKEN", "127.0.0.1", "9999", "http://", "SECRET"]) {
    assert.equal(serialized.includes(secret), false, "status leaked " + secret);
  }
  const guiOnly = collectGuiStatus({
    home,
    now,
    isAlive: (pid) => pid === 101,
  });
  assert.equal(guiOnly.schema, GUI_STATUS_SCHEMA);
  assert.equal(guiOnly.state, "running");
  assert.equal(guiOnly.instances[0].pid, 101);
  assert.equal("runtime" in guiOnly, false);
  assert.match(formatGuiStatus(guiOnly), /Manager GUI: running/);

  writePresence("104-dddd.json", record(104, now - 500));
  const multiple = collect([101, 104]);
  assert.equal(multiple.manager.state, "running");
  assert.equal(multiple.manager.running, 2);
  assert.deepEqual(multiple.manager.instances.map((instance) => instance.pid), [101, 104]);

  writePresence("102-bbbb.json", record(102, now - 90001));
  writePresence("103-cccc.json", record(103, now - 1000));
  fs.writeFileSync(join(guiDir, "bad.json"), "{ not json");
  const before = fs.readdirSync(guiDir).sort();
  const beforeContents = new Map(
    before.map((name) => [name, fs.readFileSync(join(guiDir, name), "utf8")]),
  );
  const degraded = collect([101, 104, 102]);
  assert.equal(degraded.manager.state, "running");
  assert.equal(degraded.manager.running, 2);
  assert.equal(degraded.manager.stale, 2);
  assert.equal(degraded.manager.invalid, 1);
  const byPid = Object.fromEntries(
    degraded.manager.instances.map((instance) => [instance.pid, instance]),
  );
  assert.equal(byPid[102].state, "stale");
  assert.match(byPid[102].reason, /heartbeat expired/);
  assert.equal(byPid[103].state, "stale");
  assert.match(byPid[103].reason, /not running/);
  assert.ok(degraded.warnings.includes("A manager presence record could not be read."));
  assert.deepEqual(fs.readdirSync(guiDir).sort(), before);
  for (const name of before) {
    assert.equal(fs.readFileSync(join(guiDir, name), "utf8"), beforeContents.get(name));
  }

  const onlyStale = collect([102]);
  assert.equal(onlyStale.manager.state, "stale");
  assert.equal(onlyStale.manager.running, 0);
  assert.ok(onlyStale.manager.stale >= 2);

  for (const name of ["101-aaaa.json", "102-bbbb.json", "103-cccc.json", "104-dddd.json"]) {
    fs.rmSync(join(guiDir, name));
  }
  const malformedOnly = collect([]);
  assert.equal(malformedOnly.manager.state, "stale");
  assert.equal(malformedOnly.manager.invalid, 1);

  const emptyHome = tempDir(t, "hub-status-home-empty-");
  const stopped = collectHubStatus({
    root: rootDir,
    home: emptyHome,
    stateBase,
    env: {},
    now,
    isAlive: () => false,
    commandExists: () => false,
  });
  assert.equal(stopped.manager.state, "stopped");
  assert.equal(stopped.manager.instances.length, 0);
  const human = formatHubStatus(first);
  assert.match(human, /Manager GUI: running/);
  assert.match(human, new RegExp("pid 101"));
});

test("a process id that another program has now does not count as the window or as a running call", (t) => {
  const rootDir = appFixture(t);
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  const now = Date.now();
  const writtenAt = now - 60_000;
  writeWindowRecord(stateBase, { v: 2, id: "w1", state: "ready", pid: 111, port: 1, token: "x", at: writtenAt });
  const slot = join(stateBase, "run", "222-call.json");
  fs.writeFileSync(slot, "{}");
  fs.utimesSync(slot, new Date(writtenAt), new Date(writtenAt));
  const asked = [];
  const collect = (startedAt) => {
    asked.length = 0;
    const status = collectHubStatus({
      root: rootDir, home, stateBase, env: {}, now, isAlive: () => true, commandExists: () => false,
      processStartedAt: (pid) => { asked.push(pid); return startedAt; },
    });
    return [status.window.state, status.inFlight.active, status.inFlight.stale];
  };
  assert.deepEqual(collect(writtenAt - 3_600_000), ["running", 1, 0]);
  assert.deepEqual(asked, [111, 222]);
  assert.deepEqual(collect(writtenAt + 1000), ["running", 1, 0], "clocks may differ a little");
  assert.deepEqual(collect(writtenAt + 30_000), ["stale", 0, 1]);
  assert.deepEqual(collect(null), ["running", 1, 0], "the system does not say");

  const heartbeats = join(managerHome(home), "servers");
  writeJson(join(heartbeats, "a.json"), { pid: 222, mode: "full", caller: "claude", started: now });
  assert.deepEqual(collect(writtenAt + 30_000), ["stale", 1, 0], "the hub's own heartbeat says that 222 is it");
  assert.deepEqual(asked, [111]);
});

test("in-flight status counts live slot files without creating directories or deleting stale slots", (t) => {
  const rootDir = appFixture(t, { config: { maxInFlight: 6, agents: {} } });
  const home = tempDir(t, "hub-status-home-");
  const stateBase = tempDir(t, "hub-status-state-");
  const runDir = join(stateBase, "run");
  fs.mkdirSync(join(runDir, "harness-hub"), { recursive: true });
  fs.writeFileSync(
    join(runDir, "harness-hub", "window.json"),
    JSON.stringify({ v: 2, id: "x", state: "closed", at: Date.now() }),
  );
  const now = Date.now();
  const writeSlot = (name, mtime, content = "{}") => {
    const path = join(runDir, name);
    fs.writeFileSync(path, content);
    fs.utimesSync(path, new Date(mtime), new Date(mtime));
  };
  writeSlot(
    `${process.pid}-live.json`,
    now,
    JSON.stringify({ caller: "claude", agent: "codex", prompt: "SECRET_PROMPT" }),
  );
  writeSlot("987654321-dead.json", now);
  writeSlot(`${process.pid}-old.json`, now - LOCK_MAX_AGE_MS - 60000);
  fs.writeFileSync(join(runDir, "pipeline-roots.json"), JSON.stringify({ roots: ["x"] }));
  fs.writeFileSync(join(runDir, "notes.txt"), "keep");
  const beforeNames = fs.readdirSync(runDir).sort();
  const before = new Map(
    beforeNames
      .filter((name) => {
        try {
          return fs.lstatSync(join(runDir, name)).isFile();
        } catch {
          return false;
        }
      })
      .map((name) => [name, fs.readFileSync(join(runDir, name), "utf8")]),
  );
  const isAlive = (pid) => pid === process.pid || pid === 111;
  const status = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now,
    isAlive,
    processStartedAt: () => null,
    commandExists: () => false,
  });
  assert.equal(status.inFlight.state, "running");
  assert.equal(status.inFlight.count, 1);
  assert.equal(status.inFlight.active, 1);
  assert.equal(status.inFlight.stale, 2);
  assert.equal(status.inFlight.max, 6);
  assert.equal(status.inFlight.remaining, 5);
  assert.deepEqual(fs.readdirSync(runDir).sort(), beforeNames);
  for (const [name, text] of before) {
    assert.equal(fs.readFileSync(join(runDir, name), "utf8"), text);
  }
  assert.equal(JSON.stringify(status).includes("SECRET_PROMPT"), false);
  assert.ok(fs.existsSync(join(runDir, "987654321-dead.json")));

  const emptyState = join(home, "never-created-state");
  const empty = collectHubStatus({
    root: rootDir,
    home,
    stateBase: emptyState,
    env: {},
    now,
    isAlive,
    processStartedAt: () => null,
    commandExists: () => false,
  });
  assert.equal(empty.inFlight.state, "stopped");
  assert.equal(empty.inFlight.active, 0);
  assert.equal(fs.existsSync(emptyState), false);

  fs.rmSync(join(runDir, `${process.pid}-live.json`));
  const staleOnly = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    now,
    isAlive,
    processStartedAt: () => null,
    commandExists: () => false,
  });
  assert.equal(staleOnly.inFlight.state, "stale");
  assert.equal(staleOnly.inFlight.active, 0);
  assert.equal(staleOnly.inFlight.stale, 2);
});

test("CLI status and gui status commands report state without launching or writing", (t) => {
  const home = tempDir(t, "hub-status-cli-home-");
  const stateBase = join(home, "state-not-created");
  const rootDir = appFixture(t, {
    version: "3.2.1",
    config: { maxInFlight: 4, agents: { alpha: { enabled: true, command: "alpha-cli" } } },
  });
  const guiDir = managerPresenceDir(home);
  fs.mkdirSync(guiDir, { recursive: true });
  const now = Date.now();
  writeJson(join(guiDir, `${process.pid}-cli.json`), {
    schema: MANAGER_GUI_SCHEMA,
    pid: process.pid,
    startedAt: now - 1000,
    heartbeatAt: now,
    version: "3.2.1",
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  env.HOME = home;
  env.USERPROFILE = home;
  env.AGENT_HUB_STATE_DIR = stateBase;
  env.AGENT_HUB_CONFIG = join(rootDir, "agents.config.json");
  const run = (...args) =>
    spawnSync(process.execPath, [join(root, "bin", "agent-hub.js"), ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });

  const jsonRun = run("status", "--json");
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.schema, HUB_STATUS_SCHEMA);
  assert.equal(parsed.version, HUB_STATUS_VERSION);
  assert.equal(parsed.runtime.agents.state, "ready");
  assert.equal(parsed.manager.state, "running");
  assert.equal(parsed.manager.running, 1);
  assert.equal(parsed.manager.instances[0].pid, process.pid);
  assert.equal(fs.existsSync(stateBase), false, "status must not create the state directory");
  assert.equal(fs.existsSync(join(managerHome(home), "manager.lock")), false);

  const humanRun = run("status");
  assert.equal(humanRun.status, 0, humanRun.stderr);
  for (const line of [
    "Agent Hub ",
    "Runtime variant:",
    "Agents:",
    "MCP servers:",
    "Harness Hub window:",
    "Manager GUI: running",
    "In-flight calls:",
  ]) {
    assert.ok(humanRun.stdout.includes(line), humanRun.stdout);
  }
  assert.equal(humanRun.stdout.includes("http://"), false);
  assert.equal(humanRun.stdout.includes(home), false);
  assert.equal(humanRun.stdout, formatHubStatus(parsed) + "\n");

  const guiJsonRun = run("gui", "status", "--json");
  assert.equal(guiJsonRun.status, 0, guiJsonRun.stderr);
  const gui = JSON.parse(guiJsonRun.stdout);
  assert.equal(gui.schema, GUI_STATUS_SCHEMA);
  assert.equal(gui.state, "running");
  assert.equal(gui.running, 1);
  assert.equal(gui.instances[0].pid, process.pid);
  assert.equal("runtime" in gui, false);
  assert.equal("servers" in gui, false);

  const guiHumanRun = run("gui", "status");
  assert.equal(guiHumanRun.status, 0, guiHumanRun.stderr);
  assert.match(guiHumanRun.stdout, /Manager GUI: running/);
  assert.match(guiHumanRun.stdout, new RegExp("pid " + process.pid));

  const stoppedHome = tempDir(t, "hub-status-cli-empty-");
  const stoppedRun = spawnSync(
    process.execPath,
    [join(root, "bin", "agent-hub.js"), "gui", "status", "--json"],
    {
      cwd: root,
      env: { ...env, HOME: stoppedHome, USERPROFILE: stoppedHome },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    },
  );
  assert.equal(stoppedRun.status, 0, stoppedRun.stderr);
  assert.equal(JSON.parse(stoppedRun.stdout).state, "stopped");

  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /status \[--json\]/);
  assert.match(help.stdout, /gui status \[--json\]/);

  const invalid = run("gui", "bogus");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Use agent-hub gui or agent-hub gui status/);
});

test("real manager GUI launch writes, refreshes and removes its presence records", async (t) => {
  const home = tempDir(t, "hub-status-gui-home-");
  const rootDir = appFixture(t, { version: "4.5.6", config: { agents: {} } });
  const stateBase = tempDir(t, "hub-status-gui-state-");
  const options = {
    home,
    root: rootDir,
    env: {},
    stateBase,
    commandExists: () => false,
    heartbeatIntervalMs: 20,
  };
  const first = await launch(false, async () => [], false, options);
  const second = await launch(false, async () => [], false, options);
  const servers = [first.server, second.server];
  t.after(() => {
    for (const server of servers) {
      try {
        if (server.listening) server.close();
      } catch {}
    }
  });
  const guiDir = managerPresenceDir(home);
  const files = fs.readdirSync(guiDir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 2);
  for (const file of files) {
    const record = JSON.parse(fs.readFileSync(join(guiDir, file), "utf8"));
    assert.deepEqual(Object.keys(record).sort(), [
      "heartbeatAt",
      "pid",
      "schema",
      "startedAt",
      "version",
    ]);
    assert.equal(record.schema, MANAGER_GUI_SCHEMA);
    assert.equal(record.pid, process.pid);
    assert.equal(record.version, "4.5.6");
    assert.equal(JSON.stringify(record).includes("#"), false);
  }
  const live = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    commandExists: () => false,
  });
  assert.equal(live.manager.state, "running");
  assert.equal(live.manager.running, 2);
  assert.equal(live.manager.instances.length, 2);
  assert.ok(
    live.manager.instances.every(
      (instance) =>
        instance.state === "running" &&
        instance.pid === process.pid &&
        instance.version === "4.5.6",
    ),
  );
  const target = join(guiDir, files[0]);
  const initial = JSON.parse(fs.readFileSync(target, "utf8")).heartbeatAt;
  let refreshed = initial;
  for (let attempt = 0; attempt < 100 && refreshed <= initial; attempt++) {
    await delay(20);
    refreshed = JSON.parse(fs.readFileSync(target, "utf8")).heartbeatAt;
  }
  assert.ok(refreshed > initial, "heartbeat should refresh while the server is open");

  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  assert.deepEqual(
    fs.readdirSync(guiDir).filter((name) => name.endsWith(".json")),
    [],
  );
  const stopped = collectHubStatus({
    root: rootDir,
    home,
    stateBase,
    env: {},
    commandExists: () => false,
  });
  assert.equal(stopped.manager.state, "stopped");
});
