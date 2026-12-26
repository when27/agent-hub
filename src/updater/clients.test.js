import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { installClients, listClients, updateClients, validateClientIds } from "./clients.js";
import { manage } from "./manager.js";
import { findNpm } from "./platform.js";
import { lastAutoUpdate, runDueClientUpdates } from "./auto-update.js";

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
    programPath: () => join(home, ".local", "bin", "claude"),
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
  const home = fs.realpathSync.native(tempHome(t));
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
    programPath: () => join(home, ".local", "bin", "claude"),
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
    programPath: () => join(home, ".local", "bin", "claude"),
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

  assert.equal(runCalls.length, 1);

  const checkout = join(home, "code", "claude");
  fs.mkdirSync(join(checkout, "bin"), { recursive: true });
  fs.writeFileSync(join(checkout, "package.json"), "{}");
  for (const program of [
    "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "/opt/homebrew/Cellar/claude/1/bin/claude", "/usr/bin/claude",
    join(home, "lib", "node_modules", "claude", "cli.js"), join(checkout, "bin", "claude.js"),
  ]) {
    const [other] = await updateClients(["claude"], {
      home, env: {}, platform: "darwin", commandExists: (command) => command === "claude", programPath: () => program,
      fetch: async () => assert.fail("a second copy would be installed"),
    });
    assert.equal(other.updated, false, program);
    assert.match(other.message, /was not installed with its own installer\. Update it the way you installed it/);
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
      if (outcome?.wrote ?? status === 0) put(wanted);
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

const MANAGED_NAME = "@anthropic-ai/claude-code";
const MANAGED_BIN = "bin/claude.js";

function shimText(shim, file, platform) {
  const path = relative(dirname(shim), file);
  return platform === "win32"
    ? `@node  "%~dp0\\${path.replaceAll("/", "\\")}" %*\r\n`
    : `#!/bin/sh\nexec node  "$basedir/${path.replaceAll("\\", "/")}" "$@"\n`;
}

/** A computer whose `claude` was installed with pnpm, Bun or Volta. Fake folders and a fake runner only. */
function managedComputer(t, {
  manager, platform = "win32", pnpmLayout = "old", link = false, shimName,
  version = "2.1.346", latest = version, starts = () => true, install = () => 0,
  noWrite = false, scripts = {}, latestScripts, bin = MANAGED_BIN,
  binContent = "#!/usr/bin/env node\n", npm = true, env: extraEnv = {},
  home: givenHome, envVar, managerProgramAt = "beside", onPath = false,
  voltaLocalAppData = false, viewOutput, folderFor, voltaOwner = MANAGED_NAME, bunElsewhere, pnpmVersion = pnpmLayout === "v11" ? "11.2.0" : "10.4.0",
} = {}) {
  const home = givenHome ?? tempHome(t);
  const env = { PATH: "somewhere", ...extraEnv };
  if (envVar) env[envVar] = join(home, `${envVar}-home`);
  if (bunElsewhere) Object.assign(env, { BUN_INSTALL_GLOBAL_DIR: join(home, "data", "packages"), BUN_INSTALL_BIN: join(home, "data", "commands") });
  const root = manager === "pnpm"
    ? (env.PNPM_HOME ?? (platform === "win32"
      ? join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "pnpm")
      : platform === "darwin" ? join(home, "Library", "pnpm") : join(home, ".local", "share", "pnpm")))
    : manager === "bun"
      ? (env.BUN_INSTALL ?? join(home, ".bun"))
      : (env.VOLTA_HOME ?? (platform === "win32" && voltaLocalAppData
        ? join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Volta")
        : join(home, ".volta")));
  const nameParts = MANAGED_NAME.split("/");
  const folder = manager === "pnpm"
    ? (pnpmLayout === "v11"
      ? join(root, "global", "v11", "hash-a", "node_modules", ...nameParts)
      : join(root, "global", "5", "node_modules", ...nameParts))
    : manager === "bun"
      ? join(bunElsewhere ? env.BUN_INSTALL_GLOBAL_DIR : join(root, "install", "global"), "node_modules", ...nameParts)
      : (() => {
          const packageRoot = join(root, "tools", "image", "packages", ...nameParts);
          return platform === "win32"
            ? join(packageRoot, "node_modules", ...nameParts)
            : join(packageRoot, "lib", "node_modules", ...nameParts);
        })();
  const folderForVersion = (next) => (folderFor ? folderFor(next, { root, folder, nameParts }) : folder);
  let currentFolder = folder;
  let shim;
  const put = (next, target = folderForVersion(next)) => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(join(target, "package.json"), JSON.stringify({
      name: MANAGED_NAME, version: next, bin: { claude: bin }, scripts,
    }));
    const file = join(target, bin);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, binContent);
    if (manager === "volta" && voltaOwner) {
      const userFile = join(root, "tools", "user", "bins", "claude.json");
      fs.mkdirSync(dirname(userFile), { recursive: true });
      fs.writeFileSync(userFile, JSON.stringify({ name: "claude", package: voltaOwner, version: next }));
    }
    currentFolder = target;
    if (shim) fs.writeFileSync(shim, shimText(shim, file, platform));
  };

  const suffix = platform === "win32"
    ? (shimName ?? (manager === "pnpm" ? "claude.cmd" : "claude.exe"))
    : (shimName ?? "claude");
  const shimDir = manager === "pnpm"
    ? (pnpmLayout === "v11" ? join(root, "bin") : root)
    : bunElsewhere ? env.BUN_INSTALL_BIN : join(root, "bin");
  if (!link) {
    fs.mkdirSync(shimDir, { recursive: true });
    shim = join(shimDir, suffix);
  }
  put(version);
  const program = () => shim ?? join(currentFolder, bin); // a link resolves to the file in the package

  const pathFolder = join(home, "tools-bin");
  const managerName = manager === "pnpm"
    ? (platform === "win32" ? "pnpm.exe" : "pnpm")
    : manager === "bun"
      ? (platform === "win32" ? "bun.exe" : "bun")
      : (platform === "win32" ? "volta.exe" : "volta");
  let managerProgram;
  let ctxPath = "somewhere";
  if (managerProgramAt === "path" || (managerProgramAt === "beside" && onPath)) {
    fs.mkdirSync(pathFolder, { recursive: true });
    fs.writeFileSync(join(pathFolder, managerName), "path manager\n", { mode: 0o755 });
    ctxPath = pathFolder;
    env.PATH = pathFolder;
  }
  if (managerProgramAt === "beside") {
    const besideFolder = manager === "pnpm"
      ? (pnpmLayout === "v11" ? join(root, "bin") : root)
      : join(root, "bin");
    managerProgram = join(besideFolder, managerName);
    fs.mkdirSync(besideFolder, { recursive: true });
    fs.writeFileSync(managerProgram, "manager\n", { mode: 0o755 });
  } else if (managerProgramAt === "path") {
    managerProgram = join(pathFolder, managerName);
  }

  const calls = [];
  const installs = [];
  const startRuns = [];
  const viewCommands = [];
  const reports = [];
  let npmCalls = 0;
  const read = (target = currentFolder) => {
    try {
      return JSON.parse(fs.readFileSync(join(target, "package.json"), "utf8")).version;
    } catch {
      return undefined;
    }
  };
  const runner = async (command, args, options) => {
    assert.ok(options?.timeout > 0);
    calls.push({ command, args, options });
    if (manager === "pnpm" && command === managerProgram && args[0] === "--version") return { status: 0, stdout: `${pnpmVersion}\n`, stderr: "" };
    if (args.at(-1) === "--version") {
      startRuns.push([command, ...args]);
      return { status: starts(read(), installs) ? 0 : 1, stdout: "", stderr: "" };
    }
    if (command === process.execPath) {
      assert.equal(args[0], "npm-cli.js");
      npmCalls++;
      if (args[1] === "view") {
        return {
          status: latest ? 0 : 1,
          stdout: latest ? JSON.stringify({ name: MANAGED_NAME, version: latest, scripts: latestScripts }) : "",
          stderr: "",
        };
      }
      if (args[1] === "config") return { status: 0, stdout: "false\n", stderr: "" };
      throw new Error(`Unexpected npm call: ${args.join(" ")}`);
    }
    const isView = (manager === "pnpm" && args[0] === "view") ||
      (manager === "bun" && args[0] === "pm" && args[1] === "view");
    if (isView) {
      viewCommands.push(args);
      assert.ok(args.includes(`${MANAGED_NAME}@latest`));
      assert.ok(args.includes("--json"));
      if (viewOutput !== undefined) return { status: 0, stdout: viewOutput, stderr: "" };
      return {
        status: latest ? 0 : 1,
        stdout: latest ? JSON.stringify({ name: MANAGED_NAME, version: latest, scripts: latestScripts }) : "",
        stderr: "",
      };
    }
    assert.equal(command, managerProgram, "the update runs through the manager's own program");
    if (manager !== "volta") {
      assert.equal(args[0], "add");
      assert.ok(args.includes("--global"));
    } else {
      assert.equal(args[0], "install");
    }
    const spec = args.find((arg) => arg.startsWith(`${MANAGED_NAME}@`));
    assert.ok(spec, "the package version is passed");
    const wanted = spec.slice(MANAGED_NAME.length + 1);
    assert.match(wanted, /^\d+\.\d+\.\d+$/, "only an exact version is installed");
    installs.push(args.slice());
    const outcome = install(wanted, args);
    const status = typeof outcome === "object" && outcome !== null ? outcome.status : outcome;
    if (!noWrite && (outcome?.wrote ?? status === 0)) put(wanted);
    return { status, stdout: "", stderr: "" };
  };
  const update = (extra = {}) => updateClients(["claude"], {
    home, env, path: ctxPath, platform,
    commandExists: () => true,
    programPath: program,
    findNpm: npm ? () => "npm-cli.js" : () => undefined,
    runner,
    report: (id, message, status) => reports.push({ id, message, status }),
    ...extra,
  });
  return {
    home, root, folder, program, managerProgram, env, update, runner, reports,
    installs, startRuns, calls, viewCommands, read, put, npmCalls: () => npmCalls,
  };
}

