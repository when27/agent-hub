import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { ALLOWED_MODELS } from "../gemini.js";
import { workspacesCommand } from "./cli.js";
import { readWorkspaces, saveWorkspace, workspacesPath } from "./store.js";

const root = mkdtempSync(join(tmpdir(), "hub-workspaces-cli-"));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
let serial = 0;

function tempDir(prefix = "project") {
  serial += 1;
  const dir = join(root, `${prefix}-${serial}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
}

function stateDir() {
  serial += 1;
  const dir = join(root, `state-${serial}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sink() {
  const chunks = [];
  return {
    write(chunk) { chunks.push(String(chunk)); },
    get text() { return chunks.join(""); },
  };
}

function makeAgent(extra = {}) {
  return {
    enabled: true,
    command: "fake-cli",
    args: ["{mode}", "{model}", "{effort}"],
    modeArgs: { edit: ["--edit"], read: ["--read"] },
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
    model: "fake-default",
    ...extra,
  };
}

const CONFIG = {
  helperSkills: { edit: [], read: [] },
  helperTools: ["hybrid_search"],
  jobs: {},
  defaultTimeoutSec: 600,
  agents: {
    fake: makeAgent(),
    other: makeAgent(),
    gemini: { enabled: true, provider: "gemini", model: ALLOWED_MODELS[0] },
    plain: { enabled: true, command: "plain", args: ["{mode}"], modeArgs: { edit: [], read: [] }, model: "plain-default" },
    off: {
      enabled: false,
      command: "off",
      args: ["{mode}", "{model}", "{effort}"],
      modeArgs: { edit: [], read: [] },
      modelArgs: ["--model", "{model}"],
      effortArgs: ["--effort", "{effort}"],
      efforts: ["low"],
    },
  },
};

async function runCli(args, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await workspacesCommand(args, {
    config: CONFIG,
    stdout,
    stderr,
    ...extra,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test("list, add, show, which, set, unset and remove work together and touch no project files", async () => {
  const state = stateDir();
  let result = await runCli(["list"], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /No workspaces are saved/);

  const gameDir = tempDir("game");
  const marker = join(gameDir, "source.txt");
  writeFileSync(marker, "keep me");
  const otherDir = tempDir("other");
  result = await runCli(["add", "game", gameDir, "--description", "Game project"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["add", "other", otherDir], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);

  const file = JSON.parse(readFileSync(workspacesPath(state), "utf8"));
  assert.equal(file.workspaces.game.path, realpathSync.native(gameDir));
  assert.equal(file.workspaces.game.description, "Game project");
  assert.deepEqual(file.workspaces.game.settings, {});

  result = await runCli(["list"], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /game\s+.*Game project/);
  assert.match(result.stdout, /other/);
  result = await runCli(["list", "--json"], { stateDir: state });
  assert.equal(result.code, 0);
  const listed = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(listed.workspaces).sort(), ["game", "other"]);
  assert.deepEqual(listed.problems, []);

  result = await runCli(["show", "game"], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^name: game/m);
  assert.match(result.stdout, /Game project/);
  assert.match(result.stdout, /differences from hub settings:\n  none/);

  result = await runCli(["set", "game", "helperTools", '["find_files"]'], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["set", "game", "agents.fake.enabled", "false"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["set", "game", "agents.fake.effort", "-"], {
    stateDir: state, stdin: Readable.from(['"high"']),
  });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["set", "game", "jobs.find", '{"use":"Find code","agent":"other"}'], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["set", "game", "approvalGates.delete", '"deny"'], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);

  result = await runCli(["show", "game"], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /helperTools: \["find_files"\] \(hub:/);
  assert.match(result.stdout, /agents\.fake\.enabled: false \(hub: true\)/);
  assert.match(result.stdout, /agents\.fake\.effort: "high" \(hub: not set\)/);
  assert.match(result.stdout, /jobs\.find:/);
  assert.match(result.stdout, /approvalGates:/);

  result = await runCli(["unset", "game", "agents.fake.effort"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["unset", "game", "agents.fake.enabled"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["unset", "game", "helperTools"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["unset", "game", "jobs.find"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["unset", "game", "approvalGates.delete"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  result = await runCli(["unset", "game", "helperTools"], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not set/);

  const saved = JSON.parse(readFileSync(workspacesPath(state), "utf8"));
  assert.deepEqual(saved.workspaces.game.settings, {});

  const nested = join(gameDir, "src");
  mkdirSync(nested);
  result = await runCli(["which", nested], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, new RegExp(`^game\\s+.*game`));
  const outside = tempDir("outside");
  result = await runCli(["which", outside], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No workspace covers/);

  result = await runCli(["remove", "game"], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /No project files were touched/);
  assert.equal(existsSync(marker), true);
  assert.equal(readFileSync(marker, "utf8"), "keep me");
  result = await runCli(["remove", "game"], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not defined/);
});

test("set, unset and unknown commands return usage errors and never reach prototype keys", async () => {
  const state = stateDir();
  const dir = tempDir("safe");
  assert.equal((await runCli(["add", "w", dir], { stateDir: state })).code, 0);
  const before = readFileSync(workspacesPath(state), "utf8");

  for (const key of [
    "__proto__.polluted", "agents.__proto__.enabled", "constructor.prototype.x",
    "prototype", "agents.constructor.model", "a..b", "", "x".repeat(201),
  ]) {
    const result = await runCli(["set", "w", key, "true"], { stateDir: state });
    assert.equal(result.code, 2, `${key}: ${result.stderr}`);
    assert.match(result.stderr, /^Usage: agent-hub workspaces set/);
    const unset = await runCli(["unset", "w", key], { stateDir: state });
    assert.equal(unset.code, 2, `${key}: ${unset.stderr}`);
    assert.match(unset.stderr, /^Usage: agent-hub workspaces unset/);
  }
  assert.equal(readFileSync(workspacesPath(state), "utf8"), before);
  assert.equal(({}).polluted, undefined);

  let result = await runCli(["set", "w", "helperTools", "not-json"], { stateDir: state });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /^Usage: agent-hub workspaces set/);
  result = await runCli(["set", "w", "helperTools", "-"], { stateDir: state, stdin: "{ bad" });
  assert.equal(result.code, 2);
  result = await runCli(["set", "w", "helperTools", "[]"], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /helperTools/);
  result = await runCli(["set", "w", "noSuchSetting", "1"], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /unknown key/);
  result = await runCli(["set", "w", "helperTools"], { stateDir: state });
  assert.equal(result.code, 2);
  assert.equal(readFileSync(workspacesPath(state), "utf8"), before);

  result = await runCli([], { stateDir: state });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /^Usage: agent-hub workspaces /);
  result = await runCli(["bogus"], { stateDir: state });
  assert.equal(result.code, 2);
  result = await runCli(["list", "--bad"], { stateDir: state });
  assert.equal(result.code, 2);
  result = await runCli(["show"], { stateDir: state });
  assert.equal(result.code, 2);
  result = await runCli(["add"], { stateDir: state });
  assert.equal(result.code, 2);
});

test("add defaults to the current folder and reports invalid folders, names and descriptions", async () => {
  const state = stateDir();
  let result = await runCli(["add", "here"], { stateDir: state });
  assert.equal(result.code, 0, result.stderr);
  const saved = JSON.parse(readFileSync(workspacesPath(state), "utf8"));
  assert.equal(saved.workspaces.here.path, realpathSync.native(process.cwd()));

  result = await runCli(["add", "Upper", tempDir()], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Invalid workspace name/);
  result = await runCli(["add", "missing", join(root, "no-such-folder")], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /does not exist/);
  result = await runCli(["add", "longdesc", tempDir(), "--description", "x".repeat(201)], { stateDir: state });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /description/);
  result = await runCli(["add", "nodesc", tempDir(), "--description"], { stateDir: state });
  assert.equal(result.code, 2);
});

test("run uses the fake ask, forwards options, reads stdin and exits 1 when a workspace fails", async () => {
  const state = stateDir();
  const dirs = { a: tempDir("a"), b: tempDir("b") };
  await saveWorkspace(state, "a", { path: dirs.a, settings: {} }, { config: CONFIG });
  await saveWorkspace(state, "b", { path: dirs.b, settings: {} }, { config: CONFIG });

  const calls = [];
  const fake = async (config, agent, options) => {
    calls.push({ config, agent, options });
    if (options.cwd === dirs.b && options.prompt === "fail") throw new Error("b failed");
    return `answer from ${options.cwd === dirs.a ? "a" : "b"}`;
  };
  let result = await runCli(["run", "a,b", "fake", "hello"], { stateDir: state, ask: fake });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Workspaces: 2 of 2 answered\./);
  assert.match(result.stdout, /answer from a/);
  assert.match(result.stdout, /answer from b/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].agent, "fake");
  assert.equal(calls[0].options.prompt, "hello");
  assert.equal(calls[0].options.readOnly, true);
  assert.deepEqual(calls.map((call) => call.options.cwd), [dirs.a, dirs.b]);

  calls.length = 0;
  result = await runCli([
    "run", "b,a", "fake", "edit it", "--edit", "--parallel", "1", "--model", "M",
    "--effort", "high", "--role", "auditor", "--timeout", "30", "--json",
  ], { stateDir: state, ask: fake });
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.map((entry) => entry.name), ["b", "a"]);
  assert.deepEqual(parsed.map((entry) => entry.answer), ["answer from b", "answer from a"]);
  const editCall = calls.find((call) => call.options.cwd === dirs.a);
  assert.equal(editCall.options.readOnly, false);
  assert.equal(editCall.options.model, "M");
  assert.equal(editCall.options.effort, "high");
  assert.equal(editCall.options.role, "auditor");
  assert.equal(editCall.options.timeoutSec, 30);

  calls.length = 0;
  result = await runCli(["run", "a,b", "fake", "fail"], { stateDir: state, ask: fake });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /Workspaces: 1 of 2 answered\./);
  assert.match(result.stdout, /No answer: b failed/);

  calls.length = 0;
  result = await runCli(["run", "a", "fake", "-"], {
    stateDir: state, ask: fake, stdin: Readable.from(["prompt from stdin"]),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(calls[0].options.prompt, "prompt from stdin");

  calls.length = 0;
  result = await runCli(["run", "missing", "fake", "hello"], { stateDir: state, ask: fake });
  assert.equal(result.code, 1);
  assert.equal(calls.length, 0);
  assert.match(result.stdout, /No answer: Unknown workspace "missing"/);

  calls.length = 0;
  result = await runCli(["run", "--all", "fake", "hello"], { stateDir: state, ask: fake });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(calls.map((call) => call.options.cwd), [dirs.a, dirs.b]);

  for (const args of [
    ["run"],
    ["run", "a", "fake", "hi", "--parallel", "0"],
    ["run", "a", "fake", "hi", "--parallel", "x"],
    ["run", "a", "fake", "hi", "--role", "nobody"],
    ["run", "a", "fake", "hi", "--timeout", "9999"],
    ["run", "a", "fake", "hi", "--unknown"],
    ["run", "a,", "fake", "hi"],
  ]) {
    const usage = await runCli(args, { stateDir: state, ask: fake });
    assert.equal(usage.code, 2, `${args.join(" ")}: ${usage.stderr}`);
    assert.match(usage.stderr, /^Usage: agent-hub workspaces run/);
  }

  const emptyState = stateDir();
  result = await runCli(["run", "--all", "fake", "hello"], { stateDir: emptyState, ask: fake });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No workspaces are saved/);
});

test("list and show report broken files and stale settings", async () => {
  const state = stateDir();
  const dir = tempDir();
  await saveWorkspace(state, "old", { path: dir, settings: { agents: { fake: { effort: "high" } } } }, { config: CONFIG });
  const stale = structuredClone(CONFIG);
  delete stale.agents.fake.effortArgs;
  const resultShow = await runCli(["show", "old"], { stateDir: state, config: stale });
  assert.equal(resultShow.code, 1);
  assert.match(resultShow.stdout, /problem:/);
  assert.match(resultShow.stdout, /no effort setting/);

  const brokenState = stateDir();
  mkdirSync(join(brokenState, "local"), { recursive: true });
  writeFileSync(workspacesPath(brokenState), "{ broken");
  let result = await runCli(["list"], { stateDir: brokenState });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /could not be read/);
  result = await runCli(["list", "--json"], { stateDir: brokenState });
  assert.equal(result.code, 1);
  const listed = JSON.parse(result.stdout);
  assert.deepEqual(listed.workspaces, {});
  assert.equal(listed.problems.length, 1);
  assert.match(listed.problems[0], /could not be read/);
  result = await runCli(["show", "x"], { stateDir: brokenState });
  assert.equal(result.code, 1);
  result = await runCli(["which", dir], { stateDir: brokenState });
  assert.equal(result.code, 1);
});

test("prepareCommand and testCommand are saved exactly as they are typed or piped, and show lists them", async () => {
  const state = stateDir();
  assert.equal((await runCli(["add", "w", tempDir()], { stateDir: state })).code, 0);

  let result = await runCli(["set", "w", "testCommand", "npm test"], { stateDir: state, isInteractive: true });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Set testCommand on workspace "w"\./m);
  assert.match(result.stdout, /The hub runs this command in copies of the project when several workers build parts of it \(the worker chain\), with your account's permissions, on code that helpers wrote, and without asking each time\./);
  assert.equal(readWorkspaces(state).workspaces.w.settings.testCommand, "npm test");

  for (const [typed, isNoted] of [['"./my tests/run.sh"', true], ['"C:\\tools\\run me.cmd"', true], ['"./my tests/run.sh" "a b"', false], ["npm ci", false]]) {
    result = await runCli(["set", "w", "prepareCommand", typed], { stateDir: state, isInteractive: true });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(readWorkspaces(state).workspaces.w.settings.prepareCommand, typed);
    assert.equal(/looks for one program/.test(result.stdout), isNoted, typed);
  }

  result = await runCli(["set", "w", "testCommand", "-"], {
    stateDir: state, isInteractive: true, stdin: Readable.from(["npm run build"]),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readWorkspaces(state).workspaces.w.settings.testCommand, "npm run build");

  result = await runCli(["set", "w", "prepareCommand", "-"], {
    stateDir: state, isInteractive: true, stdin: Readable.from(["npm run prep\n"]),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readWorkspaces(state).workspaces.w.settings.prepareCommand, "npm run prep");

  result = await runCli(["show", "w"], { stateDir: state });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^  prepareCommand: "npm run prep"$/m);
  assert.match(result.stdout, /^  testCommand: "npm run build"$/m);
  assert.doesNotMatch(result.stdout, /(prepareCommand|testCommand): .*\(hub:/);

  result = await runCli(["unset", "w", "testCommand"], { stateDir: state, isInteractive: true });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(Object.hasOwn(readWorkspaces(state).workspaces.w.settings, "testCommand"), false);
  assert.equal(readWorkspaces(state).workspaces.w.settings.prepareCommand, "npm run prep");
});

test("a workspace with commands is replaced or removed only by a person at the terminal", async () => {
  const state = stateDir(), folder = tempDir();
  const run = (args, isInteractive) => runCli(args, { stateDir: state, isInteractive });
  assert.equal((await run(["add", "w", folder], false)).code, 0);
  assert.equal((await run(["add", "w", folder], false)).code, 0, "without commands nothing is lost");
  assert.equal((await run(["set", "w", "testCommand", "npm test"], true)).code, 0);
  for (const args of [["add", "w", folder], ["remove", "w"]]) {
    const refused = await run(args, false);
    assert.equal(refused.code, 1, args[0]);
    assert.match(refused.stderr, new RegExp(`own terminal: agent-hub workspaces ${args[0]} w`));
    assert.equal(readWorkspaces(state).workspaces.w.settings.testCommand, "npm test");
  }
  assert.equal((await run(["remove", "w"], true)).code, 0);
  assert.deepEqual(readWorkspaces(state).workspaces, {});
});

test("command values are validated with exact limits", async () => {
  const state = stateDir();
  assert.equal((await runCli(["add", "w", tempDir()], { stateDir: state })).code, 0);
  const before = readFileSync(workspacesPath(state), "utf8");
  for (const [key, value] of [
    ["testCommand", "x".repeat(501)],
    ["testCommand", "   "],
    ["testCommand", "two\nlines"],
    ["prepareCommand", ""],
  ]) {
    const result = await runCli(["set", "w", key, value], { stateDir: state, isInteractive: true });
    assert.equal(result.code, 1, `${key} ${JSON.stringify(value)}: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(key));
  }
  assert.equal(readFileSync(workspacesPath(state), "utf8"), before);
  const ok = await runCli(["set", "w", "testCommand", "x".repeat(500)], { stateDir: state, isInteractive: true });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(readWorkspaces(state).workspaces.w.settings.testCommand, "x".repeat(500));
});

test("command keys need a person at the terminal and dotted keys remain errors", async () => {
  const state = stateDir();
  assert.equal((await runCli(["add", "w", tempDir()], { stateDir: state })).code, 0);
  const before = readFileSync(workspacesPath(state), "utf8");

  for (const [args, pattern] of [
    [["set", "w", "testCommand", "npm test"], /agent-hub workspaces set w testCommand "npm test"/],
    [["set", "w", "prepareCommand", "npm ci"], /agent-hub workspaces set w prepareCommand "npm ci"/],
    [["unset", "w", "testCommand"], /agent-hub workspaces unset w testCommand/],
    [["unset", "w", "prepareCommand"], /agent-hub workspaces unset w prepareCommand/],
  ]) {
    const result = await runCli(args, { stateDir: state, isInteractive: false });
    assert.equal(result.code, 1, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /own terminal/);
    assert.match(result.stderr, pattern);
    assert.equal(readFileSync(workspacesPath(state), "utf8"), before);
  }

  for (const [args, expected] of [
    [["set", "w", "testCommand.x", '"npm test"'], 1],
    [["set", "w", "prepareCommand.x", "npm test"], 2],
    [["unset", "w", "testCommand.x"], 1],
  ]) {
    for (const isInteractive of [true, false]) {
      const result = await runCli(args, { stateDir: state, isInteractive });
      assert.equal(result.code, expected, `${args.join(" ")} (${isInteractive}): ${result.stderr}`);
      assert.equal(readFileSync(workspacesPath(state), "utf8"), before);
    }
  }

  const other = await runCli(["set", "w", "helperTools", '["find_files"]'], { stateDir: state, isInteractive: false });
  assert.equal(other.code, 0, other.stderr);
});

test("settings changed at the same time are all kept", async () => {
  const state = stateDir();
  assert.equal((await runCli(["add", "game", tempDir()], { stateDir: state })).code, 0);
  const changes = [["defaultTimeoutSec", "300"], ["helperTools", '["find_files"]'], ["agents.fake.enabled", "false"], ["approvalGates.delete", '"deny"']];
  const results = await Promise.all(changes.map(([key, value]) => runCli(["set", "game", key, value], { stateDir: state })));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(readWorkspaces(state).workspaces.game.settings, {
    defaultTimeoutSec: 300, helperTools: ["find_files"], agents: { fake: { enabled: false } }, approvalGates: { delete: "deny" },
  });
});
