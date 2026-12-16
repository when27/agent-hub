import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installClients, listClients, validateClientIds } from "./clients.js";
import { manage } from "./manager.js";

function tempHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "hub-clients-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  return home;
}

test("lists clients from manifests using the CLI command and reports profile folders separately", async (t) => {
  const home = tempHome(t);
  fs.mkdirSync(join(home, ".claude"));
  const clients = await listClients({
    home,
    env: {},
    platform: "linux",
    commandExists: (command) => command === "codex",
  });
  assert.deepEqual(clients.map(client => client.id).sort(), ["antigravity", "claude", "codex", "deepseek"]);
  const byId = Object.fromEntries(clients.map(client => [client.id, client]));
  assert.equal(byId.claude.installed, false);
  assert.equal(byId.claude.hasProfile, true);
  assert.equal(byId.codex.installed, true);
  assert.equal(byId.codex.hasProfile, false);
  assert.equal(byId.antigravity.installed, false);
  assert.equal(byId.deepseek.installed, false);
  assert.equal(byId.claude.signIn, "claude auth login");
  assert.equal(byId.codex.signIn, "codex login");
  assert.equal(byId.deepseek.docs, "https://github.com/deepseek-ai/deepseek-harness");
  assert.equal(byId.claude.canInstall, true);
  assert.equal(byId.deepseek.canInstall, false);
  const windows = await listClients({
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
  });
  assert(windows.every(client => client.canInstall === true));
});

