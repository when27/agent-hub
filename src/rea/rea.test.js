import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  REA_CLIENT_IDS, REA_CREDIT, REA_DEFAULT_VERSION, REA_MAX_MCP_OUTPUT_BYTES, REA_MAX_OUTPUT_BYTES, REA_SUPPORTED_MAJOR,
  checkNodeCompatibility, checkReaUpdate, compareSemver, createDefaultLauncher, createDefaultRegistry, defaultReaState,
  getReaStatus, identifyFile, installRea, parseJsonOutput, parseSemver, readReaState, removeRea, rollbackRea,
  runReaCommand, saveReaSettings, startDueReaUpdate, updateRea, validateReaVersion, versionsDir, withReaLock,
  writeReaState,
} from "./index.js";
import { manage } from "../updater/manager.js";

const COMPATIBLE_NODE = "24.22.1";

function fixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "hub-rea-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const stateDir = join(base, "state");
  const home = join(base, "home");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const env = { DSH_HOME: join(home, ".dsh") };
  return { base, stateDir, home, env };
}

function makeRegistry(initial = {}) {
  const settings = { ...initial };
  const calls = { view: [], install: [], latestStable: 0 };
  return {
    settings,
    calls,
    async view(version) {
      calls.view.push(version);
      if (settings.viewError) throw settings.viewError;
      const extra = typeof settings.meta === "function" ? await settings.meta(version) : (settings.meta?.[version] ?? {});
      return {
        version,
        repositoryUrl: settings.repoUrl ?? "https://github.com/morluto/rea",
        integrity: settings.integrity ?? "sha512-good",
        ...extra,
      };
    },
    async install(version, stageDir) {
      calls.install.push({ version, stageDir });
      if (settings.installHook) await settings.installHook(version, stageDir);
      if (settings.installError) throw settings.installError;
      const packageDir = join(stageDir, "node_modules", "rea-agents");
      fs.mkdirSync(join(packageDir, "bin"), { recursive: true });
      fs.writeFileSync(join(packageDir, "package.json"), JSON.stringify({
        name: "rea-agents",
        version,
        bin: { rea: "bin/rea.js" },
      }));
      fs.writeFileSync(join(packageDir, "bin", "rea.js"), "// fake REA entrypoint\n");
      const licenseText = settings.licenseText ?? "MIT License\nCopyright (c) 2026 morluto\n";
      if (settings.license !== false) fs.writeFileSync(join(packageDir, "LICENSE"), licenseText);
      return {
        version,
        repositoryUrl: settings.installRepoUrl ?? settings.repoUrl ?? "https://github.com/morluto/rea",
        integrity: settings.installIntegrity ?? settings.integrity ?? "sha512-good",
        licensePresent: settings.license !== false,
        licenseText,
        providers: settings.installProviders,
      };
    },
    async latestStable() {
      calls.latestStable += 1;
      if (settings.latestError) throw settings.latestError;
      return settings.latest ?? { version: versionOr(settings, REA_DEFAULT_VERSION) };
    },
  };
}

function versionOr(settings, fallback) {
  return settings.latestVersion ?? fallback;
}

function makeLauncher(initial = {}) {
  const settings = { ...initial };
  const calls = { doctor: [], mcp: [], identify: [], resolve: [] };
  return {
    settings,
    calls,
    async resolve(version) {
      calls.resolve.push(version);
      if (settings.resolve) return settings.resolve(version);
      return { command: process.execPath, args: [`/fake/rea-${version}.js`] };
    },
    async doctor(version, options) {
      calls.doctor.push({ version, options });
      if (settings.doctorError) throw settings.doctorError;
      return settings.doctor ?? {
        ok: true,
        status: "ok",
        native_analysis: { available_providers: ["radare2"], unavailable_providers: ["ghidra"] },
      };
    },
    async mcp(version, options) {
      calls.mcp.push({ version, options });
      if (settings.mcpError) throw settings.mcpError;
      return settings.mcp ?? { ok: true, tools: ["identify_file", "inspect_binary"] };
    },
    async identify(version, request) {
      calls.identify.push({ version, request });
      if (settings.identifyError) throw settings.identifyError;
      if (typeof settings.identify === "function") return settings.identify(version, request);
      return settings.identify ?? {
        ok: true,
        fileType: request?.options?.sample ? "sample" : "text",
        observations: ["Sample text file."],
        evidence: [{ source: "bytes", offset: 0, preview: "REA sample" }],
        warnings: [],
        unresolvedQuestions: [],
        providerVersions: { rea: version, radare2: "1.0.0" },
      };
    },
  };
}

const REAL_REA_SCRIPT = String.raw`import fs from "node:fs";
import { createHash } from "node:crypto";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function materialize(value, context) {
  if (typeof value === "string") {
    if (value === "__SHA256__") return context.sha256;
    if (value === "__BYTES__") return context.size;
    return value.replaceAll("__SHA256__", context.sha256);
  }
  if (Array.isArray(value)) return value.map((item) => materialize(item, context));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = materialize(item, context);
    return out;
  }
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "";
  const config = JSON.parse(fs.readFileSync(process.env.REA_FIXTURE_CONFIG, "utf8"));
  const section = config[command] ?? {};
  let stdin = "";
  if (command === "mcp") stdin = await readStdin();
  const fileArg = command === "inspect-artifact" || command === "inspect-byte-entropy" ? args[2] : null;
  let sha256 = "";
  let size = 0;
  if (fileArg && fs.existsSync(fileArg)) {
    const bytes = fs.readFileSync(fileArg);
    sha256 = createHash("sha256").update(bytes).digest("hex");
    size = bytes.length;
  }
  const context = { sha256, size };
  if (command === "mcp") {
    const initialized = materialize(section.initialize ?? {
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "rea", version: "7.2.0" },
      },
    }, context);
    const listed = materialize(section.list ?? {
      result: { tools: section.tools ?? [{ name: "identify_file" }, { name: "inspect_binary" }] },
    }, context);
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, ...initialized }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, ...listed }),
    ];
    process.stdout.write(lines.join("\n") + "\n");
    if (section.stderr) process.stderr.write(String(section.stderr));
    process.exitCode = Number.isInteger(section.code) ? section.code : 0;
  } else if (command === "doctor" || command === "inspect-artifact" || command === "inspect-byte-entropy") {
    const output = materialize(section.stdout, context);
    if (output !== undefined && output !== null) {
      process.stdout.write(typeof output === "string" ? output : JSON.stringify(output));
      process.stdout.write("\n");
    }
    if (section.stderr) process.stderr.write(String(section.stderr));
    process.exitCode = Number.isInteger(section.code) ? section.code : 0;
  } else {
    process.stderr.write("Unknown fixture command: " + command + "\n");
    process.exitCode = 2;
  }
  if (process.env.REA_FIXTURE_LOG) {
    fs.appendFileSync(process.env.REA_FIXTURE_LOG, JSON.stringify({ command, args, stdin, fileArg, sha256 }) + "\n");
  }
}

await main();
`;

function baseRealConfig() {
  return {
    doctor: {
      code: 1,
      stdout: {
        healthy: false,
        checks: [
          { name: "node", ok: true, details: { runtime: "node", version: "24.22.3" } },
          { name: "host", ok: true },
        ],
        providerInspections: [
          { id: "ghidra", available: false },
          { id: "jadx", available: true },
          { id: "radare2" },
        ],
      },
    },
    mcp: {
      code: 0,
      initialize: {
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "rea", version: "7.2.0" },
        },
      },
      list: { result: { tools: [{ name: "identify_file" }, { name: "inspect_binary" }] } },
    },
    "inspect-artifact": {
      code: 0,
      stdout: {
        fileType: "sample",
        observations: ["sample file"],
        evidence: [{ source: "bytes 0-4", preview: "REA " }],
      },
    },
    "inspect-byte-entropy": {
      code: 0,
      stdout: {
        fileType: "raw",
        observations: ["byte entropy fallback"],
        evidence: [{ source: "bytes" }],
      },
    },
  };
}

function makeExecutableRegistry(initial = {}) {
  const settings = { ...initial };
  const calls = { view: [], install: [], latestStable: 0 };
  return {
    settings,
    calls,
    async view(version) {
      calls.view.push(version);
      if (settings.viewError) throw settings.viewError;
      const extra = typeof settings.meta === "function" ? await settings.meta(version) : (settings.meta?.[version] ?? {});
      return {
        version,
        repositoryUrl: settings.repoUrl ?? "https://github.com/morluto/rea",
        integrity: settings.integrity ?? "sha512-good",
        ...extra,
      };
    },
    async install(version, stageDir) {
      calls.install.push({ version, stageDir });
      if (settings.installError) throw settings.installError;
      const packageDir = join(stageDir, "node_modules", "rea-agents");
      fs.mkdirSync(join(packageDir, "scripts"), { recursive: true });
      fs.writeFileSync(join(packageDir, "package.json"), JSON.stringify({
        name: "rea-agents",
        version,
        bin: { rea: "scripts/rea.mjs" },
      }));
      fs.writeFileSync(join(packageDir, "scripts", "rea.mjs"), REAL_REA_SCRIPT);
      const licenseText = "MIT License\nCopyright (c) 2026 morluto\n";
      fs.writeFileSync(join(packageDir, "LICENSE"), licenseText);
      return {
        version,
        repositoryUrl: "https://github.com/morluto/rea",
        integrity: settings.integrity ?? "sha512-good",
        licensePresent: true,
        licenseText,
      };
    },
    async latestStable() {
      calls.latestStable += 1;
      if (settings.latestError) throw settings.latestError;
      return settings.latest ?? { version: REA_DEFAULT_VERSION };
    },
  };
}

function realFixture(t, config = baseRealConfig()) {
  const fx = fixture(t);
  const configFile = join(fx.base, "rea-fixture-config.json");
  const logFile = join(fx.base, "rea-fixture-log.jsonl");
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
      if (typeof process.env[key] === "string") fx.env[key] = process.env[key];
    }
  }
  fx.env.REA_FIXTURE_CONFIG = configFile;
  fx.env.REA_FIXTURE_LOG = logFile;
  const registry = makeExecutableRegistry();
  const launcher = createDefaultLauncher(fx.stateDir, { env: fx.env });
  const setConfig = (next) => fs.writeFileSync(configFile, JSON.stringify(next, null, 2));
  const readLog = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  };
  return { ...fx, configFile, logFile, registry, launcher, setConfig, readLog };
}

function listCacheFiles(stateDir) {
  const dir = join(stateDir, "local", "rea", "cache");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function markerLineCount(text, marker) {
  return text.split(/\r?\n/).filter((line) => line.trim() === marker).length;
}

function installOptions(fx, registry, launcher, extra = {}) {
  return {
    stateDir: fx.stateDir,
    env: fx.env,
    home: fx.home,
    nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh"],
    registry,
    launcher,
    ...extra,
  };
}

test("REA credit, exact version validation, semver order and Node compatibility", () => {
  assert.deepEqual(REA_CREDIT, {
    name: "Reverse Engineer Anything (REA)",
    author: "morluto and contributors",
    copyright: "Copyright (c) 2026 morluto",
    license: "MIT",
    repoUrl: "https://github.com/morluto/rea",
    licenseUrl: "https://github.com/morluto/rea/blob/main/LICENSE",
    npmPackage: "rea-agents",
    npmUrl: "https://www.npmjs.com/package/rea-agents",
  });
  assert.equal(REA_DEFAULT_VERSION, "7.2.0");
  assert.equal(REA_SUPPORTED_MAJOR, 7);
  assert.deepEqual(REA_CLIENT_IDS, ["dsh", "codex", "claude_code"]);
  assert.deepEqual(parseSemver("7.2.0"), { major: 7, minor: 2, patch: 0 });
  assert.equal(validateReaVersion("7.2.0"), "7.2.0");
  for (const bad of ["@latest", "7.2", "7.2.0-beta", "^7.2.0", "7.2.0/../../x", "v7.2.0", "", "07.2.0", null, 7]) {
    assert.throws(() => validateReaVersion(bad), /Invalid REA version/, String(bad));
  }
  assert.equal(compareSemver("7.2.0", "7.10.0"), -1);
  assert.equal(compareSemver("7.2.0", "7.2.0"), 0);
  assert.equal(compareSemver("8.0.0", "7.9.9"), 1);

  for (const version of ["24.22.1", "24.23.0", "25.0.0", "v24.22.1"]) {
    assert.equal(checkNodeCompatibility(version).ok, true, version);
  }
  for (const version of ["24.18.0", "24.22.0", "23.11.0", "20.0.0"]) {
    const result = checkNodeCompatibility(version);
    assert.equal(result.ok, false, version);
    assert.ok(result.message.includes("For Node 24, REA requires 24.22.1 or newer. Leave the Hub's private Node installation alone."));
  }
});

test("disabled REA never contacts the registry and startDueReaUpdate stays a no-op", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.enabled, false);
  assert.equal(status.activeVersion, null);
  assert.deepEqual(status.credit, REA_CREDIT);
  assert.equal(status.node.ok, true);
  assert.equal(launcher.calls.doctor.length, 0, "status never probes a missing install");

  const updated = await updateRea({ stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, env: fx.env, home: fx.home });
  assert.deepEqual(updated, { ok: true, skipped: true, reason: "disabled", message: "REA is not installed." });
  assert.equal(registry.calls.view.length + registry.calls.install.length + registry.calls.latestStable, 0);

  let spawned = 0;
  assert.equal(startDueReaUpdate({
    stateDir: fx.stateDir,
    spawnImpl: () => { spawned += 1; return { on() {}, unref() {} }; },
    env: fx.env,
  }), false);
  assert.equal(spawned, 0);

  const unmanaged = { ...defaultReaState(), enabled: true, managedBy: "user", activeVersion: "7.2.0" };
  writeReaState(fx.stateDir, unmanaged);
  assert.equal((await updateRea({ stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE })).reason, "unmanaged");
  assert.equal(startDueReaUpdate({
    stateDir: fx.stateDir,
    spawnImpl: () => { spawned += 1; return { on() {}, unref() {} }; },
  }), false);
  assert.equal(spawned, 0);
  assert.equal(registry.calls.view.length + registry.calls.install.length + registry.calls.latestStable, 0);
});

