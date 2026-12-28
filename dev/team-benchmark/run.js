// Compares two ways of working with the Medium preset on the same tasks: today's order of steps, and runs of parts.
// Every run is a real Claude Code chat with its own copy of a project and its own hub state. It uses the paid plans of
// all agents, so nothing starts without --yes. See docs/pipeline.md for the results.
//
//   node dev/team-benchmark/run.js prepare WORK          the project, its packages and a frozen copy of this hub
//   node dev/team-benchmark/run.js check WORK            free: each part fails its hidden tests until its sample is in
//   node dev/team-benchmark/run.js start WORK NAME TASK WAY --yes
//   node dev/team-benchmark/run.js series WORK ROUNDS --yes   every task and both ways, side by side
//   node dev/team-benchmark/run.js judge WORK NAME
//   node dev/team-benchmark/run.js report WORK [NAME...]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawn } from "cross-spawn"; // starts claude.cmd on Windows too
import { exportFixture, prepareRepository, removeEntry, resolveCommit, runGit } from "../../bin/benchmark-tasks.js";
import { programFile } from "../../src/executable-lookup.js";
import { writeJsonFile as saveJson } from "../../src/harness-hub/protocol.js";
import { readSettings } from "../../src/harness-hub/settings.js";
import { killTree, trackChild } from "../../src/workers.js";
import { WAYS, checkLimits, readCalls, readChat, readTap, summarizeWay, weigh } from "./measure.js";

const HUB = resolve(import.meta.dirname, "..", "..");
const TASKS = join(import.meta.dirname, "tasks");
const TASK_PARTS = Object.freeze({ three: 3, four: 4 });
const BASE_COMMIT = "ac7205c";
const ARCHITECT = "claude-opus-5-6";
const TEST_ARGS = ["--test", "--test-concurrency=4", "src/{metrics,triggers,history,workspaces,work-queue}/*.test.js"];
const TEST_COMMAND = `node ${TEST_ARGS.slice(0, 2).join(" ")} "${TEST_ARGS[2]}"`;
const TIME_LIMIT_MS = 90 * 60_000;
const RECORD_EVERY_MS = 5000;
// The runs share the user's Claude plan. Above these shares of its limits no new run starts.
const MAX_SHARE = Object.freeze({ five_hour: 0.6, seven_day: 0.8 });
const HOOKS = Object.freeze({ SessionStart: [], UserPromptSubmit: ["--agent-hub-managed"], Stop: ["--agent-hub-managed"], PostToolUse: ["--agent-hub-managed"] });

const readJson = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const readText = (path) => (fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "");

/** Without the settings of the chat or hub that starts the benchmark: each run signs in and is set up by itself. */
function cleanEnvironment(extra = {}) {
  const kept = Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC|AGENT_HUB|GIT_|NODE_TEST)|^NoDefaultCurrentDirectoryInExePath$/i.test(name));
  return { ...Object.fromEntries(kept), ...extra };
}

/** WORK/project is what every run starts from, WORK/hub the frozen hub, WORK/node_modules the packages that both find above them. */
function prepare(work) {
  for (const name of ["project", "hub", "node_modules"]) {
    if (fs.existsSync(join(work, name))) throw new Error(`${join(work, name)} is there already. Use an empty folder.`);
  }
  fs.mkdirSync(work, { recursive: true });
  fs.cpSync(join(HUB, "node_modules"), join(work, "node_modules"), { recursive: true, dereference: true });

  const project = join(work, "project");
  exportFixture(resolveCommit(BASE_COMMIT), project, join(work, "index"));
  const packageFile = join(project, "package.json");
  const text = fs.readFileSync(packageFile, "utf8");
  const changed = text.replace('"test": "node --test"', `"test": ${JSON.stringify(TEST_COMMAND)}`);
  if (changed === text) throw new Error("The test script of the project was not found.");
  fs.writeFileSync(packageFile, changed);
  prepareRepository(project);

  const hub = join(work, "hub");
  for (const name of ["src", "bin", "dsh", "agy", "skills", "examples", "docs", "packaging", "package.json"]) {
    fs.cpSync(join(HUB, name), join(hub, name), { recursive: true });
  }
  const store = join(hub, "src", "parts", "store.js");
  const before = fs.readFileSync(store, "utf8");
  const after = before.replace('return join(realHome(home), ".agent-hub", "parts");', "return process.env.TEAM_BENCHMARK_PARTS;");
  if (after === before) throw new Error("The place of the runs of parts was not found in store.js.");
  fs.writeFileSync(store, after);

  const team = Object.entries(readSettings(HUB)).filter(([name]) => name.startsWith("preset"));
  saveJson(join(work, "team.json"), { ...Object.fromEntries(team), preset: "medium" });
  fs.copyFileSync(join(HUB, "agents.config.json"), join(work, "config.json"));
}