test("pnpm installs are updated through pnpm in old, v11 and linked layouts on each system", async (t) => {
  const cases = [
    ["Windows global/5 with a .cmd shim", { platform: "win32", pnpmLayout: "old" }],
    ["Windows global/v11 with a .cmd shim in bin", { platform: "win32", pnpmLayout: "v11" }],
    ["Windows resolved link in global/v11", { platform: "win32", pnpmLayout: "v11", link: true }],
    ["macOS global/5 link", { platform: "darwin", pnpmLayout: "old", link: true }],
    ["macOS global/v11 shell shim", { platform: "darwin", pnpmLayout: "v11" }],
    ["Linux global/5 shell shim", { platform: "linux", pnpmLayout: "old" }],
    ["Linux global/v11 link", { platform: "linux", pnpmLayout: "v11", link: true }],
    ["PNPM_HOME override on Linux", { platform: "linux", pnpmLayout: "old", envVar: "PNPM_HOME" }],
    ["a home that looks like a newer layout itself", { platform: "linux", pnpmLayout: "old", home: join(tempHome(t), "global", "v11", "somebody") }],
  ];
  for (const [name, options] of cases) {
    if (options.home) fs.mkdirSync(options.home, { recursive: true });
    const pc = managedComputer(t, { manager: "pnpm", version: "2.1.346", latest: "2.1.357", ...options });
    const [result] = await pc.update();
    assert.deepEqual(result, { id: "claude", updated: true, message: "Claude Code was updated to 2.1.357." }, name);
    assert.deepEqual(pc.installs, [["add", "--global", `${MANAGED_NAME}@2.1.357`]], name);
    assert.equal(pc.read(), "2.1.357", name);
    assert.ok(pc.npmCalls() >= 1, `${name}: npm looked up the newest version`);
  }
});