test("fresh install stages, verifies doctor/MCP/sample, keeps the license and pins the version", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const result = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", pin: true, autoUpdate: true }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.version, "7.2.0");
  assert.equal(result.activeVersion, "7.2.0");
  assert.deepEqual(result.credit, REA_CREDIT);
  assert.deepEqual(registry.calls.view, ["7.2.0"]);
  assert.equal(registry.calls.install.length, 1);
  assert.equal(launcher.calls.doctor.length, 1);
  assert.equal(launcher.calls.mcp.length, 1);
  assert.equal(launcher.calls.identify.length, 1);
  assert.equal(launcher.calls.identify[0].request.options.sample, true);

  const licenseFile = join(versionsDir(fx.stateDir), "7.2.0", "LICENSE");
  assert.ok(fs.existsSync(licenseFile));
  assert.match(fs.readFileSync(licenseFile, "utf8"), /Copyright \(c\) 2026 morluto/);

  const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.enabled, true);
  assert.equal(status.managedBy, "hub");
  assert.equal(status.activeVersion, "7.2.0");
  assert.equal(status.pinnedVersion, "7.2.0");
  assert.equal(status.autoUpdate, true);
  assert.equal(status.licensePresent, true);
  assert.deepEqual(status.installedVersions, ["7.2.0"]);
  assert.deepEqual(status.capabilities.tools, ["identify_file", "inspect_binary"]);
  assert.deepEqual(status.providers, [
    { id: "ghidra", available: false },
    { id: "radare2", available: true },
  ]);
  assert.equal(status.registrations.length, 1);
  assert.equal(status.registrations[0].client, "dsh");
  const dshFile = status.registrations[0].file;
  assert.ok(fs.readFileSync(dshFile, "utf8").includes("# agent-hub:rea"));
  assert.equal(launcher.calls.doctor.length, 1, "status with cached capabilities does not probe again");
});

test("repeated setup is idempotent and preserves existing DSH patches including Agent Hub entries", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  const original = [
    "# agent-hub:skills",
    "- insert:",
    "    - id: agent-hub-skills",
    '      name: "file:///old/dsh/skills.js"',
    "# /agent-hub:skills",
    "",
    "- id: credentials",
    "  disabled: false",
    "",
  ].join("\n");
  fs.writeFileSync(patch, original);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const options = installOptions(fx, registry, launcher, { version: "7.2.0" });
  const first = await installRea(options);
  assert.equal(first.ok, true, first.error);
  const once = fs.readFileSync(patch, "utf8");
  assert.ok(once.includes("- id: credentials\n  disabled: false"));
  assert.ok(once.includes("id: agent-hub-skills"));
  assert.match(once, /REA_VERSION: "7\.2\.0"/);
  assert.equal((once.match(/# agent-hub:rea/g) ?? []).length, 1);

  const second = await installRea(options);
  assert.equal(second.ok, true, second.error);
  const twice = fs.readFileSync(patch, "utf8");
  assert.equal(twice, once, "a repeated setup changes nothing");
  assert.equal((twice.match(/# agent-hub:rea/g) ?? []).length, 1);

  const upgrade = await installRea(installOptions(fx, registry, launcher, { version: "7.3.0" }));
  assert.equal(upgrade.ok, true, upgrade.error);
  assert.equal(upgrade.previousVersion, "7.2.0");
  const upgraded = fs.readFileSync(patch, "utf8");
  assert.equal((upgraded.match(/# agent-hub:rea/g) ?? []).length, 1);
  assert.ok(upgraded.includes("id: agent-hub-skills"), "the Agent Hub block is kept");
  assert.ok(upgraded.includes("- id: credentials\n  disabled: false"), "unrelated profile lines are kept");
  assert.match(upgraded, /REA_VERSION: "7\.3\.0"/);
  assert.ok(!upgraded.includes('REA_VERSION: "7.2.0"'));
});

test("a missing optional provider only marks that provider unavailable", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher({
    doctor: { ok: true, status: "ok", native_analysis: { available_providers: ["radare2"], unavailable_providers: ["ghidra"] } },
  });
  const result = await installRea(installOptions(fx, registry, launcher));
  assert.equal(result.ok, true, result.error);
  const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.deepEqual(status.providers.find((item) => item.id === "ghidra"), { id: "ghidra", available: false });
  assert.deepEqual(status.providers.find((item) => item.id === "radare2"), { id: "radare2", available: true });
});

test("removal removes only manager-created registrations and preserves user-managed entries and project evidence", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "headless");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  const original = "# user comment\n- id: credentials\n  disabled: false\n";
  fs.writeFileSync(patch, original);
  const claudeFile = join(fx.home, ".claude.json");
  const claudeBefore = {
    theme: "dark",
    mcpServers: {
      "user-owned": { command: "node", args: ["/user/server.js"] },
    },
  };
  fs.writeFileSync(claudeFile, JSON.stringify(claudeBefore, null, 2) + "\n");
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const evidenceFile = join(projectDir, "evidence.txt");
  fs.writeFileSync(evidenceFile, "project evidence stays\n");

  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { clients: ["dsh", "claude_code"] }));
  assert.equal(installed.ok, true, installed.error);
  assert.ok(fs.readFileSync(patch, "utf8").includes("# agent-hub:rea"));
  const claudeInstalled = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
  assert.equal(claudeInstalled.mcpServers["user-owned"].command, "node");
  assert.equal(claudeInstalled.mcpServers.rea.env.REA_MANAGED_BY, "agent-hub");

  const removed = await removeRea({ stateDir: fx.stateDir });
  assert.equal(removed.ok, true, removed.error);
  const patchAfter = fs.readFileSync(patch, "utf8");
  assert.ok(!patchAfter.includes("# agent-hub:rea"));
  assert.ok(patchAfter.includes("# user comment"));
  assert.ok(patchAfter.includes("- id: credentials\n  disabled: false"));
  const claudeAfter = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
  assert.equal(claudeAfter.theme, "dark");
  assert.equal(claudeAfter.mcpServers["user-owned"].command, "node");
  assert.equal(claudeAfter.mcpServers.rea, undefined);
  assert.equal(fs.readFileSync(evidenceFile, "utf8"), "project evidence stays\n");
  assert.equal(fs.existsSync(versionsDir(fx.stateDir)), false);
  const status = await getReaStatus({ stateDir: fx.stateDir, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.enabled, false);
  assert.equal(status.activeVersion, null);
  assert.equal(status.managedBy, "none");
  assert.deepEqual(status.registrations, []);

  // A user-managed REA server in Claude Code is not touched at all.
  const userClaude = join(fx.home, ".claude.json");
  const manual = {
    mcpServers: { rea: { command: "node", args: ["/my/rea/server.js"] } },
  };
  fs.writeFileSync(userClaude, JSON.stringify(manual, null, 2) + "\n");
  const second = await installRea(installOptions(fx, makeRegistry(), makeLauncher(), { clients: ["claude_code"] }));
  assert.equal(second.ok, true, second.error);
  assert.deepEqual(JSON.parse(fs.readFileSync(userClaude, "utf8")), manual);
  await removeRea({ stateDir: fx.stateDir });
  assert.deepEqual(JSON.parse(fs.readFileSync(userClaude, "utf8")), manual);
});

test("offline update skips cleanly without erroring and respects the daily throttle", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher));
  assert.equal(installed.ok, true, installed.error);
  registry.settings.latestError = Object.assign(new Error("getaddrinfo ENOTFOUND registry.npmjs.org"), { code: "ENOTFOUND" });
  const offline = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, now: () => Date.UTC(2026, 0, 2), env: fx.env, home: fx.home,
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.skipped, true);
  assert.equal(offline.reason, "offline");
  assert.equal(registry.calls.install.length, 1, "offline never installs");
  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.2.0");
  assert.equal(state.lastCheckAt, Date.UTC(2026, 0, 2));
  const throttled = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, now: () => Date.UTC(2026, 0, 2) + 1000, env: fx.env, home: fx.home,
  });
  assert.deepEqual(throttled, { ok: true, skipped: true, reason: "throttled", message: "REA was already checked in the last 24 hours." });
  assert.equal(registry.calls.latestStable, 1, "throttled update contacted nothing");
});

test("corrupt downloads, integrity mismatches, wrong repository and missing license keep the working version", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher));
  assert.equal(installed.ok, true, installed.error);
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const sample = join(projectDir, "sample.txt");
  fs.writeFileSync(sample, "sample stays analyzable\n");

  const cases = [
    ["corrupt download", { installError: new Error("corrupt tarball") }, "corrupt tarball"],
    ["integrity mismatch", { integrity: "sha512-good", installIntegrity: "sha512-bad" }, /integrity check failed/],
    ["wrong repository", { repoUrl: "https://github.com/attacker/rea" }, /morluto\/rea/],
    ["missing license", { license: false }, /LICENSE/],
    ["wrong staged version", { installError: new Error("The downloaded REA version is 7.9.9, expected 7.3.0.") }, /7\.9\.9/],
  ];
  let next = 0;
  for (const [label, settings, expected] of cases) {
    next += 1;
    const badVersion = `7.3.${next}`;
    const badRegistry = makeRegistry(settings);
    const result = await installRea(installOptions(fx, badRegistry, launcher, { version: badVersion }));
    assert.equal(result.ok, false, label);
    if (expected instanceof RegExp) assert.match(result.error, expected, label);
    else assert.ok(result.error.includes(expected), `${label}: ${result.error}`);
    const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
    assert.equal(status.activeVersion, "7.2.0", `${label}: working version stays active`);
    assert.ok(status.rejectedVersions.includes(badVersion), `${label}: rejected release recorded`);
    const dirs = fs.readdirSync(versionsDir(fx.stateDir)).sort();
    assert.deepEqual(dirs, ["7.2.0"], `${label}: failed staging was removed`);
    const identified = await identifyFile({
      stateDir: fx.stateDir, filePath: sample, projectDir, launcher,
      nodeVersion: COMPATIBLE_NODE,
      now: () => 1000,
    });
    assert.equal(identified.ok, true, `${label}: previous install still answers`);
    assert.equal(identified.reaVersion, "7.2.0");
  }
});

