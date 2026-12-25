import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healthChecks, isPortFree } from "./checks.js";
import { describeAutoUpdate, saveAutoUpdate } from "./auto-update.js";

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-checks-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(base, "home");
  const root = join(base, "root");
  const tempDir = join(base, "temp");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  const configPath = join(base, "agents.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    helperTools: ["hybrid_search", "find_files"],
    approvalGates: { edit: { default: "allow" } },
  }));
  return { base, home, root, tempDir, configPath };
}

function baseContext(fx, extra = {}) {
  return {
    home: fx.home,
    root: fx.root,
    tempDir: fx.tempDir,
    configPath: fx.configPath,
    env: {},
    platform: "linux",
    nodeCommand: process.execPath,
    commandExists: () => true,
    statfsSync: () => ({ bsize: 1024, bavail: 98 * 1024 * 1024 }),
    findLocalModelServers: async () => [],
    isPortFree: async () => true,
    dir: join(fx.base, "manager"),
    ...extra,
  };
}

function byId(checks) {
  return Object.fromEntries(checks.map((check) => [check.id, check]));
}

test("health checks report node version and path and warn only for a missing node file", async (t) => {
  const fx = fixture(t);
  const checks = await healthChecks(baseContext(fx, { nodeCommand: undefined }));
  const node = byId(checks).node;
  assert.equal(node.status, "info");
  assert(node.message.includes(process.version));
  assert(node.message.includes(process.execPath));
  assert.deepEqual(Object.keys(byId(checks)).sort(), ["config", "disk", "git", "node"]);

  const other = join(fx.base, "other-node.exe");
  fs.writeFileSync(other, "not started");
  const otherNode = byId(await healthChecks(baseContext(fx, { nodeCommand: other }))).node;
  assert.equal(otherNode.status, "info");
  assert.equal(otherNode.message, `Node.js for the apps is at ${other}. This check runs on ${process.version}.`);

  const missing = join(fx.base, "missing-node.exe");
  const missingChecks = await healthChecks(baseContext(fx, { nodeCommand: missing }));
  const missingNode = byId(missingChecks).node;
  assert.equal(missingNode.status, "warning");
  assert(missingNode.message.includes(missing));
  assert.equal(byId(missingChecks).disk.status, "info", "other checks still run");
});

test("health checks report missing Git and turn a throwing Git check into one warning", async (t) => {
  const fx = fixture(t);
  const missing = await healthChecks(baseContext(fx, { commandExists: () => false }));
  assert.equal(
    byId(missing).git.message,
    "Git was not found. High pipeline runs and changed_symbols need it. Install Git and restart your apps.",
  );
  assert.equal(byId(missing).git.status, "warning");

  const failing = await healthChecks(baseContext(fx, {
    commandExists: () => {
      throw new Error("secret /home/user/private");
    },
  }));
  const git = byId(failing).git;
  assert.equal(git.status, "warning");
  assert(!git.message.includes("secret"));
  assert(!git.message.includes("/home/user/private"));
  assert.equal(byId(failing).node.status, "info");
});

test("health checks report free disk space, warn below 2 GB and isolate a throwing disk check", async (t) => {
  const fx = fixture(t);
  const info = await healthChecks(baseContext(fx));
  assert.equal(byId(info).disk.status, "info");
  assert.equal(byId(info).disk.message, "98 GB free on the drive of Agent Hub");

  for (const [label, bavail, status] of [
    ["below 2 GB", 1024 * 1024, "warning"],
    ["exactly 2 GB", 2 * 1024 * 1024, "info"],
  ]) {
    const result = await healthChecks(baseContext(fx, {
      statfsSync: () => ({ bsize: 1024, bavail }),
    }));
    const disk = byId(result).disk;
    assert.equal(disk.status, status, label);
    if (status === "warning") {
      assert.match(disk.message, /1\.0 GB free on the drive of Agent Hub/);
      assert.match(disk.message, /agent-hub cleanup/);
    } else {
      assert.match(disk.message, /2\.0 GB free on the drive of Agent Hub/);
    }
  }

  const broken = await healthChecks(baseContext(fx, {
    statfsSync: () => {
      throw new Error("C:\\Users\\private\\secret-token");
    },
  }));
  const disk = byId(broken).disk;
  assert.equal(disk.status, "warning");
  assert(!disk.message.includes("secret-token"));
  assert(!disk.message.includes("private"));
  assert.equal(byId(broken).node.status, "info");
  assert.equal(byId(broken).config.status, "info");
});

