import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { healthChecks } from "./checks.js";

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

  for (const [name, setting] of [["harnessHub", { harnessHub: { enabled: "yes" } }], ["readOnlyFallback", { readOnlyFallback: { nobody: [] } }]]) {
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