test("incompatible Node, major bumps and new provider requirements are gated cleanly", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const incompatible = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", nodeVersion: "24.18.0" }));
  assert.equal(incompatible.ok, false);
  assert.match(incompatible.error, /24\.22\.1 or newer/);
  assert.equal(registry.calls.view.length + registry.calls.install.length, 0);

  const major = await installRea(installOptions(fx, registry, launcher, { version: "8.0.0" }));
  assert.equal(major.ok, false);
  assert.equal(major.pendingReview.reason, "major");
  assert.equal(registry.calls.view.length + registry.calls.install.length, 0);

  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }));
  assert.equal(installed.ok, true, installed.error);

  registry.settings.latest = { version: "8.1.0" };
  const majorUpdate = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, now: () => Date.UTC(2026, 1, 1), env: fx.env, home: fx.home,
  });
  assert.equal(majorUpdate.ok, true);
  assert.equal(majorUpdate.reason, "review");
  assert.deepEqual(
    { version: majorUpdate.pendingReview.version, reason: majorUpdate.pendingReview.reason },
    { version: "8.1.0", reason: "major" },
  );
  assert.equal(registry.calls.install.length, 1, "a new major is not installed automatically");

  registry.settings.latest = { version: "7.3.0" };
  registry.settings.meta = { "7.3.0": { providers: ["radare2", "ghidra", "binaryninja"] } };
  const providerUpdate = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, now: () => Date.UTC(2026, 1, 2), env: fx.env, home: fx.home,
  });
  assert.equal(providerUpdate.ok, true);
  assert.equal(providerUpdate.reason, "review");
  assert.equal(providerUpdate.pendingReview.reason, "new-provider");
  assert.equal(registry.calls.install.length, 1, "a new provider requirement is not installed automatically");
  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.2.0");
  assert.equal(state.pendingReview.reason, "new-provider");
});

test("the per-install lock prevents two installs from corrupting state at once", async (t) => {
  const fx = fixture(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const registry = makeRegistry({
    installHook: async () => {
      entered();
      await gate;
    },
  });
  const launcher = makeLauncher();
  const first = installRea(installOptions(fx, registry, launcher));
  await started;
  const second = await installRea(installOptions(fx, registry, launcher));
  assert.equal(second.ok, false);
  assert.equal(second.code, "REA_LOCKED");
  release();
  const done = await first;
  assert.equal(done.ok, true, done.error);
  const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.activeVersion, "7.2.0");
  assert.deepEqual(fs.readdirSync(versionsDir(fx.stateDir)), ["7.2.0"]);
  assert.equal(fs.existsSync(join(fx.stateDir, "local", "rea", "rea.lock")), false);
  const lockResult = await withReaLock(fx.stateDir, () => "ok");
  assert.equal(lockResult, "ok");
});

test("a busy session defers activation and keeps the running version registered", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const base = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }));
  assert.equal(base.ok, true, base.error);
  const staged = await installRea(installOptions(fx, registry, launcher, { version: "7.3.0", isBusy: async () => true }));
  assert.equal(staged.ok, true, staged.error);
  assert.equal(staged.pendingActivation, "7.3.0");
  assert.equal(staged.activeVersion, "7.2.0");
  const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.activeVersion, "7.2.0");
  assert.equal(status.pendingActivation, "7.3.0");
  const registrations = status.registrations;
  assert.match(fs.readFileSync(registrations[0].file, "utf8"), /REA_VERSION: "7\.2\.0"/);

  const activated = await installRea(installOptions(fx, registry, launcher, { version: "7.3.0", isBusy: async () => false }));
  assert.equal(activated.ok, true, activated.error);
  assert.equal(activated.activeVersion, "7.3.0");
  const after = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(after.activeVersion, "7.3.0");
  assert.equal(after.pendingActivation, null);
  assert.match(fs.readFileSync(after.registrations[0].file, "utf8"), /REA_VERSION: "7\.3\.0"/);
});

test("failed activation rolls back to the previous working version and pauses retries of the rejected release", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  fs.writeFileSync(patch, "# keep my profile\n- id: credentials\n  disabled: false\n");
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }));
  assert.equal(installed.ok, true, installed.error);
  const goodPatch = fs.readFileSync(patch, "utf8");

  // A regular file where the DSH folder must be makes registration fail after activation began.
  const badDsh = join(fx.base, "not-a-folder");
  fs.writeFileSync(badDsh, "file\n");
  const failed = await installRea(installOptions(fx, registry, launcher, {
    version: "7.3.0",
    env: { ...fx.env, DSH_HOME: badDsh },
  }));
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.equal(failed.activeVersion, "7.2.0");
  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.2.0");
  assert.equal(state.enabled, true);
  assert.ok(state.rejectedVersions.includes("7.3.0"));
  assert.equal(fs.readFileSync(patch, "utf8"), goodPatch, "the working DSH registration is untouched");

  registry.settings.latest = { version: "7.3.0" };
  const paused = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, now: () => Date.UTC(2026, 2, 1), env: fx.env, home: fx.home,
  });
  assert.equal(paused.ok, true);
  assert.equal(paused.reason, "rejected");
  assert.equal(registry.calls.install.length, 2, "the rejected release is not retried automatically");

  const forced = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, force: true, now: () => Date.UTC(2026, 2, 2), env: fx.env, home: fx.home,
  });
  assert.equal(forced.ok, true, forced.error);
  assert.equal(forced.activeVersion, "7.3.0");
  assert.ok(!readReaState(fx.stateDir).rejectedVersions.includes("7.3.0"));
});

test("rollback restores the previous verified version and swaps the records", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.3.0" }))).ok, true);
  const rolled = await rollbackRea({ stateDir: fx.stateDir, launcher, env: fx.env, home: fx.home });
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(rolled.activeVersion, "7.2.0");
  assert.equal(rolled.previousVersion, "7.3.0");
  const status = await getReaStatus({ stateDir: fx.stateDir, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.activeVersion, "7.2.0");
  assert.equal(status.previousVersion, "7.3.0");
  assert.match(fs.readFileSync(status.registrations[0].file, "utf8"), /REA_VERSION: "7\.2\.0"/);
  assert.equal((await rollbackRea({ stateDir: join(fx.base, "empty"), launcher })).ok, false);
});

test("identify returns the SHA-256 hash, evidence and credit, and invalidates the cache on every key change", async (t) => {
  const fx = fixture(t);
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const target = join(projectDir, "sample.bin");
  fs.writeFileSync(target, Buffer.from("known sample bytes\n"));
  const expectedHash = createHash("sha256").update(fs.readFileSync(target)).digest("hex");
  const registry = makeRegistry();
  const launcher = makeLauncher({
    identify: (version, request) => {
      if (request?.options?.sample) {
        return { ok: true, fileType: "sample", observations: ["sample"], evidence: [] };
      }
      return {
        ok: true,
        fileType: version === "7.2.0" ? "text" : "binary",
        observations: ["starts with ASCII text"],
        evidence: [{ source: "bytes 0-10", preview: "known sample" }],
        warnings: ["one optional provider is unavailable"],
        unresolvedQuestions: ["which compiler built this?"],
        providerVersions: { rea: version, radare2: "1.0.0" },
      };
    },
  });
  assert.equal((await installRea(installOptions(fx, registry, launcher))).ok, true);
  const beforeCalls = launcher.calls.identify.length;

  const first = await identifyFile({
    stateDir: fx.stateDir, filePath: target, projectDir, options: { depth: 2, mode: "quick" }, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1000,
  });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.inputHash, expectedHash);
  assert.equal(first.filePath, fs.realpathSync(target));
  assert.equal(first.reaVersion, "7.2.0");
  assert.equal(first.fileType, "text");
  assert.deepEqual(first.observations, ["starts with ASCII text"]);
  assert.equal(first.evidence.length, 1);
  assert.deepEqual(first.warnings, ["one optional provider is unavailable"]);
  assert.deepEqual(first.unresolvedQuestions, ["which compiler built this?"]);
  assert.deepEqual(first.providerVersions, { rea: "7.2.0", radare2: "1.0.0" });
  assert.deepEqual(first.credit, REA_CREDIT);
  assert.equal(launcher.calls.identify.length, beforeCalls + 1);

  const cached = await identifyFile({
    stateDir: fx.stateDir, filePath: target, projectDir, options: { mode: "quick", depth: 2 }, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1001,
  });
  assert.equal(cached.ok, true);
  assert.equal(cached.cached, true);
  assert.equal(cached.inputHash, expectedHash);
  assert.deepEqual(cached.credit, REA_CREDIT);
  assert.equal(launcher.calls.identify.length, beforeCalls + 1, "a cache hit runs nothing");

  fs.writeFileSync(target, Buffer.from("changed sample bytes\n"));
  const changed = await identifyFile({
    stateDir: fx.stateDir, filePath: target, projectDir, options: { mode: "quick", depth: 2 }, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1002,
  });
  assert.equal(changed.cached, false);
  assert.notEqual(changed.inputHash, expectedHash);
  assert.equal(launcher.calls.identify.length, beforeCalls + 2);

  const changedOptions = await identifyFile({
    stateDir: fx.stateDir, filePath: target, projectDir, options: { mode: "deep", depth: 2 }, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1003,
  });
  assert.equal(changedOptions.cached, false);
  assert.equal(changedOptions.inputHash, changed.inputHash);
  assert.equal(launcher.calls.identify.length, beforeCalls + 3);

  const upgrade = await installRea(installOptions(fx, registry, launcher, { version: "7.3.0" }));
  assert.equal(upgrade.ok, true, upgrade.error);
  const newVersion = await identifyFile({
    stateDir: fx.stateDir, filePath: target, projectDir, options: { mode: "deep", depth: 2 }, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1004,
  });
  assert.equal(newVersion.cached, false);
  assert.equal(newVersion.reaVersion, "7.3.0");
  assert.equal(newVersion.fileType, "binary");
  assert.equal(launcher.calls.identify.length, beforeCalls + 5, "one sample check during upgrade, one identify");
  const cacheFiles = fs.readdirSync(join(fx.stateDir, "local", "rea", "cache"));
  assert.ok(cacheFiles.length >= 4);
  assert.ok(cacheFiles.every((name) => name.endsWith(".json")));

  await assert.rejects(
    () => identifyFile({ stateDir: fx.stateDir, filePath: projectDir, projectDir, launcher }),
    (error) => error.code === "REA_INVALID_FILE",
  );
  await assert.rejects(
    () => identifyFile({ stateDir: fx.stateDir, filePath: target, projectDir: join(fx.base, "other"), launcher }),
    (error) => error.code === "REA_INVALID_FILE" && /project folder does not exist|outside the project folder/.test(error.message),
  );
  const otherDir = join(fx.base, "other");
  fs.mkdirSync(otherDir, { recursive: true });
  await assert.rejects(
    () => identifyFile({ stateDir: fx.stateDir, filePath: target, projectDir: otherDir, launcher }),
    (error) => error.code === "REA_INVALID_FILE" && /outside the project folder/.test(error.message),
  );
  await assert.rejects(
    () => identifyFile({ stateDir: join(fx.base, "none"), filePath: target, projectDir, launcher }),
    (error) => error.code === "REA_NOT_INSTALLED",
  );
});

test("REA settings save preferences and startDueReaUpdate returns without spawning when not due", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const saved = await saveReaSettings({ stateDir: fx.stateDir, autoUpdate: false, pinnedVersion: "7.2.0" });
  assert.equal(saved.ok, true);
  assert.equal(saved.autoUpdate, false);
  assert.equal(saved.pinnedVersion, "7.2.0");
  assert.equal((await saveReaSettings({ stateDir: fx.stateDir, pinnedVersion: "bad" })).ok, false);
  let spawned = 0;
  const spawnImpl = () => { spawned += 1; return { once() {}, unref() {} }; };
  assert.equal(startDueReaUpdate({ stateDir: fx.stateDir, spawnImpl, env: fx.env }), false);
  assert.equal(spawned, 0, "auto-update off and pinned never start a check");
  assert.equal((await saveReaSettings({ stateDir: fx.stateDir, autoUpdate: true, pinnedVersion: null })).ok, true);
  const state = readReaState(fx.stateDir);
  state.lastCheckAt = Date.now();
  writeReaState(fx.stateDir, state);
  assert.equal(startDueReaUpdate({ stateDir: fx.stateDir, spawnImpl, env: fx.env }), false);
  assert.equal(spawned, 0, "a recent check never starts another one");
});