test("Bun installs are updated through bun on Windows and from links or shims elsewhere", async (t) => {
  const cases = [
    ["Windows .exe shim", { platform: "win32" }],
    ["Windows link in install/global", { platform: "win32", link: true }],
    ["macOS link", { platform: "darwin", link: true }],
    ["macOS shell shim", { platform: "darwin" }],
    ["Linux BUN_INSTALL link", { platform: "linux", link: true, envVar: "BUN_INSTALL" }],
  ];
  for (const [name, options] of cases) {
    const pc = managedComputer(t, { manager: "bun", version: "2.1.346", latest: "2.1.357", ...options });
    const [result] = await pc.update();
    assert.deepEqual(result, { id: "claude", updated: true, message: "Claude Code was updated to 2.1.357." }, name);
    assert.deepEqual(pc.installs, [["add", "--global", `${MANAGED_NAME}@2.1.357`]], name);
    assert.equal(pc.read(), "2.1.357", name);
  }
});

test("Volta installs are updated through volta on Windows and elsewhere", async (t) => {
  const cases = [
    ["Windows .exe shim", { platform: "win32" }],
    ["Windows LOCALAPPDATA Volta", { platform: "win32", voltaLocalAppData: true }],
    ["Windows link in the package image", { platform: "win32", link: true }],
    ["macOS shim", { platform: "darwin" }],
    ["Linux link in the package image", { platform: "linux", link: true }],
    ["VOLTA_HOME override on Linux", { platform: "linux", envVar: "VOLTA_HOME" }],
  ];
  for (const [name, options] of cases) {
    const pc = managedComputer(t, { manager: "volta", version: "2.1.346", latest: "2.1.357", ...options });
    const [result] = await pc.update();
    assert.deepEqual(result, { id: "claude", updated: true, message: "Claude Code was updated to 2.1.357." }, name);
    assert.deepEqual(pc.installs, [["install", `${MANAGED_NAME}@2.1.357`]], name);
    assert.equal(pc.read(), "2.1.357", name);
  }
});

test("a manager-installed copy that is already current starts once and installs nothing", async (t) => {
  const cases = [
    ["pnpm", { manager: "pnpm", platform: "win32" }],
    ["Bun", { manager: "bun", platform: "darwin", link: true }],
    ["Volta", { manager: "volta", platform: "linux" }],
  ];
  for (const [name, options] of cases) {
    const pc = managedComputer(t, { ...options, version: "2.1.357", latest: "2.1.357" });
    const [result] = await pc.update();
    assert.deepEqual(result, { id: "claude", updated: true, message: "Claude Code is already up to date." }, name);
    assert.deepEqual(pc.installs, [], name);
    assert.equal(pc.startRuns.length, 1, name);
    assert.equal(pc.startRuns[0].at(-1), "--version", name);
  }
});

test("a manager that cannot be found leaves its copy alone and says why", async (t) => {
  const cases = [
    ["pnpm", { manager: "pnpm", platform: "win32" }],
    ["Bun", { manager: "bun", platform: "darwin", link: true }],
    ["Volta", { manager: "volta", platform: "linux" }],
  ];
  for (const [name, options] of cases) {
    const pc = managedComputer(t, { ...options, latest: "2.1.357", managerProgramAt: "missing" });
    const [result] = await pc.update();
    assert.equal(result.updated, false, name);
    assert.match(result.message, /could not be updated/, name);
    assert.match(result.message, new RegExp(`${name} was not found`), name);
    assert.ok(result.message.includes("https://docs.claude.com/en/docs/claude-code/overview"), name);
    assert.deepEqual(pc.calls, [], name);
    assert.deepEqual(pc.installs, [], name);
    assert.equal(pc.read(), "2.1.346", name);
  }
});

