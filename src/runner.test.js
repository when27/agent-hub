import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// A fake agent CLI on PATH. On Windows it sits behind a .cmd shim, like npm-installed agents do.
const root = mkdtempSync(join(tmpdir(), "hub-runner-"));
const bin = join(root, "bin");
const work = join(root, "work");
process.env.AGENT_HUB_STATE_DIR = join(root, "state");
for (const dir of [bin, work]) (await import("node:fs")).mkdirSync(dir, { recursive: true });
writeFileSync(join(bin, "hubfake.cjs"), `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
if (process.argv.slice(-3).join(" ") === "mcp list --json") return console.log(JSON.stringify([{ name: "agent-hub", transport: { args: [${JSON.stringify(join(import.meta.dirname, "server.js"))}] } }, { name: "notes" }]));
let input = "";
process.stdin.on("data", d => (input += d));
process.stdin.on("end", () => {
  if (input.includes("STEPS")) {
    const step = (usage) => console.log(JSON.stringify({ type: "status", phase: "step_end", usage }));
    step({ inputTokens: 100, cacheReadTokens: 50, outputTokens: 10 });
    if (input.includes("STEPS-FAIL")) return process.exitCode = 1;
    if (input.includes("STEPS-WAIT")) return setInterval(() => {}, 1000);
    step({ inputTokens: 20, cacheReadTokens: 140, outputTokens: 5 });
    return console.log(JSON.stringify({ type: "final", sessionId: "d1", text: "done" }));
  }
  if (input.includes("HANG")) {
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(process.env.HUBFAKE_PIDS, JSON.stringify([process.pid, grandchild.pid]));
    setInterval(() => {}, 1000);
    return;
  }
  if (input.includes("EXITED-PIPES")) {
    const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write('late-output\\\\n'), 100); setTimeout(() => process.exit(0), 15000);"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
    writeFileSync(process.env.HUBFAKE_PIDS, JSON.stringify([grandchild.pid]));
    process.stdout.write(JSON.stringify({ early: true }) + "\\n", () => process.exit(0));
    return;
  }
  if (input.includes("GARBAGE")) return console.log("not json");
  if (input.includes("LONG-ANSWER")) {
    const usage = { input_tokens: 7, cache_read_input_tokens: 5, output_tokens: 90000 };
    return console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "x".repeat(400000), usage }));
  }
  if (input.includes("CODEX")) {
    console.log(JSON.stringify({ type: "thread.started", thread_id: "c1" }));
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(process.argv.slice(2)) } }));
    return console.log(JSON.stringify({ type: "turn.completed" }));
  }
  if (input.includes("EVENTS")) {
    console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test --token abc123secret" } }] } }));
    return process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", result: "done" })); // no final newline
  }
  console.log(JSON.stringify({
    argv: process.argv.slice(2), stdin: input,
    mode: process.env.AGENT_HUB_MODE, server: process.env.AGENT_HUB_SKILL_SERVER,
    readOnly: process.env.AGENT_HUB_READ_ONLY, editToken: process.env.AGENT_HUB_EDIT_TOKEN,
    sharedSkills: process.env.AGENT_HUB_SHARED_SKILLS, depth: process.env.AGENT_HUB_DEPTH,
    workspaceRoot: process.env.AGENT_HUB_WORKSPACE_ROOT, subHelper: process.env.AGENT_HUB_SUB_HELPER,
    caller: process.env.AGENT_HUB_CALLER, hookSecret: process.env.HUBFAKE_HOOK_SECRET, other: process.env.HUBFAKE_OTHER,
  }));
  if (input.includes("DSH-FINAL")) {
    console.log(JSON.stringify({
      type: "final", sessionId: "dsh-session",
      text: JSON.stringify({
        argv: process.argv.slice(2), stdin: input,
        mode: process.env.AGENT_HUB_MODE, server: process.env.AGENT_HUB_SKILL_SERVER,
        readOnly: process.env.AGENT_HUB_READ_ONLY, editToken: process.env.AGENT_HUB_EDIT_TOKEN,
        sharedSkills: process.env.AGENT_HUB_SHARED_SKILLS, depth: process.env.AGENT_HUB_DEPTH,
        workspaceRoot: process.env.AGENT_HUB_WORKSPACE_ROOT, subHelper: process.env.AGENT_HUB_SUB_HELPER,
      }),
    }));
  }
});
`);
if (process.platform === "win32") {
  writeFileSync(join(bin, "hubfake.cmd"), '@echo off\r\nnode "%~dp0hubfake.cjs" %*\r\n');
} else {
  writeFileSync(join(bin, "hubfake"), `#!/bin/sh\nexec node "$(dirname "$0")/hubfake.cjs" "$@"\n`, { mode: 0o755 });
}
const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === "PATH") || "PATH";
process.env[pathKey] = bin + delimiter + (process.env[pathKey] || "");
process.env.HUBFAKE_PIDS = join(root, "pids.json");
delete process.env.AGENT_HUB_READ_ONLY;
delete process.env.AGENT_HUB_EDIT_TOKEN;
delete process.env.AGENT_HUB_SUB_HELPER;
delete process.env.AGENT_HUB_PARENT_CALL;
delete process.env.AGENT_HUB_WINDOW;

const { HubRefusal, askAgent, buildArgs: buildArgsSync } = await import("./runner.js");
const { takeEditLock, isAlive } = await import("./locks.js");
const { flushLiveFeed } = await import("./live-feed.js");

const fake = (extra = {}) => ({
  enabled: true, command: "hubfake", promptVia: "stdin",
  args: ["{mode}", "--json"], modeArgs: { edit: ["--rw"], read: ["--ro"] }, ...extra,
});
const config = (agent = fake()) => ({
  maxDepth: 2, maxInFlight: 50, defaultTimeoutSec: 30, maxOutputChars: 60000, editLocks: true,
  agents: { fake: agent },
});
const ask = (prompt, options = {}, agent) => askAgent(config(agent), "fake", { prompt, cwd: work, ...options });
const lastLog = () => JSON.parse(readFileSync(join(root, "state", "logs", "calls.jsonl"), "utf8").trim().split("\n").at(-1));

test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

test("edit calls get edit flags and an edit token; read-only calls get neither", async () => {
  const edit = JSON.parse(await ask("hello"));
  assert.deepEqual(edit.argv, ["--rw", "--json"]);
  assert.ok(edit.editToken);
  assert.ok(!edit.readOnly);
  const read = JSON.parse(await ask("hello", { readOnly: true }));
  assert.deepEqual(read.argv, ["--ro", "--json"]);
  assert.equal(read.readOnly, "1");
  assert.ok(!read.editToken);
});

test("a helper calls the hub under its own name and does not see the secret of a web hook", async t => {
  const settings = join(root, "state", "local", "triggers.json");
  const saved = { caller: process.env.AGENT_HUB_CALLER };
  t.after(() => {
    rmSync(settings, { force: true });
    delete process.env.HUBFAKE_HOOK_SECRET;
    delete process.env.HUBFAKE_OTHER;
    if (saved.caller === undefined) delete process.env.AGENT_HUB_CALLER;
    else process.env.AGENT_HUB_CALLER = saved.caller;
  });
  Object.assign(process.env, { AGENT_HUB_CALLER: "claude", HUBFAKE_HOOK_SECRET: "from the hook", HUBFAKE_OTHER: "kept" });
  assert.equal(JSON.parse(await ask("hello", { readOnly: true })).hookSecret, "from the hook", "nothing names it yet");
  mkdirSync(join(root, "state", "local"), { recursive: true });
  writeFileSync(settings, JSON.stringify({ version: 1, triggers: { issues: { when: { webhook: { secretEnv: "HUBFAKE_HOOK_SECRET" } } } } }));
  const seen = JSON.parse(await ask("hello", { readOnly: true }));
  assert.deepEqual([seen.caller, seen.hookSecret, seen.other], ["fake", undefined, "kept"]);
  const hiding = { ...config(), hideFromHelpers: ["hubfake_oth*"] };
  assert.equal(JSON.parse(await askAgent(hiding, "fake", { prompt: "hello", cwd: work, readOnly: true })).other, undefined);
  await assert.rejects(askAgent({ ...hiding, hideFromHelpers: ["PATH"] }, "fake", { prompt: "hello", cwd: work }), /would hide PATH/);
});

test("helper environment scopes find_files to the assigned workspace and keeps isolation flags", async t => {
  const { buildArgs, helperEnvVars } = await import("./runner.js");
  const savedConfig = process.env.AGENT_HUB_CONFIG;
  t.after(() => {
    if (savedConfig === undefined) delete process.env.AGENT_HUB_CONFIG;
    else process.env.AGENT_HUB_CONFIG = savedConfig;
  });
  delete process.env.AGENT_HUB_CONFIG;
  const readEnv = helperEnvVars({
    depth: 1, callId: "call-read", scope: "scope", readOnly: true,
    sharedSkills: false, editTokens: ["outer"], workspaceRoot: work,
  });
  assert.equal(Object.hasOwn(readEnv, "AGENT_HUB_CONFIG"), false);
  assert.equal(readEnv.AGENT_HUB_MODE, "skills-only");
  assert.equal(readEnv.AGENT_HUB_DEPTH, "2");
  assert.equal(readEnv.AGENT_HUB_WORKSPACE_ROOT, work);
  assert.equal(readEnv.AGENT_HUB_READ_ONLY, "1");
  assert.equal(readEnv.AGENT_HUB_SHARED_SKILLS, "0");
  assert.equal(readEnv.AGENT_HUB_EDIT_TOKEN, "");
  assert.equal(readEnv.AGENT_HUB_SUB_HELPER, "");
  assert.equal(readEnv.AGENT_HUB_PARENT_CALL, "call-read");
  const editEnv = helperEnvVars({
    depth: 0, callId: "call-edit", scope: "scope", readOnly: false,
    sharedSkills: true, editTokens: ["outer", "inner", undefined], workspaceRoot: work,
  });
  assert.equal(editEnv.AGENT_HUB_WORKSPACE_ROOT, work);
  assert.equal(editEnv.AGENT_HUB_READ_ONLY, "");
  assert.equal(editEnv.AGENT_HUB_SHARED_SKILLS, "1");
  assert.equal(editEnv.AGENT_HUB_EDIT_TOKEN, "outer,inner");
  assert.equal(editEnv.AGENT_HUB_SUB_HELPER, "");

  // The inline Claude MCP config gets the non-secret context find_files needs, never the edit token.
  const claude = {
    args: ["-p", "{mode}"],
    modeArgs: { edit: ["--mcp-config", "{skillsMcp}"], read: ["--mcp-config", "{skillsMcp}"] },
  };
  const args = buildArgs(claude, "q", undefined, undefined, false, undefined,
    { ...editEnv, AGENT_HUB_EDIT_TOKEN: "must-not-leak" });
  const mcpConfig = JSON.parse(args[args.indexOf("--mcp-config") + 1]);
  assert.equal(mcpConfig.mcpServers["agent-hub"].env.AGENT_HUB_DEPTH, "1");
  assert.equal(mcpConfig.mcpServers["agent-hub"].env.AGENT_HUB_WORKSPACE_ROOT, work);
  assert.equal(mcpConfig.mcpServers["agent-hub"].env.AGENT_HUB_PARENT_CALL, "call-edit");
  assert.equal(mcpConfig.mcpServers["agent-hub"].env.AGENT_HUB_EDIT_TOKEN, undefined);
  assert.equal(mcpConfig.mcpServers["agent-hub"].env.AGENT_HUB_SUB_HELPER, "");
  const subArgs = buildArgs(claude, "q", undefined, undefined, false, undefined,
    { ...editEnv, AGENT_HUB_SUB_HELPER: "fake" });
  const subMcp = JSON.parse(subArgs[subArgs.indexOf("--mcp-config") + 1]);
  assert.equal(subMcp.mcpServers["agent-hub"].env.AGENT_HUB_SUB_HELPER, "fake");
  process.env.AGENT_HUB_CONFIG = join(root, "custom-agents.json");
  const withConfig = helperEnvVars({
    depth: 1, callId: "call-config", scope: "scope", readOnly: false,
    sharedSkills: true, workspaceRoot: work,
  });
  assert.equal(withConfig.AGENT_HUB_CONFIG, process.env.AGENT_HUB_CONFIG);
  const configArgs = buildArgs(claude, "q", undefined, undefined, false, undefined, withConfig);
  const configMcp = JSON.parse(configArgs[configArgs.indexOf("--mcp-config") + 1]);
  assert.equal(configMcp.mcpServers["agent-hub"].env.AGENT_HUB_CONFIG, process.env.AGENT_HUB_CONFIG);
  assert.equal(configMcp.mcpServers["agent-hub"].env.AGENT_HUB_PARENT_CALL, "call-config");
  const noParent = buildArgs(claude, "q", undefined, undefined, false, undefined, { ...editEnv, AGENT_HUB_PARENT_CALL: "" });
  const noParentMcp = JSON.parse(noParent[noParent.indexOf("--mcp-config") + 1]);
  assert.equal(noParentMcp.mcpServers["agent-hub"].env.AGENT_HUB_PARENT_CALL, "");
});