test("npm view parses both dotted-key and nested object JSON output offline", async () => {
  const calls = [];
  const dotted = JSON.stringify({
    version: "7.2.0",
    "engines.node": ">=24.22.1",
    "repository.url": "git+https://github.com/morluto/rea.git",
    "dist.integrity": "sha512-dotted",
  });
  const dottedRegistry = createDefaultRegistry({
    runNpm: async (args) => {
      calls.push(args);
      return { stdout: dotted, stderr: "", truncated: false };
    },
  });
  const dottedMeta = await dottedRegistry.view("7.2.0");
  assert.equal(dottedMeta.version, "7.2.0");
  assert.equal(dottedMeta.repositoryUrl, "git+https://github.com/morluto/rea.git");
  assert.equal(dottedMeta.integrity, "sha512-dotted");
  assert.equal(dottedMeta.engineNode, ">=24.22.1");
  assert.equal(dottedMeta.minNode, ">=24.22.1");
  assert.ok(calls[0].includes("engines"));
  assert.ok(calls[0].includes("repository"));
  assert.ok(calls[0].includes("dist"));
  assert.ok(!calls[0].includes("repository.url"));
  assert.ok(!calls[0].includes("dist.integrity"));

  const nestedRegistry = createDefaultRegistry({
    runNpm: async () => ({
      stdout: JSON.stringify({
        version: "7.2.0",
        engines: { node: ">=24.22.1" },
        repository: { url: "https://github.com/morluto/rea" },
        dist: { integrity: "sha512-nested" },
        providers: ["radare2", { id: "ghidra" }],
        permissions: ["network"],
        runtime: "python",
      }),
      stderr: "",
      truncated: false,
    }),
  });
  const nestedMeta = await nestedRegistry.view("7.2.0");
  assert.equal(nestedMeta.version, "7.2.0");
  assert.equal(nestedMeta.repositoryUrl, "https://github.com/morluto/rea");
  assert.equal(nestedMeta.integrity, "sha512-nested");
  assert.equal(nestedMeta.engineNode, ">=24.22.1");
  assert.equal(nestedMeta.minNode, ">=24.22.1");
  assert.deepEqual(nestedMeta.providers, ["radare2", "ghidra"]);
  assert.deepEqual(nestedMeta.permissions, ["network"]);
  assert.equal(nestedMeta.runtime, "python");
});

test("malformed and truncated REA JSON output fails cleanly and bounded", async () => {
  const badRegistry = createDefaultRegistry({
    runNpm: async () => ({ stdout: "{bad", stderr: "warning text", truncated: false }),
  });
  await assert.rejects(() => badRegistry.view("7.2.0"), /not JSON/);
  const truncatedRegistry = createDefaultRegistry({
    runNpm: async () => ({ stdout: '{"version":"7.2.0"', stderr: "", truncated: true }),
  });
  await assert.rejects(
    () => truncatedRegistry.view("7.2.0"),
    (error) => error.truncated === true && /allowed limit|truncated/i.test(error.message),
  );
  assert.throws(() => parseJsonOutput("{bad"), /not JSON/);
  assert.throws(() => parseJsonOutput('{"a":1}', { truncated: true }), (error) => error.truncated === true);
});

test("dry-run REA remove and install leave the installation and client configs untouched", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  fs.writeFileSync(patch, "# keep my profile\n- id: credentials\n  disabled: false\n");
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["dsh"] }));
  assert.equal(installed.ok, true, installed.error);
  const patchBefore = fs.readFileSync(patch, "utf8");
  const stateBefore = fs.readFileSync(join(fx.stateDir, "local", "rea", "state.json"), "utf8");
  const versionsBefore = fs.readdirSync(versionsDir(fx.stateDir)).sort();

  const removeEvents = await manage({
    action: "rea",
    reaAction: "remove",
    dryRun: true,
    stateBase: fx.stateDir,
    home: fx.home,
    env: fx.env,
  });
  assert.equal(removeEvents.at(-1).status, "planned");
  assert.match(removeEvents.at(-1).message, /Would remove REA/);
  assert.equal(fs.readFileSync(patch, "utf8"), patchBefore);
  assert.equal(fs.readFileSync(join(fx.stateDir, "local", "rea", "state.json"), "utf8"), stateBefore);
  assert.deepEqual(fs.readdirSync(versionsDir(fx.stateDir)).sort(), versionsBefore);
  assert.equal(readReaState(fx.stateDir).activeVersion, "7.2.0");

  const previewRegistry = makeRegistry();
  const previewLauncher = makeLauncher();
  const installEvents = await manage({
    action: "rea",
    reaAction: "install",
    version: "7.3.0",
    dryRun: true,
    stateBase: fx.stateDir,
    home: fx.home,
    env: fx.env,
    reaRegistry: previewRegistry,
    reaLauncher: previewLauncher,
  });
  assert.equal(installEvents.at(-1).status, "planned");
  assert.match(installEvents.at(-1).message, /Would install REA 7\.3\.0/);
  assert.equal(previewRegistry.calls.view.length + previewRegistry.calls.install.length + previewRegistry.calls.latestStable, 0);
  assert.equal(fs.readFileSync(patch, "utf8"), patchBefore);
  assert.equal(fs.readFileSync(join(fx.stateDir, "local", "rea", "state.json"), "utf8"), stateBefore);
  assert.deepEqual(fs.readdirSync(versionsDir(fx.stateDir)).sort(), versionsBefore);
});

test("a failed multi-client update restores the exact pre-operation snapshot, not an old backup", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  fs.writeFileSync(patch, "# my profile\n- id: credentials\n  disabled: false\n");
  const claudeFile = join(fx.home, ".claude.json");
  fs.writeFileSync(claudeFile, JSON.stringify({ theme: "dark" }, null, 2) + "\n");
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const first = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["dsh", "claude_code"] }));
  assert.equal(first.ok, true, first.error);
  assert.ok(readReaState(fx.stateDir).managedClients.some((item) => item.client === "dsh" && item.backup));

  fs.appendFileSync(patch, "# intervening user edit\n- id: keep-me\n  disabled: true\n");
  const goodPatch = fs.readFileSync(patch, "utf8");
  assert.match(goodPatch, /REA_VERSION: "7\.2\.0"/);
  assert.ok(goodPatch.includes("intervening user edit"));
  // The second client fails after the first client was already changed for 7.3.0.
  fs.writeFileSync(claudeFile, "{broken");
  const failed = await installRea(installOptions(fx, registry, launcher, { version: "7.3.0", clients: ["dsh", "claude_code"] }));
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  const afterPatch = fs.readFileSync(patch, "utf8");
  assert.equal(afterPatch, goodPatch);
  assert.ok(afterPatch.includes("intervening user edit"));
  assert.match(afterPatch, /REA_VERSION: "7\.2\.0"/);
  assert.equal(readReaState(fx.stateDir).activeVersion, "7.2.0");
  assert.deepEqual(fs.readdirSync(versionsDir(fx.stateDir)).sort(), ["7.2.0"]);
});

test("tampered descriptors and backup paths cannot delete or modify unrelated files", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  fs.writeFileSync(patch, "# my profile\n- id: credentials\n  disabled: false\n");
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["dsh"] }))).ok, true);
  const outsideBackup = join(fx.base, "unrelated.bak");
  fs.writeFileSync(outsideBackup, "do not delete this backup\n");
  const outsideConfig = join(fx.base, "outside.yml");
  fs.writeFileSync(outsideConfig, "do not modify this config\n");
  const stateFile = join(fx.stateDir, "local", "rea", "state.json");
  const state = readReaState(fx.stateDir);
  state.managedClients[0].backup = outsideBackup;
  state.managedClients.push({
    client: "dsh", profile: "default", file: outsideConfig, root: fx.env.DSH_HOME, created: false, backup: null,
  });
  writeReaState(fx.stateDir, state);
  const removed = await removeRea({ stateDir: fx.stateDir });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(fs.readFileSync(outsideBackup, "utf8"), "do not delete this backup\n");
  assert.equal(fs.readFileSync(outsideConfig, "utf8"), "do not modify this config\n");
  assert.ok(!fs.readFileSync(patch, "utf8").includes("# agent-hub:rea"));

  // A tampered client id is dropped when the state file is read.
  const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  raw.managedClients = [{ client: "evil", file: outsideConfig }];
  fs.writeFileSync(stateFile, JSON.stringify(raw));
  assert.deepEqual(readReaState(fx.stateDir).managedClients, []);
});

test("writeReaState failure restores client registrations during install and rollback", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  const original = "# original profile\n- id: credentials\n  disabled: false\n";
  fs.writeFileSync(patch, original);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const failingWrite = () => { throw new Error("disk full"); };
  const failedInstall = await installRea(installOptions(fx, registry, launcher, {
    version: "7.2.0", clients: ["dsh"], writeState: failingWrite,
  }));
  assert.equal(failedInstall.ok, false);
  assert.equal(failedInstall.rolledBack, true);
  assert.match(failedInstall.error, /disk full/);
  assert.equal(fs.readFileSync(patch, "utf8"), original);
  assert.equal(fs.existsSync(join(versionsDir(fx.stateDir), "7.2.0")), false);
  assert.equal(fs.existsSync(join(fx.stateDir, "local", "rea", "state.json")), false);

  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["dsh"] }))).ok, true);
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.3.0", clients: ["dsh"] }))).ok, true);
  assert.match(fs.readFileSync(patch, "utf8"), /REA_VERSION: "7\.3\.0"/);
  const failedRollback = await rollbackRea({
    stateDir: fx.stateDir, launcher, env: fx.env, home: fx.home, writeState: failingWrite,
  });
  assert.equal(failedRollback.ok, false);
  assert.equal(failedRollback.rolledBack, true);
  assert.match(failedRollback.error, /disk full/);
  assert.equal(readReaState(fx.stateDir).activeVersion, "7.3.0");
  assert.match(fs.readFileSync(patch, "utf8"), /REA_VERSION: "7\.3\.0"/);
});

test("post-staging doctor providers and permissions changes are gated into pendingReview", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const baseLauncher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, baseLauncher, { version: "7.2.0" }))).ok, true);
  const expandedLauncher = makeLauncher({
    doctor: {
      ok: true,
      status: "ok",
      native_analysis: { available_providers: ["radare2", "binaryninja"], unavailable_providers: ["ghidra"] },
    },
  });
  const gated = await installRea(installOptions(fx, registry, expandedLauncher, { version: "7.3.0" }));
  assert.equal(gated.ok, true, gated.error);
  assert.equal(gated.skipped, true);
  assert.equal(gated.reason, "review");
  assert.equal(gated.pendingReview.reason, "new-provider");
  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.2.0");
  assert.equal(state.pendingReview.reason, "new-provider");
  assert.deepEqual(fs.readdirSync(versionsDir(fx.stateDir)).sort(), ["7.2.0"]);
  assert.match(fs.readFileSync(state.managedClients[0].file, "utf8"), /REA_VERSION: "7\.2\.0"/);
});

test("staged activation happens when idle and preserves autoUpdate and pinnedVersion", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", autoUpdate: false }))).ok, true);
  const staged = await installRea(installOptions(fx, registry, launcher, { version: "7.3.0", isBusy: async () => true }));
  assert.equal(staged.pendingActivation, "7.3.0");
  assert.equal(readReaState(fx.stateDir).autoUpdate, false);
  registry.settings.latest = { version: "7.3.0" };
  const activated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, isBusy: async () => false,
    now: () => Date.UTC(2026, 4, 1), env: fx.env, home: fx.home,
  });
  assert.equal(activated.ok, true, activated.error);
  assert.equal(activated.activated, true);
  assert.equal(activated.activeVersion, "7.3.0");
  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.3.0");
  assert.equal(state.pendingActivation, null);
  assert.equal(state.autoUpdate, false);
  assert.equal(state.pinnedVersion, null);
  assert.match(fs.readFileSync(state.managedClients[0].file, "utf8"), /REA_VERSION: "7\.3\.0"/);
});