test("a manager update that leaves the old version is reported and does not install twice", async (t) => {
  for (const [manager, options] of [
    ["pnpm", { platform: "win32" }],
    ["bun", { platform: "darwin", link: true }],
    ["volta", { platform: "linux" }],
  ]) {
    const pc = managedComputer(t, { manager, ...options, latest: "2.1.357", install: () => 0, noWrite: true });
    const [result] = await pc.update();
    assert.equal(result.updated, false, manager);
    assert.equal(result.isCostly, true, manager);
    assert.match(result.message, /could not be updated/, manager);
    assert.equal(pc.installs.length, 1, manager);
    assert.equal(pc.read(), "2.1.346", manager);
  }
});

test("a failed or broken manager update puts the version before it back with the same manager", async (t) => {
  for (const [manager, options] of [
    ["pnpm", { platform: "win32" }],
    ["bun", { platform: "darwin", link: true }],
    ["volta", { platform: "linux" }],
  ]) {
    const failed = managedComputer(t, {
      manager, ...options, latest: "2.1.357", install: () => ({ status: 1, wrote: true }),
    });
    const [failedResult] = await failed.update();
    assert.equal(failedResult.updated, false, `${manager} non-zero`);
    assert.equal(failedResult.isCostly, true, `${manager} non-zero`);
    assert.match(failedResult.message, /2\.1\.357 did not work, so the version before it was put back/, manager);
    assert.deepEqual(
      failed.installs.map((args) => args.find((arg) => arg.startsWith(`${MANAGED_NAME}@`))),
      [`${MANAGED_NAME}@2.1.357`, `${MANAGED_NAME}@2.1.346`],
      manager,
    );
    assert.equal(failed.read(), "2.1.346", manager);

    const broken = managedComputer(t, {
      manager, ...options, latest: "2.1.357", starts: (version) => version === "2.1.346",
    });
    const [brokenResult] = await broken.update();
    assert.equal(brokenResult.updated, false, `${manager} broken`);
    assert.equal(brokenResult.isCostly, true, `${manager} broken`);
    assert.match(brokenResult.message, /2\.1\.357 did not work, so the version before it was put back/, manager);
    assert.equal(broken.read(), "2.1.346", manager);

    const left = managedComputer(t, { manager, ...options, latest: "2.1.357", install: () => 1 });
    const [leftResult] = await left.update();
    assert.equal(leftResult.updated, false, `${manager} failed`);
    assert.equal(leftResult.isCostly, true, `${manager} failed`);
    assert.match(leftResult.message, /could not be updated/, manager);
    assert.equal(left.installs.length, 1, manager);
    assert.equal(left.read(), "2.1.346", manager);
  }
});

test("pnpm and Bun allow only the package's own install script, and Volta needs no flag", async (t) => {
  const cases = [
    ["pnpm", { manager: "pnpm", platform: "win32", scripts: { postinstall: "node install.cjs" } },
      ["add", "--global", `--allow-build=${MANAGED_NAME}`, `${MANAGED_NAME}@2.1.357`]],
    ["Bun", { manager: "bun", platform: "darwin", link: true, latestScripts: { install: "node install.cjs" } },
      ["add", "--global", "--trust", `${MANAGED_NAME}@2.1.357`]],
    ["Volta", { manager: "volta", platform: "linux", scripts: { postinstall: "node install.cjs" } },
      ["install", `${MANAGED_NAME}@2.1.357`]],
  ];
  for (const [name, options, expected] of cases) {
    const pc = managedComputer(t, { ...options, latest: "2.1.357" });
    const [result] = await pc.update();
    assert.equal(result.updated, true, name);
    assert.deepEqual(pc.installs, [expected], name);
    const text = JSON.stringify(pc.installs);
    assert.equal(text.includes("*"), false, name);
    assert.equal(text.includes("--allow-scripts"), false, name);
  }
  for (const manager of ["pnpm", "bun"]) {
    const pc = managedComputer(t, { manager, platform: "win32", latest: "2.1.357" });
    const [result] = await pc.update();
    assert.equal(result.updated, true, manager);
    assert.deepEqual(pc.installs, [["add", "--global", `${MANAGED_NAME}@2.1.357`]], manager);
    assert.equal(JSON.stringify(pc.installs).includes("--allow-build"), false, manager);
    assert.equal(JSON.stringify(pc.installs).includes("--trust"), false, manager);
  }
});