test("subHelper marks only a depth-0 call with a valid setting, and empties its signal otherwise", async (t) => {
  const saved = {
    subHelper: process.env.AGENT_HUB_SUB_HELPER,
    depth: process.env.AGENT_HUB_DEPTH,
    caller: process.env.AGENT_HUB_CALLER,
  };
  t.after(() => {
    for (const [key, value] of [
      ["AGENT_HUB_SUB_HELPER", saved.subHelper],
      ["AGENT_HUB_DEPTH", saved.depth],
      ["AGENT_HUB_CALLER", saved.caller],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.AGENT_HUB_SUB_HELPER;
  delete process.env.AGENT_HUB_DEPTH;
  delete process.env.AGENT_HUB_CALLER;
  const agent = fake({
    subHelper: { model: "cheap-model", effort: "low" },
    args: ["{mode}", "{model}", "{effort}", "--json"],
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
  });
  const on = JSON.parse(await askAgent(config(agent), "fake", { prompt: "q", cwd: work }));
  assert.equal(on.subHelper, "fake");
  assert.deepEqual(on.argv, ["--rw", "--json"], "subHelper settings apply only to the delegated call");
  assert.match(on.stdin, /If you expect to open more than five files before you can start, give that search to delegate_search once and check the places it returns\. Do small lookups yourself\./);

  const off = JSON.parse(await askAgent(config(fake()), "fake", { prompt: "q", cwd: work }));
  assert.equal(off.subHelper, "");
  assert.doesNotMatch(off.stdin, /delegate_search/);

  // An invalid setting turns the feature off without refusing the main call.
  const invalid = JSON.parse(await askAgent(config(fake({ subHelper: { model: "cheap-model" } })), "fake", {
    prompt: "q", cwd: work,
  }));
  assert.equal(invalid.subHelper, "");
  assert.doesNotMatch(invalid.stdin, /delegate_search/);

  // A stale value in this process is explicitly emptied for ordinary calls and nested helpers.
  process.env.AGENT_HUB_SUB_HELPER = "stale";
  const stale = JSON.parse(await askAgent(config(fake()), "fake", { prompt: "q", cwd: work }));
  assert.equal(stale.subHelper, "");
  process.env.AGENT_HUB_SUB_HELPER = "fake";
  process.env.AGENT_HUB_DEPTH = "1";
  const nested = JSON.parse(await askAgent(config(agent), "fake", { prompt: "q", cwd: work }));
  assert.equal(nested.subHelper, "");
  assert.equal(nested.depth, "2");
  assert.equal(nested.workspaceRoot, realpathSync.native(work));
  assert.doesNotMatch(nested.stdin, /delegate_search/);
});

test("self-calls stay refused except the internal depth-1 read-only option", async (t) => {
  const saved = { caller: process.env.AGENT_HUB_CALLER, depth: process.env.AGENT_HUB_DEPTH };
  t.after(() => {
    if (saved.caller === undefined) delete process.env.AGENT_HUB_CALLER;
    else process.env.AGENT_HUB_CALLER = saved.caller;
    if (saved.depth === undefined) delete process.env.AGENT_HUB_DEPTH;
    else process.env.AGENT_HUB_DEPTH = saved.depth;
  });
  process.env.AGENT_HUB_CALLER = "fake";
  process.env.AGENT_HUB_DEPTH = "1";
  const cfg = { ...config(fake()), agents: { fake: fake(), other: fake() } };
  await assert.rejects(askAgent(cfg, "fake", { prompt: "q", cwd: work, readOnly: true }),
    (err) => err instanceof HubRefusal && /cannot call itself/.test(err.message));
  await assert.rejects(askAgent(cfg, "other", { prompt: "q", cwd: work, readOnly: true, allowSelfCall: true }),
    (err) => err instanceof HubRefusal && /Self-delegation can only call the same agent\./.test(err.message));
  await assert.rejects(askAgent(cfg, "fake", { prompt: "q", cwd: work, allowSelfCall: true }),
    (err) => err instanceof HubRefusal && /read-only/.test(err.message));
  await assert.rejects(askAgent(cfg, "fake", { prompt: "q", cwd: work, readOnly: true, allowSelfCall: "yes" }),
    (err) => err instanceof HubRefusal && /allowSelfCall must be true or false/.test(err.message));
  const allowed = JSON.parse(await askAgent(cfg, "fake", {
    prompt: "q", cwd: work, readOnly: true, allowSelfCall: true,
  }));
  assert.deepEqual(allowed.argv, ["--ro", "--json"]);
  assert.equal(allowed.depth, "2");
  assert.equal(allowed.subHelper, "");
  process.env.AGENT_HUB_DEPTH = "0";
  await assert.rejects(askAgent(cfg, "fake", { prompt: "q", cwd: work, readOnly: true, allowSelfCall: true }),
    (err) => err instanceof HubRefusal && /depth-1/.test(err.message));
});

test("self-calls match the caller whatever the letter case of the config key", async (t) => {
  const saved = { caller: process.env.AGENT_HUB_CALLER, depth: process.env.AGENT_HUB_DEPTH };
  t.after(() => {
    if (saved.caller === undefined) delete process.env.AGENT_HUB_CALLER;
    else process.env.AGENT_HUB_CALLER = saved.caller;
    if (saved.depth === undefined) delete process.env.AGENT_HUB_DEPTH;
    else process.env.AGENT_HUB_DEPTH = saved.depth;
  });
  process.env.AGENT_HUB_CALLER = "Fake";
  process.env.AGENT_HUB_DEPTH = "1";
  const cfg = { ...config(fake()), agents: { Fake: fake() } };
  await assert.rejects(askAgent(cfg, "Fake", { prompt: "q", cwd: work, readOnly: true }),
    (err) => err instanceof HubRefusal && /cannot call itself/.test(err.message));
  process.env.AGENT_HUB_DEPTH = "0";
  await assert.rejects(askAgent(cfg, "Fake", { prompt: "q", cwd: work, readOnly: true, allowSelfCall: true }),
    (err) => err instanceof HubRefusal && /depth-1/.test(err.message));
});

test("a self-delegated call ignores a persistent worker pool and runs one-shot", async (t) => {
  const saved = { caller: process.env.AGENT_HUB_CALLER, depth: process.env.AGENT_HUB_DEPTH };
  t.after(() => {
    if (saved.caller === undefined) delete process.env.AGENT_HUB_CALLER;
    else process.env.AGENT_HUB_CALLER = saved.caller;
    if (saved.depth === undefined) delete process.env.AGENT_HUB_DEPTH;
    else process.env.AGENT_HUB_DEPTH = saved.depth;
  });
  process.env.AGENT_HUB_CALLER = "fake";
  process.env.AGENT_HUB_DEPTH = "1";
  const sessions = { maxCalls: 12, idleMinutes: 20, maxMinutes: 90 };
  const pool = { run() { throw new Error("the pool must not be used"); } };
  const answer = await askAgent({ ...config(fake({ responseFormat: "claude" })), sessions }, "fake", {
    prompt: "EVENTS", cwd: work, readOnly: true, allowSelfCall: true, pool, scope: "self-pool-test",
  });
  assert.equal(answer, "done");
});

test("a second editor on a busy folder is refused, a reader is not", async t => {
  const holder = await takeEditLock({ lockDir: join(root, "state", "locks"), folder: work, info: { caller: "claude", agent: "codex" } });
  t.after(() => holder.release());
  await assert.rejects(ask("edit please"), err => err instanceof HubRefusal && /codex \(asked by claude\) has been editing/.test(err.message));
  assert.match(lastLog().refused, /has been editing/);
  assert.deepEqual(JSON.parse(await ask("just look", { readOnly: true })).argv, ["--ro", "--json"]);
});

test("a read-only parent forces read-only all the way down", async t => {
  process.env.AGENT_HUB_READ_ONLY = "1";
  t.after(() => delete process.env.AGENT_HUB_READ_ONLY);
  assert.deepEqual(JSON.parse(await ask("hello")).argv, ["--ro", "--json"]);
  const noReadMode = fake({ args: ["--json"], modeArgs: undefined });
  await assert.rejects(ask("hello", {}, noReadMode), err => err instanceof HubRefusal && /read-only helper/.test(err.message));
});

test("stdin-json sends the prompt as one JSON message", async () => {
  const agent = fake({ promptVia: "stdin-json", stdinJson: { event: "user", message: { content: "{prompt}" } } });
  const { stdin } = JSON.parse(await ask('say "hi"\nplease', {}, agent));
  assert.equal(stdin.split("\n").filter(Boolean).length, 1);
  assert.match(JSON.parse(stdin).message.content, /say "hi"\nplease$/);
});

test("a reply that cannot be parsed is logged as a failure", async () => {
  await assert.rejects(ask("GARBAGE", {}, fake({ responseFormat: "claude" })), (error) => {
    assert.equal(error.usedTools, true, "output that is no event may hide work, so no other agent may take over an edit");
    return true;
  });
  const entry = lastLog();
  assert.equal(entry.failed, true);
  assert.ok(entry.error);
});

test("a timeout stops the agent and everything it started, then frees the folder", async () => {
  await assert.rejects(ask("HANG", { timeoutSec: 2 }), /timed out/);
  const pids = JSON.parse(readFileSync(process.env.HUBFAKE_PIDS, "utf8"));
  for (let i = 0; i < 20 && pids.some(isAlive); i++) await delay(100);
  assert.deepEqual(pids.filter(isAlive), [], "agent process tree still running");
  assert.ok(existsSync(join(root, "state", "locks")));
  assert.ok(JSON.parse(await ask("after the timeout")).editToken, "edit lock was released");
});

test("a helper that has ended answers although a program it started keeps the pipes open", async () => {
  let pids = [];
  const started = Date.now();
  try {
    const answer = await ask("EXITED-PIPES", { timeoutSec: 60 });
    assert.ok(Date.now() - started < 14000, "waited for the other program");
    pids = JSON.parse(readFileSync(process.env.HUBFAKE_PIDS, "utf8"));
    assert.match(answer, /"early":true/);
    assert.match(answer, /late-output/, "output that came right after the end was lost");
  } finally {
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
});

test("over-long command-line prompts are refused on Windows", { skip: process.platform !== "win32" }, async () => {
  const agent = fake({ promptVia: "arg", args: ["{prompt}"] });
  await assert.rejects(ask("x".repeat(9000), {}, agent), err => err instanceof HubRefusal && /too long/.test(err.message));
});

test("read-only calls carry the read-only note and agents their own note", async () => {
  const cfg = { ...config(fake({ promptNote: "AGENT-NOTE" })), preamble: "PRE {caller}", readOnlyNote: "RO-NOTE" };
  const helperToolsPattern = /\[agent-hub workspace tools\].*read-only.*hybrid_search.*text_search.*find_files.*get_symbol_source.*find_callers/s;
  const edit = JSON.parse(await askAgent(cfg, "fake", { prompt: "q", cwd: work }));
  assert.match(edit.stdin, new RegExp(`^PRE \\S+\\n\\nAGENT-NOTE\\n\\n${helperToolsPattern.source}.*\\n\\nq$`, "s"));
  assert.doesNotMatch(edit.stdin, /project_index/);
  const read = JSON.parse(await askAgent(cfg, "fake", { prompt: "q", cwd: work, readOnly: true }));
  assert.match(read.stdin, new RegExp(`^PRE \\S+\\n\\nAGENT-NOTE\\n\\n${helperToolsPattern.source}.*\\n\\nRO-NOTE\\n\\nq$`, "s"));
  assert.doesNotMatch(read.stdin, /project_index/);
});

test("helpers get the index, plus text for the mode's floor and the caller's picks only", async () => {
  const { getSkills } = await import("./skills.js");
  const cfg = { ...config(), includeSharedSkills: true, helperSkills: { edit: ["programming-principles"], read: [] } };
  const sendWith = (conf, options) => askAgent(conf, "fake", { prompt: "question", cwd: work, ...options }).then(JSON.parse);
  const send = options => sendWith(cfg, options);
  const preloaded = stdin => stdin.match(/^## [^\n]+\//gm) ?? [];

  const edit = await send({});
  assert.ok(edit.stdin.includes(getSkills()), "index missing");
  assert.match(edit.stdin, /Skills preloaded for this assignment.*## programming-principles\/.*End of shared skills.*question$/s);
  assert.equal(edit.mode, "skills-only");
  assert.equal(edit.sharedSkills, "1");
  assert.equal(edit.depth, "1");
  assert.ok(edit.server.endsWith(join("src", "server.js")));
  assert.match(edit.stdin, /load every skill whose description matches/);
  assert.match(edit.stdin, /Keep a line naming the agent-hub skills you have loaded/);
  assert.match(edit.stdin, /Use this hub for skills and the read-only workspace tools only\./);
  assert.match(edit.stdin, /\[agent-hub workspace tools\] These read-only tools are scoped to your assigned folder/);
  assert.equal(edit.workspaceRoot, realpathSync.native(work));

  // A read-only helper gets no edit floor; it can still load the skill itself.
  const read = await send({ readOnly: true });
  assert.ok(read.stdin.includes(getSkills()));
  assert.deepEqual(preloaded(read.stdin), []);
  assert.match(read.stdin, /No skills were preloaded/);
  assert.equal(read.workspaceRoot, edit.workspaceRoot);

  // The read floor is honored on its own.
  const readFloor = await sendWith({ ...cfg, helperSkills: { read: ["programming-principles"] } }, { readOnly: true });
  assert.deepEqual(preloaded(readFloor.stdin), ["## programming-principles/"]);

  // A pick that is also the edit floor, or repeated, is sent once; null picks are no picks.
  for (const skills of [["programming-principles"], ["programming-principles", "programming-principles"], null]) {
    assert.deepEqual(preloaded((await send({ skills })).stdin), ["## programming-principles/"], JSON.stringify(skills));
  }

  // No floor configured: nothing preloaded even when editing.
  assert.deepEqual(preloaded((await sendWith({ ...cfg, helperSkills: undefined }, {})).stdin), []);

  // Bad floors, core and unknown picks are refusals before the helper starts.
  for (const helperSkills of [{ edit: "programming-principles" }, { edits: ["programming-principles"] }, ["programming-principles"]]) {
    await assert.rejects(sendWith({ ...cfg, helperSkills }, {}),
      err => err instanceof HubRefusal && /helperSkills/.test(err.message), JSON.stringify(helperSkills));
  }
  for (const [conf, options, pattern] of [
    [{ ...cfg, helperSkills: { edit: ["no-such-skill"] } }, {}, /unknown skill/],
    [cfg, { skills: ["../outside"] }, /unknown skill/],
    [cfg, { skills: ["core"] }, /core is always included/],
  ]) {
    await assert.rejects(sendWith(conf, options), err => err instanceof HubRefusal && pattern.test(err.message));
  }
});

test("helper skills note mentions path lookup only when find_files is available", async () => {
  const { helperSkillsPrompt } = await import("./runner.js");
  const cfg = { includeSharedSkills: true, helperSkills: { edit: [], read: [] } };
  const withFind = helperSkillsPrompt(cfg, { api: false, readOnly: false, skills: [], findFiles: true });
  assert.match(withFind, /Use this hub for skills and the read-only workspace tools only\./);
  const withoutFind = helperSkillsPrompt(cfg, { api: false, readOnly: false, skills: [], findFiles: false });
  assert.match(withoutFind, /Use this hub for skills only\./);
  assert.doesNotMatch(withoutFind, /workspace file lookup/);
  const api = helperSkillsPrompt(cfg, { api: true, readOnly: true, skills: [], findFiles: false });
  assert.doesNotMatch(api, /find_files|Skill index/);
});

test("skills handed to helpers count once per helper as helpers, not for dry runs, Gemini or unstarted fallbacks", async () => {
  const { readUses } = await import("./metrics/use-counter.js");
  const { askWithFallback } = await import("./fallback.js");
  const { helperSkillsPrompt } = await import("./runner.js");
  const state = process.env.AGENT_HUB_STATE_DIR;
  const counts = () => readUses(state, { now: Date.now });
  const waitForCounts = async (check) => {
    const deadline = Date.now() + 4000;
    let current = counts();
    while (Date.now() < deadline && !check(current)) {
      await delay(50);
      current = counts();
    }
    return current;
  };
  const helperOf = (uses, name) => uses.skills[name]?.helpers ?? 0;

  const cfg = { ...config(), includeSharedSkills: true, helperSkills: { edit: ["programming-principles"], read: [] } };
  // Let counts from earlier tests in this file flush before taking a baseline.
  let stable = counts();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const previous = stable;
    await delay(1100);
    stable = counts();
    if (JSON.stringify(stable) === JSON.stringify(previous)) break;
  }
  const before = stable;
  // Building the note for a preview or a dry run does not count.
  helperSkillsPrompt(cfg, { api: false, readOnly: false, skills: ["testing"], findFiles: false });
  await delay(1100);
  assert.deepEqual(counts(), before, "a preview note counts nothing");

  await askAgent(cfg, "fake", { prompt: "q", cwd: work, skills: ["testing", "testing"] });
  const expectedEdit = {
    programming: helperOf(before, "programming-principles") + 1,
    testing: helperOf(before, "testing") + 1,
  };
  let after = await waitForCounts((uses) => (
    helperOf(uses, "programming-principles") >= expectedEdit.programming
    && helperOf(uses, "testing") >= expectedEdit.testing
  ));
  assert.equal(helperOf(after, "programming-principles"), expectedEdit.programming);
  assert.equal(helperOf(after, "testing"), expectedEdit.testing);
  assert.equal(after.skills.testing.chats ?? 0, before.skills.testing?.chats ?? 0);

  // The Gemini API reader gets no skill text, so it counts no skills.
  const geminiConfig = {
    ...cfg,
    agents: { gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite" } },
  };
  const reader = { run: async () => ({ id: "gemini-1", text: "ok" }) };
  assert.equal(await askAgent(geminiConfig, "gemini", {
    prompt: "q", cwd: work, reader, fresh: true,
  }), "ok");
  await delay(1100);
  const afterGemini = counts();
  assert.equal(helperOf(afterGemini, "programming-principles"), expectedEdit.programming);
  assert.equal(helperOf(afterGemini, "testing"), expectedEdit.testing);

  // The first fallback agent cannot start, so only the second helper that really got the prompt counts.
  const fallbackConfig = {
    ...cfg,
    agents: {
      missing: fake({ command: "definitely-missing-agent-xyz" }),
      fake: fake(),
    },
    editFallback: { missing: [{ agent: "fake" }] },
  };
  const answer = await askWithFallback(fallbackConfig, "missing", {
    prompt: "q", cwd: work, skills: ["testing"],
  });
  assert.match(answer, /agent-hub fallback/);
  after = await waitForCounts((uses) => (
    helperOf(uses, "testing") >= expectedEdit.testing + 1
  ));
  assert.equal(helperOf(after, "testing"), expectedEdit.testing + 1, "counted once for the helper that started");
  assert.equal(helperOf(after, "programming-principles"), expectedEdit.programming + 1);
});

test("with shared skills off, helpers get no index or skill text and their hooks are told so", async () => {
  const result = JSON.parse(await askAgent({ ...config(), includeSharedSkills: false, helperSkills: { edit: ["no-such-skill"] } },
    "fake", { prompt: "q", cwd: work }));
  assert.doesNotMatch(result.stdin, /agent-hub skills|Skill index|## programming-principles/);
  assert.equal(result.sharedSkills, "0");
  assert.match(result.stdin, /\[agent-hub workspace tools\] These read-only tools are scoped to your assigned folder/, "find_files hint is independent of shared skills");
  assert.equal(result.workspaceRoot, realpathSync.native(work));
});

test("helper tool settings shape the guide and bad values are refused before the helper starts", async () => {
  const { helperSettings } = await import("./config.js");
  const { workspaceLookupGuide } = await import("./skill-context.js");
  const cfg = { ...config(), helperTools: ["text_search", "hybrid_search"] };
  const guideFor = settings => workspaceLookupGuide({
    management: false,
    tools: helperSettings({ ...config(), ...settings }),
  });
  const guide = guideFor(cfg);
  assert.match(guide, /\[agent-hub workspace tools\]/);
  assert.match(guide, /hybrid_search/);
  assert.match(guide, /text_search/);
  assert.doesNotMatch(guide, /find_files|find_symbol|get_symbol_source|find_callers|lsp_lookup/);
  const all = guideFor({ helperTools: "all" });
  assert.match(all, /Use only the workspace tools your connection lists/);
  assert.match(all, /lsp_lookup/);

  const missingAgent = fake({ command: "definitely-missing-agent-xyz" });
  for (const [settings, pattern] of [
    [{ helperTools: "bad" }, /helperTools/],
    [{ helperTools: [] }, /helperTools/],
    [{ helperTools: ["text_search", "not_a_tool"] }, /helperTools.*not_a_tool/],
  ]) {
    const badConfig = { ...config(missingAgent), ...settings };
    await assert.rejects(askAgent(badConfig, "fake", { prompt: "q", cwd: work }),
      err => err instanceof HubRefusal && pattern.test(err.message), JSON.stringify(settings));
  }
});

test("the Gemini API reader gets the core rules only and refuses skills", async t => {
  const { GeminiReader } = await import("./gemini-client.js");
  const { coreRules } = await import("./skills.js");
  const payloads = [];
  const reader = new GeminiReader({
    key: () => "fixture-only",
    dir: join(root, "gemini-budget"),
    fetchImpl: async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }) };
    },
  });
  t.after(() => reader.close());
  const cfg = {
    ...config(), includeSharedSkills: true, helperSkills: { edit: ["programming-principles"], read: ["programming-principles"] },
    agents: { gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite", monthlyUsd: 1 } },
  };
  const ask = options => askAgent(cfg, "gemini", { prompt: "question", cwd: work, reader, fresh: true, ...options });

  // Optional skills are refused before anything is sent, so nothing is paid for.
  for (const skills of [["programming-principles"], ["anything"]]) {
    await assert.rejects(ask({ skills }), err => err instanceof HubRefusal && /does not accept skills/.test(err.message));
  }
  assert.equal(payloads.length, 0);

  assert.equal(await ask({ skills: [] }), "ok");
  assert.equal(await ask({}), "ok");
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    const sent = payload.contents.at(-1).parts[0].text;
    // Paid tokens: the core rules only, no index it cannot use, no skill text, even with a floor configured.
    assert.ok(coreRules() && sent.includes(coreRules()), "core rules missing from the Gemini prompt");
    assert.doesNotMatch(sent, /Skill index|get_skills|^## /m);
    assert.doesNotMatch(sent, /find_files/, "Gemini API reader has no find_files tool and gets no hint");
    assert.match(sent, /question$/);
  }
});

test("edit tokens chain down to helpers; read-only helpers get none", async t => {
  process.env.AGENT_HUB_EDIT_TOKEN = "outer";
  t.after(() => delete process.env.AGENT_HUB_EDIT_TOKEN);
  const edit = JSON.parse(await ask("hello"));
  assert.match(edit.editToken, /^outer,[\w-]+$/);
  const read = JSON.parse(await ask("hello", { readOnly: true }));
  assert.ok(!read.editToken);
});

test("a cwd that does not exist is refused and nothing runs", async () => {
  await assert.rejects(
    askAgent(config(), "fake", { prompt: "q", cwd: join(root, "missing") }),
    err => err instanceof HubRefusal && /does not exist/.test(err.message),
  );
});

test.beforeEach(() => rmSync(process.env.HUBFAKE_PIDS, { force: true }));

test("cancelling a call stops the agent's whole tree, releases the folder and logs it", async () => {
  const controller = new AbortController();
  const call = ask("HANG", { signal: controller.signal, timeoutSec: 30 });
  for (let i = 0; i < 100 && !existsSync(process.env.HUBFAKE_PIDS); i++) await delay(50);
  const pids = JSON.parse(readFileSync(process.env.HUBFAKE_PIDS, "utf8"));
  controller.abort();
  await assert.rejects(call, /cancelled by the caller/);
  for (let i = 0; i < 20 && pids.some(isAlive); i++) await delay(100);
  assert.deepEqual(pids.filter(isAlive), [], "agent process tree still running");
  assert.equal(lastLog().cancelled, true);
  assert.ok(JSON.parse(await ask("after the cancel")).editToken, "edit lock was released");
  await assert.rejects(ask("never runs", { signal: AbortSignal.abort() }), err => err instanceof HubRefusal && /cancelled before it started/.test(err.message));
});

test("one-shot output events feed progress descriptions, with credentials masked", async () => {
  const activity = {};
  assert.equal(await askAgent(config(fake({ responseFormat: "claude" })), "fake", { prompt: "EVENTS", cwd: work, activity }), "done");
  assert.ok(activity.last, "output time recorded");
  assert.equal(activity.doing, "running: npm test --token ***");
});

test("effort: allowed values reach the command line, anything else is refused before the helper runs", async () => {
  const { buildArgs, effortFor } = await import("./runner.js");
  const agent = fake({ args: ["{mode}", "{model}", "{effort}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low", "high"] });
  const sent = JSON.parse(await askAgent(config(agent), "fake", { prompt: "q", cwd: work, effort: "high" }));
  assert.deepEqual(sent.argv, ["--rw", "--effort", "high", "--json"]);
  // No effort chosen and no default: no flag, the CLI's own default applies.
  assert.deepEqual(JSON.parse(await askAgent(config(agent), "fake", { prompt: "q", cwd: work })).argv, ["--rw", "--json"]);
  // A configured default applies when the caller chooses none, and the caller can override it.
  const withDefault = { ...agent, effort: "low" };
  assert.deepEqual(JSON.parse(await askAgent(config(withDefault), "fake", { prompt: "q", cwd: work })).argv, ["--rw", "--effort", "low", "--json"]);
  assert.deepEqual(buildArgs(withDefault, "q", undefined, undefined, true, effortFor(withDefault, "fake", "high")), ["--ro", "--effort", "high", "--json"]);
  // Values outside the list, flag-looking values and agents without effortArgs are refusals.
  for (const [conf, effort, pattern] of [
    [agent, "ultra", /does not take effort "ultra"/],
    [agent, "--dangerously-skip-permissions", /does not take effort/],
    [fake(), "high", /has no effort setting/],
    [{ ...agent, effort: "turbo" }, undefined, /does not take effort "turbo"/],
  ]) {
    await assert.rejects(askAgent(config(conf), "fake", { prompt: "q", cwd: work, effort }),
      (err) => err instanceof HubRefusal && pattern.test(err.message), String(effort));
  }
});

test("the shipped config only offers efforts each CLI accepts", async () => {
  const { loadConfig } = await import("./config.js");
  const agents = loadConfig(join(import.meta.dirname, "..", "agents.config.json")).agents;
  assert.deepEqual(agents.codex.effortArgs, ["-c", "model_reasoning_effort={effort}"]);
  // ultra (auto-delegation) and persistent (24-hour budget) are left out on purpose: a helper runs under a timeout and an edit lock.
  assert.ok(!agents.codex.efforts.includes("ultra") && !agents.codex.efforts.includes("persistent"));
  for (const name of ["claude", "antigravity", "codex", "deepseek"]) {
    assert.ok(agents[name].args.includes("{effort}"), name);
    assert.ok(agents[name].efforts.every((value) => /^[a-z]+$/.test(value)), name);
  }
});

test("shipped descriptions omit hardcoded model lists, Claude opus/sonnet pass through, and custom modelAliases still resolve", async () => {
  const { loadConfig } = await import("./config.js");
  const { modelFieldDescription } = await import("./agent-tools.js");
  const agents = loadConfig(join(import.meta.dirname, "..", "agents.config.json")).agents;
  assert.equal(agents.claude.modelAliases, undefined);
  assert.deepEqual(agents.claude.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.doesNotMatch(agents.claude.description, /claude-opus-5-5|claude-sonnet-5-5|Opus 5\.5|Sonnet 5\.5/);
  assert.doesNotMatch(agents.antigravity.description, /Hydrogen|Carbon|gemini-4-neon-xhigh/);
  assert.doesNotMatch(agents.codex.description, /gpt-6\.3-astra|GPT-6\.3 Astra/);
  assert.equal(modelFieldDescription(fake()), "Model to use.");

  const custom = fake({
    args: ["{mode}", "{model}", "--json"], modelArgs: ["--model", "{model}"],
    modelAliases: { opus: { id: "claude-opus-5-5", name: "Opus 5.5" }, sonnet: "claude-sonnet-5-5", broken: 42 },
  });
  const field = modelFieldDescription(custom);
  assert.match(field, /Opus 5\.5 \(opus\) -> claude-opus-5-5/);
  assert.match(field, /sonnet -> claude-sonnet-5-5/);
  assert.match(field, /other full model IDs and omitting the field/i);

  const argvOf = async (conf, options) => JSON.parse(await askAgent(config(conf), "fake", { prompt: "q", cwd: work, ...options })).argv;
  // Without shipped modelAliases, opus and sonnet pass through to the CLI untouched.
  assert.deepEqual(await argvOf(fake({ args: ["{mode}", "{model}", "--json"], modelArgs: ["--model", "{model}"] }), { model: "opus" }), ["--rw", "--model", "opus", "--json"]);
  assert.deepEqual(await argvOf(custom, { model: "opus" }), ["--rw", "--model", "claude-opus-5-5", "--json"]);
  assert.deepEqual(await argvOf(custom, { model: "sonnet" }), ["--rw", "--model", "claude-sonnet-5-5", "--json"]);
  assert.deepEqual(await argvOf(custom, { model: "claude-opus-4-6" }), ["--rw", "--model", "claude-opus-4-6", "--json"]);
  assert.deepEqual(await argvOf(custom, { model: "toString" }), ["--rw", "--model", "toString", "--json"]);
  assert.deepEqual(await argvOf(custom, { model: "broken" }), ["--rw", "--model", "broken", "--json"]);
  assert.deepEqual(await argvOf(custom, {}), ["--rw", "--json"]);
  assert.deepEqual(await argvOf({ ...custom, model: "claude-sonnet-5-5" }, {}), ["--rw", "--model", "claude-sonnet-5-5", "--json"]);
});

test("DeepSeek, Qwen and GLM share one prompt note; no other agent has that text", async () => {
  const { loadConfig } = await import("./config.js");
  const agents = loadConfig(join(import.meta.dirname, "..", "agents.config.json")).agents;
  const notes = ["deepseek", "qwen", "glm"].map(name => agents[name].promptNote);
  for (const note of notes) {
    assert.equal(typeof note, "object");
    assert.match(note.read, /^Read only the lines you need: pass offset and limit/);
    assert.match(note.read, /Send independent lookups together in one request\.$/);
    assert.doesNotMatch(note.read, /test|EPERM|Node 24/i);
    assert.ok(note.edit.startsWith(note.read + " "));
    assert.match(note.edit, /EPERM/);
    assert.match(note.edit, /--test-isolation=none/);
  }
  assert.deepEqual(notes[1], notes[0]);
  assert.deepEqual(notes[2], notes[0]);
  for (const [name, agent] of Object.entries(agents)) {
    if (["deepseek", "qwen", "glm"].includes(name)) continue;
    assert.doesNotMatch(JSON.stringify(agent), /Read only the lines you need/, name);
  }
});

test("DeepSeek effort is a patch layer per level, each setting that level on the default model", async () => {
  const { loadConfig, effortArgs } = await import("./config.js");
  const root = join(import.meta.dirname, "..");
  const deepseek = loadConfig(join(root, "agents.config.json")).agents.deepseek;
  // deepseek-flash's thinking level map has low, high and max only.
  assert.deepEqual(deepseek.efforts, ["low", "high", "max"]);
  for (const level of deepseek.efforts) {
    const [flag, file] = effortArgs(deepseek, level);
    assert.equal(flag, "--patch");
    assert.ok(file.replaceAll("\\", "/").endsWith(`/dsh/effort/${level}.patch.yml`), file);
    const text = readFileSync(file, "utf8");
    // The patch replaces the plugin's whole config, so provider and model must be there too.
    assert.match(text, /^- id: agent-default-model$/m, level);
    assert.match(text, /^ {4}provider: deepseek-official$/m, level);
    assert.match(text, /^ {4}model: deepseek-flash$/m, level);
    assert.match(text, new RegExp(`^ {4}reasoningEffort: ${level}$`, "m"), level);
    assert.equal(text.match(/reasoningEffort:/g).length, 1, level);
  }
  // No effort, no extra patch: the call runs exactly as before.
  const plain = buildArgsFor(deepseek);
  assert.ok(!plain.some((arg) => arg.includes("dsh/effort")), plain.join(" "));
  const withEffort = buildArgsFor(deepseek, "high");
  const at = withEffort.findIndex((arg) => arg.endsWith("dsh/effort/high.patch.yml"));
  assert.ok(at > withEffort.findIndex((arg) => arg.endsWith("dsh/headless.patch.yml")), "the effort layer must come after the hub's headless patch");
  assert.equal(withEffort[at - 1], "--patch");
});

const withAlibaba = (extra = {}) => fake({
  model: "native-model", args: ["{effort}", "{mode}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low", "high"],
  alibaba: { model: "alibaba-model", args: ["--route", "{effort}", "{mode}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low", "medium", "high", "max"] },
  ...extra,
});

test("alibaba true runs the agent's Alibaba route, false or omitted stays native", async () => {
  const { routedAgent } = await import("./runner.js");
  const agent = withAlibaba();
  const argvOf = async (options) => JSON.parse(await askAgent(config(agent), "fake", { prompt: "q", cwd: work, ...options })).argv;
  assert.deepEqual(await argvOf({}), ["--rw", "--json"]);
  assert.deepEqual(await argvOf({ alibaba: false }), ["--rw", "--json"]);
  assert.deepEqual(await argvOf({ alibaba: true }), ["--route", "--rw", "--json"]);
  assert.deepEqual(await argvOf({ alibaba: true, readOnly: true, effort: "medium" }), ["--route", "--effort", "medium", "--ro", "--json"]);
  assert.equal(routedAgent(agent, false), agent);
  assert.equal(routedAgent(agent, undefined), agent);
  assert.equal(routedAgent(agent, true).model, "alibaba-model");
  assert.equal(routedAgent(agent, true).oneShot, true);
  assert.equal(lastLog().alibaba, true);
});

test("each route accepts only its own efforts", async () => {
  const agent = withAlibaba();
  const ask = (options) => askAgent(config(agent), "fake", { prompt: "q", cwd: work, ...options });
  // medium exists on the Alibaba route only.
  await assert.rejects(ask({ effort: "medium" }), (err) => err instanceof HubRefusal && /does not take effort "medium"/.test(err.message));
  await assert.rejects(ask({ alibaba: true, effort: "xhigh" }), (err) => err instanceof HubRefusal && /does not take effort "xhigh"/.test(err.message));
  assert.deepEqual(JSON.parse(await ask({ effort: "high" })).argv, ["--effort", "high", "--rw", "--json"]);
  assert.deepEqual(JSON.parse(await ask({ alibaba: true, effort: "max" })).argv, ["--route", "--effort", "max", "--rw", "--json"]);
});

test("alibaba must be a real boolean, and an agent without an Alibaba route refuses it", async () => {
  for (const alibaba of ["true", "false", 1, 0, null, {}]) {
    await assert.rejects(askAgent(config(withAlibaba()), "fake", { prompt: "q", cwd: work, alibaba }),
      (err) => err instanceof HubRefusal && /alibaba must be true or false/.test(err.message), String(alibaba));
  }
  await assert.rejects(askAgent(config(fake()), "fake", { prompt: "q", cwd: work, alibaba: true }),
    (err) => err instanceof HubRefusal && /has no alibaba option/.test(err.message));
  // false is harmless on any agent.
  assert.ok(JSON.parse(await askAgent(config(fake()), "fake", { prompt: "q", cwd: work, alibaba: false })).argv);
});

test("the MCP tool offers alibaba only on agents that have the route, with every effort of both routes", async () => {
  const { effortOptions } = await import("./agent-tools.js");
  assert.deepEqual(effortOptions(withAlibaba()), ["low", "high", "medium", "max"]);
  assert.deepEqual(effortOptions(fake({ args: ["{effort}"], effortArgs: ["--e", "{effort}"], efforts: ["low"] })), ["low"]);
});

test("an Alibaba call never uses a persistent worker, even when a pool and a tracked session exist", async () => {
  const pool = { run() { throw new Error("the pool must not be used"); } };
  const sessions = { maxCalls: 12, idleMinutes: 20, maxMinutes: 90 };
  const agent = withAlibaba({ responseFormat: "claude" });
  const answer = await askAgent({ ...config(agent), sessions }, "fake", { prompt: "EVENTS", cwd: work, alibaba: true, pool, scope: "alibaba-pool-test" });
  assert.equal(answer, "done");
});

const dynamicAgent = (extra = {}) => fake({
  responseFormat: "dsh",
  model: "deepseek-flash",
  args: ["--profile", "headless", "--patch", "{hubRoot}/dsh/headless.patch.yml", "{effort}", "{mode}", "--json", "{session}", "-"],
  modeArgs: { edit: ["--permission-mode", "workspace-write"], read: ["--permission-mode", "read-only"] },
  sessionArgs: ["--session-id", "{sessionId}"],
  effortArgs: ["--patch", "{hubRoot}/dsh/effort/{effort}.patch.yml"],
  efforts: ["low", "high", "max"],
  dynamicRoutes: true,
  ...extra,
});

function saveDshProfile(home, profile, text) {
  const dir = join(home, "profiles", profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cordis.patch.yml"), text);
}

function useDshHome(t, text) {
  const home = mkdtempSync(join(root, "dsh-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  });
  if (text) saveDshProfile(home, "desktop", text);
  return home;
}

const DSH_PROFILES_TEXT = `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKeyEnv: LAB_KEY
        api: openai-responses
        baseURL: https://lab.invalid/v1
        models:
          - id: model-a
            name: Model A
            reasoningEfforts: { low: low, turbo: Turbo }
          - id: noeff
            name: No Effort
      unsafe:
        apiKey: INLINE_SECRET_SHOULD_NOT_LEAK
        api: openai-responses
        baseURL: https://unsafe.invalid/v1
        models:
          - id: forbidden
      shared:
        apiKeyEnv: SHARED_KEY
        api: openai-responses
        baseURL: https://desktop-shared.invalid/v1
        models:
          - id: both
            name: Both
            reasoningEfforts: { low: low }
`;

test("a saved DSH provider/model route runs one-shot with generated hash-named safe patch layers", async t => {
  useDshHome(t, DSH_PROFILES_TEXT);
  const sessions = { maxCalls: 12, idleMinutes: 20, maxMinutes: 90 };
  const cfg = { ...config(dynamicAgent()), sessions };
  const pool = { run() { throw new Error("the pool must not be used"); } };
  const result = JSON.parse(await askAgent(cfg, "fake", {
    prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a", effort: "turbo", pool, scope: "dsh-route-test",
  }));
  const patchArgs = result.argv.flatMap((arg, i) => (arg === "--patch" ? [result.argv[i + 1]] : []));
  assert.equal(patchArgs.length, 3);
  assert.equal(patchArgs[0], join(import.meta.dirname, "..", "dsh", "headless.patch.yml"));
  for (const file of patchArgs.slice(1)) {
    assert.match(file.split(/[\\/]/).at(-1), /^[a-f0-9]{64}\.patch\.yml$/);
    assert.ok(existsSync(file), file);
  }
  const providerPatch = readFileSync(patchArgs[1], "utf8");
  assert.match(providerPatch, /apiKeyEnv: LAB_KEY/);
  assert.match(providerPatch, /baseURL: "https:\/\/lab\.invalid\/v1"/);
  assert.match(providerPatch, /- id: model-a/);
  assert.match(providerPatch, /reasoningEfforts:/);
  assert.doesNotMatch(providerPatch, /INLINE_SECRET_SHOULD_NOT_LEAK|unsafe\.invalid|shared\.invalid|desktop-shared/);
  const modelPatch = readFileSync(patchArgs[2], "utf8");
  assert.match(modelPatch, /provider: lab/);
  assert.match(modelPatch, /model: model-a/);
  assert.match(modelPatch, /reasoningEffort: turbo/);
  assert.deepEqual(result.argv.slice(-4), ["--permission-mode", "workspace-write", "--json", "-"]);

  const read = JSON.parse(await askAgent(cfg, "fake", {
    prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a", readOnly: true, fresh: true, pool, scope: "dsh-route-test",
  }));
  assert.deepEqual(read.argv.slice(-4), ["--permission-mode", "read-only", "--json", "-"]);
  assert.equal(read.readOnly, "1");
  assert.ok(!read.editToken);
});

test("saved DSH routes add the lean patch only when the configured agent has it", async t => {
  useDshHome(t, DSH_PROFILES_TEXT);
  const base = {
    model: "deepseek-flash",
    modeArgs: { edit: ["--permission-mode", "workspace-write"], read: ["--permission-mode", "read-only"] },
    sessionArgs: ["--session-id", "{sessionId}"],
    efforts: ["low", "high", "max"],
    dynamicRoutes: true,
  };
  const argsWith = ["--profile", "headless", "--patch", "{hubRoot}/dsh/headless.patch.yml",
    "--patch", "{hubRoot}/dsh/lean.patch.yml", "{effort}", "{mode}", "--json", "{session}", "-"];
  const argsWithout = ["--profile", "headless", "--patch", "{hubRoot}/dsh/headless.patch.yml",
    "{effort}", "{mode}", "--json", "{session}", "-"];
  const leanPath = join(import.meta.dirname, "..", "dsh", "lean.patch.yml");
  const without = JSON.parse(await askAgent(config(dynamicAgent({ ...base, args: argsWithout })), "fake", {
    prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a", fresh: true,
  }));
  assert.equal(without.argv.some(arg => arg === leanPath), false);
  const withLean = JSON.parse(await askAgent(config(dynamicAgent({ ...base, args: argsWith })), "fake", {
    prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a", fresh: true,
  }));
  const leanAt = withLean.argv.indexOf(leanPath);
  assert.ok(leanAt > 0, "lean patch missing");
  assert.equal(withLean.argv[leanAt - 1], "--patch");
  const headlessAt = withLean.argv.indexOf(join(import.meta.dirname, "..", "dsh", "headless.patch.yml"));
  assert.ok(headlessAt > 0 && headlessAt < leanAt, "lean patch comes after the headless patch");
  const patchArgs = withLean.argv.flatMap((arg, i) => (arg === "--patch" ? [withLean.argv[i + 1]] : []));
  assert.equal(patchArgs[0], join(import.meta.dirname, "..", "dsh", "headless.patch.yml"));
  assert.equal(patchArgs[1], leanPath);
  assert.equal(patchArgs.length, 4, "headless, lean, provider and model layers");
});

test("saved DSH route calls share the folder lock and keep read-only calls out of it", async t => {
  useDshHome(t, DSH_PROFILES_TEXT);
  const cfg = config(dynamicAgent());
  const holder = await takeEditLock({ lockDir: join(root, "state", "locks"), folder: work, info: { caller: "claude", agent: "codex" } });
  t.after(() => holder.release());
  await assert.rejects(askAgent(cfg, "fake", { prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a" }),
    (err) => err instanceof HubRefusal && /has been editing/.test(err.message));
  const read = JSON.parse(await askAgent(cfg, "fake", {
    prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a", readOnly: true,
  }));
  assert.deepEqual(read.argv.slice(-4), ["--permission-mode", "read-only", "--json", "-"]);
});

test("native DeepSeek still pools while saved DSH routes stay one-shot", async t => {
  useDshHome(t, DSH_PROFILES_TEXT);
  const sessions = { maxCalls: 12, idleMinutes: 20, maxMinutes: 90 };
  const cfg = { ...config(dynamicAgent()), sessions };
  const calls = [];
  const pool = { async run(args) { calls.push(args); return { id: "pooled-session", text: "pooled-native", pid: 123, reused: false }; } };
  assert.equal(await askAgent(cfg, "fake", { prompt: "hello", cwd: work, pool, scope: "native-vs-dynamic" }), "pooled-native");
  assert.equal(calls.length, 1);
  const answer = await askAgent(cfg, "fake", {
    prompt: "DSH-FINAL", cwd: work, provider: "lab", model: "model-a", pool, scope: "native-vs-dynamic",
  });
  assert.equal(JSON.parse(answer).argv.includes("--profile"), true);
  assert.equal(calls.length, 1, "the saved route must not use the pool");
});

test("saved DSH route selectors fail closed on missing, conflicting, ambiguous, unsafe and unsupported choices", async t => {
  const home = useDshHome(t, DSH_PROFILES_TEXT);
  saveDshProfile(home, "headless", `- id: llm-pi-ai
  config:
    providers:
      shared:
        apiKeyEnv: SHARED_KEY
        api: openai-responses
        baseURL: https://headless-shared.invalid/v1
        models:
          - id: both
            name: Both
            reasoningEfforts: { low: low }
`);
  const cfg = config(dynamicAgent());
  const askD = (options) => askAgent(cfg, "fake", { prompt: "DSH-FINAL", cwd: work, ...options });
  for (const options of [{ model: "model-a" }, { provider: "lab" }, { profile: "desktop" }]) {
    await assert.rejects(askD(options), (err) => err instanceof HubRefusal && /Pass provider and model together/.test(err.message), JSON.stringify(options));
  }
  await assert.rejects(askD({ provider: "lab", model: "model-a", profile: "acp" }), /profile must be "desktop" or "headless"/);
  await assert.rejects(askD({ provider: "lab\nx", model: "model-a" }), /Invalid DSH provider or model selector/);
  for (const alibaba of [true, false]) {
    await assert.rejects(askD({ provider: "lab", model: "model-a", alibaba }), /Choose either alibaba or provider\/model\/profile selectors/);
  }
  await assert.rejects(askD({ provider: "lab", model: "model-a", effort: "xhigh" }),
    (err) => err instanceof HubRefusal && /does not declare effort "xhigh"/.test(err.message) && /low, turbo/.test(err.message));
  await assert.rejects(askD({ provider: "lab", model: "noeff", effort: "low" }),
    (err) => err instanceof HubRefusal && /does not declare effort "low"/.test(err.message) && /Omit effort/.test(err.message));
  await assert.rejects(askD({ provider: "unsafe", model: "forbidden" }),
    (err) => err instanceof HubRefusal && /not supported for routing/.test(err.message) && !/INLINE_SECRET/.test(err.message));
  await assert.rejects(askD({ provider: "missing", model: "model-a" }), /No saved DSH provider\/model pair/);
  await assert.rejects(askD({ provider: "shared", model: "both" }), /ambiguous/);
  const resolved = JSON.parse(await askD({ provider: "shared", model: "both", profile: "desktop", fresh: true }));
  const patch = resolved.argv.flatMap((arg, i) => (arg === "--patch" ? [resolved.argv[i + 1]] : [])).at(1);
  assert.match(readFileSync(patch, "utf8"), /baseURL: "https:\/\/desktop-shared\.invalid\/v1"/);

  await assert.rejects(askAgent(config(fake()), "fake", { prompt: "q", cwd: work, provider: "lab" }),
    /does not accept provider or profile selectors/);
  await assert.rejects(askAgent(config(fake()), "fake", { prompt: "q", cwd: work, provider: "lab", model: "model-a" }),
    /does not accept provider or profile selectors/);
});

test("effort is refused, and not offered, when args has no {effort} to put it in", async () => {
  const { effortOptions } = await import("./agent-tools.js");
  const noSlot = fake({ args: ["{mode}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low"] });
  assert.equal(effortOptions(noSlot), undefined);
  await assert.rejects(askAgent(config(noSlot), "fake", { prompt: "q", cwd: work, effort: "low" }),
    (err) => err instanceof HubRefusal && /\{effort\} in args/.test(err.message));
  assert.deepEqual(effortOptions({ ...noSlot, args: ["{effort}"] }), ["low"]);
});

test("the prompt note follows the call's mode when it is split per mode", async () => {
  const { promptNoteFor } = await import("./runner.js");
  const agent = { promptNote: { edit: "EDIT NOTE", read: "READ NOTE" } };
  assert.equal(promptNoteFor(agent, false), "EDIT NOTE");
  assert.equal(promptNoteFor(agent, true), "READ NOTE");
  assert.equal(promptNoteFor({ promptNote: "BOTH" }, true), "BOTH");
  const split = fake({ promptNote: { edit: "EDIT NOTE", read: "READ NOTE" } });
  const read = JSON.parse(await askAgent(config(split), "fake", { prompt: "q", cwd: work, readOnly: true }));
  assert.match(read.stdin ?? JSON.stringify(read), /READ NOTE/);
  assert.doesNotMatch(read.stdin ?? JSON.stringify(read), /EDIT NOTE/);
});

test("a call that fails while building its command line gives its conversation back", async () => {
  // A tracked conversation (responseFormat + sessions) takes a lock file when it opens.
  const broken = fake({ responseFormat: "claude", modeArgs: { edit: ["{agySettings:read_only}"], read: ["--ro"] } });
  const tracked = { ...config(broken), sessions: { maxCalls: 5 } };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(askAgent(tracked, "fake", { prompt: "q", cwd: work, scope: "lock-test" }), /Malformed agy settings placeholder/);
  }
  const { readdirSync } = await import("node:fs");
  const dir = join(process.env.AGENT_HUB_STATE_DIR, "logs", "sessions");
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".lock")), [], "a session lock was left behind");
});

function buildArgsFor(agent, effort) {
  return buildArgsSync(agent, "q", undefined, undefined, false, effort);
}

test("a model choice is refused for a CLI agent with no modelArgs, before anything runs", async () => {
  const noModel = fake({ model: "fixed-model" });
  await assert.rejects(askAgent(config(noModel), "fake", { prompt: "q", cwd: work, model: "other" }),
    (err) => err instanceof HubRefusal && /has no model option; it always runs fixed-model/.test(err.message));
  // With modelArgs the choice reaches the command line.
  const withModel = fake({ args: ["{mode}", "{model}", "--json"], modelArgs: ["--model", "{model}"] });
  assert.deepEqual(JSON.parse(await askAgent(config(withModel), "fake", { prompt: "q", cwd: work, model: "other" })).argv, ["--rw", "--model", "other", "--json"]);
});

function liveState(t) {
  const saved = process.env.AGENT_HUB_STATE_DIR;
  const dir = join(root, "live-" + randomUUID());
  mkdirSync(dir, { recursive: true });
  process.env.AGENT_HUB_STATE_DIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = saved;
  });
  return dir;
}

async function liveWindow(t) {
  const requests = [];
  let handler;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = undefined; }
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(entry);
      if (handler && handler(entry, res)) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const token = "runner-window-token";
  const id = randomUUID();
  const liveDir = liveState(t);
  const dir = join(liveDir, "run", "harness-hub");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "window.json"), JSON.stringify({
    v: 2, id, state: "ready", pid: process.pid, port, token, at: Date.now(),
  }));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { requests, port, token, id, server, setHandler(fn) { handler = fn; } };
}

const liveConfig = (agent = fake()) => ({ ...config(agent), harnessHub: { enabled: true } });

test("live window gets call info, translated events, and the final answer", async (t) => {
  const saved = { caller: process.env.AGENT_HUB_CALLER, parent: process.env.AGENT_HUB_PARENT_CALL };
  t.after(() => {
    for (const [key, value] of [["AGENT_HUB_CALLER", saved.caller], ["AGENT_HUB_PARENT_CALL", saved.parent]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.AGENT_HUB_CALLER = "claude";
  process.env.AGENT_HUB_PARENT_CALL = "parent-call-1";
  const hubWindow = await liveWindow(t);
  const agent = fake({ responseFormat: "claude" });
  const activity = { started: Date.now() };
  const answer = await askAgent(liveConfig(agent), "fake", {
    prompt: "EVENTS", cwd: work, activity, panel: "panel-1",
  });
  assert.equal(answer, "done");
  await flushLiveFeed(1000);
  const records = hubWindow.requests.flatMap((entry) => entry.body.calls);
  assert.ok(records.length >= 1, "the window received the call");
  const first = records.find((record) => record.reset) ?? records[0];
  assert.equal(first.reset, true);
  assert.equal(first.info.caller, "claude");
  assert.equal(first.info.agent, "fake");
  assert.equal(first.info.title, "fake");
  assert.equal(first.info.model, null);
  assert.equal(first.info.effort, null);
  assert.equal(first.info.readOnly, false);
  assert.equal(first.info.folder, work.split(/[\\/]+/).slice(-2).join("/"));
  assert.equal(first.info.parent, "parent-call-1");
  assert.equal(first.info.panel, "panel-1");
  assert.equal(first.info.resumed, false);
  assert.equal(typeof first.info.started, "number");
  assert.equal(first.info.prompt, "EVENTS");

  const ops = records.flatMap((record) => record.items ?? []);
  const tool = ops.find((op) => op.kind === "tool");
  assert.ok(tool, "a tool step was translated");
  assert.equal(tool.text, "running: npm test --token ***");
  assert.equal(tool.state, "running");
  const ended = records.find((record) => record.end);
  assert.ok(ended, "the end record was sent");
  assert.equal(ended.end.status, "done");
  assert.equal(ended.end.answer, "done");
  assert.equal(typeof ended.end.at, "number");
  assert.equal(typeof activity.live.event, "function");
});

test("a blind call runs, and the window sees neither its prompt, its steps nor its answer", async (t) => {
  const hubWindow = await liveWindow(t);
  const agent = fake({ responseFormat: "claude" });
  const answer = await askAgent(liveConfig(agent), "fake", { prompt: "EVENTS", cwd: work, readOnly: true, blind: true });
  assert.equal(answer, "done");
  await flushLiveFeed(1000);
  const records = hubWindow.requests.flatMap((entry) => entry.body.calls);
  const first = records.find((record) => record.reset);
  assert.ok(first, "the window received the call");
  assert.match(first.info.prompt, /hidden until 4\/4 unlock/);
  assert.ok(records.some((record) => /Blind review in progress/.test(record.doing ?? "")), "it says that a review is running");
  assert.deepEqual(records.flatMap((record) => record.items ?? []), []);
  const ended = records.find((record) => record.end);
  assert.equal(ended?.end.status, "done");
  assert.match(ended.end.answer, /hidden until 4\/4 unlock/);
  assert.doesNotMatch(JSON.stringify(records), /EVENTS|npm test/);
});

test("a blind call still tells the window which program runs it", async (t) => {
  const hubWindow = await liveWindow(t);
  const activity = {};
  const cfg = {
    ...config(),
    agents: { gemini: { enabled: true, provider: "gemini", model: "gemini-3.1-flash-lite" } },
    harnessHub: { enabled: true },
  };
  const reader = {
    async run() {
      activity.live.process(4321);
      return { id: "gem-1", text: "blind ok" };
    },
  };
  const answer = await askAgent(cfg, "gemini", { prompt: "Review this plan", cwd: work, blind: true, reader, activity });
  assert.equal(answer, "blind ok");
  await flushLiveFeed(1000);
  const records = hubWindow.requests.flatMap((entry) => entry.body.calls ?? []);
  const program = records.find((record) => record.info?.pid);
  assert.ok(program, "the window learned the pid of the program");
  assert.equal(program.info.pid, 4321);
});

test("a blind call also runs with the window turned off", async () => {
  const off = { ...liveConfig(), harnessHub: { enabled: false } };
  const answer = JSON.parse(await askAgent(off, "fake", { prompt: "q", cwd: work, readOnly: true, blind: true }));
  assert.ok(Array.isArray(answer.argv));
});

test("a refused call never creates a live window record", async (t) => {
  const hubWindow = await liveWindow(t);
  await assert.rejects(askAgent(liveConfig(), "fake", { prompt: "   ", cwd: work }), /prompt is empty/i);
  await assert.rejects(askAgent(liveConfig(), "nobody", { prompt: "q", cwd: work }), /Unknown agent/);
  await flushLiveFeed(150);
  assert.equal(hubWindow.requests.length, 0);
});

test("a window that accepts the connection and never answers never delays or changes a call", async (t) => {
  const hanging = http.createServer((req, res) => { req.resume(); /* never answers */ });
  await new Promise((resolve, reject) => {
    hanging.once("error", reject);
    hanging.listen(0, "127.0.0.1", resolve);
  });
  let closed = false;
  const closeHanging = async () => {
    if (closed) return;
    closed = true;
    hanging.closeAllConnections?.();
    await new Promise((resolve) => hanging.close(() => resolve()));
  };
  t.after(closeHanging);
  const liveDir = liveState(t);
  const dir = join(liveDir, "run", "harness-hub");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "window.json"), JSON.stringify({
    v: 2, id: randomUUID(), state: "ready", pid: process.pid,
    port: hanging.address().port, token: "hanging-token", at: Date.now(),
  }));
  const started = Date.now();
  const answer = JSON.parse(await askAgent(liveConfig(), "fake", { prompt: "hello", cwd: work }));
  assert.equal(answer.mode, "skills-only");
  assert.ok(Date.now() - started < 3000, "the helper call did not wait for the window");
  const flushStarted = Date.now();
  await flushLiveFeed(120);
  assert.ok(Date.now() - flushStarted < 900, "flushLiveFeed stays bounded");
  // Closing the stuck window lets the queued retries finish quietly before later tests flush.
  await closeHanging();
  await delay(650);
});

test("Gemini tool steps reach the live window and its answer ends the call", async (t) => {
  const hubWindow = await liveWindow(t);
  const cfg = {
    ...config(),
    agents: { gemini: { enabled: true, provider: "gemini", model: "gemini-3.1-flash-lite" } },
    harnessHub: { enabled: true },
  };
  const reader = {
    async run(options) {
      options.onStep?.({ name: "read_file", args: { path: "a.js" }, state: "running" });
      options.onStep?.({ name: "read_file", args: { path: "a.js" }, state: "done", detail: "two lines" });
      options.onStep?.({ name: "not_a_tool", args: {}, state: "running" });
      options.onStep?.({ name: "not_a_tool", args: {}, state: "failed", detail: "Unknown tool" });
      return { id: "gem-1", text: "gem answer" };
    },
  };
  const answer = await askAgent(cfg, "gemini", { prompt: "question", cwd: work, reader });
  assert.equal(answer, "gem answer");
  await flushLiveFeed(1000);
  const records = hubWindow.requests.flatMap((entry) => entry.body.calls);
  const ops = records.flatMap((record) => record.items ?? []);
  const tools = ops.filter((op) => op.kind === "tool");
  assert.ok(tools.some((op) => op.state === "running" && op.text === "reading a.js"));
  assert.ok(tools.some((op) => op.state === "done" && op.text === "reading a.js" && op.detail === "two lines"));
  assert.ok(tools.some((op) => op.state === "failed" && op.detail === "Unknown tool"));
  const end = records.find((record) => record.end);
  assert.ok(end);
  assert.equal(end.end.status, "done");
  assert.equal(end.end.answer, "gem answer");
});

test("live calls carry the helper role and origin from the caller", async (t) => {
  const hubWindow = await liveWindow(t);
  const agent = { enabled: true, provider: "gemini", model: "gemini-3.1-flash-lite" };
  const cfg = { ...config(), agents: { gemini: agent }, harnessHub: { enabled: true } };
  const reader = { async run() { return { id: "gem-1", text: "ok" }; } };
  const origin = { harness: "codex", id: "turn-session", pid: process.ppid };
  assert.equal(await askAgent(cfg, "gemini", {
    prompt: "question", cwd: work, reader, origin, role: "auditor",
  }), "ok");
  await flushLiveFeed(1000);
  const withInfo = hubWindow.requests.flatMap((entry) => entry.body.calls).find((record) => record.info);
  assert.ok(withInfo, "the call info arrived");
  assert.equal(withInfo.info.role, "auditor");
  assert.deepEqual(withInfo.info.origin, origin);

  const second = await liveWindow(t);
  assert.equal(await askAgent(cfg, "gemini", {
    prompt: "Review this plan", cwd: work, reader,
  }), "ok");
  await flushLiveFeed(1000);
  const secondInfo = second.requests.flatMap((entry) => entry.body.calls).find((record) => record.info);
  assert.equal(secondInfo.info.role, "auditor", "the prompt picks the role when none is given");
  assert.equal(Object.hasOwn(secondInfo.info, "origin"), false);
});

test("call origin uses the caller, Codex turn metadata, Claude session id and the parent pid", async () => {
  const { callOrigin } = await import("./agent-tools.js");
  assert.deepEqual(callOrigin("claude", {}, { CLAUDE_CODE_SESSION_ID: "claude-id" }, 55), {
    harness: "claude", id: "claude-id", pid: 55,
  });
  assert.deepEqual(callOrigin("claude", {}, {}, 55), { harness: "claude", pid: 55 });
  assert.deepEqual(callOrigin("codex", { _meta: { "x-codex-turn-metadata": { session_id: "s1", thread_id: "t1" } } }, {}, 66), {
    harness: "codex", id: "s1", pid: 66,
  });
  assert.deepEqual(callOrigin("codex", { _meta: { "x-codex-turn-metadata": JSON.stringify({ thread_id: "t2" }) } }, {}, 66), {
    harness: "codex", id: "t2", pid: 66,
  });
  assert.deepEqual(callOrigin("codex", { _meta: { "x-codex-turn-metadata": { session_id: "s2", thread_id: "t1" } } }, {}, 66).id, "s2");
  for (const odd of ["{", "[]", "null", "5", [], { session_id: 7 }, { thread_id: {} }, null]) {
    assert.deepEqual(callOrigin("codex", { _meta: { "x-codex-turn-metadata": odd } }, {}, 66), {
      harness: "codex", pid: 66,
    }, JSON.stringify(odd));
  }
  assert.deepEqual(callOrigin("deepseek", {}, {}, 77), { harness: "deepseek", pid: 77 });
  assert.equal(callOrigin("not a harness", {}, {}, 77), undefined);
});

test("specialist roles receive their contracts and long-run deadline", async () => {
  const writerActivity = { started: Date.now() };
  const writer = JSON.parse(await ask("Add a regression test for the failing branch.", {
    role: "test-writer", activity: writerActivity,
  }));
  assert.match(writer.stdin, /Role contract — Test Writer/);
  assert.match(writer.stdin, /never weaken or delete checks/);
  assert.match(writer.stdin, /"requestedRole":"none"\|"test-writer"\|"debloater"/);
  assert.ok(Number.isFinite(writerActivity.deadline));
  assert.ok(writerActivity.deadline > Date.now() + 20 * 1000, "the default timeout is visible to progress");

  const auditor = JSON.parse(await ask("Find behavior regressions in this change.", {
    role: "auditor", readOnly: true,
  }));
  assert.match(auditor.stdin, /Role contract — Auditor/);
  assert.match(auditor.stdin, /Do not edit files/);

  const debloater = JSON.parse(await ask("Simplify dead branches without changing behavior.", {
    role: "debloater", readOnly: true,
  }));
  assert.match(debloater.stdin, /Role contract — Debloater/);
  assert.match(debloater.stdin, /Work read-only unless the caller explicitly grants editing/);

  const ordinary = JSON.parse(await ask("Just apply the requested change."));
  assert.doesNotMatch(ordinary.stdin, /Role contract/);

  const blind = JSON.parse(await ask("Review this compiled brief and diff.", {
    role: "auditor", readOnly: true, blind: true,
  }));
  assert.doesNotMatch(blind.stdin, /Role contract|requestedRole|version":1/, "blind reviews keep only their own JSON contract");
});

test("delegation approval gates refuse non-interactive edits, allow confirmed edits and leave read-only calls alone", async () => {
  const gated = { ...config(), approvalGates: { edit: { default: "confirm", roles: { debloater: "deny" } } } };
  await assert.rejects(
    () => askAgent(gated, "fake", { prompt: "make a change", cwd: work }),
    (err) => err instanceof HubRefusal && err.message.includes("interactive approval"),
  );
  await assert.rejects(
    () => askAgent(gated, "fake", { prompt: "simplify", cwd: work, role: "debloater" }),
    (err) => err instanceof HubRefusal && err.message.includes("denied by the delegation policy"),
  );
  const confirmed = JSON.parse(await askAgent(gated, "fake", {
    prompt: "make a confirmed change", cwd: work, approval: { interactive: true, approved: true },
  }));
  assert.match(confirmed.stdin, /make a confirmed change/);
  const readOnly = JSON.parse(await askAgent(gated, "fake", { prompt: "review only", cwd: work, readOnly: true }));
  assert.equal(readOnly.readOnly, "1");
  const invalid = { ...config(), approvalGates: { edit: { default: "sometimes" } } };
  await assert.rejects(
    () => askAgent(invalid, "fake", { prompt: "edit", cwd: work }),
    (err) => err instanceof HubRefusal && err.message.includes("denied until this is fixed"),
  );
});

test("observed helper tool calls are recorded as versioned counts on the call log", async () => {
  await askAgent(config(fake({ responseFormat: "claude" })), "fake", { prompt: "EVENTS", cwd: work });
  const entry = lastLog();
  assert.deepEqual(entry.toolCounts, { v: 1, hub: 0, other: 1, unknown: 0 });
});

test("Codex starts without the user's MCP servers when it may not edit or an action is switched off", async () => {
  const agent = fake({ responseFormat: "codex", modeArgs: { edit: ["--approve-for-me"], read: ["--ro"] } });
  const argsOf = async (options, settings) => JSON.parse(await askAgent({ ...config(agent), ...settings }, "fake", { prompt: "CODEX", cwd: work, ...options }));
  assert.deepEqual(await argsOf({}), ["--approve-for-me", "--json"]);
  const readOnly = await argsOf({ readOnly: true });
  assert.equal(readOnly[0], "--ro");
  assert.deepEqual(readOnly.slice(-3), ["-c", "mcp_servers.notes.enabled=false", "--json"]);
  assert.ok(readOnly.includes("features.plugins=false"));
  const offline = await argsOf({}, { approvalGates: { network: "deny" } });
  assert.deepEqual(offline.slice(-3), readOnly.slice(-3));
  assert.deepEqual(await argsOf({}, { approvalGates: { push: "deny" } }), ["--approve-for-me", "--json"]);
});

test("the call log says how many tokens a call used, also when it failed or ran out of time", async () => {
  const agent = fake({ responseFormat: "dsh" });
  const activity = {}; // shared, as a fallback does it
  const tokensOf = async (prompt, options, fakeAgent = agent) => {
    await ask(prompt, { activity, ...options }, fakeAgent).catch(() => {});
    const entry = lastLog();
    assert.ok(entry.prompt.startsWith(prompt), "the line of this call");
    return entry;
  };
  assert.deepEqual((await tokensOf("STEPS")).tokens, { v: 1, newInput: 120, cached: 190, generated: 15 });
  const failed = await tokensOf("STEPS-FAIL");
  assert.equal(failed.failed, true);
  assert.deepEqual(failed.tokens, { v: 1, newInput: 100, cached: 50, generated: 10 }, "without the tokens of the call before it");
  const late = await tokensOf("STEPS-WAIT", { timeoutSec: 3 });
  assert.equal(late.timedOut, true);
  assert.deepEqual(late.tokens, { v: 1, newInput: 100, cached: 50, generated: 10 });
  assert.equal(Object.hasOwn(await tokensOf("EVENTS", {}, fake({ responseFormat: "claude" })), "tokens"), false, "nothing reported, nothing claimed");
  assert.deepEqual((await tokensOf("LONG-ANSWER", {}, fake({ responseFormat: "claude" }))).tokens, { v: 1, newInput: 7, cached: 5, generated: 90000 });
});

test("a reviewer's prompt gets the diff only for a role that was asked for, and the log says what was reviewed", async t => {
  const { execFileSync } = await import("node:child_process");
  const { startWork } = await import("./review/work.js");
  const { saveSettings } = await import("./harness-hub/settings.js");
  const state = join(root, "state");
  const project = join(root, "reviewed");
  mkdirSync(project, { recursive: true });
  const git = (date, ...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false", "-c", "core.hooksPath=no-hooks", ...args,
  ], { cwd: project, stdio: "ignore", windowsHide: true, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  git("2020-01-01T00:00:00Z", "init", "-b", "main");
  writeFileSync(join(project, "a.js"), "const before = 1;\n");
  git("2020-01-01T00:00:00Z", "add", "-A");
  git("2020-01-01T00:00:00Z", "commit", "-m", "one");
  writeFileSync(join(project, "a.js"), "const committedInWork = 2;\n");
  git("2022-01-01T00:00:00Z", "commit", "-am", "two");
  writeFileSync(join(project, "b.js"), "const uncommitted = 3;\n");

  const savedDepth = process.env.AGENT_HUB_DEPTH;
  delete process.env.AGENT_HUB_DEPTH;
  t.after(() => {
    if (savedDepth !== undefined) process.env.AGENT_HUB_DEPTH = savedDepth;
    rmSync(join(state, "local"), { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  });
  saveSettings(state, { preset: "medium" });
  const origin = { harness: "claude", id: "chat-7" };
  const review = async (options = {}, agent, cwd = project) => {
    const answer = JSON.parse(await ask("Look at this.", { cwd, readOnly: true, origin, ...options }, agent));
    return { sent: answer.stdin, log: lastLog() };
  };

  for (const role of ["auditor", "debloater"]) {
    const { sent, log } = await review({ role });
    assert.match(sent, /\[agent-hub changes\]/, role);
    assert.match(sent, /\+const uncommitted = 3;/);
    assert.doesNotMatch(sent, /committedInWork/, "no work of this chat: only uncommitted changes");
    assert.deepEqual([log.role, log.preset, log.chat, log.changedFiles], [role, "medium", "chat-7", 1]);
  }

  startWork(state, origin, Date.parse("2021-01-01T00:00:00Z"));
  // The chat's work began before the second commit.
  const since = await review({ role: "auditor" });
  assert.match(since.sent, /committedInWork/);
  assert.equal(since.log.changedFiles, 2);

  const guessed = await review({ prompt: "Review this change." });
  const blind = await review({ role: "auditor", blind: true });
  const reader = await review({ role: "reader" });
  assert.equal(guessed.log.role, "auditor", "the hub guesses the role from the prompt");
  for (const { sent, log } of [guessed, blind, reader]) {
    assert.doesNotMatch(sent, /\[agent-hub changes\]|uncommitted/);
    assert.equal(Object.hasOwn(log, "changedFiles"), false);
  }

  const plain = await review({ role: "auditor", origin: undefined }, undefined, work);
  assert.doesNotMatch(plain.sent, /\[agent-hub changes\]/);
  assert.equal(plain.log.role, "auditor");
  assert.equal(plain.log.changedFiles, null, "asked for a review, but the hub had no diff to add");
  assert.equal(Object.hasOwn(plain.log, "chat"), false);

  // /clear and /resume give Claude Code a new chat, while the hub it started keeps the old id.
  startWork(state, { harness: "claude", id: "chat-8", pid: 4242 }, Date.now());
  const resumed = await review({ role: "auditor", origin: { ...origin, pid: 4242 } });
  assert.deepEqual([resumed.log.chat, resumed.log.changedFiles], ["chat-8", 1]);

  // Antigravity names no chat. Its committed work is found through the folder.
  startWork(state, { harness: "antigravity", id: "chat-9", folders: [project] }, Date.parse("2021-01-01T00:00:00Z"));
  const nameless = await review({ role: "auditor", origin: { harness: "antigravity", pid: 1 } });
  assert.match(nameless.sent, /committedInWork/);
  assert.equal(nameless.log.changedFiles, 2);
  assert.equal(Object.hasOwn(nameless.log, "chat"), false, "a guessed chat is not logged");
});