test("updateRea re-validates fresh state under the lock and preserves fresh preferences", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry({ latest: { version: "7.3.0" } });
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const originalLatest = registry.latestStable.bind(registry);
  registry.latestStable = async (...args) => {
    const state = readReaState(fx.stateDir);
    state.autoUpdate = false;
    state.pinnedVersion = "7.2.0";
    writeReaState(fx.stateDir, state);
    return originalLatest(...args);
  };
  const skipped = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    now: () => Date.UTC(2026, 5, 1), env: fx.env, home: fx.home,
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, "auto-update-off");
  assert.equal(registry.calls.install.length, 1);

  // An explicit force update keeps the fresh pin and auto-update choice instead of overwriting them.
  const forced = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE, force: true,
    now: () => Date.UTC(2026, 5, 2), env: fx.env, home: fx.home,
  });
  assert.equal(forced.ok, true, forced.error);
  assert.equal(forced.activeVersion, "7.3.0");
  const after = readReaState(fx.stateDir);
  assert.equal(after.pinnedVersion, "7.2.0");
  assert.equal(after.autoUpdate, false);
});

test("user-managed Codex registration stays skipped across install, update and rollback", async (t) => {
  const fx = fixture(t);
  const codexDir = join(fx.home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexFile = join(codexDir, "config.toml");
  const foreign = '[mcp_servers.rea]\ncommand = "node"\nargs = ["/user/rea.js"]\n';
  fs.writeFileSync(codexFile, foreign);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["codex"] }));
  assert.equal(installed.ok, true, installed.error);
  assert.equal(fs.readFileSync(codexFile, "utf8"), foreign);
  const status = await getReaStatus({ stateDir: fx.stateDir, env: fx.env, home: fx.home, launcher, nodeVersion: COMPATIBLE_NODE });
  assert.equal(status.registrations.find((item) => item.client === "codex").skipped, true);

  registry.settings.latest = { version: "7.3.0" };
  const updated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    now: () => Date.UTC(2026, 6, 1), env: fx.env, home: fx.home,
  });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.activeVersion, "7.3.0");
  assert.equal(fs.readFileSync(codexFile, "utf8"), foreign);
  const rolled = await rollbackRea({ stateDir: fx.stateDir, launcher, env: fx.env, home: fx.home });
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(rolled.activeVersion, "7.2.0");
  assert.equal(fs.readFileSync(codexFile, "utf8"), foreign);
  const after = readReaState(fx.stateDir);
  assert.equal(after.managedClients.find((item) => item.client === "codex").skipped, true);
});

test("removeRea partial failure keeps the failed registration, its backup and the active version", async (t) => {
  const fx = fixture(t);
  const profileDir = join(fx.env.DSH_HOME, "profiles", "desktop");
  fs.mkdirSync(profileDir, { recursive: true });
  const patch = join(profileDir, "cordis.patch.yml");
  fs.writeFileSync(patch, "# profile\n- id: credentials\n  disabled: false\n");
  const claudeFile = join(fx.home, ".claude.json");
  fs.writeFileSync(claudeFile, JSON.stringify({ theme: "dark" }, null, 2) + "\n");
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["dsh", "claude_code"] }));
  assert.equal(installed.ok, true, installed.error);
  const stateBefore = readReaState(fx.stateDir);
  const claudeDescriptor = stateBefore.managedClients.find((item) => item.client === "claude_code");
  assert.ok(claudeDescriptor.backup && fs.existsSync(claudeDescriptor.backup));
  fs.writeFileSync(claudeFile, "{not valid json");
  const removed = await removeRea({ stateDir: fx.stateDir, env: fx.env, home: fx.home });
  assert.equal(removed.ok, false);
  assert.equal(removed.partial, true);
  assert.ok(removed.failedClients.some((item) => item.client === "claude_code"));
  const stateAfter = readReaState(fx.stateDir);
  assert.equal(stateAfter.activeVersion, "7.2.0");
  assert.ok(stateAfter.managedClients.some((item) => item.client === "claude_code"));
  assert.ok(stateAfter.lastError);
  assert.ok(fs.existsSync(join(versionsDir(fx.stateDir), "7.2.0")));
  assert.ok(fs.existsSync(claudeDescriptor.backup));
  assert.equal(fs.readFileSync(claudeFile, "utf8"), "{not valid json");
  assert.ok(!fs.readFileSync(patch, "utf8").includes("# agent-hub:rea"));
});

test("checkReaUpdate is read-only and every REA action returns a clear message", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry({ latest: { version: "7.3.0" } });
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }));
  assert.equal(installed.ok, true, installed.error);
  assert.equal(typeof installed.message, "string");
  assert.ok(installed.message.length > 0);
  const stateFile = join(fx.stateDir, "local", "rea", "state.json");
  const before = fs.readFileSync(stateFile, "utf8");
  const checked = await checkReaUpdate({
    stateDir: fx.stateDir, registry, nodeVersion: COMPATIBLE_NODE, now: () => Date.UTC(2026, 7, 1),
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.checked, true);
  assert.equal(checked.activeVersion, "7.2.0");
  assert.equal(checked.latestVersion, "7.3.0");
  assert.equal(checked.updateAvailable, true);
  assert.equal(checked.pendingReview, null);
  assert.equal(typeof checked.message, "string");
  assert.match(checked.message, /7\.3\.0/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), before, "check never writes state");
  assert.equal(registry.calls.install.length, 1, "check never installs");

  const updated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    now: () => Date.UTC(2026, 7, 2), env: fx.env, home: fx.home,
  });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(typeof updated.message, "string");
  assert.match(updated.message, /Updated REA/);
  const rolled = await rollbackRea({ stateDir: fx.stateDir, launcher, env: fx.env, home: fx.home });
  assert.equal(typeof rolled.message, "string");
  const saved = await saveReaSettings({ stateDir: fx.stateDir, autoUpdate: false, pinnedVersion: "7.2.0" });
  assert.equal(typeof saved.message, "string");
  assert.match(saved.message, /Saved REA settings/);
  const removed = await removeRea({ stateDir: fx.stateDir, env: fx.env, home: fx.home });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(typeof removed.message, "string");
  assert.match(removed.message, /Removed REA/);
});

test("a fresh busy install activates staged preferences when sessions go idle", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const staged = await installRea(installOptions(fx, registry, launcher, {
    version: "7.2.0",
    pin: true,
    autoUpdate: false,
    clients: ["dsh"],
    isBusy: async () => true,
  }));
  assert.equal(staged.ok, true, staged.error);
  assert.equal(staged.staged, true);
  assert.equal(staged.pendingActivation, "7.2.0");
  assert.equal(staged.activeVersion, null);
  assert.equal(registry.calls.install.length, 1);

  const beforeActivation = readReaState(fx.stateDir);
  assert.equal(beforeActivation.enabled, false);
  assert.equal(beforeActivation.managedBy, "none");
  assert.equal(beforeActivation.pendingActivation, "7.2.0");
  assert.deepEqual(beforeActivation.pendingInstall, {
    version: "7.2.0", pin: true, preservePinning: false, autoUpdate: false, clients: ["dsh"],
  });

  const spawnCalls = [];
  const spawnImpl = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    return { once() {}, unref() {} };
  };
  assert.equal(startDueReaUpdate({
    stateDir: fx.stateDir, spawnImpl, env: fx.env, isBusy: () => true,
  }), false);
  assert.equal(spawnCalls.length, 0, "a busy session never starts the staged activation");
  assert.equal(startDueReaUpdate({
    stateDir: fx.stateDir, spawnImpl, env: fx.env, isBusy: () => false,
  }), true);
  assert.equal(spawnCalls.length, 1);
  assert.match(spawnCalls[0].args[0], /bin[\\/]updater\.js$/);
  assert.deepEqual(spawnCalls[0].args.slice(-2), ["rea", "update"]);

  const activated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    isBusy: async () => false, env: fx.env, home: fx.home, now: () => Date.UTC(2026, 8, 1),
  });
  assert.equal(activated.ok, true, activated.error);
  assert.equal(activated.activated, true);
  assert.equal(activated.activeVersion, "7.2.0");
  assert.equal(registry.calls.install.length, 1, "activation never reinstalls the staged package");

  const state = readReaState(fx.stateDir);
  assert.equal(state.enabled, true);
  assert.equal(state.managedBy, "hub");
  assert.equal(state.activeVersion, "7.2.0");
  assert.equal(state.pinnedVersion, "7.2.0");
  assert.equal(state.autoUpdate, false);
  assert.equal(state.pendingActivation, null);
  assert.equal(state.pendingInstall, null);
  assert.ok(state.managedClients.some((item) => item.client === "dsh"));
  const dshFile = state.managedClients.find((item) => item.client === "dsh").file;
  assert.match(fs.readFileSync(dshFile, "utf8"), /REA_VERSION: "7\.2\.0"/);
});

test("settings saved after a busy staged install override pendingInstall preferences", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const staged = await installRea(installOptions(fx, registry, launcher, {
    version: "7.3.0",
    pin: true,
    autoUpdate: false,
    isBusy: async () => true,
  }));
  assert.equal(staged.ok, true, staged.error);
  assert.equal(staged.pendingActivation, "7.3.0");
  const saved = await saveReaSettings({ stateDir: fx.stateDir, autoUpdate: true, pinnedVersion: null });
  assert.equal(saved.ok, true, saved.error);

  const activated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    isBusy: async () => false, env: fx.env, home: fx.home, now: () => Date.UTC(2026, 8, 2),
  });
  assert.equal(activated.ok, true, activated.error);
  assert.equal(activated.activated, true);
  assert.equal(activated.activeVersion, "7.3.0");
  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.3.0");
  assert.equal(state.autoUpdate, true, "the newer automatic update setting wins");
  assert.equal(state.pinnedVersion, null, "the newer unpinned setting wins");
});

test("an explicit idle install clears superseded pendingActivation and pendingInstall", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const staged = await installRea(installOptions(fx, registry, launcher, {
    version: "7.3.0", isBusy: async () => true,
  }));
  assert.equal(staged.pendingActivation, "7.3.0");
  const explicit = await installRea(installOptions(fx, registry, launcher, { version: "7.4.0" }));
  assert.equal(explicit.ok, true, explicit.error);
  assert.equal(explicit.activeVersion, "7.4.0");
  const state = readReaState(fx.stateDir);
  assert.equal(state.pendingActivation, null);
  assert.equal(state.pendingInstall, null);
  assert.equal(state.activeVersion, "7.4.0");

  registry.settings.latest = { version: "7.3.0" };
  const updated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    isBusy: async () => false, env: fx.env, home: fx.home, now: () => Date.UTC(2026, 8, 3),
  });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.upToDate, true);
  assert.equal(updated.activeVersion, "7.4.0");
  assert.equal(readReaState(fx.stateDir).activeVersion, "7.4.0");
  assert.equal(registry.calls.install.length, 3, "the superseded 7.3.0 is not installed again");
});

test("staged activation refuses an incompatible Node.js before running verification", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const staged = await installRea(installOptions(fx, registry, launcher, {
    version: "7.3.0", isBusy: async () => true,
  }));
  assert.equal(staged.pendingActivation, "7.3.0");
  const doctorCalls = launcher.calls.doctor.length;
  const mcpCalls = launcher.calls.mcp.length;
  const identifyCalls = launcher.calls.identify.length;

  const result = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: "24.18.0",
    isBusy: async () => false, env: fx.env, home: fx.home, now: () => Date.UTC(2026, 8, 4),
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "incompatible-node");
  assert.equal(result.pendingActivation, "7.3.0");
  assert.equal(result.activeVersion, "7.2.0");
  assert.equal(launcher.calls.doctor.length, doctorCalls, "doctor is not invoked for an incompatible Node");
  assert.equal(launcher.calls.mcp.length, mcpCalls, "MCP verification is not invoked for an incompatible Node");
  assert.equal(launcher.calls.identify.length, identifyCalls, "sample verification is not invoked for an incompatible Node");
  const state = readReaState(fx.stateDir);
  assert.equal(state.pendingActivation, "7.3.0");
  assert.equal(state.activeVersion, "7.2.0");
});

