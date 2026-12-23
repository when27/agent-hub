import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { saveSettings } from "../harness-hub/settings.js";
import { readWork } from "./work.js";

const HOOK = fileURLToPath(new URL("../../bin/skill-hook.js", import.meta.url));
// The hook gives up after 800 ms; a loaded test machine must not decide the result, so its timers run slower here.
const SLOW_TIMERS = "data:text/javascript,const t=globalThis.setTimeout;globalThis.setTimeout=(f,ms,...a)=>t(f,ms*20,...a);";
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hub-review-hook-")));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

function setup({ preset = "medium" } = {}) {
  const base = fs.mkdtempSync(path.join(root, "case-"));
  const stateDir = path.join(base, "state");
  const project = path.join(base, "project");
  const home = path.join(base, "home");
  for (const folder of [project, home]) fs.mkdirSync(folder, { recursive: true });
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.autocrlf=false", "-c", "core.hooksPath=no-hooks", ...args,
  ], {
    cwd: project, stdio: "ignore", windowsHide: true,
    env: { ...process.env, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
  });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(project, "seed.txt"), "seed\n");
  git("add", "-A");
  git("commit", "-m", "one");
  if (preset) saveSettings(stateDir, { preset });
  const config = path.join(base, "config.json");
  fs.writeFileSync(config, "{}");

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|AGENT_HUB_|CODEX_|NODE_OPTIONS$)/i.test(key)));
  Object.assign(env, { AGENT_HUB_STATE_DIR: stateDir, AGENT_HUB_CONFIG: config, AGENT_HUB_WINDOW: "0", HOME: home, USERPROFILE: home });
  const run = (event, extraEnv = {}) => {
    const result = spawnSync(process.execPath, ["--import", SLOW_TIMERS, HOOK], {
      input: typeof event === "string" ? event : JSON.stringify(event),
      env: { ...env, ...extraEnv }, encoding: "utf8", windowsHide: true, timeout: 60_000,
    });
    assert.equal(result.error, undefined);
    return result;
  };
  const output = (event, extraEnv) => {
    const result = run(event, extraEnv);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const change = () => fs.writeFileSync(path.join(project, "a.js"), "x\n".repeat(30));
  return { stateDir, project, run, output, change };
}

const claude = (name, cwd, extra = {}) => ({
  hook_event_name: name, session_id: "s1", cwd, transcript_path: path.join(root, "projects", "none.jsonl"), ...extra,
});
const codex = (name, cwd) => ({ hook_event_name: name, session_id: "s1", turn_id: "t1", cwd });
const antigravity = (name, cwd, extra = {}) => ({ hookEventName: name, conversationId: "s1", cwd, ...extra });

const HARNESSES = [
  { harness: "claude", prompt: (cwd) => claude("UserPromptSubmit", cwd), stop: (cwd) => claude("Stop", cwd), decision: "block" },
  { harness: "codex", prompt: (cwd) => codex("UserPromptSubmit", cwd), stop: (cwd) => codex("Stop", cwd), decision: "block" },
  {
    harness: "antigravity", decision: "continue",
    prompt: (cwd) => antigravity("PreInvocation", cwd, { invocationNum: 0 }), stop: (cwd) => antigravity("Stop", cwd),
  },
];

for (const { harness, prompt, stop, decision } of HARNESSES) {
  test(`${harness}: a prompt notes the work and the stop asks once for the reviews`, () => {
    const state = setup();
    const answer = state.output(prompt(state.project));
    if (harness !== "antigravity") {
      assert.equal(answer.hookSpecificOutput.hookEventName, "UserPromptSubmit");
      assert.match(answer.hookSpecificOutput.additionalContext, /^\[agent-hub operation preset\] /);
    }
    assert.deepEqual(readWork(state.stateDir, { harness, id: "s1" }).folders, [state.project]);
    state.change();
    const asked = state.output(stop(state.project));
    assert.deepEqual(Object.keys(asked), ["decision", "reason"]);
    assert.equal(asked.decision, decision);
    assert.match(asked.reason, /^\[agent-hub review check\] /);
    assert.deepEqual(state.output(stop(state.project)), {});
  });
}

