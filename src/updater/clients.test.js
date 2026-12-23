import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { installClients, listClients, updateClients, validateClientIds } from "./clients.js";
import { manage } from "./manager.js";
import { findNpm } from "./platform.js";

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
        return { status: 2316632107, stdout: "Kein passendes Upgrade gefunden", stderr: "" };
      }
      found.add("claude");
      return { status: 2316632161, stdout: "", stderr: "" };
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
    programPath: () => "/home/me/.local/bin/claude",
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

const WINGET_UPDATE_FLAGS = [
  "--exact",
  "--source",
  "winget",
  "--silent",
  "--accept-package-agreements",
  "--accept-source-agreements",
  "--disable-interactivity",
];

test("updates every installed client when no ids are given and warns for requested missing clients", async (t) => {
  const home = tempHome(t);
  const found = new Set(["claude", "codex"]);
  const calls = [];
  const reports = [];
  const results = await updateClients([], {
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => found.has(command),
    runner: async (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd });
      const id = args[args.indexOf("--id") + 1];
      if (id === "Anthropic.ClaudeCode") return { status: 0, stdout: "", stderr: "" };
      if (id === "OpenAI.Codex") return { status: 2316632107, stdout: "", stderr: "" };
      return { status: 1 };
    },
    report: (id, message, status) => reports.push({ id, message, status }),
  });
  assert.deepEqual(calls.map((call) => call.command), ["winget", "winget"]);
  assert.deepEqual(calls.map((call) => call.cwd), Array(2).fill("C:\\Windows\\System32"),
    "Windows would run a winget.exe from the user's folder first");
  assert.deepEqual(calls[0].args, [
    "upgrade", "--id", "Anthropic.ClaudeCode", ...WINGET_UPDATE_FLAGS,
  ]);
  assert.deepEqual(calls[1].args, [
    "upgrade", "--id", "OpenAI.Codex", ...WINGET_UPDATE_FLAGS,
  ]);
  assert.deepEqual(results.map((result) => [result.id, result.updated]), [
    ["claude", true],
    ["codex", true],
  ]);
  assert.equal(results[0].message, "Claude Code was updated.");
  assert.equal(results[1].message, "OpenAI Codex is already up to date.");
  assert(reports.some((report) => report.id === "claude" && report.status === "info"));

  const missingReports = [];
  let ran = 0;
  const missing = await updateClients(["deepseek"], {
    home: tempHome(t),
    env: {},
    platform: "win32",
    commandExists: () => false,
    runner: async () => {
      ran++;
      return { status: 0 };
    },
    report: (id, message, status) => missingReports.push({ id, message, status }),
  });
  assert.equal(ran, 0);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].updated, false);
  assert.match(missing[0].message, /agent-hub clients install deepseek/);
  assert(missingReports.some((report) =>
    report.status === "warning" && report.message.includes("agent-hub clients install deepseek")));

  const none = await updateClients([], {
    home: tempHome(t),
    env: {},
    platform: "win32",
    commandExists: () => false,
    report: () => {},
  });
  assert.deepEqual(none, []);
  await assert.rejects(updateClients(["unknown"], { home, env: {} }), /Unknown client selection/);
});