test("minNode requirements gate checkReaUpdate and updateRea with exact runtime review messages", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  registry.settings.latest = { version: "7.3.0" };

  const cases = [
    { spec: ">=26", detail: "REA 7.3.0 needs Node.js 26 or newer." },
    { spec: ">=26.0.0", detail: "REA 7.3.0 needs Node.js 26.0.0 or newer." },
    { spec: ">=25.1", detail: "REA 7.3.0 needs Node.js 25.1 or newer." },
    {
      spec: ">=20 <24",
      detail: 'REA 7.3.0 specifies Node.js requirement ">=20 <24", which needs review.',
    },
  ];
  let day = 1;
  for (const { spec, detail } of cases) {
    registry.settings.meta = { "7.3.0": { minNode: spec } };
    const now = () => Date.UTC(2026, 9, day);
    const checked = await checkReaUpdate({
      stateDir: fx.stateDir, registry, nodeVersion: "24.22.1", now,
    });
    assert.equal(checked.ok, true, spec);
    assert.equal(checked.checked, true, spec);
    assert.equal(checked.updateAvailable, true, spec);
    assert.equal(checked.pendingReview?.reason, "runtime", spec);
    assert.equal(checked.pendingReview?.detail, detail, spec);

    const updated = await updateRea({
      stateDir: fx.stateDir, registry, launcher, nodeVersion: "24.22.1",
      isBusy: async () => false, env: fx.env, home: fx.home, now: () => Date.UTC(2026, 9, day),
    });
    assert.equal(updated.ok, true, spec);
    assert.equal(updated.skipped, true, spec);
    assert.equal(updated.reason, "review", spec);
    assert.equal(updated.pendingReview?.reason, "runtime", spec);
    assert.equal(updated.pendingReview?.detail, detail, spec);
    assert.equal(readReaState(fx.stateDir).activeVersion, "7.2.0", spec);
    day += 2;
  }
  assert.equal(registry.calls.install.length, 1, "runtime reviews never install the release");

  registry.settings.meta = { "7.3.0": { minNode: ">=24.22.1" } };
  const compatibleCheck = await checkReaUpdate({
    stateDir: fx.stateDir, registry, nodeVersion: "24.22.1", now: () => Date.UTC(2026, 9, day),
  });
  assert.equal(compatibleCheck.ok, true);
  assert.equal(compatibleCheck.updateAvailable, true);
  assert.equal(compatibleCheck.pendingReview, null);
  const compatibleUpdate = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: "24.22.1",
    isBusy: async () => false, env: fx.env, home: fx.home, now: () => Date.UTC(2026, 9, day),
  });
  assert.equal(compatibleUpdate.ok, true, compatibleUpdate.error);
  assert.equal(compatibleUpdate.pendingReview ?? null, null);
  assert.equal(compatibleUpdate.activeVersion, "7.3.0");
});

test("identify refuses an incompatible Node.js on cold and warm caches without launching REA", async (t) => {
  const fx = fixture(t);
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const coldFile = join(projectDir, "cold.bin");
  const warmFile = join(projectDir, "warm.bin");
  fs.writeFileSync(coldFile, "cold sample\n");
  fs.writeFileSync(warmFile, "warm sample\n");
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const baselineCalls = launcher.calls.identify.length;

  await assert.rejects(
    () => identifyFile({
      stateDir: fx.stateDir, filePath: coldFile, projectDir, launcher,
      nodeVersion: "24.18.0", now: () => 1000,
    }),
    (error) => error.code === "REA_NODE_INCOMPATIBLE" && /24\.22\.1/.test(error.message),
  );
  assert.equal(launcher.calls.identify.length, baselineCalls, "a cold cache still never launches REA");

  const warm = await identifyFile({
    stateDir: fx.stateDir, filePath: warmFile, projectDir, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1001,
  });
  assert.equal(warm.cached, false);
  assert.equal(launcher.calls.identify.length, baselineCalls + 1);
  await assert.rejects(
    () => identifyFile({
      stateDir: fx.stateDir, filePath: warmFile, projectDir, launcher,
      nodeVersion: "24.18.0", now: () => 1002,
    }),
    (error) => error.code === "REA_NODE_INCOMPATIBLE",
  );
  assert.equal(launcher.calls.identify.length, baselineCalls + 1, "a warm cache still refuses an incompatible Node");

  const coldCommand = await runReaCommand({
    stateDir: fx.stateDir, action: "identify", filePath: coldFile, projectDir,
    nodeVersion: "24.18.0", launcher, env: fx.env, home: fx.home, now: () => 1003,
  });
  assert.equal(coldCommand.at(-1).result.ok, false);
  assert.equal(coldCommand.at(-1).result.code, "REA_NODE_INCOMPATIBLE");
  assert.equal(coldCommand.at(-1).status, "warning");
  assert.equal(launcher.calls.identify.length, baselineCalls + 1);

  assert.equal((await identifyFile({
    stateDir: fx.stateDir, filePath: coldFile, projectDir, launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 1004,
  })).ok, true);
  assert.equal(launcher.calls.identify.length, baselineCalls + 2);
  const warmCommand = await runReaCommand({
    stateDir: fx.stateDir, action: "identify", filePath: coldFile, projectDir,
    nodeVersion: "24.18.0", launcher, env: fx.env, home: fx.home, now: () => 1005,
  });
  assert.equal(warmCommand.at(-1).result.ok, false);
  assert.equal(warmCommand.at(-1).result.code, "REA_NODE_INCOMPATIBLE");
  assert.equal(launcher.calls.identify.length, baselineCalls + 2, "the CLI command never launches REA on an incompatible Node");
});

test("status reports a previous version and settings --pin targets the active version or refuses", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const fresh = await runReaCommand({
    stateDir: fx.stateDir, action: "status", nodeVersion: COMPATIBLE_NODE,
    launcher, env: fx.env, home: fx.home,
  });
  assert.equal(fresh.some((item) => /Previous REA version ready for rollback/.test(item.message)), false);

  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.3.0" }))).ok, true);
  const events = await runReaCommand({
    stateDir: fx.stateDir, action: "status", nodeVersion: COMPATIBLE_NODE,
    launcher, env: fx.env, home: fx.home,
  });
  const previousLine = events.find((item) => item.message === "Previous REA version ready for rollback: 7.2.0.");
  assert.ok(previousLine, "the previous working version is shown");
  assert.equal(previousLine.status, "info");

  const pinned = await runReaCommand({
    stateDir: fx.stateDir, action: "settings", pin: true, nodeVersion: COMPATIBLE_NODE,
    env: fx.env, home: fx.home,
  });
  assert.equal(pinned.at(-1).result.ok, true);
  assert.equal(pinned.at(-1).result.pinnedVersion, "7.3.0");
  assert.equal(readReaState(fx.stateDir).pinnedVersion, "7.3.0");

  const missing = fixture(t);
  const refused = await runReaCommand({
    stateDir: missing.stateDir, action: "settings", pin: true, nodeVersion: COMPATIBLE_NODE,
    env: missing.env, home: missing.home,
  });
  assert.equal(refused.at(-1).result.ok, false);
  assert.match(refused.at(-1).message, /Install REA or pass --version X\.Y\.Z before pinning\./);
  assert.equal(readReaState(missing.stateDir).pinnedVersion, null);
});

test("updater CLI lists REA settings, rejects unknown REA actions and sets exit codes", async (t) => {
  const { cli } = await import("../../bin/updater.js");
  const fx = fixture(t);
  const savedEnv = {
    AGENT_HUB_STATE_DIR: process.env.AGENT_HUB_STATE_DIR,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
  };
  const savedExitCode = process.exitCode;
  const lines = [];
  t.mock.method(console, "log", (...args) => { lines.push(args.join(" ")); });
  try {
    process.env.AGENT_HUB_STATE_DIR = fx.stateDir;
    process.env.USERPROFILE = fx.home;
    process.env.HOME = fx.home;
    process.exitCode = undefined;

    await cli(["--help"]);
    const help = lines.join("\n");
    assert.match(help, /rea \[status\|check\|install .*settings \[--version X\.Y\.Z\]/);
    assert.match(help, /settings \[--version X\.Y\.Z\] \[--pin\] \[--auto-update on\|off\]/);
    await assert.rejects(
      () => cli(["rea", "bogus"]),
      /Use agent-hub rea status, check, install, update, rollback, remove, settings or identify <file>\./,
    );
    await assert.rejects(() => cli(["rea", "identify"]), /Use agent-hub rea identify <file>\./);
    await assert.rejects(
      () => cli(["rea", "install", "--auto-update", "sometimes"]),
      /Use --auto-update on or --auto-update off\./,
    );
    await assert.rejects(
      () => cli(["variant", "js", "--version", "7.2.0"]),
      /--version only works with agent-hub rea\./,
    );

    await cli(["rea", "status"]);
    assert.equal(process.exitCode, undefined, "a successful REA status leaves the exit code unset");

    await cli(["rea", "settings", "--pin"]);
    assert.equal(process.exitCode, 1, "a refused REA settings pin sets exit code 1");
    process.exitCode = undefined;

    await cli(["rea", "identify", join(fx.base, "missing-file")]);
    assert.equal(process.exitCode, 1, "a failed REA command sets exit code 1");
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedExitCode === undefined) process.exitCode = undefined;
    else process.exitCode = savedExitCode;
  }
});

test("managed Codex registration handles install, idempotent reinstall, update, rollback and removal", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const codexFile = join(fx.home, ".codex", "config.toml");
  const options = installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["codex"] });

  const installed = await installRea(options);
  assert.equal(installed.ok, true, installed.error);
  const initial = fs.readFileSync(codexFile, "utf8");
  assert.match(initial, /^# agent-hub:rea\n\[mcp_servers\.rea\]\n/);
  assert.ok(initial.includes('args = ["/fake/rea-7.2.0.js"]'));
  assert.ok(initial.includes('REA_VERSION = "7.2.0"'));
  assert.equal(markerLineCount(initial, "# agent-hub:rea"), 1);
  assert.equal(markerLineCount(initial, "# /agent-hub:rea"), 1);

  const repeated = await installRea(options);
  assert.equal(repeated.ok, true, repeated.error);
  assert.equal(fs.readFileSync(codexFile, "utf8"), initial, "reinstalling the same version changes nothing");
  assert.equal(readReaState(fx.stateDir).managedClients.filter((item) => item.client === "codex").length, 1);

  registry.settings.latest = { version: "7.3.0" };
  const updated = await updateRea({
    stateDir: fx.stateDir, registry, launcher, nodeVersion: COMPATIBLE_NODE,
    now: () => Date.UTC(2026, 6, 1), env: fx.env, home: fx.home,
  });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.activeVersion, "7.3.0");
  const upgraded = fs.readFileSync(codexFile, "utf8");
  assert.equal(markerLineCount(upgraded, "# agent-hub:rea"), 1);
  assert.equal(markerLineCount(upgraded, "# /agent-hub:rea"), 1);
  assert.ok(upgraded.includes('args = ["/fake/rea-7.3.0.js"]'));
  assert.ok(upgraded.includes('REA_VERSION = "7.3.0"'));
  assert.ok(!upgraded.includes('REA_VERSION = "7.2.0"'));

  const rolled = await rollbackRea({ stateDir: fx.stateDir, launcher, env: fx.env, home: fx.home });
  assert.equal(rolled.ok, true, rolled.error);
  assert.equal(rolled.activeVersion, "7.2.0");
  assert.equal(rolled.previousVersion, "7.3.0");
  const afterRollback = fs.readFileSync(codexFile, "utf8");
  assert.equal(markerLineCount(afterRollback, "# agent-hub:rea"), 1);
  assert.equal(markerLineCount(afterRollback, "# /agent-hub:rea"), 1);
  assert.ok(afterRollback.includes('args = ["/fake/rea-7.2.0.js"]'));
  assert.ok(afterRollback.includes('REA_VERSION = "7.2.0"'));
  assert.ok(!afterRollback.includes('REA_VERSION = "7.3.0"'));

  const removed = await removeRea({ stateDir: fx.stateDir, env: fx.env, home: fx.home });
  assert.equal(removed.ok, true, removed.error);
  assert.deepEqual(removed.removed.map((item) => item.client), ["codex"]);
  const codexAfter = fs.existsSync(codexFile) ? fs.readFileSync(codexFile, "utf8") : "";
  assert.ok(!codexAfter.includes("# agent-hub:rea"));
  assert.ok(!codexAfter.includes("[mcp_servers.rea]"));
  assert.equal(codexAfter.trim(), "");
  const state = readReaState(fx.stateDir);
  assert.equal(state.enabled, false);
  assert.equal(state.activeVersion, null);
  assert.deepEqual(state.managedClients, []);
  const status = await getReaStatus({ stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE });
  assert.deepEqual(status.registrations, []);
});