test("without a preset a prompt answers nothing and notes nothing", () => {
  const state = setup({ preset: null });
  assert.deepEqual(state.output(claude("UserPromptSubmit", state.project)), {});
  assert.equal(readWork(state.stateDir, { harness: "claude", id: "s1" }), undefined);
  assert.deepEqual(state.output(claude("Stop", state.project)), {});
});

test("a later Antigravity invocation notes no work", () => {
  const state = setup();
  state.output(antigravity("PreInvocation", state.project, { invocationNum: 1 }));
  assert.equal(readWork(state.stateDir, { harness: "antigravity", id: "s1" }), undefined);
});

test("continuations, cancelled Antigravity turns and background work are not asked", () => {
  const state = setup();
  state.output(claude("UserPromptSubmit", state.project));
  state.output(antigravity("PreInvocation", state.project, { invocationNum: 0 }));
  state.change();
  assert.deepEqual(state.output(claude("Stop", state.project, { background_tasks: [{ id: "1" }] })), {});
  assert.deepEqual(state.output(antigravity("Stop", state.project, { fullyIdle: false })), {});
  assert.deepEqual(state.output(antigravity("Stop", state.project, { terminationReason: "USER_CANCELLED" })), {});
  assert.deepEqual(state.output(claude("Stop", state.project, { stop_hook_active: true })), {});
});

test("an app's own subagent gets no preset and no check, and leaves the note of its chat alone", () => {
  const state = setup();
  const inSubagent = { conversationId: "sub", rootConversationId: "s1" };
  assert.deepEqual(state.output(antigravity("PreInvocation", state.project, { invocationNum: 0, ...inSubagent })), {});
  assert.equal(readWork(state.stateDir, { harness: "antigravity", id: "sub" }), undefined);
  assert.deepEqual(state.output(claude("UserPromptSubmit", state.project, { agent_id: "agent-1" })), {});
  for (const [subagent, main] of [
    [antigravity("SessionStart", state.project, inSubagent), antigravity("SessionStart", state.project)],
    [claude("SessionStart", state.project, { agent_id: "agent-1" }), claude("SessionStart", state.project)],
  ]) {
    assert.match(JSON.stringify(state.output(subagent)), /Skill index/, "it still gets the skills");
    assert.doesNotMatch(JSON.stringify(state.output(subagent)), /operation preset/);
    assert.match(JSON.stringify(state.output(main)), /operation preset/);
  }
  state.output(claude("UserPromptSubmit", state.project));
  state.change();
  assert.deepEqual(state.output(antigravity("Stop", state.project, inSubagent)), {});
  assert.deepEqual(state.output(claude("Stop", state.project, { agent_id: "agent-1" })), {});
  const own = antigravity("PreInvocation", state.project, { invocationNum: 0, rootConversationId: "s1" });
  assert.match(JSON.stringify(state.output(own)), /operation preset/);
  assert.equal(state.output(claude("Stop", state.project)).decision, "block");
});

test("every folder of an Antigravity workspace is checked", () => {
  const state = setup();
  const folders = { cwd: path.dirname(state.project), workspacePaths: [path.dirname(state.project), state.project] };
  state.output(antigravity("PreInvocation", undefined, { invocationNum: 0, ...folders }));
  state.change();
  assert.equal(state.output(antigravity("Stop", undefined, folders)).decision, "continue");
});

test("a helper process stays silent and writes no state", () => {
  const state = setup();
  const helper = { AGENT_HUB_DEPTH: "1" };
  for (const { prompt, stop } of HARNESSES) {
    assert.deepEqual(state.output(prompt(state.project), helper), {});
    assert.deepEqual(state.output(stop(state.project), helper), {});
  }
  assert.equal(fs.existsSync(path.join(state.stateDir, "local", "review-work")), false);
});

test("a damaged state file does not break the hook", () => {
  const state = setup();
  state.output(claude("UserPromptSubmit", state.project));
  const folder = path.join(state.stateDir, "local", "review-work");
  const [name] = fs.readdirSync(folder);
  fs.writeFileSync(path.join(folder, name), "{ damaged");
  state.change();
  assert.deepEqual(state.output(claude("Stop", state.project)), {});
  state.output(claude("UserPromptSubmit", state.project));
  assert.ok(readWork(state.stateDir, { harness: "claude", id: "s1" }));
});