test("winget update exit codes produce updated, current, manual-update and retry warnings without stopping others", async (t) => {
  const home = tempHome(t);
  const found = new Set(["claude", "codex", "agy", "dsh"]);
  const calls = [];
  const reports = [];
  const results = await updateClients([], {
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => found.has(command),
    runner: async (command, args) => {
      assert.equal(command, "winget");
      const id = args[args.indexOf("--id") + 1];
      calls.push(id);
      if (id === "Google.AntigravityCLI") return { status: -1, stdout: "", stderr: "failed" };
      if (id === "Anthropic.ClaudeCode") return { status: 0, stdout: "", stderr: "" };
      if (id === "OpenAI.Codex") return { status: null, error: { code: "ENOENT" } };
      if (id === "DeepSeek.DeepSeekHarness") return { status: 2316632084, stdout: "", stderr: "" };
      return { status: 1 };
    },
    report: (id, message, status) => reports.push({ id, message, status }),
  });
  assert.equal(calls.length, 4);
  const byClient = Object.fromEntries(results.map((result) => [result.id, result]));
  assert.equal(byClient.antigravity.updated, false);
  assert.match(byClient.antigravity.message, /could not be updated/);
  assert.match(byClient.antigravity.message, /Close it and try again/);
  assert(byClient.antigravity.message.includes("https://antigravity.google/docs/cli"));
  assert.equal(byClient.claude.updated, true);
  assert.equal(byClient.claude.message, "Claude Code was updated.");
  assert.equal(byClient.codex.updated, false);
  assert.match(byClient.codex.message, /could not be updated/);
  assert(byClient.codex.message.includes("https://developers.openai.com/codex/cli/"));
  assert.equal(byClient.deepseek.updated, false);
  assert.equal(
    byClient.deepseek.message,
    "DeepSeek Harness was not installed with winget. Update it the way you installed it, or see https://github.com/deepseek-ai/deepseek-harness.",
  );
  assert(reports.some((report) => report.id === "antigravity" && report.status === "warning"));
  assert(reports.some((report) => report.id === "claude" && report.status === "info"));

  const thrown = [];
  const thrownResults = await updateClients(["codex", "claude"], {
    home,
    env: {},
    platform: "win32",
    commandExists: () => true,
    runner: async () => {
      thrown.push(1);
      if (thrown.length === 1) throw new Error("spawn failed");
      return { status: 0 };
    },
    report: () => {},
  });
  assert.equal(thrown.length, 2, "a thrown runner error does not stop the next client");
  assert.equal(thrownResults[0].updated, false);
  assert.equal(thrownResults[1].updated, true);
});