test("legacy managed Codex block with the old marker line is upgraded and removed, never skipped as foreign", async (t) => {
  const fx = fixture(t);
  const codexDir = join(fx.home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const codexFile = join(codexDir, "config.toml");
  const legacy = [
    "# user settings",
    'model = "gpt-5"',
    "",
    "# agent-hub:rea",
    "# agent-hub:rea managed entry",
    "[mcp_servers.rea]",
    'command = "node"',
    'args = ["/old/rea.js"]',
    "",
    "[mcp_servers.rea.env]",
    'REA_MANAGED_BY = "agent-hub"',
    'REA_VERSION = "7.1.0"',
    "# /agent-hub:rea",
    "",
  ].join("\n");
  fs.writeFileSync(codexFile, legacy);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  const installed = await installRea(installOptions(fx, registry, launcher, { version: "7.2.0", clients: ["codex"] }));
  assert.equal(installed.ok, true, installed.error);

  const upgraded = fs.readFileSync(codexFile, "utf8");
  assert.ok(upgraded.includes("# user settings"));
  assert.ok(upgraded.includes('model = "gpt-5"'));
  assert.equal(markerLineCount(upgraded, "# agent-hub:rea"), 1, "only the real opening marker remains");
  assert.equal(markerLineCount(upgraded, "# /agent-hub:rea"), 1);
  assert.equal(markerLineCount(upgraded, "# agent-hub:rea managed entry"), 0, "the legacy marker line is replaced");
  assert.ok(upgraded.includes('args = ["/fake/rea-7.2.0.js"]'));
  assert.ok(upgraded.includes('REA_VERSION = "7.2.0"'));
  assert.ok(!upgraded.includes('REA_VERSION = "7.1.0"'));
  assert.ok(!upgraded.includes("/old/rea.js"));
  const status = await getReaStatus({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, launcher, nodeVersion: COMPATIBLE_NODE,
  });
  const registration = status.registrations.find((item) => item.client === "codex");
  assert.ok(registration, "the Codex registration is managed");
  assert.equal(registration.skipped, false, "the legacy managed entry is not treated as foreign");

  const removed = await removeRea({ stateDir: fx.stateDir, env: fx.env, home: fx.home });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(fs.existsSync(codexFile), true, "the pre-existing user config is kept");
  const after = fs.readFileSync(codexFile, "utf8");
  assert.ok(after.includes("# user settings"));
  assert.ok(after.includes('model = "gpt-5"'));
  assert.ok(!after.includes("[mcp_servers.rea]"));
  assert.equal(markerLineCount(after, "# agent-hub:rea"), 0);
  assert.equal(markerLineCount(after, "# /agent-hub:rea"), 0);
});

test("the real default launcher resolves the mcp argument into DSH, Codex and Claude Code configs", async (t) => {
  const fx = realFixture(t);
  const installed = await installRea({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh", "codex", "claude_code"], version: "7.2.0", registry: fx.registry, launcher: fx.launcher,
  });
  assert.equal(installed.ok, true, installed.error);
  const resolved = fx.launcher.resolve("7.2.0");
  assert.equal(resolved.command, process.execPath);
  assert.equal(resolved.args.length, 2);
  assert.match(resolved.args[0], /node_modules[\\/]rea-agents[\\/]scripts[\\/]rea\.mjs$/);
  assert.equal(resolved.args[1], "mcp");
  const scriptPath = resolved.args[0];

  const state = readReaState(fx.stateDir);
  const dshFile = state.managedClients.find((item) => item.client === "dsh").file;
  const codexFile = state.managedClients.find((item) => item.client === "codex").file;
  const claudeFile = state.managedClients.find((item) => item.client === "claude_code").file;
  assert.equal(dshFile, join(fx.env.DSH_HOME, "cordis.patch.yml"));
  assert.equal(codexFile, join(fx.home, ".codex", "config.toml"));
  assert.equal(claudeFile, join(fx.home, ".claude.json"));

  const dshText = fs.readFileSync(dshFile, "utf8");
  assert.ok(dshText.includes(`- ${JSON.stringify(scriptPath)}`), "DSH gets the resolved script path");
  assert.ok(dshText.includes('- "mcp"'), "DSH gets mcp as the argument");
  assert.ok(dshText.indexOf(JSON.stringify(scriptPath)) < dshText.indexOf('- "mcp"'));

  const codexText = fs.readFileSync(codexFile, "utf8");
  assert.ok(codexText.includes(`command = ${JSON.stringify(process.execPath)}`));
  assert.ok(codexText.includes(`args = [${JSON.stringify(scriptPath)}, "mcp"]`), "Codex gets mcp as the argument");

  const claude = JSON.parse(fs.readFileSync(claudeFile, "utf8"));
  assert.equal(claude.mcpServers.rea.command, process.execPath);
  assert.deepEqual(claude.mcpServers.rea.args, [scriptPath, "mcp"], "Claude Code gets mcp as the argument");
  assert.deepEqual(claude.mcpServers.rea.env, { REA_MANAGED_BY: "agent-hub", REA_VERSION: "7.2.0" });
});

test("the real default launcher accepts an exit-1 doctor report, normalizes provider inspections and reads the runtime", async (t) => {
  const fx = realFixture(t);
  const installed = await installRea({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh"], version: "7.2.0", registry: fx.registry, launcher: fx.launcher,
  });
  assert.equal(installed.ok, true, installed.error);

  const state = readReaState(fx.stateDir);
  assert.equal(state.activeVersion, "7.2.0");
  assert.deepEqual(state.providers, [
    { id: "ghidra", available: false },
    { id: "jadx", available: true },
    { id: "radare2", available: false },
  ]);
  assert.deepEqual(state.capabilities.tools, ["identify_file", "inspect_binary"]);
  assert.deepEqual(state.capabilities.providers, ["ghidra", "jadx", "radare2"]);
  assert.deepEqual(state.capabilities.availableProviders, ["jadx"]);
  assert.equal(state.capabilities.runtime, "node");
  assert.equal(state.capabilities.doctorOk, true);
  assert.ok(fx.readLog().some((entry) => entry.command === "doctor" && entry.args.join(" ") === "doctor --json"));

  const report = await fx.launcher.doctor("7.2.0");
  assert.equal(report.healthy, false);
  assert.equal(report.checks.find((check) => check.name === "node").details.runtime, "node");
  const status = await getReaStatus({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, launcher: fx.launcher, nodeVersion: COMPATIBLE_NODE,
  });
  assert.equal(status.capabilities.runtime, "node");
  assert.deepEqual(status.providers, state.providers);
});

test("the real default launcher rejects malformed, wrong-exit and failing-core doctor reports during verification", async (t) => {
  const fx = realFixture(t);
  const installed = await installRea({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh"], version: "7.2.0", registry: fx.registry, launcher: fx.launcher,
  });
  assert.equal(installed.ok, true, installed.error);
  const dshFile = readReaState(fx.stateDir).managedClients.find((item) => item.client === "dsh").file;
  const dshBefore = fs.readFileSync(dshFile, "utf8");
  const base = baseRealConfig();
  const goodChecks = [
    { name: "node", ok: true, details: { runtime: "node", version: "24.22.3" } },
    { name: "host", ok: true },
  ];
  const cases = [
    ["exit 1 with an empty object", "7.3.1", { code: 1, stdout: {} }, /exited with code 1/],
    ["exit 1 with an error object", "7.3.2", { code: 1, stdout: { error: { message: "broken" } } }, /exited with code 1/],
    ["exit 2 with a recognizable report", "7.3.3", { code: 2, stdout: { healthy: true, checks: goodChecks } }, /exited with code 2/],
    ["exit 0 with an empty object", "7.3.4", { code: 0, stdout: {} }, /doctor check failed/i],
    ["exit 1 with a failing node check", "7.3.5", {
      code: 1,
      stdout: { healthy: false, checks: [{ name: "node", ok: false }, { name: "host", ok: true }], providerInspections: [] },
    }, /exited with code 1/],
    ["exit 1 with a failing host check", "7.3.6", {
      code: 1,
      stdout: { healthy: false, checks: [{ name: "node", ok: true }, { name: "host", ok: false }], providerInspections: [] },
    }, /exited with code 1/],
  ];
  for (const [label, version, doctor, expected] of cases) {
    fx.setConfig({ ...base, doctor });
    const result = await installRea({
      stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
      clients: ["dsh"], version, registry: fx.registry, launcher: fx.launcher,
    });
    assert.equal(result.ok, false, label);
    assert.equal(result.rejected, true, label);
    assert.match(result.error, expected, label);
    const state = readReaState(fx.stateDir);
    assert.equal(state.activeVersion, "7.2.0", `${label}: the working version stays active`);
    assert.ok(state.rejectedVersions.includes(version), `${label}: the release is rejected`);
    assert.deepEqual(fs.readdirSync(versionsDir(fx.stateDir)).sort(), ["7.2.0"], `${label}: no staged folder is left`);
    assert.equal(fs.readFileSync(dshFile, "utf8"), dshBefore, `${label}: the working registration is unchanged`);
  }
});

test("the real default launcher MCP handshake handles large tool lists and rejects initialize errors or non-zero exits", async (t) => {
  const fx = realFixture(t);
  const installed = await installRea({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh"], version: "7.2.0", registry: fx.registry, launcher: fx.launcher,
  });
  assert.equal(installed.ok, true, installed.error);
  fs.rmSync(fx.logFile, { force: true });

  const description = "x".repeat(350 * 1024);
  const large = baseRealConfig();
  large.mcp = {
    code: 0,
    initialize: baseRealConfig().mcp.initialize,
    list: { result: { tools: [{ name: "identify_file", description }] } },
  };
  const listedLine = JSON.stringify({ jsonrpc: "2.0", id: 2, result: large.mcp.list.result });
  assert.ok(Buffer.byteLength(listedLine, "utf8") > REA_MAX_OUTPUT_BYTES);
  assert.ok(Buffer.byteLength(listedLine, "utf8") < REA_MAX_MCP_OUTPUT_BYTES);
  fx.setConfig(large);
  const success = await fx.launcher.mcp("7.2.0");
  assert.equal(success.ok, true);
  assert.deepEqual(success.tools, ["identify_file"]);

  const log = fx.readLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].command, "mcp");
  assert.deepEqual(log[0].args, ["mcp"]);
  const requests = log[0].stdin.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(requests.length, 3);
  assert.equal(requests[0].jsonrpc, "2.0");
  assert.equal(requests[0].id, 1);
  assert.equal(requests[0].method, "initialize");
  assert.equal(requests[0].params.protocolVersion, "2024-11-05");
  assert.equal(requests[0].params.clientInfo.name, "agent-hub");
  assert.deepEqual(requests[1], { jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  assert.equal(requests[2].jsonrpc, "2.0");
  assert.equal(requests[2].id, 2);
  assert.equal(requests[2].method, "tools/list");
  assert.deepEqual(requests[2].params, {});

  const initError = baseRealConfig();
  initError.mcp = {
    code: 0,
    initialize: { error: { code: -32603, message: "initialize failed" } },
    list: { result: { tools: [{ name: "identify_file" }] } },
  };
  fx.setConfig(initError);
  const failedInit = await fx.launcher.mcp("7.2.0");
  assert.equal(failedInit.ok, false, "an initialize JSON-RPC error fails even when tools/list returns tools");
  assert.deepEqual(failedInit.tools, ["identify_file"]);

  const nonZero = baseRealConfig();
  nonZero.mcp = {
    code: 1,
    initialize: nonZero.mcp.initialize,
    list: nonZero.mcp.list,
  };
  fx.setConfig(nonZero);
  const failedExit = await fx.launcher.mcp("7.2.0");
  assert.equal(failedExit.ok, false, "a non-zero mcp exit fails after printing tools");
  assert.deepEqual(failedExit.tools, []);
});

test("the real default launcher identify prefers inspect-artifact and falls back to byte entropy with normalized Evidence v2", async (t) => {
  const fx = realFixture(t);
  const installed = await installRea({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh"], version: "7.2.0", registry: fx.registry, launcher: fx.launcher,
  });
  assert.equal(installed.ok, true, installed.error);
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const primaryFile = join(projectDir, "primary.bin");
  fs.writeFileSync(primaryFile, "primary bytes\n");
  const fallbackFile = join(projectDir, "fallback.bin");
  fs.writeFileSync(fallbackFile, "fallback bytes\n");
  const unsupportedFile = join(projectDir, "unsupported.bin");
  fs.writeFileSync(unsupportedFile, "unsupported target\n");
  const base = baseRealConfig();
  fs.rmSync(fx.logFile, { force: true });

  fx.setConfig({
    ...base,
    "inspect-artifact": {
      code: 0,
      stdout: {
        fileType: "elf",
        observations: ["ELF header"],
        evidence: [{ source: "bytes 0-4", preview: "ELF" }],
        warnings: ["unchecked sections"],
        providerVersions: { rea: "7.2.0", jadx: "1.5.0" },
      },
    },
  });
  const primary = await identifyFile({
    stateDir: fx.stateDir, filePath: primaryFile, projectDir, launcher: fx.launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 2000,
  });
  assert.equal(primary.ok, true);
  assert.equal(primary.cached, false);
  assert.equal(primary.fileType, "elf");
  assert.deepEqual(primary.observations, ["ELF header"]);
  assert.deepEqual(primary.evidence, [{ source: "bytes 0-4", preview: "ELF" }]);
  assert.deepEqual(primary.warnings, ["unchecked sections"]);
  assert.deepEqual(primary.providerVersions, { rea: "7.2.0", jadx: "1.5.0" });
  let log = fx.readLog();
  assert.equal(log.length, 1);
  assert.deepEqual(log[0].args.slice(0, 2), ["inspect-artifact", "--json"]);
  assert.equal(log[0].fileArg, primary.filePath);

  const byteEntropy = {
    operation: "inspect_byte_entropy",
    provider: { id: "byte-entropy", version: "1.2.0" },
    subject: {
      identity: { format: "binary", architecture: "x86-64", sha256: "__SHA256__" },
    },
    normalized_result: {
      format: "binary",
      architecture: "x86-64",
      artifact: { bytes: "__BYTES__", sha256: "__SHA256__" },
      file_entropy: 7.25,
      limitations: ["normalized limitation"],
    },
    limitations: ["entropy limitation"],
    evidence_id: "ev-1",
    locations: [{ offset: 0, length: 16 }],
  };
  const fallbackConfig = {
    ...base,
    "inspect-artifact": {
      code: 1,
      stdout: { error: "Analysis failed", code: "target_unavailable", category: "unsupported_target" },
    },
    "inspect-byte-entropy": { code: 0, stdout: byteEntropy },
  };
  fx.setConfig(fallbackConfig);
  fs.rmSync(fx.logFile, { force: true });
  const fallback = await identifyFile({
    stateDir: fx.stateDir, filePath: fallbackFile, projectDir, launcher: fx.launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 2001,
  });
  const fallbackBytes = fs.readFileSync(fallbackFile);
  const fallbackHash = createHash("sha256").update(fallbackBytes).digest("hex");
  assert.equal(fallback.ok, true);
  assert.equal(fallback.cached, false);
  assert.equal(fallback.fileType, "binary");
  assert.deepEqual(fallback.observations, [
    "Format: binary (x86-64)",
    `Size: ${fallbackBytes.length} bytes`,
    "Byte entropy: 7.25 bits/byte",
  ]);
  assert.deepEqual(fallback.providerVersions, { rea: "7.2.0", "byte-entropy": "1.2.0" });
  assert.deepEqual(fallback.warnings, ["entropy limitation", "normalized limitation"]);
  assert.deepEqual(fallback.unresolvedQuestions, []);
  assert.equal(fallback.evidence.length, 1);
  assert.equal(fallback.evidence[0].evidenceId, "ev-1");
  assert.equal(fallback.evidence[0].operation, "inspect_byte_entropy");
  assert.deepEqual(fallback.evidence[0].provider, { id: "byte-entropy", version: "1.2.0" });
  assert.deepEqual(fallback.evidence[0].locations, [{ offset: 0, length: 16 }]);
  assert.equal(fallback.evidence[0].result.file_entropy, 7.25);
  assert.equal(fallback.evidence[0].result.artifact.bytes, fallbackBytes.length);
  assert.equal(fallback.evidence[0].result.artifact.sha256, fallbackHash);
  log = fx.readLog();
  assert.equal(log.length, 2);
  assert.deepEqual(log.map((entry) => entry.command), ["inspect-artifact", "inspect-byte-entropy"]);
  assert.deepEqual(log[0].args.slice(0, 2), ["inspect-artifact", "--json"]);
  assert.deepEqual(log[1].args.slice(0, 2), ["inspect-byte-entropy", "--json"]);
  assert.equal(log[0].fileArg, fallback.filePath);
  assert.equal(log[1].fileArg, fallback.filePath);

  const cachedFallback = await identifyFile({
    stateDir: fx.stateDir, filePath: fallbackFile, projectDir, launcher: fx.launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 2002,
  });
  assert.equal(cachedFallback.cached, true);
  assert.equal(cachedFallback.fileType, fallback.fileType);
  assert.deepEqual(cachedFallback.observations, fallback.observations);
  assert.deepEqual(cachedFallback.evidence, fallback.evidence);
  assert.deepEqual(cachedFallback.warnings, fallback.warnings);
  assert.deepEqual(cachedFallback.providerVersions, fallback.providerVersions);
  assert.deepEqual(cachedFallback.unresolvedQuestions, fallback.unresolvedQuestions);
  assert.equal(fx.readLog().length, 2, "the warm cache runs no REA command");

  fx.setConfig({
    ...fallbackConfig,
    "inspect-artifact": { code: 0, stdout: { code: "unsupported_target" } },
  });
  fs.rmSync(fx.logFile, { force: true });
  const codeZero = await identifyFile({
    stateDir: fx.stateDir, filePath: unsupportedFile, projectDir, launcher: fx.launcher,
    nodeVersion: COMPATIBLE_NODE, now: () => 2003,
  });
  assert.equal(codeZero.ok, true);
  assert.equal(codeZero.cached, false);
  assert.equal(codeZero.fileType, "binary");
  assert.deepEqual(codeZero.observations, [
    "Format: binary (x86-64)",
    `Size: ${fs.statSync(unsupportedFile).size} bytes`,
    "Byte entropy: 7.25 bits/byte",
  ]);
  assert.deepEqual(codeZero.providerVersions, { rea: "7.2.0", "byte-entropy": "1.2.0" });
  log = fx.readLog();
  assert.equal(log.length, 2);
  assert.deepEqual(log.map((entry) => entry.command), ["inspect-artifact", "inspect-byte-entropy"]);
  assert.equal(log[0].fileArg, codeZero.filePath);
  assert.equal(log[1].fileArg, codeZero.filePath);
});

test("the real default launcher rejects empty or error fallback payloads and caches nothing", async (t) => {
  const fx = realFixture(t);
  const installed = await installRea({
    stateDir: fx.stateDir, env: fx.env, home: fx.home, nodeVersion: COMPATIBLE_NODE,
    clients: ["dsh"], version: "7.2.0", registry: fx.registry, launcher: fx.launcher,
  });
  assert.equal(installed.ok, true, installed.error);
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const base = baseRealConfig();
  const cases = [
    ["empty object", {}, "REA returned no usable identification data."],
    ["empty normalized_result", { normalized_result: {} }, "REA returned no usable identification data."],
    ["ok true with an error object", { ok: true, error: { message: "bad" } }, "bad"],
  ];
  for (let index = 0; index < cases.length; index += 1) {
    const [label, payload, expected] = cases[index];
    const file = join(projectDir, `fallback-failure-${index}.bin`);
    fs.writeFileSync(file, `fallback failure ${index}\n`);
    fx.setConfig({
      ...base,
      "inspect-artifact": {
        code: 1,
        stdout: { error: "Analysis failed", code: "target_unavailable", category: "unsupported_target" },
      },
      "inspect-byte-entropy": { code: 0, stdout: payload },
    });
    fs.rmSync(fx.logFile, { force: true });
    const cacheBefore = listCacheFiles(fx.stateDir);
    await assert.rejects(
      () => identifyFile({
        stateDir: fx.stateDir, filePath: file, projectDir, launcher: fx.launcher,
        nodeVersion: COMPATIBLE_NODE, now: () => 3000 + index,
      }),
      (error) => {
        assert.equal(error.message, expected, label);
        return true;
      },
    );
    const log = fx.readLog();
    assert.equal(log.length, 2, label);
    assert.deepEqual(log.map((entry) => entry.command), ["inspect-artifact", "inspect-byte-entropy"], label);
    assert.deepEqual(listCacheFiles(fx.stateDir), cacheBefore, `${label}: no cache entry is written`);
  }
});

test("identifyFile rejects mid-inspection file changes and mismatched Evidence v2 hashes without caching", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const projectDir = join(fx.base, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  const cacheBefore = listCacheFiles(fx.stateDir);

  const mutatedFile = join(projectDir, "mutated.bin");
  fs.writeFileSync(mutatedFile, "original bytes\n");
  let mutateCalls = 0;
  const mutatingLauncher = {
    async identify(version, request) {
      mutateCalls += 1;
      fs.writeFileSync(request.filePath, "changed while inspecting\n");
      return { ok: true, fileType: "text", observations: ["original"], evidence: [{ source: "bytes" }] };
    },
  };
  await assert.rejects(
    () => identifyFile({
      stateDir: fx.stateDir, filePath: mutatedFile, projectDir, launcher: mutatingLauncher,
      nodeVersion: COMPATIBLE_NODE, now: () => 4000,
    }),
    (error) => error.code === "REA_FILE_CHANGED"
      && /The file changed while REA was inspecting it\. Try again\./.test(error.message),
  );
  assert.equal(mutateCalls, 1);
  assert.equal(fs.readFileSync(mutatedFile, "utf8"), "changed while inspecting\n");
  assert.deepEqual(listCacheFiles(fx.stateDir), cacheBefore, "a changed file writes no cache entry");

  const restoredFile = join(projectDir, "restored.bin");
  const restoredBytes = Buffer.from("restored original bytes\n");
  fs.writeFileSync(restoredFile, restoredBytes);
  const otherHash = createHash("sha256").update("some other bytes\n").digest("hex");
  assert.notEqual(otherHash, createHash("sha256").update(restoredBytes).digest("hex"));
  let mismatchCalls = 0;
  const mismatchLauncher = {
    async identify(version, request) {
      mismatchCalls += 1;
      const original = fs.readFileSync(request.filePath);
      fs.writeFileSync(request.filePath, Buffer.from("temporary other bytes\n"));
      fs.writeFileSync(request.filePath, original);
      return {
        fileType: "binary",
        observations: ["the returned hash belongs to other bytes"],
        evidence: [{ source: "bytes" }],
        subject: { identity: { format: "binary", sha256: otherHash } },
      };
    },
  };
  await assert.rejects(
    () => identifyFile({
      stateDir: fx.stateDir, filePath: restoredFile, projectDir, launcher: mismatchLauncher,
      nodeVersion: COMPATIBLE_NODE, now: () => 4001,
    }),
    (error) => error.code === "REA_FILE_CHANGED"
      && /The file changed while REA was inspecting it\. Try again\./.test(error.message),
  );
  assert.equal(mismatchCalls, 1);
  assert.deepEqual(listCacheFiles(fx.stateDir), cacheBefore, "a mismatched Evidence v2 hash writes no cache entry");
  assert.deepEqual(fs.readFileSync(restoredFile), restoredBytes, "the file on disk was restored");
});

test("status command keeps the summary event status as a string and exposes reaStatus", async (t) => {
  const fx = fixture(t);
  const registry = makeRegistry();
  const launcher = makeLauncher();
  assert.equal((await installRea(installOptions(fx, registry, launcher, { version: "7.2.0" }))).ok, true);
  const events = await runReaCommand({
    stateDir: fx.stateDir, action: "status", nodeVersion: COMPATIBLE_NODE,
    launcher, env: fx.env, home: fx.home,
  });
  const summary = events.find((item) => /REA 7\.2\.0 is installed/.test(item.message));
  assert.ok(summary, "the status summary event is present");
  assert.equal(typeof summary.status, "string");
  assert.equal(summary.status, "info");
  assert.notEqual(summary.status, "[object Object]");
  assert.ok(summary.reaStatus && typeof summary.reaStatus === "object");
  assert.equal(summary.reaStatus.enabled, true);
  assert.equal(summary.reaStatus.activeVersion, "7.2.0");
  assert.equal(summary.reaStatus.managedBy, "hub");
  assert.equal(summary.reaStatus.node.ok, true);
  assert.ok(events.every((item) => typeof item.status === "string" && item.status !== "[object Object]"));
});