test("pnpm and Bun look up the newest version themselves when npm is missing, and Volta says it cannot", async (t) => {
  const pnpm = managedComputer(t, { manager: "pnpm", platform: "win32", npm: false, version: "2.1.346", latest: "2.1.357" });
  const [pnpmResult] = await pnpm.update();
  assert.deepEqual(pnpmResult, { id: "claude", updated: true, message: "Claude Code was updated to 2.1.357." });
  assert.equal(pnpm.npmCalls(), 0);
  assert.equal(pnpm.viewCommands.length, 1);
  assert.deepEqual(pnpm.viewCommands[0].slice(0, 2), ["view", `${MANAGED_NAME}@latest`]);

  const bun = managedComputer(t, { manager: "bun", platform: "darwin", link: true, npm: false, version: "2.1.346", latest: "2.1.357" });
  const [bunResult] = await bun.update();
  assert.equal(bunResult.updated, true);
  assert.equal(bun.npmCalls(), 0);
  assert.equal(bun.viewCommands.length, 1);
  assert.deepEqual(bun.viewCommands[0].slice(0, 3), ["pm", "view", `${MANAGED_NAME}@latest`]);

  const volta = managedComputer(t, { manager: "volta", platform: "linux", npm: false, version: "2.1.346", latest: "2.1.357" });
  const [voltaResult] = await volta.update();
  assert.equal(voltaResult.updated, false);
  assert.match(voltaResult.message, /npm was not found/);
  assert.match(voltaResult.message, /Volta could not look up the newest version/);
  assert.ok(voltaResult.message.includes("https://docs.claude.com/en/docs/claude-code/overview"));
  assert.deepEqual(volta.calls, []);
  assert.deepEqual(volta.installs, []);

  for (const raw of [
    "not json", JSON.stringify("2.1.357"),
    JSON.stringify({ version: "2.2.0-beta.1" }), JSON.stringify({ version: "2.1.357 --force" }),
  ]) {
    const pc = managedComputer(t, { manager: "pnpm", platform: "win32", npm: false, viewOutput: raw });
    const [result] = await pc.update();
    assert.equal(result.updated, false, raw);
    assert.match(result.message, /pnpm could not look up the newest version/, raw);
    assert.deepEqual(pc.installs, [], raw);
    assert.equal(pc.viewCommands.length, 1, raw);
  }
  const npmFailed = managedComputer(t, { manager: "pnpm", platform: "win32", latest: null });
  const [failed] = await npmFailed.update();
  assert.equal(failed.updated, false);
  assert.match(failed.message, /npm could not look up the newest version/);
  assert.equal(npmFailed.viewCommands.length, 0);
  assert.deepEqual(npmFailed.installs, []);
});

test("a pnpm v11 update that moves to another hash folder is read again", async (t) => {
  const relocate = (version, { root, nameParts }) => join(
    root, "global", "v11", version === "2.1.357" ? "hash-new" : "hash-old", "node_modules", ...nameParts,
  );
  const pc = managedComputer(t, {
    manager: "pnpm", platform: "win32", pnpmLayout: "v11", version: "2.1.346", latest: "2.1.357", folderFor: relocate,
  });
  const [result] = await pc.update();
  assert.equal(result.updated, true);
  assert.equal(pc.read(), "2.1.357");
  assert.ok(fs.existsSync(join(pc.root, "global", "v11", "hash-old", "node_modules", ...MANAGED_NAME.split("/"), "package.json")));
  assert.deepEqual(pc.installs, [["add", "--global", `${MANAGED_NAME}@2.1.357`]]);

  const broken = managedComputer(t, {
    manager: "pnpm", platform: "win32", pnpmLayout: "v11", version: "2.1.346", latest: "2.1.357",
    folderFor: relocate, starts: (version) => version === "2.1.346",
  });
  const [restored] = await broken.update();
  assert.match(restored.message, /2\.1\.357 did not work, so the version before it was put back/);
  assert.equal(broken.read(), "2.1.346");
});

test("manager homes and package folders with spaces are updated", async (t) => {
  const base = tempHome(t);
  const home = join(base, "Jane Doe");
  fs.mkdirSync(home, { recursive: true });
  for (const manager of ["pnpm", "bun", "volta"]) {
    const pc = managedComputer(t, {
      manager, platform: process.platform === "win32" ? "win32" : "linux",
      home, version: "2.1.346", latest: "2.1.357",
    });
    const [result] = await pc.update();
    assert.equal(result.updated, true, manager);
    assert.ok(pc.root.includes("Jane Doe"), manager);
    assert.ok(pc.folder.includes("Jane Doe"), manager);
    assert.ok(pc.managerProgram.includes(" "), manager);
    assert.equal(pc.installs.length, 1, manager);
  }
});

test("a look-alike folder is not taken for a manager's global folder", async (t) => {
  const home = tempHome(t);
  const fakeFolder = join(home, "projects", "pnpm", "global", "5", "node_modules", ...MANAGED_NAME.split("/"));
  fs.mkdirSync(join(fakeFolder, "bin"), { recursive: true });
  fs.writeFileSync(join(fakeFolder, "package.json"), JSON.stringify({
    name: MANAGED_NAME, version: "2.1.346", bin: { claude: "bin/claude.js" }, scripts: {},
  }));
  fs.writeFileSync(join(fakeFolder, "bin", "claude.js"), "#!/usr/bin/env node\n");
  let runnerCalls = 0;
  const options = {
    home, env: { PATH: "somewhere" }, path: "somewhere", platform: "darwin",
    commandExists: () => true,
    fetch: async () => assert.fail("no second copy"),
    runner: async () => {
      runnerCalls++;
      return { status: 0 };
    },
    report: () => {},
  };
  const [lookAlike] = await updateClients(["claude"], {
    ...options, programPath: () => join(fakeFolder, "bin", "claude.js"),
  });
  assert.equal(lookAlike.updated, false);
  assert.equal(runnerCalls, 0);
  assert.match(lookAlike.message, /was not installed with its own installer/);

  const shim = join(home, "Library", "pnpm", "bin", "claude");
  fs.mkdirSync(dirname(shim), { recursive: true });
  fs.writeFileSync(shim, "#!/bin/sh\n");
  const [missingPackage] = await updateClients(["claude"], { ...options, programPath: () => shim });
  assert.equal(missingPackage.updated, false);
  assert.equal(runnerCalls, 0);
  assert.match(missingPackage.message, /was not installed with its own installer/);

  // A Windows shim with the right name, but a package folder that provides a different command.
  const winHome = tempHome(t);
  const winRoot = join(winHome, "AppData", "Local", "pnpm");
  const winFolder = join(winRoot, "global", "5", "node_modules", ...MANAGED_NAME.split("/"));
  fs.mkdirSync(join(winFolder, "bin"), { recursive: true });
  fs.writeFileSync(join(winFolder, "package.json"), JSON.stringify({
    name: MANAGED_NAME, version: "2.1.346", bin: { other: "bin/other.js" }, scripts: {},
  }));
  fs.writeFileSync(join(winFolder, "bin", "other.js"), "#!/usr/bin/env node\n");
  const winShim = join(winRoot, "claude.cmd");
  fs.writeFileSync(winShim, "@echo off\r\n");
  const wingetCalls = [];
  const [wrongBin] = await updateClients(["claude"], {
    home: winHome, env: { PATH: "somewhere" }, path: "somewhere", platform: "win32",
    commandExists: () => true, programPath: () => winShim,
    runner: async (command) => {
      wingetCalls.push(command);
      return { status: 1 };
    },
    report: () => {},
  });
  assert.equal(wrongBin.updated, false);
  assert.deepEqual(wingetCalls, ["winget"], "the shim name alone does not make it pnpm");
});