test("health checks validate config helper tools and approval policy without leaking file contents", async (t) => {
  const fx = fixture(t);
  const valid = await healthChecks(baseContext(fx));
  assert.equal(byId(valid).config.status, "info");

  const badTools = join(fx.base, "bad-tools.json");
  fs.writeFileSync(badTools, JSON.stringify({
    helperTools: ["secret-value-tools"],
    secret: "secret-value-tools",
  }));
  const toolsChecks = await healthChecks(baseContext(fx, { configPath: badTools }));
  const tools = byId(toolsChecks).config;
  assert.equal(tools.status, "warning");
  assert.match(tools.message, /helperTools/);
  assert(!tools.message.includes("secret-value-tools"));

  const badPolicy = join(fx.base, "bad-policy.json");
  fs.writeFileSync(badPolicy, JSON.stringify({
    approvalGates: { edit: { default: "maybe" } },
    secret: "secret-value-policy",
  }));
  const policyChecks = await healthChecks(baseContext(fx, { configPath: badPolicy }));
  const policy = byId(policyChecks).config;
  assert.equal(policy.status, "warning");
  assert.match(policy.message, /approvalGates/);
  assert(!policy.message.includes("secret-value-policy"));

  for (const [name, setting] of [["harnessHub", { harnessHub: { enabled: "yes" } }], ["readOnlyFallback", { readOnlyFallback: { nobody: [] } }], ["editFallback", { editFallback: { nobody: [] } }]]) {
    const checks = await healthChecks(baseContext(fx, { config: { agents: {}, ...setting } }));
    assert.equal(byId(checks).config.status, "warning", name);
    assert.ok(byId(checks).config.message.startsWith(name + " in agents.config.json"), byId(checks).config.message);
  }

  const badJson = join(fx.base, "bad-json.json");
  fs.writeFileSync(badJson, '{"secret":"secret-value-json"');
  const jsonChecks = await healthChecks(baseContext(fx, { configPath: badJson }));
  const json = byId(jsonChecks).config;
  assert.equal(json.status, "warning");
  assert.match(json.message, /agents\.config\.json/);
  assert(!json.message.includes("secret-value-json"));

  const missingChecks = await healthChecks(baseContext(fx, {
    configPath: join(fx.base, "missing-config.json"),
  }));
  assert.equal(byId(missingChecks).config.status, "warning");
  assert.equal(byId(missingChecks).node.status, "info");
});

function ageTree(target, when) {
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    const child = join(target, entry.name);
    if (entry.isDirectory()) ageTree(child, when);
    else fs.utimesSync(child, when, when);
  }
  fs.utimesSync(target, when, when);
}