test("client updates preview without running or downloading, use installers on macOS and Linux, and warn when no installer exists", async (t) => {
  const home = tempHome(t);
  let called = 0;
  const previewReports = [];
  const preview = await updateClients(["claude"], {
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => command === "claude",
    preview: true,
    runner: async () => {
      called++;
      return { status: 0 };
    },
    fetch: async () => {
      called++;
      throw new Error("must not download");
    },
    report: (id, message, status) => previewReports.push({ id, message, status }),
  });
  assert.equal(called, 0);
  assert.equal(preview[0].updated, false);
  assert(previewReports.some((report) =>
    report.status === "planned" && /winget upgrade Anthropic\.ClaudeCode/.test(report.message)));

  let scriptPreviewCalled = 0;
  const scriptPreviewReports = [];
  const scriptPreview = await updateClients(["claude"], {
    home,
    env: {},
    platform: "darwin",
    commandExists: (command) => command === "claude",
    programPath: () => "/home/me/.local/bin/claude",
    preview: true,
    runner: async () => {
      scriptPreviewCalled++;
      return { status: 0 };
    },
    fetch: async () => {
      scriptPreviewCalled++;
      return {
        ok: true, status: 200, url: "https://claude.ai/install.sh",
        arrayBuffer: async () => Buffer.from("#!/bin/bash\n"),
      };
    },
    report: (id, message, status) => scriptPreviewReports.push({ id, message, status }),
  });
  assert.equal(scriptPreviewCalled, 0);
  assert.equal(scriptPreview[0].updated, false);
  assert(scriptPreviewReports.some((report) =>
    report.status === "planned" &&
    /Download and run https:\/\/claude\.ai\/install\.sh with bash/.test(report.message)));

  const body = Buffer.from("#!/bin/bash\necho updating\n");
  const fetchCalls = [];
  const runCalls = [];
  const scriptReports = [];
  let scriptPath;
  const updated = await updateClients(["claude"], {
    home,
    env: {},
    platform: "darwin",
    commandExists: (command) => command === "claude",
    programPath: () => "/home/me/.local/bin/claude",
    fetch: async (url, options) => {
      fetchCalls.push({ url, options });
      return { ok: true, status: 200, url, arrayBuffer: async () => body };
    },
    runner: async (command, args) => {
      runCalls.push({ command, args });
      scriptPath = args[0];
      assert.equal(command, "bash");
      assert.equal(fs.readFileSync(scriptPath, "utf8"), body.toString("utf8"));
      return { status: 0, stdout: "", stderr: "" };
    },
    report: (id, message, status) => scriptReports.push({ id, message, status }),
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://claude.ai/install.sh");
  assert.equal(runCalls.length, 1);
  assert.equal(updated[0].updated, true);
  assert.equal(updated[0].message, "Claude Code was updated.");
  assert.equal(fs.existsSync(scriptPath), false, "temporary updater script is removed");
  assert(scriptReports.some((report) => report.id === "claude" && report.status === "info"));

  for (const program of ["/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "/opt/homebrew/Cellar/claude/1/bin/claude"]) {
    const [other] = await updateClients(["claude"], {
      home, env: {}, platform: "darwin", commandExists: (command) => command === "claude", programPath: () => program,
      fetch: async () => assert.fail("a second copy would be installed"),
    });
    assert.equal(other.updated, false, program);
    assert.match(other.message, /was installed with npm or Homebrew\. Update it the same way/);
  }

  const failureReports = [];
  const failedUpdate = await updateClients(["claude"], {
    home,
    env: {},
    platform: "darwin",
    commandExists: () => true,
    fetch: async () => ({
      ok: false, status: 404, url: "https://claude.ai/install.sh", arrayBuffer: async () => body,
    }),
    runner: async () => {
      throw new Error("must not run");
    },
    report: (id, message, status) => failureReports.push({ id, message, status }),
  });
  assert.equal(failedUpdate[0].updated, false);
  assert(failureReports.some((report) =>
    report.status === "warning" &&
    /could not be updated/.test(report.message) &&
    report.message.includes("https://docs.claude.com/en/docs/claude-code/overview")));

  let runnerCalls = 0;
  const noInstallerReports = [];
  const noInstaller = await updateClients(["deepseek"], {
    home,
    env: {},
    platform: "linux",
    commandExists: (command) => command === "dsh",
    runner: async () => {
      runnerCalls++;
      return { status: 0 };
    },
    report: (id, message, status) => noInstallerReports.push({ id, message, status }),
  });
  assert.equal(runnerCalls, 0);
  assert.equal(noInstaller[0].updated, false);
  assert(noInstallerReports.some((report) =>
    report.status === "warning" &&
    /No automatic updater/.test(report.message) &&
    report.message.includes("https://github.com/deepseek-ai/deepseek-harness")));
});

test("clients manage action updates installed clients, journals the note and reports when none are installed", async (t) => {
  const home = tempHome(t);
  const none = await manage({
    action: "clients",
    clientUpdate: true,
    home,
    env: {},
    platform: "win32",
    commandExists: () => false,
  });
  assert(none.some((event) =>
    event.id === "clients" && /not recorded in the update journal/.test(event.message)));
  assert(none.some((event) => event.id === "clients" && event.message === "No agent apps are installed."));
  assert.equal(none.some((event) => event.id === "claude"), false);

  const calls = [];
  const updated = await manage({
    action: "clients",
    clientUpdate: true,
    clientIds: ["claude"],
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => command === "claude",
    runner: async (command, args) => {
      assert.equal(command, "winget");
      calls.push(args);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "upgrade");
  assert(updated.some((event) =>
    event.id === "clients" && /not recorded in the update journal/.test(event.message)));
  assert(updated.some((event) =>
    event.id === "claude" && event.status === "info" && /was updated/.test(event.message)));
  assert.equal(updated.some((event) => event.message === "No agent apps are installed."), false);

  let ran = 0;
  const preview = await manage({
    action: "clients",
    clientUpdate: true,
    clientIds: ["claude"],
    dryRun: true,
    home,
    env: {},
    platform: "win32",
    commandExists: (command) => command === "claude",
    runner: async () => {
      ran++;
      return { status: 0 };
    },
  });
  assert.equal(ran, 0);
  assert(preview.some((event) =>
    event.id === "claude" && event.status === "planned" && /winget upgrade/.test(event.message)));
});

test("a test run is recognised with and without a process per file, a normal start is not", (t) => {
  const folder = fs.mkdtempSync(join(tmpdir(), "hub-test-run-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const platform = JSON.stringify(new URL("./platform.js", import.meta.url).href);
  fs.writeFileSync(join(folder, "ask.test.mjs"), `import { isTestRun } from ${platform};\nconsole.log("test run: " + isTestRun());\n`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const ask = (...options) => /test run: \w+/.exec(spawnSync(process.execPath, [...options, "ask.test.mjs"], { cwd: folder, env, encoding: "utf8" }).stdout)?.[0];
  assert.equal(ask("--test", "--test-isolation=process"), "test run: true");
  assert.equal(ask("--test", "--test-isolation=none"), "test run: true");
  assert.equal(ask(), "test run: false");
});

/** A computer whose `claude` came from `npm install -g`. `starts` decides which versions run. */
function npmComputer(t, {
  version, latest = version, starts = () => true, platform = "win32", ignoreScripts = "false", install = () => 0,
  bin = "bin/claude.exe", binContent = "", createBin = true, scripts = { postinstall: "node install.cjs" }, latestScripts, npmMajor = 11,
}) {
  const prefix = tempHome(t);
  const modules = platform === "win32" ? join(prefix, "node_modules") : `${prefix}/lib/node_modules`;
  const folder = platform === "win32" ? join(modules, "@anthropic-ai", "claude-code") : `${modules}/@anthropic-ai/claude-code`;
  const binPath = join(folder, bin);
  const put = (next) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(join(folder, "package.json"), JSON.stringify({
      name: "@anthropic-ai/claude-code", version: next, bin: { claude: bin }, scripts,
    }));
    if (createBin) {
      fs.mkdirSync(dirname(binPath), { recursive: true });
      fs.writeFileSync(binPath, binContent);
    }
  };
  const read = () => JSON.parse(fs.readFileSync(join(folder, "package.json"), "utf8")).version;
  put(version);
  const installs = [];
  const startRuns = [];
  const update = () => updateClients(["claude"], {
    home: prefix, env: { PATH: "somewhere" }, path: "somewhere", platform, commandExists: () => true,
    programPath: () => (platform === "win32" ? join(prefix, "claude.cmd") : `${folder}/${bin}`),
    findNpm: () => "npm-cli.js",
    fetch: async () => assert.fail("npm does the download"),
    runner: async (command, args, options) => {
      assert.ok(options.timeout > 0);
      if (args.at(-1) === "--version") {
        startRuns.push([command, ...args]);
        return { status: starts(read(), installs) ? 0 : 1, stdout: "", stderr: "" };
      }
      assert.deepEqual([command, args[0]], [process.execPath, "npm-cli.js"]);
      assert.ok(args.includes("--global"), "settings of a project must not count");
      if (args[1] === "view") {
        assert.ok(args.includes("name"), "npm answers with the bare value when a package has only one of the fields");
        const answer = { name: "@anthropic-ai/claude-code", version: latest, scripts: latestScripts };
        return { status: latest ? 0 : 1, stdout: latest ? JSON.stringify(npmMajor < 12 ? answer : [answer]) : "", stderr: "" };
      }
      if (args[1] === "config") return { status: 0, stdout: `${ignoreScripts}\n`, stderr: "" };
      installs.push(args.slice(1));
      const wanted = args.find((arg) => arg.startsWith("@anthropic-ai/claude-code@")).split("@").at(-1);
      const outcome = install(wanted);
      const status = typeof outcome === "object" && outcome !== null ? outcome.status : outcome;
      if (status === 0 || outcome?.wrote) put(wanted);
      return { status, stdout: "", stderr: "" };
    },
  });
  return { prefix, folder, binPath, installs, startRuns, update, read };
}

test("a command from npm is updated by npm, with leave for its own install script only", async (t) => {
  const platforms = ["win32", ...(process.platform === "win32" ? [] : ["linux"])];
  for (const [platform, npmMajor] of platforms.flatMap((name) => [[name, 11], [name, 12]])) {
    const pc = npmComputer(t, { version: "2.1.346", latest: "2.1.357", platform, npmMajor });
    assert.deepEqual(await pc.update(), [{ id: "claude", updated: true, message: "Claude Code was updated to 2.1.357." }]);
    assert.deepEqual(pc.installs, [[
      "install", "--global", "--prefix", pc.prefix, "@anthropic-ai/claude-code@2.1.357",
      "--allow-scripts=@anthropic-ai/claude-code", "--no-audit", "--no-fund",
    ]]);
  }
});

test("npm installs nothing when the newest version is there and works, or cannot be looked up", async (t) => {
  for (const [version, latest, updated, message] of [
    ["2.1.357", "2.1.357", true, /already up to date/],
    ["2.1.400", "2.1.357", true, /already up to date/],
    ["2.1.346", null, false, /could not look up the newest version/],
    ["2.1.346", "2.2.0-beta.1", false, /could not look up/],
    ["2.1.346", "2.1.357 --force", false, /could not look up/],
  ]) {
    const pc = npmComputer(t, { version, latest });
    const [result] = await pc.update();
    assert.equal(result.updated, updated, latest);
    assert.match(result.message, message);
    assert.equal("isCostly" in result, false, "nothing was downloaded");
    assert.deepEqual(pc.installs, []);
  }
});

test("a command that npm left without its install script is repaired, even when its version is the newest", async (t) => {
  const pc = npmComputer(t, { version: "2.1.357", starts: (version, installs) => installs.length > 0 });
  assert.equal((await pc.update())[0].message, "Claude Code was updated to 2.1.357.");
  assert.equal(pc.installs.length, 1);
});

test("a new version that does not start is replaced by the one before it", async (t) => {
  const pc = npmComputer(t, { version: "2.1.346", latest: "2.1.357", starts: (version) => version === "2.1.346" });
  const [result] = await pc.update();
  assert.deepEqual([result.updated, result.isCostly, pc.read()], [false, true, "2.1.346"]);
  assert.match(result.message, /2\.1\.357 did not work, so the version before it was put back/);
  assert.deepEqual(pc.installs.map((args) => args[4]), ["@anthropic-ai/claude-code@2.1.357", "@anthropic-ai/claude-code@2.1.346"]);
});

test("a failed npm install is reported and leaves the working version alone", async (t) => {
  const pc = npmComputer(t, { version: "2.1.346", latest: "2.1.357", install: () => 1 });
  const [result] = await pc.update();
  assert.deepEqual([result.updated, result.isCostly, pc.read(), pc.installs.length], [false, true, "2.1.346", 1]);
  assert.match(result.message, /could not be updated/);
});

test("npm's ignore-scripts setting is respected, because the new version could not start without its script", async (t) => {
  const pc = npmComputer(t, { version: "2.1.346", latest: "2.1.357", ignoreScripts: "true" });
  const [result] = await pc.update();
  assert.match(result.message, /ignore-scripts setting is on/);
  assert.deepEqual(pc.installs, []);
});

test("npm package files start through Node.js or directly by their kind, and a missing bin file does not start", async (t) => {
  const cases = [
    ["javascript", { bin: "bin/claude.js", binContent: "console.log('hi');\n" }, (file) => [process.execPath, file, "--version"]],
    ["extensionless node script", { bin: "bin/claude", binContent: "#!/usr/bin/env node\nconsole.log('hi');\n" }, (file) => [process.execPath, file, "--version"]],
    ["exe", { bin: "bin/claude.exe", binContent: "" }, (file) => [file, "--version"]],
    ["extensionless other script", { bin: "bin/claude", binContent: "#!/bin/sh\necho hi\n" }, (file) => [file, "--version"]],
  ];
  for (const [name, options, expected] of cases) {
    const pc = npmComputer(t, { version: "2.1.346", ...options });
    const [result] = await pc.update();
    assert.equal(result.updated, true, name);
    assert.deepEqual(pc.startRuns, [expected(pc.binPath)], name);
  }

  const missing = npmComputer(t, { version: "2.1.346", bin: "bin/claude.js", createBin: false, scripts: {} });
  const [result] = await missing.update();
  assert.equal(result.updated, false);
  assert.equal(result.isCostly, true);
  assert.deepEqual(missing.startRuns, []);
  assert.equal(missing.installs.length, 1);
});

test("a new version that adds an install script still gets --allow-scripts, unless npm ignores scripts", async (t) => {
  const pc = npmComputer(t, {
    version: "2.1.346", latest: "2.1.357", scripts: {}, latestScripts: { postinstall: "node install.cjs" },
  });
  assert.deepEqual((await pc.update())[0], { id: "claude", updated: true, message: "Claude Code was updated to 2.1.357." });
  assert.deepEqual(pc.installs, [[
    "install", "--global", "--prefix", pc.prefix, "@anthropic-ai/claude-code@2.1.357",
    "--allow-scripts=@anthropic-ai/claude-code", "--no-audit", "--no-fund",
  ]]);

  const off = npmComputer(t, {
    version: "2.1.346", latest: "2.1.357", scripts: {}, latestScripts: { postinstall: "node install.cjs" }, ignoreScripts: "true",
  });
  const [result] = await off.update();
  assert.match(result.message, /ignore-scripts setting is on/);
  assert.deepEqual(off.installs, []);
});

test("npm install that exits non-zero is not reported as updated and puts the old version back", async (t) => {
  const pc = npmComputer(t, {
    version: "2.1.346", latest: "2.1.357",
    install: () => ({ status: 1, wrote: true }),
  });
  const [result] = await pc.update();
  assert.equal(result.updated, false);
  assert.match(result.message, /2\.1\.357 did not work, so the version before it was put back/);
  assert.equal(pc.read(), "2.1.346");
  assert.deepEqual(pc.installs.map((args) => args[4]), [
    "@anthropic-ai/claude-code@2.1.357", "@anthropic-ai/claude-code@2.1.346",
  ]);
});

test("findNpm ignores relative PATH entries and finds npm through absolute ones after npm_execpath and the npm beside node", (t) => {
  const savedExecPath = process.execPath;
  const savedNpmExec = process.env.npm_execpath;
  t.after(() => {
    process.execPath = savedExecPath;
    if (savedNpmExec === undefined) delete process.env.npm_execpath;
    else process.env.npm_execpath = savedNpmExec;
  });
  const writeNpm = (file) => {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, "// npm\n");
    return file;
  };
  const root = tempHome(t);
  const nodeFolder = join(root, "node");
  const besideNode = process.platform === "win32"
    ? join(nodeFolder, "node_modules", "npm", "bin", "npm-cli.js")
    : join(root, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  process.execPath = join(nodeFolder, process.platform === "win32" ? "node.exe" : "node");
  delete process.env.npm_execpath;

  const pathFolder = join(root, "path-bin");
  let viaPath;
  if (process.platform === "win32") {
    viaPath = writeNpm(join(pathFolder, "node_modules", "npm", "bin", "npm-cli.js"));
  } else {
    const target = writeNpm(join(root, "npm-package", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    fs.mkdirSync(pathFolder, { recursive: true });
    fs.symlinkSync(target, join(pathFolder, "npm"));
    viaPath = fs.realpathSync(target);
  }
  const relativeEntry = relative(process.cwd(), pathFolder);
  if (!isAbsolute(relativeEntry)) {
    assert.equal(findNpm([], relativeEntry), undefined, "a relative PATH entry is ignored");
    assert.equal(findNpm([], [relativeEntry, pathFolder].join(delimiter)), viaPath, "the absolute entry is found");
  }
  assert.equal(findNpm([], pathFolder), viaPath);

  const first = writeNpm(join(root, "first-npm", "npm-cli.js"));
  const fromEnv = writeNpm(join(root, "env-npm", "npm-cli.js"));
  process.env.npm_execpath = fromEnv;
  assert.equal(findNpm([first], pathFolder), first, "paths in first are tried before npm_execpath");
  assert.equal(findNpm([], pathFolder), fromEnv, "npm_execpath is tried before PATH");
  writeNpm(besideNode);
  assert.equal(findNpm([], pathFolder), fromEnv, "npm_execpath is tried before the npm beside node");
  delete process.env.npm_execpath;
  assert.equal(findNpm([], pathFolder), besideNode, "the npm beside node is tried before PATH");
});