test("a dry look at a manager-installed copy starts nothing", async (t) => {
  const cases = [
    ["pnpm", { manager: "pnpm", platform: "win32" }, `Planned: pnpm add --global ${MANAGED_NAME}@latest for Claude Code.`],
    ["Bun", { manager: "bun", platform: "darwin", link: true }, `Planned: bun add --global ${MANAGED_NAME}@latest for Claude Code.`],
    ["Volta", { manager: "volta", platform: "linux" }, `Planned: volta install ${MANAGED_NAME}@latest for Claude Code.`],
  ];
  for (const [name, options, message] of cases) {
    const pc = managedComputer(t, { ...options, version: "2.1.346", latest: "2.1.357" });
    let fetched = 0;
    const [result] = await pc.update({
      preview: true,
      fetch: async () => {
        fetched++;
        assert.fail("no download");
      },
    });
    assert.deepEqual(pc.calls, [], name);
    assert.deepEqual(pc.installs, [], name);
    assert.equal(pc.npmCalls(), 0, name);
    assert.equal(fetched, 0, name);
    assert.equal(result.updated, false, name);
    assert.equal(result.message, message, name);
  }
});

test("the manager program is found beside its folder before PATH, and through PATH when it is not beside", async (t) => {
  const platform = process.platform === "win32" ? "win32" : "linux";
  for (const manager of ["pnpm", "bun", "volta"]) {
    const beside = managedComputer(t, {
      manager, platform, version: "2.1.346", latest: "2.1.357", onPath: true,
    });
    const [ok] = await beside.update();
    assert.equal(ok.updated, true, `${manager} beside`);
    assert.equal(beside.installs.length, 1, `${manager} beside`);

    const onPath = managedComputer(t, {
      manager, platform, version: "2.1.346", latest: "2.1.357", managerProgramAt: "path",
    });
    const [viaPath] = await onPath.update();
    assert.equal(viaPath.updated, true, `${manager} path`);
    assert.equal(onPath.installs.length, 1, `${manager} path`);
  }
});

test("an app in use is not updated through its manager until it closes", async (t) => {
  const pc = managedComputer(t, { manager: "pnpm", platform: "win32", version: "2.1.346", latest: "2.1.357" });
  const dir = join(pc.home, "manager");
  fs.mkdirSync(dir, { recursive: true });
  const events = [];
  await runDueClientUpdates({
    dir, stateBase: join(pc.home, "hub"), home: pc.home, env: pc.env, path: "somewhere", platform: "win32",
    commandExists: () => true, programPath: pc.program,
    findNpm: () => "npm-cli.js", runner: pc.runner,
    listClients: async () => [{ id: "claude", title: "Claude Code", installed: true, canInstall: true }],
    listRunning: async () => ({ processes: [{ pid: 42, name: "claude", path: pc.program() }], servers: [] }),
    report: (id, message, status) => events.push({ id, message, status }),
  }, ["claude"]);
  assert.deepEqual(pc.calls, []);
  assert.equal(pc.read(), "2.1.346");
  assert.deepEqual(lastAutoUpdate(dir).waiting, [{ id: "claude", isApp: false }]);
  assert.ok(events.some((event) =>
    event.id === "claude" && event.status === "info" && /is in use and gets its turn when you close it/.test(event.message)));
});