test("profile folders alone do not mark a client installed; winget exit codes and the command recheck decide", async (t) => {
  const home = tempHome(t);
  fs.mkdirSync(join(home, ".codex"));
  const listed = await listClients({
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
  });
  const codex = listed.find(client => client.id === "codex");
  assert.equal(codex.installed, false);
  assert.equal(codex.hasProfile, true);

  const found = new Set();
  const calls = [];
  const results = await installClients(["codex", "claude"], {
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => found.has(command),
    clearCommandCache: () => {},
    runner: async (command, args) => {
      calls.push(args[args.indexOf("--id") + 1]);
      const id = args[args.indexOf("--id") + 1];
      if (id === "OpenAI.Codex") {
        found.add("codex");
        return { status: -1978335189, stdout: "Kein passendes Upgrade gefunden", stderr: "" };
      }
      found.add("claude");
      return { status: -1978335135, stdout: "", stderr: "" };
    },
    report: () => {},
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(results.map(result => [result.id, result.installed]), [
    ["codex", true],
    ["claude", true],
  ]);

  const lateCommand = new Set();
  const late = await installClients(["claude"], {
    home: tempHome(t),
    env: {},
    platform: "win32",
    commandExists: (command) => lateCommand.has(command),
    clearCommandCache: () => {},
    runner: async () => {
      lateCommand.add("claude");
      return { status: -1, stdout: "échec localisé", stderr: "" };
    },
    report: () => {},
  });
  assert.equal(late[0].installed, true);

  const missingReports = [];
  const missing = await installClients(["claude"], {
    home: tempHome(t),
    env: {},
    platform: "win32",
    commandExists: () => false,
    clearCommandCache: () => {},
    runner: async () => ({ status: 0, stdout: "", stderr: "" }),
    report: (id, message, status) => missingReports.push({ id, message, status }),
  });
  assert.equal(missing[0].installed, false);
  assert(missingReports.some(report =>
    report.status === "warning" && /command was not found/.test(report.message)));
});

test("installs clients with winget through the injected runner and continues after a failure", async (t) => {
  const home = tempHome(t);
  const found = new Set();
  const calls = [];
  const reports = [];
  let cleared = 0;
  const expectedArgs = id => [
    "install",
    "--id",
    id,
    "--exact",
    "--source",
    "winget",
    "--silent",
    "--accept-package-agreements",
    "--accept-source-agreements",
    "--disable-interactivity",
  ];
  const runner = async (command, args) => {
    calls.push({ command, args });
    assert.equal(command, "winget");
    const id = args[args.indexOf("--id") + 1];
    assert.deepEqual(args, expectedArgs(id));
    if (id === "Anthropic.ClaudeCode") return { status: 1, stdout: "", stderr: "network blocked" };
    if (id === "OpenAI.Codex") {
      found.add("codex");
      return { status: 1, stdout: "Found an existing package already installed.", stderr: "" };
    }
    if (id === "Google.AntigravityCLI") {
      found.add("agy");
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 1 };
  };
  const results = await installClients(["claude", "codex", "antigravity"], {
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => found.has(command),
    clearCommandCache: () => cleared++,
    runner,
    report: (id, message, status) => reports.push({ id, message, status }),
  });
  assert.equal(calls.length, 3);
  assert.equal(cleared, 3);
  assert.deepEqual(results.map(result => [result.id, result.installed]), [
    ["claude", false],
    ["codex", true],
    ["antigravity", true],
  ]);
  assert(reports.some(report =>
    report.id === "claude" && report.status === "warning" &&
    report.message.includes("https://docs.claude.com/en/docs/claude-code/overview")));
  assert(reports.some(report => report.id === "codex" && /installed/.test(report.message)));
  assert(reports.some(report => report.id === "antigravity" && /installed/.test(report.message)));

  const unavailable = [];
  await installClients(["claude"], {
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
    runner: async () => ({ status: null, error: { code: "ENOENT" } }),
    report: (id, message, status) => unavailable.push({ id, message, status }),
  });
  assert(unavailable.some(report =>
    report.status === "warning" &&
    /winget is not available/.test(report.message) &&
    report.message.includes("https://docs.claude.com/en/docs/claude-code/overview")));

  const existing = [];
  let skippedRunner = 0;
  fs.mkdirSync(join(home, ".claude"));
  await installClients(["claude"], {
    home,
    env: {},
    platform: "linux",
    commandExists: (command) => command === "claude",
    runner: async () => {
      skippedRunner++;
      return { status: 0 };
    },
    report: (id, message, status) => existing.push({ id, message, status }),
  });
  assert.equal(skippedRunner, 0);
  assert(existing.some(report => report.id === "claude" && /already installed/.test(report.message)));
});

test("downloads manifest scripts over HTTPS, checks the shebang and runs the named shell", async (t) => {
  const home = tempHome(t);
  const found = new Set();
  const calls = [];
  const reports = [];
  const fetchCalls = [];
  let scriptPath;
  const body = Buffer.from("#!/bin/bash\necho installing\n");
  const fetchImpl = async (url, options) => {
    fetchCalls.push({ url, options });
    return {
      ok: true,
      status: 200,
      url,
      arrayBuffer: async () => body,
    };
  };
  const runner = async (command, args) => {
    calls.push({ command, args });
    scriptPath = args[0];
    assert.equal(command, "bash");
    assert.equal(fs.readFileSync(scriptPath, "utf8"), body.toString("utf8"));
    found.add("claude");
    return { status: 0, stdout: "", stderr: "" };
  };
  const results = await installClients(["claude"], {
    home,
    env: {},
    platform: "darwin",
    commandExists: (command) => found.has(command),
    clearCommandCache: () => {},
    fetch: fetchImpl,
    runner,
    report: (id, message, status) => reports.push({ id, message, status }),
  });
  assert.equal(calls.length, 1);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://claude.ai/install.sh");
  assert(results[0].installed, true);
  assert(reports.some(report => report.id === "claude" && report.status === "info"));
  assert.equal(fs.existsSync(scriptPath), false, "temporary installer is removed");

  for (const [label, response] of [
    ["http failure", { ok: false, status: 404, url: "https://claude.ai/install.sh", arrayBuffer: async () => body }],
    ["missing shebang", {
      ok: true, status: 200, url: "https://claude.ai/install.sh",
      arrayBuffer: async () => Buffer.from("echo unsafe\n"),
    }],
  ]) {
    let ran = 0;
    const warnings = [];
    const result = await installClients(["claude"], {
      home,
      env: {},
      platform: "darwin",
      commandExists: () => false,
      fetch: async () => response,
      runner: async () => {
        ran++;
        return { status: 0 };
      },
      report: (id, message, status) => warnings.push({ id, message, status }),
    });
    assert.equal(ran, 0, label);
    assert.equal(result[0].installed, false, label);
    assert(warnings.some(report =>
      report.status === "warning" &&
      report.message.includes("https://docs.claude.com/en/docs/claude-code/overview")), label);
  }
});

test("dry runs plan client installs and manifest ids are validated", async (t) => {
  const home = tempHome(t);
  let called = 0;
  const reports = [];
  const results = await installClients(["claude"], {
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
    preview: true,
    runner: async () => {
      called++;
      return { status: 0 };
    },
    fetch: async () => {
      called++;
      return { ok: true, status: 200, url: "https://claude.ai/install.sh", arrayBuffer: async () => Buffer.from("#!/bin/sh\n") };
    },
    report: (id, message, status) => reports.push({ id, message, status }),
  });
  assert.equal(called, 0);
  assert.equal(results[0].installed, false);
  assert(reports.some(report => report.status === "planned" && /winget install Anthropic\.ClaudeCode/.test(report.message)));

  const manual = [];
  await installClients(["deepseek"], {
    home,
    env: {},
    platform: "linux",
    commandExists: () => false,
    report: (id, message, status) => manual.push({ id, message, status }),
  });
  assert(manual.some(report =>
    report.status === "warning" &&
    /No automatic installer/.test(report.message) &&
    report.message.includes("https://github.com/deepseek-ai/deepseek-harness")));
  await assert.rejects(validateClientIds(["unknown"]), /Unknown client selection/);
  await assert.rejects(installClients(["unknown"], { home, env: {} }), /Unknown client selection/);
});

test("clients manage action lists clients and its preview is not journaled", async (t) => {
  const home = tempHome(t);
  const listed = await manage({
    action: "clients",
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
  });
  assert.deepEqual(listed.map(event => event.id).sort(), ["antigravity", "claude", "codex", "deepseek"]);
  assert(listed.every(event => event.status === "info"));
  let runnerCalls = 0;
  const preview = await manage({
    action: "clients",
    clientIds: ["claude"],
    dryRun: true,
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
    runner: async () => {
      runnerCalls++;
      return { status: 0 };
    },
  });
  assert.equal(runnerCalls, 0);
  assert(preview.some(event =>
    event.id === "clients" && /not recorded in the update journal/.test(event.message)));
  assert(preview.some(event =>
    event.id === "claude" && event.status === "planned" &&
    /winget install Anthropic\.ClaudeCode/.test(event.message)));
});
