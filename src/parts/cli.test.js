import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { hidePersonalGitSettings, listFiles, makeProject, writeFiles } from "../../dev/parts-fixture.js";
import { pretendServices, result } from "../../dev/pretend-helpers.js";
import { createJobRegistry } from "../async-jobs.js";
import { saveSettings } from "../harness-hub/settings.js";
import { RunDriver, readChain, startChain } from "./run.js";
import { partsCommand } from "./cli.js";
import { readRun } from "./store.js";
import { createPartsActions } from "./tools.js";

const AGENT = { enabled: true, command: "node", args: ["{mode}"], modeArgs: { edit: [], read: ["--read"] }, modelArgs: ["{model}"] };
const TEAM = { presetWorker: { agent: "qwen" }, presetAuditor: { agent: "codex" }, presetTestWriter: { agent: "qwen" }, presetDebloater: { agent: "deepseek" } };

let base, counter = 0;
before(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "parts-cli-")));
  hidePersonalGitSettings(base);
});
after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

function sink() {
  const chunks = [];
  return {
    write(chunk) { chunks.push(String(chunk)); },
    get text() { return chunks.join(""); },
  };
}

function setUp({ play = {}, commands, files = { "app.txt": "one\n" }, test: testCommand } = {}) {
  const folder = path.join(base, String(counter += 1));
  const stateDir = path.join(folder, "hub"), root = path.join(folder, "parts");
  const project = makeProject(folder, files);
  saveSettings(stateDir, { preset: "medium", ...TEAM });
  if (commands) writeFiles(stateDir, { "local/workspaces.json": JSON.stringify({ version: 1, workspaces: { it: { path: project, settings: commands } } }) });
  const config = {
    maxDepth: 2, maxInFlight: 6, defaultTimeoutSec: 600, includeSharedSkills: true,
    agents: { codex: AGENT, claude: AGENT, deepseek: AGENT, qwen: AGENT },
  };
  const { services, calls, commands: ran } = pretendServices({ context: { config, stateDir, root }, play, ...(testCommand ? { test: testCommand } : {}) });
  return { folder, project, stateDir, root, config, services, calls, ran };
}

async function start(place, parts = { api: "Build the api" }, caller = "claude") {
  const list = Object.entries(parts).map(([name, task]) => ({ name, task, files: [], skills: [] }));
  return startChain({
    project: place.project, parts: list, workers: 6, helpers: 5, canMergerTest: true, caller,
  }, { context: { config: place.config, stateDir: place.stateDir, root: place.root } });
}