test("pnpm updates only copies that this version of it can replace, and allows a script where it can", async (t) => {
  const scripts = { postinstall: "node install.cjs" };
  for (const [pnpmLayout, pnpmVersion, options, expected] of [
    ["old", "9.15.4", { scripts }, ["add", "--global", `${MANAGED_NAME}@2.1.357`]],
    ["old", "10.2.0", {}, ["add", "--global", `${MANAGED_NAME}@2.1.357`]],
    ["old", "10.3.9", { scripts }, null],
    ["old", "10.4.0", { scripts }, ["add", "--global", `--allow-build=${MANAGED_NAME}`, `${MANAGED_NAME}@2.1.357`]],
    ["old", "11.0.0", {}, null],
    ["old", "", {}, null],
    ["v11", "10.20.0", {}, null],
    ["v11", "11.0.0", {}, ["add", "--global", `${MANAGED_NAME}@2.1.357`]],
    ["v11", "12.18.0", { scripts }, ["add", "--global", `--allow-build=${MANAGED_NAME}`, `${MANAGED_NAME}@2.1.357`]], // it kept the folder
    ["v11", "", {}, null],
  ]) {
    const pc = managedComputer(t, { manager: "pnpm", pnpmLayout, pnpmVersion, latest: "2.1.357", ...options });
    const [{ updated, message }] = await pc.update();
    assert.deepEqual([updated, pc.installs], [expected !== null, expected ? [expected] : []], `${pnpmLayout} ${pnpmVersion}`);
    if (!expected) assert.match(message, /was left alone, because the pnpm here is not the version/);
  }
});

test("Bun is updated in the folders that its variables name", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const pc = managedComputer(t, { manager: "bun", platform, latest: "2.1.357", bunElsewhere: true });
    assert.equal((await pc.update())[0].updated, true, platform);
    const { env } = pc.calls.find(({ command }) => command === pc.managerProgram).options;
    assert.deepEqual([env.BUN_INSTALL, env.BUN_INSTALL_GLOBAL_DIR, env.BUN_INSTALL_BIN], [pc.root, pc.env.BUN_INSTALL_GLOBAL_DIR, pc.env.BUN_INSTALL_BIN]);
    assert.ok(env.PATH.split(delimiter).includes(pc.env.BUN_INSTALL_BIN));
  }
});

test("the file beside a command of Bun on Windows says which package it starts", async (t) => {
  for (const [owner, isUpdated] of [[MANAGED_NAME, true], ["@somebody/claude", false]]) {
    const pc = managedComputer(t, { manager: "bun", latest: "2.1.357" });
    fs.writeFileSync(pc.program(), "MZ, the same program for every command");
    const sidecar = Buffer.from(`install\\global\\node_modules\\${owner.replace("/", "\\")}\\cli.js"\0`, "utf16le");
    fs.writeFileSync(pc.program().replace(/exe$/, "bunx"), Buffer.concat([sidecar, Buffer.from([7])])); // an odd length
    assert.equal((await pc.update())[0].updated, isUpdated, owner);
    assert.equal(pc.installs.length, isUpdated ? 1 : 0, owner);
  }
});

test("a command that another package has taken over is left alone", async (t) => {
  const volta = managedComputer(t, { manager: "volta", platform: "linux", latest: "2.1.357", voltaOwner: "@somebody/claude" });
  const nobody = managedComputer(t, { manager: "volta", platform: "linux", latest: "2.1.357", voltaOwner: null });
  const pnpm = managedComputer(t, { manager: "pnpm", latest: "2.1.357" });
  fs.writeFileSync(pnpm.program(), fs.readFileSync(pnpm.program(), "utf8").replaceAll("claude-code", "other-code"));
  for (const pc of [volta, nobody, pnpm]) {
    const commands = [];
    const [result] = await pc.update({ runner: async (command) => ({ status: commands.push(command) }) });
    assert.equal(result.updated, false);
    assert.deepEqual(commands, pc === pnpm ? ["winget"] : []);
  }
});

test("only the package itself is updated, not another one in its place or a link to somebody's checkout", async (t) => {
  const pc = managedComputer(t, { manager: "bun", platform: "linux", latest: "2.1.357" });
  const packageFile = join(pc.folder, "package.json");
  const text = fs.readFileSync(packageFile, "utf8");
  fs.writeFileSync(packageFile, text.replace(MANAGED_NAME, "@somebody/claude-code"));
  assert.equal((await pc.update())[0].updated, false);
  fs.writeFileSync(packageFile, text);
  for (const [folder, isUpdated] of [["checkout", false], [join("store", "node_modules", "claude-code"), true]]) {
    const linked = managedComputer(t, { manager: "bun", platform: "linux", latest: "2.1.357" });
    const target = join(linked.home, folder);
    fs.mkdirSync(dirname(target), { recursive: true });
    fs.renameSync(linked.folder, target);
    fs.symlinkSync(target, linked.folder, "junction");
    assert.equal((await linked.update())[0].updated, isUpdated, folder);
    assert.equal(linked.installs.length, isUpdated ? 1 : 0, folder);
  }
  fs.mkdirSync(join(pc.folder, ".git"));
  assert.equal((await pc.update())[0].updated, false, "a checkout in its place");
  assert.deepEqual([pc.calls, pc.installs], [[], []]);
});