function oldHelperFolder(tempDir, name, bytes, now) {
  const folder = join(tempDir, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(join(folder, "file.txt"), Buffer.alloc(bytes, 1));
  ageTree(folder, new Date(now - 4 * 24 * 60 * 60 * 1000));
  return folder;
}

test("health checks report old removable files and omit the cleanup entry when there are none", async (t) => {
  const fx = fixture(t);
  const now = Date.now();
  const empty = await healthChecks(baseContext(fx, { now }));
  assert.equal(byId(empty).cleanup, undefined);

  for (const name of ["dsh-On1e2X", "dsh-Tw1o2X", "dsh-Th1r2X"]) {
    oldHelperFolder(fx.tempDir, name, 1024, now);
  }
  const result = await healthChecks(baseContext(fx, { now }));
  const cleanup = byId(result).cleanup;
  assert.equal(cleanup.status, "info");
  assert.equal(cleanup.message, "3 old files (3.0 KB) can be removed with agent-hub cleanup");

  const oneFx = fixture(t);
  oldHelperFolder(oneFx.tempDir, "dsh-On1e2X", 2048, now);
  const one = await healthChecks(baseContext(oneFx, { now }));
  assert.equal(byId(one).cleanup.message, "1 old file (2.0 KB) can be removed with agent-hub cleanup");
});

test("health checks report the Start menu app only on supported Windows", async (t) => {
  const fx = fixture(t);
  const linux = await healthChecks(baseContext(fx, { platform: "linux" }));
  assert.equal(byId(linux).app, undefined);
  const unsupported = await healthChecks(baseContext(fx, { platform: "win32" }));
  assert.equal(byId(unsupported).app, undefined);

  fs.writeFileSync(join(fx.root, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
  const native = join(fx.root, "native", "1.2.3");
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(join(native, "harness-hub-ui.exe"), "program");
  const supported = await healthChecks(baseContext(fx, { platform: "win32" }));
  assert.equal(byId(supported).app.status, "info");
  assert.match(byId(supported).app.message, /not installed/);

  const bin = join(fx.home, ".agent-hub", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(join(bin, "Harness Hub.exe"), "program");
  fs.writeFileSync(join(bin, "Agent Hub Manager.exe"), "program");
  fs.writeFileSync(join(bin, "Agent Hub Manager.json"),
    JSON.stringify({ v: 1, node: process.execPath, root: fx.root }));
  const old = await healthChecks(baseContext(fx, { platform: "win32" }));
  assert.equal(byId(old).app.status, "warning");
  assert.match(byId(old).app.message, /still opens the manager/);
  fs.writeFileSync(join(bin, "Agent Hub Manager.json"),
    JSON.stringify({ v: 1, node: process.execPath, root: fx.root, start: "Harness Hub" }));
  const installed = await healthChecks(baseContext(fx, { platform: "win32" }));
  assert.deepEqual(byId(installed).app, { id: "app", message: "The Harness Hub app is installed.", status: "info" });
});

test("health checks tell how to use the models of a local server through the hub", async (t) => {
  const fx = fixture(t);
  const server = (state, models = [], port = 22345) => ({ title: "Ollama", port, url: `http://127.0.0.1:${port}/v1`, state, models });
  const lmStudio = (models = []) => ({
    title: "LM Studio", port: 22346, url: "http://127.0.0.1:22346/v1", state: "running", models,
  });
  const messages = async (...servers) => (await healthChecks(baseContext(fx, { findLocalModelServers: async () => servers })))
    .filter((check) => check.id === "local-models").map((check) => `${check.status}: ${check.message}`);
  assert.deepEqual(await messages(
    server("running", ["one"]),
    server("running", ["a", "b", "c", "d", "e", "f"]),
    server("running"),
    server("other", [], 22347),
    server("off"),
    lmStudio(["one"]),
  ), [
    "info: Ollama is running on port 22345 with 1 model: one. To use them through the hub, run agent-hub doctor --provider ollama for an entry that you can paste into DeepSeek Harness. Then agent-hub models deepseek lists them.",
    "info: Ollama is running on port 22345 with 6 models: a, b, c, d, e and 1 more. To use them through the hub, run agent-hub doctor --provider ollama for an entry that you can paste into DeepSeek Harness. Then agent-hub models deepseek lists them.",
    "info: Ollama is running on port 22345 but has no models. Download one with it, then run agent-hub doctor --provider ollama for an entry that you can paste into DeepSeek Harness.",
    "info: Port 22347, where Ollama usually listens, is used by another program.",
    "info: LM Studio is running on port 22346 with 1 model: one. To use them through the hub, run agent-hub doctor --provider lmstudio for an entry that you can paste into DeepSeek Harness. Then agent-hub models deepseek lists them.",
  ]);

  const failing = await healthChecks(baseContext(fx, { findLocalModelServers: async () => { throw new Error("secret-token"); } }));
  assert.deepEqual(byId(failing)["local-models"], {
    id: "local-models", status: "warning", message: "The check for Ollama and LM Studio failed. Run doctor again.",
  });
  assert.equal(byId(failing).node.status, "info", "other checks still run");
});

test("health checks tell when port 8791 is in use and show nothing when it is free", async (t) => {
  const fx = fixture(t);
  const taken = await healthChecks(baseContext(fx, { isPortFree: async () => false }));
  assert.deepEqual(byId(taken).port, {
    id: "port",
    status: "info",
    message: "Port 8791 is in use, by agent-hub serve or another program. Use agent-hub serve --port N if it does not start.",
  });
  const free = await healthChecks(baseContext(fx));
  assert.equal(byId(free).port, undefined);

  const server = http.createServer((req, res) => res.end("{}"));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  assert.equal(await isPortFree(server.address().port), false);
  assert.equal(await isPortFree(0), true);
});

test("health checks show the last automatic update only when it is on", async (t) => {
  const fx = fixture(t);
  const ctx = baseContext(fx);
  fs.mkdirSync(ctx.dir);
  const save = (results) => fs.writeFileSync(join(ctx.dir, "autoupdate-last"), JSON.stringify({ at: Date.UTC(2026, 0, 2, 3), results }));
  save([{ id: "claude", updated: true, message: "Claude Code was updated." }, { id: "codex", updated: false, message: "OpenAI Codex is in use." }]);
  saveAutoUpdate(ctx.dir, false);
  const line = async () => byId(await healthChecks(ctx)).autoupdate;
  assert.equal(await line(), undefined);

  saveAutoUpdate(ctx.dir, true);
  assert.deepEqual(await line(), {
    id: "autoupdate", status: "info",
    message: `Automatic updates of the agent apps. ${describeAutoUpdate(ctx.dir)}`,
  });
  assert.match((await line()).message, /Last check .*Jan.*: Claude Code was updated\. OpenAI Codex is in use\.$/);
  save([]);
  assert.match((await line()).message, /Jan.*: nothing to update\.$/);
  fs.writeFileSync(join(ctx.dir, "autoupdate-last"), "{");
  assert.equal(await line(), undefined);
});