async function cli(place, args, extra = {}) {
  const stdout = sink(), stderr = sink();
  const code = await partsCommand(args, {
    config: place.config, stateDir: place.stateDir, root: place.root,
    stdout, stderr, ask: place.services.ask, runCommand: place.services.runCommand,
    cwd: place.project, isInteractive: false, ...extra,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test("parts lists this project's runs, all runs with --all, and prints JSON", async () => {
  const place = setUp();
  const one = await start(place, { api: "Build the api" });
  const other = makeProject(place.folder, { "other.txt": "x\n" }, "another project");
  const two = await startChain({
    project: other, parts: [{ name: "web", task: "Build the web", files: [], skills: [] }],
    workers: 6, helpers: 5, canMergerTest: true, caller: "claude",
  }, { context: { config: place.config, stateDir: place.stateDir, root: place.root } });
  const here = await cli(place, []);
  assert.equal(here.code, 0, here.stderr);
  assert.match(here.stdout, new RegExp(`${one.run}\\s+working\\s+api`));
  assert.equal(here.stdout.includes(two.run), false);
  const all = await cli(place, ["--all"]);
  assert.equal(all.code, 0, all.stderr);
  assert.match(all.stdout, new RegExp(one.run));
  assert.match(all.stdout, new RegExp(two.run));
  const json = await cli(place, ["--json"]);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.project, fs.realpathSync.native(place.project));
  assert.deepEqual(parsed.runs.map(({ run_id: id, parts }) => [id, parts]), [[one.run, ["api"]]]);
  const allJson = JSON.parse((await cli(place, ["--all", "--json"])).stdout);
  assert.deepEqual(allJson.runs.map(({ run_id: id }) => id).sort(), [one.run, two.run].sort());
  assert.equal((await cli(place, ["--bogus"])).code, 2);
});

test("parts run drives to a question, takes a number or free text, and goes on to ready", async () => {
  const place = setUp({
    play: { "implementor api": ({ write, call, prompt }) => {
      if (call.count === 1) return result({ status: "stuck", question: "Which port?" });
      if (call.count === 2) return result({ status: "stuck", question: "Which port?" });
      assert.match(prompt, /Take 81/);
      write("api.txt", "81\n");
      return result();
    } },
  });
  const { run } = await start(place);
  const first = await cli(place, ["run", run]);
  assert.equal(first.code, 3, first.stderr);
  assert.match(first.stdout, /Which port\?/);
  assert.match(first.stdout, /again/);
  const second = await cli(place, ["run", run], {
    isInteractive: true, stdin: Readable.from(["1\n", "Take 81\n"]),
  });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /Which port\?/);
  assert.match(second.stdout, /Answer:/);
  assert.match(second.stdout, /ready/);
  assert.match(second.stdout, /agent-hub parts run/);
  assert.equal(listFiles(place.project)["api.txt"], undefined, "nothing lands yet");
  const state = await cli(place, ["run", run, "--json"]);
  assert.equal(state.code, 0, state.stderr);
  assert.equal(JSON.parse(state.stdout).state, "ready");
});

test("without a person to ask, one part's question stops no other part, and asking again starts nothing", async () => {
  let isStopped = false;
  const place = setUp({
    play: {
      "implementor api": () => result({ status: "stuck", question: "Which port?" }),
      "implementor web": async ({ write, options }) => {
        await new Promise((resolve) => { setTimeout(resolve, 600); });
        isStopped = Boolean(options.signal?.aborted);
        write("web.txt", "web\n");
        return result();
      },
    },
  });
  const { run } = await start(place, { api: "Build the api", web: "Build the web" });
  const first = await cli(place, ["run", run, "--json"]);
  assert.equal(first.code, 3, first.stderr);
  assert.equal(isStopped, false);
  assert.match(JSON.stringify(JSON.parse(first.stdout).questions), /Which port/);
  assert.equal(place.calls.filter((call) => call.role === "implementor" && call.place === "web").length, 1);
  const before = place.calls.length;
  for (const args of [["run", run, "--json"], ["run", run]]) assert.equal((await cli(place, args)).code, 3);
  assert.equal(place.calls.length, before);
});

test("a plain terminal does not make itself the caller of a run that has none", async (t) => {
  const caller = process.env.AGENT_HUB_CALLER;
  delete process.env.AGENT_HUB_CALLER;
  t.after(() => { if (caller !== undefined) process.env.AGENT_HUB_CALLER = caller; });
  const place = setUp();
  const { run, runDir = path.join(place.root, run) } = await start(place, undefined, "");
  assert.equal((await cli(place, ["run", run, "--json"])).code, 0);
  assert.equal(readRun(runDir).caller || "none", "none");
  process.env.AGENT_HUB_CALLER = "codex";
  assert.equal((await cli(place, ["run", run, "--json"])).code, 0);
  assert.equal(readRun(runDir).caller, "codex");
});

test("parts land asks y/N with the number of files, lands on yes, and --yes skips the question", async () => {
  const place = setUp();
  const first = await start(place, { api: "Build the api" });
  assert.equal((await cli(place, ["run", first.run])).code, 0);
  const before = listFiles(place.project);
  let question;
  const no = await cli(place, ["land", first.run], { askYesNo: async (asked) => { question = asked; return false; } });
  assert.equal(no.code, 0, no.stderr);
  assert.match(question, /1 file/);
  assert.match(no.stdout, /Cancelled/);
  assert.deepEqual(listFiles(place.project), before);
  const yes = await cli(place, ["land", first.run], { isInteractive: true, stdin: Readable.from(["y\n"]) });
  assert.equal(yes.code, 0, yes.stderr);
  assert.match(yes.stdout, /1 file/);
  assert.match(yes.stdout, /Landed 1 file/);
  assert.equal(listFiles(place.project)["api.txt"], "api is built\n");
  const second = await start(place, { web: "Build the page" });
  assert.equal((await cli(place, ["run", second.run])).code, 0);
  const forced = await cli(place, ["land", second.run, "--yes"], {
    askYesNo: async () => { throw new Error("must not ask with --yes"); },
  });
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(listFiles(place.project)["web.txt"], "web is built\n");
  assert.equal((await cli(place, ["land", first.run], { askYesNo: async () => { throw new Error("already landed"); } })).code, 0);
});

test("parts end refuses work that never landed until --discard, and unknown ids fail", async () => {
  const place = setUp();
  const { run, runDir } = await start(place);
  assert.equal((await cli(place, ["run", run])).code, 0);
  const refused = await cli(place, ["end", run]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /discard/);
  assert.equal(fs.existsSync(runDir), true);
  const ended = await cli(place, ["end", run, "--discard"]);
  assert.equal(ended.code, 0, ended.stderr);
  assert.match(ended.stdout, /Ended run/);
  assert.equal(fs.existsSync(runDir), false);
  for (const command of [["run", "nope"], ["land", "nope"], ["end", "nope"]]) {
    const missing = await cli(place, command);
    assert.equal(missing.code, 1, command.join(" "));
    assert.match(missing.stderr, /There is no run "nope"/);
  }
});

test("parts end takes a stopped landing back with --discard, and without it names the calls to make", async (t) => {
  const place = setUp();
  const { run, runDir } = await start(place);
  assert.equal((await cli(place, ["run", run])).code, 0);
  const real = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(place.project, "api.txt")) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return real(from, to);
  });
  const stopped = await cli(place, ["land", run, "--yes"]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stderr, /Nothing was landed at api\.txt/);
  assert.equal(fs.existsSync(path.join(place.project, "api.txt")), false);
  t.mock.restoreAll();
  const refused = await cli(place, ["end", run]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(`parts_land[^]*agent-hub parts land ${run}`));
  assert.match(refused.stderr, new RegExp(`parts_end[^]*discard: true[^]*agent-hub parts end ${run} --discard`));
  assert.equal(fs.existsSync(runDir), true);
  const ended = await cli(place, ["end", run, "--discard"]);
  assert.equal(ended.code, 0, ended.stderr);
  assert.match(ended.stdout, /Ended run/);
  assert.equal(fs.existsSync(runDir), false);
  assert.deepEqual(listFiles(place.project), { "app.txt": "one\n" });
});