function runTests(folder, args, env = {}) {
  const run = spawnSync(process.execPath, [args[0], "--test-reporter=tap", ...args.slice(1)], {
    cwd: folder, env: cleanEnvironment(env), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60_000, windowsHide: true,
  });
  return { ...readTap(run.stdout ?? ""), exitCode: run.status };
}

const runProjectTests = (folder) => runTests(folder, TEST_ARGS);

/** The commit a run started from, also when it made commits of its own. */
const firstCommit = (project) => runGit(project, ["rev-list", "--max-parents=0", "HEAD"]).trim();

/** The hidden tests of a task on a delivered project, with the numbers of the parts that failed. */
function judgeFolder(folder, task) {
  const result = runTests(TASKS, ["--test", "--test-timeout=120000", `${task}.judge.js`], { JUDGE_ROOT: folder });
  const failedParts = new Set(result.failed.map((name) => Number(name.split(" ")[0])).filter(Boolean));
  return { ...result, failedParts: [...failedParts].sort() };
}

/** Every file of the project as it stands, without what Git ignores. */
function copyDelivered(project, target) {
  removeEntry(target);
  const files = runGit(project, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  for (const file of new Set(files)) {
    const from = join(project, file);
    if (!fs.existsSync(from)) continue; // deleted by the run
    fs.mkdirSync(dirname(join(target, file)), { recursive: true });
    fs.copyFileSync(from, join(target, file));
  }
}


function check(work) {
  let isGood = true;
  const say = (isOk, text) => {
    isGood &&= isOk;
    console.log(`${isOk ? "ok" : "WRONG"}  ${text}`);
  };
  const start = runProjectTests(join(work, "project"));
  say(start.exitCode === 0 && start.passed > 200, `the untouched project: ${start.passed} of ${start.tests} tests pass`);
  for (const [task, parts] of Object.entries(TASK_PARTS)) {
    const folder = join(work, "check", task);
    copyDelivered(join(work, "project"), folder);
    runGit(folder, ["init", "-q"]);
    for (let done = 0; done <= parts; done += 1) {
      if (done) runGit(folder, ["apply", "--whitespace=nowarn", join(TASKS, "samples", `${task}-${done}.patch`)]);
      const judged = judgeFolder(folder, task);
      const own = runProjectTests(folder);
      const missing = Array.from({ length: parts - done }, (_, index) => done + index + 1);
      say(judged.tests > 0 && String(judged.failedParts) === String(missing) && own.exitCode === 0,
        `${task} with ${done} of ${parts} parts: hidden tests of [${judged.failedParts}] fail, project tests exit ${own.exitCode} ${own.failed.join("; ")}`);
    }
  }
  return isGood;
}

/** The settings of one run: the hub's state, and what Claude Code gets instead of the user's own settings. */
function writeRunSettings(work, folder, way) {
  const project = join(folder, "project");
  const state = join(folder, "state");
  saveJson(join(state, "local", "harness-hub.json"), readJson(join(work, "team.json")));
  saveJson(join(state, "local", "workspaces.json"), { version: 1, workspaces: { project: { path: project, settings: { testCommand: TEST_COMMAND } } } });
  saveJson(join(folder, "config.json"), { ...readJson(join(work, "config.json")), workerChain: { enabled: way === "chain" } });
  // The probe switch keeps the hub from writing to the user's own ~/.agent-hub and from looking for updates.
  const env = {
    AGENT_HUB_MANAGER_PROBE: "1",
    AGENT_HUB_STATE_DIR: state, AGENT_HUB_CONFIG: join(folder, "config.json"), AGENT_HUB_WINDOW: "0", TEAM_BENCHMARK_PARTS: join(folder, "parts"),
  };
  const script = join(work, "hub", "bin", "skill-hook.js").replaceAll("\\", "/");
  const hooks = Object.fromEntries(Object.entries(HOOKS).map(([event, args]) => [event, [{
    ...(event === "PostToolUse" ? { matcher: "^(Read|Grep|Glob|Bash|PowerShell|mcp__agent[-_]hub__.*)$" } : {}),
    hooks: [{ type: "command", command: [`node "${script}"`, ...args].join(" "), timeout: 10 }],
  }]]));
  saveJson(join(folder, "settings.json"), { hooks });
  saveJson(join(folder, "mcp.json"), {
    mcpServers: { "agent-hub": { type: "stdio", command: "node", args: [join(work, "hub", "src", "server.js")], env: { ...env, AGENT_HUB_CALLER: "claude" } } },
  });
  return env;
}

/** Keeps the saved state of a run of parts, because ending the run deletes it. */
function recordParts(folder) {
  const parts = join(folder, "parts");
  const copy = () => {
    try {
      for (const file of fs.globSync("*/*/state/*.json", { cwd: parts })) {
        const target = join(folder, "records", file.replaceAll(/[\\/]state[\\/]|[\\/]/g, "-"));
        fs.mkdirSync(dirname(target), { recursive: true });
        fs.copyFileSync(join(parts, file), target);
      }
    } catch {
      // not there yet, being written or just removed; the last copies stay
    }
  };
  const timer = setInterval(copy, RECORD_EVERY_MS);
  return () => {
    clearInterval(timer);
    copy();
  };
}

/** One real run. Resolves when the chat is over or its time is up; `judge` measures it. */
async function start(work, name, task, way) {
  const folder = join(work, "runs", name);
  if (fs.existsSync(folder)) throw new Error(`${folder} is there already. Every started run counts, so give the next one a new name.`);
  const project = join(folder, "project");
  fs.cpSync(join(work, "project"), project, { recursive: true });
  const env = writeRunSettings(work, folder, way);
  const run = { name, task, way, model: ARCHITECT, startedAt: new Date().toISOString() };
  saveJson(join(folder, "run.json"), run);

  const claude = programFile("claude");
  const stopRecording = recordParts(folder);
  const began = performance.now();
  const logs = ["chat.jsonl", "errors.txt"].map((file) => fs.openSync(join(folder, file), "w"));
  const child = spawn(claude, [
    "-p", "--output-format", "stream-json", "--verbose", "--model", ARCHITECT, "--permission-mode", "auto", "--permission-prompts", "none",
    "--allowedTools", "mcp__agent-hub", "--setting-sources", "project", "--settings", join(folder, "settings.json"),
    "--strict-mcp-config", "--mcp-config", join(folder, "mcp.json"),
  ], {
    cwd: project, stdio: ["pipe", ...logs], windowsHide: true, detached: process.platform !== "win32",
    env: cleanEnvironment({ ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1" }),
  });
  logs.forEach((file) => fs.closeSync(file));
  trackChild(child);
  let isTimedOut = false;
  const timer = setTimeout(() => {
    isTimedOut = true;
    killTree(child);
  }, TIME_LIMIT_MS);
  const exitCode = await new Promise((done, fail) => {
    child.once("error", fail);
    child.once("exit", done);
    child.stdin.on("error", () => {}); // it ended before it read the task, and its exit code says so
    child.stdin.end(fs.readFileSync(join(TASKS, `${task}.md`), "utf8"));
  }).finally(() => {
    clearTimeout(timer);
    stopRecording();
  });
  saveJson(join(folder, "run.json"), { ...run, seconds: Math.round((performance.now() - began) / 1000), exitCode, isTimedOut });
}

/** When the user's Claude plan is too far used: the time at which its limit starts anew. */
function limitEnds(results) {
  return Math.max(0, ...results.flatMap(({ chat: { limits } }) => Object.entries(MAX_SHARE)
    .filter(([name, share]) => limits[name]?.utilization > share).map(([name]) => limits[name].resetsAt * 1000)));
}

/** ROUNDS times every task in both ways. The two ways of a task run at the same time, so that a slow hour hits both. */
async function series(work, rounds) {
  let results = [];
  let number = 0;
  for (let round = 0; round < rounds; round += 1) {
    for (const [index, task] of Object.keys(TASK_PARTS).entries()) {
      const waitMs = limitEnds(results) - Date.now();
      if (waitMs > 0) {
        console.log(`Waiting ${Math.ceil(waitMs / 60_000)} min, because much of the Claude plan is used.`);
        await new Promise((done) => { setTimeout(done, waitMs + 60_000); });
      }
      const ways = (round + index) % 2 ? WAYS.toReversed() : WAYS;
      const pair = ways.map((way) => ({ name: `r${String(number += 1).padStart(2, "0")}`, way }));
      await Promise.all(pair.map(({ name, way }) => start(work, name, task, way)));
      results = pair.map(({ name }) => judge(work, name));
      for (const result of results) console.log(line(result));
    }
  }
}

/** Measures and judges a finished run. May be repeated: it only reads what the run left. */
function judge(work, name) {
  const folder = join(work, "runs", name);
  const run = readJson(join(folder, "run.json"));
  const project = join(folder, "project");
  const delivered = join(folder, "delivered");
  copyDelivered(project, delivered);
  runGit(project, ["add", "-A", "--intent-to-add"]);
  fs.writeFileSync(join(folder, "delivered.patch"), runGit(project, ["diff", "--no-ext-diff", "--no-textconv", firstCommit(project)]));
  const { answer, ...chat } = readChat(readText(join(folder, "chat.jsonl")));
  const { calls, ...helpers } = readCalls(readText(join(folder, "state", "logs", "calls.jsonl")));
  const judged = judgeFolder(delivered, run.task);
  const own = runProjectTests(delivered);
  const architect = weigh(chat.tokens);
  const result = {
    ...run, isRight: run.exitCode === 0 && chat.isComplete && judged.exitCode === 0 && judged.tests > 0 && own.exitCode === 0,
    judged, own, chat, helpers, calls: calls.length, architect, usage: architect + weigh(helpers.tokens),
    hasTokens: chat.hasTokens && helpers.withoutTokens === 0,
  };
  fs.writeFileSync(join(folder, "answer.md"), answer);
  saveJson(join(folder, "calls.json"), calls);
  saveJson(join(folder, "result.json"), result);
  return result;
}

const line = (run) => [
  run.name, run.task, run.way, run.isRight ? "right" : `wrong [${run.judged.failedParts}]`, `${(run.seconds / 60).toFixed(1)} min`,
  `architect ${run.architect}`, `usage ${run.hasTokens ? run.usage : "incomplete"}`, `${run.calls} calls`, `${run.bugs ?? "?"} bugs`,
  `Claude plan ${Object.entries(run.chat.limits).map(([name, { utilization }]) => `${name} ${Math.round(utilization * 100)}%`).join(", ")}`,
].join("  ");

/** `bugs.json` in WORK holds the confirmed blocking and major bugs per run, counted by hand: { "NAME": 1 }. */
function report(work, names) {
  const bugs = fs.existsSync(join(work, "bugs.json")) ? readJson(join(work, "bugs.json")) : {};
  const all = names.length ? names : fs.readdirSync(join(work, "runs"));
  const runs = all.map((name) => ({ ...readJson(join(work, "runs", name, "result.json")), bugs: bugs[name] }));
  const ways = Object.fromEntries(WAYS.map((way) => [way, summarizeWay(runs.filter((run) => run.way === way))]));
  return [...runs.map(line), JSON.stringify(ways, null, 1), JSON.stringify(checkLimits(ways.today, ways.chain), null, 1)].join("\n");
}

async function main([command, folder, ...rest]) {
  if (!folder) throw new Error("Usage: see the first lines of dev/team-benchmark/run.js.");
  const work = resolve(folder);
  if (command === "prepare") prepare(work);
  else if (command === "check") return check(work) ? 0 : 1;
  else if (command === "judge") console.log(JSON.stringify(judge(work, rest[0]), null, 2));
  else if (command === "report") console.log(report(work, rest));
  else if (command === "start" || command === "series") {
    if (rest.at(-1) !== "--yes") throw new Error("This starts real agents and uses your plans. Add --yes to start.");
    if (command === "series") {
      if (!/^[1-9]$/.test(rest[0])) throw new Error("series needs the number of rounds, from 1 to 9.");
      await series(work, Number(rest[0]));
      return 0;
    }
    const [name, task, way] = rest;
    if (!/^[a-z0-9-]+$/.test(name ?? "") || !Object.hasOwn(TASK_PARTS, task ?? "") || !WAYS.includes(way)) throw new Error("start needs a name, a task (three, four) and a way (today, chain).");
    await start(work, name, task, way);
    console.log(line(judge(work, name)));
  } else throw new Error(`Unknown command ${command}.`);
  return 0;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
