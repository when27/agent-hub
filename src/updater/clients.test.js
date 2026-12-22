import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { installClients, listClients, updateClients, validateClientIds } from "./clients.js";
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