test("only one chat or terminal drives a run, and the other side is told who holds it", async () => {
  const place = setUp();
  const { run, runDir } = await start(place);
  const chat = await RunDriver.open(runDir, place.services);
  try {
    const chainFile = path.join(runDir, "state", "chain.json");
    const before = fs.readFileSync(chainFile, "utf8");
    const refused = await cli(place, ["run", run]);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /chat/i);
    assert.equal(fs.readFileSync(chainFile, "utf8"), before, "the command changed nothing");
  } finally {
    chat.close();
  }
  const terminal = await RunDriver.open(runDir, place.services, { source: "terminal" });
  const jobRegistry = createJobRegistry();
  const actions = createPartsActions({
    config: place.config, stateDir: place.stateDir, caller: "claude", jobRegistry, root: place.root,
    ask: place.services.ask, runCommand: place.services.runCommand,
  });
  try {
    await assert.rejects(actions.handle({ action: "parts_run", run_id: run }), (error) => {
      assert.match(error.message, /terminal/i);
      return true;
    });
  } finally {
    actions.close();
    jobRegistry.close();
    terminal.close();
  }
});

test("Ctrl+C stops the command cleanly and the run can be continued later", async () => {
  let isBlocked = true, started;
  const helperStarted = new Promise((resolve) => { started = resolve; });
  const place = setUp({
    play: { "implementor api": ({ write, options }) => {
      if (!isBlocked) { write("api.txt", "api is built\n"); return result(); }
      started();
      return new Promise((_, reject) => {
        if (options.signal?.aborted) reject(new Error("stopped"));
        else options.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    } },
  });
  const { run, runDir } = await start(place);
  const stop = new AbortController();
  const stdout = sink(), stderr = sink();
  const running = partsCommand(["run", run], {
    config: place.config, stateDir: place.stateDir, root: place.root,
    stdout, stderr, ask: place.services.ask, runCommand: place.services.runCommand,
    cwd: place.project, signal: stop.signal, isInteractive: false,
  });
  await helperStarted;
  stop.abort();
  assert.equal(await running, 130, stderr.text);
  assert.deepEqual(readChain(runDir).chain.running, {});
  isBlocked = false;
  const resumed = await cli(place, ["run", run]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stdout, /ready/);
  assert.equal(fs.readFileSync(path.join(runDir, "parts", "api", "api.txt"), "utf8"), "api is built\n");
});