test("a manager works on the copy that was found and outside of every project", async (t) => {
  for (const [manager, variable] of [["pnpm", "PNPM_HOME"], ["bun", "BUN_INSTALL"], ["volta", "VOLTA_HOME"]]) {
    for (const platform of ["win32", "linux"]) {
      const elsewhere = { BUN_INSTALL_GLOBAL_DIR: "/elsewhere", BUN_INSTALL_BIN: "/elsewhere/bin" };
      const pc = managedComputer(t, { manager, platform, latest: "2.1.357", env: manager === "bun" ? elsewhere : {} });
      assert.equal((await pc.update({ path: ["tools", tempHome(t)].join(delimiter) }))[0].updated, true);
      const { env, cwd } = pc.calls.find(({ command }) => command === pc.managerProgram).options;
      assert.equal(env[variable], pc.root);
      if (manager === "bun") {
        assert.deepEqual([env.BUN_INSTALL_GLOBAL_DIR, env.BUN_INSTALL_BIN], [join(pc.root, "install", "global"), join(pc.root, "bin")]);
      }
      assert.ok(env.PATH.split(delimiter).includes(join(pc.root, "bin")), "the manager finds its own folder in PATH");
      assert.equal(env.PATH.split(delimiter).includes("tools"), false, "a relative folder can lie in a project");
      if (platform === "linux") assert.equal(cwd, "/", "a home folder can be a project");
      else assert.match(cwd, /System32$/);
    }
  }
});

test("a manager that Windows starts through a .cmd file runs with Node.js, or not at all", { skip: process.platform !== "win32" && "looks through the PATH of Windows" }, async (t) => {
  const line = (path) => `@"%~dp0\\node.exe"  "${path}" %*\r\n`;
  for (const [name, text, isUpdated] of [
    ["npm", line("%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs"), true],
    ["pnpm", line("%~dp0\\node_modules\\pnpm\\bin\\pnpm.cjs"), true],
    ["missing script", line("%~dp0\\node_modules\\pnpm\\bin\\gone.cjs"), false],
    ["another variable", line("%APPDATA%\\pnpm.cjs"), false],
    ["no script", "@echo off\r\n", false],
  ]) {
    const pc = managedComputer(t, { manager: "pnpm", latest: "2.1.357", managerProgramAt: "missing" });
    const tools = join(pc.home, "npm global");
    const script = join(tools, "node_modules", "pnpm", "bin", "pnpm.cjs");
    fs.mkdirSync(dirname(script), { recursive: true });
    fs.writeFileSync(script, "");
    fs.writeFileSync(join(tools, "pnpm.cmd"), text);
    const started = [];
    const [result] = await pc.update({
      path: tools, env: { ...pc.env, PATH: tools },
      runner: async (command, args, options) => {
        if (args[0] !== script) return pc.runner(command, args, options);
        if (args[1] === "--version") return { status: 0, stdout: "10.4.0\n", stderr: "" };
        started.push([command, ...args.slice(1, 3)]);
        pc.put("2.1.357");
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(result.updated, isUpdated, name);
    assert.equal(/pnpm was not found/.test(result.message), !isUpdated, `${name}: ${result.message}`);
    assert.deepEqual(started, isUpdated ? [[process.execPath, "add", "--global"]] : [], name);
    assert.ok(pc.calls.every(({ command }) => !/\.cmd$/i.test(command)), name);
  }
});

test("a manager in a relative folder of PATH is not started", async (t) => {
  const pc = managedComputer(t, { manager: "bun", platform: "linux", latest: "2.1.357", managerProgramAt: "path" });
  const path = relative(process.cwd(), dirname(pc.managerProgram));
  if (isAbsolute(path)) return; // another drive
  const [result] = await pc.update({ path, env: { ...pc.env, PATH: path } });
  assert.match(result.message, /Bun was not found/);
  assert.ok(pc.calls.every(({ command }) => command === process.execPath), "nothing from that folder ran");
});

test("of several copies that pnpm keeps, the one that the command starts is updated, and none when that is unclear", async (t) => {
  const pc = managedComputer(t, { manager: "pnpm", pnpmLayout: "v11", version: "2.1.346", latest: "2.1.357" });
  const other = join(pc.root, "global", "v11", "hash-0", "node_modules", ...MANAGED_NAME.split("/"));
  fs.cpSync(pc.folder, other, { recursive: true });
  fs.writeFileSync(join(other, "package.json"), fs.readFileSync(join(other, "package.json"), "utf8").replace("2.1.346", "2.1.357"));
  assert.equal((await pc.update())[0].message, "Claude Code was updated to 2.1.357.", "not the newer copy that nobody starts");
  assert.equal(pc.installs.length, 1);
  fs.writeFileSync(pc.program(), "@echo off\r\n");
  const started = [];
  await pc.update({ runner: async (command) => ({ status: started.push(command) }) });
  assert.deepEqual(started, ["winget"], "neither of the two copies is touched");
});

test("putting the old version back counts only when it is really there and starts", async (t) => {
  for (const manager of ["pnpm", "npm"]) {
    const options = {
      version: "2.1.346", latest: "2.1.357", starts: (version) => version === "2.1.346",
    };
    const pc = manager === "npm" ? npmComputer(t, options) : managedComputer(t, { ...options, manager });
    const isBack = (await pc.update())[0].message;
    assert.match(isBack, /was put back/, manager);
    for (const [status, startsLater] of [[1, false], [1, true], [0, false], [0, true]]) {
      const stuck = {
        ...options, install: (version) => (version === "2.1.346" ? { status, wrote: false } : 0),
        starts: (version, installs) => version === "2.1.346" || (startsLater && installs.length > 1),
      };
      const broken = manager === "npm" ? npmComputer(t, stuck) : managedComputer(t, { ...stuck, manager });
      const [result] = await broken.update();
      assert.deepEqual([result.updated, broken.read(), broken.installs.length], [false, "2.1.357", 2], manager);
      assert.doesNotMatch(result.message, /was put back/, manager);
    }
  }
});
