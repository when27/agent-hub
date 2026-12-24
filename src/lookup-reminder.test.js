import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB_ROOT } from "./config.js";
import { lookupKind, noteLookup, resetLookups } from "./lookup-reminder.js";
import { chatFile } from "./review/chat-file.js";
import { startWork, workOfCall } from "./review/work.js";

function stateFolder(t, settings) {
  const dir = mkdtempSync(join(tmpdir(), "hub-lookups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(dir, "local", "review-work"), { recursive: true });
  if (settings) writeFileSync(join(dir, "local", "harness-hub.json"), JSON.stringify(settings));
  return dir;
}

const shell = (command) => ({ tool_name: "Bash", tool_input: { command } });

test("searches and reads count, and commands that only filter their own output do not", () => {
  for (const event of [
    { tool_name: "Read", tool_input: { file_path: "a.js" } }, { tool_name: "Grep" }, { tool_name: "Glob" },
    shell("grep -rn x src"), shell("cd /repo && sed -n 1,80p a.js"), shell("echo a; cat a.js"), shell("rg x | head -3"),
    shell("git grep x"), shell(["bash", "-lc", "x\ncat a.js"]),
    { tool_name: "PowerShell", tool_input: { command: "Get-Content a.js" } },
  ]) assert.equal(lookupKind(event), "plain", JSON.stringify(event));

  for (const name of ["hybrid_search", "symbol_context", "ask_antigravity", "wait_jobs"]) {
    assert.equal(lookupKind({ tool_name: `mcp__agent-hub__${name}` }), "hub", name);
    assert.equal(lookupKind({ tool_name: `mcp__agent_hub__${name}` }), "hub", name);
  }
  for (const event of [
    shell("npm test 2>&1 | tail -20"), shell("node --test | grep fail"), shell("cat > a.js <<'EOF'\ncat b.js\nEOF"),
    shell("git status"), shell("concatenate a"), shell(""), { tool_name: "Edit" }, { tool_name: "mcp__agent-hub__get_skills" },
    { tool_name: "mcp__other__grep" }, { tool_name: "Bash" }, { tool_name: "Bash", tool_input: { command: 5 } }, {}, undefined,
  ]) assert.equal(lookupKind(event), undefined, JSON.stringify(event));
});

test("six in a row bring a reminder, a hub call starts over, and a prompt allows three", (t) => {
  const dir = stateFolder(t);
  const plain = (times) => Array.from({ length: times }, () => noteLookup(dir, "chat", "plain"));
  assert.deepEqual(plain(8), Array(8).fill(0), "nothing is counted before a prompt with a preset");
  assert.equal(existsSync(chatFile(dir, "chat", "lookups")), false);

  resetLookups(dir, "chat");
  assert.deepEqual(plain(5), [0, 0, 0, 0, 0]);
  assert.equal(noteLookup(dir, "chat", "hub"), 0);
  assert.deepEqual(plain(6), [0, 0, 0, 0, 0, 6]);
  assert.deepEqual(plain(6), [0, 0, 0, 0, 0, 6], "again after six more");
  assert.equal(plain(6).at(-1), 6);
  assert.deepEqual(plain(30), Array(30).fill(0), "never more than three times");

  resetLookups(dir, "chat");
  assert.equal(plain(6).at(-1), 6, "the next prompt starts over");
  resetLookups(dir, "other");
  assert.equal(noteLookup(dir, "other", "plain"), 0, "each chat counts for itself");
});

test("the files of the reminder do not disturb the review of a chat", (t) => {
  const dir = stateFolder(t);
  startWork(dir, { harness: "claude", id: "chat", pid: 5 }, 1000);
  resetLookups(dir, "chat");
  noteLookup(dir, "chat", "plain");
  assert.deepEqual(workOfCall(dir, { harness: "claude", id: "chat" }, dir), { since: 1000, chat: "chat" });
});

function runHook(dir, event, env = {}) {
  return new Promise((resolve, reject) => {
    const { AGENT_HUB_DEPTH, AGENT_HUB_MODE, ...rest } = process.env;
    const childEnv = { ...rest, AGENT_HUB_STATE_DIR: dir, AGENT_HUB_WINDOW: "0", CLAUDE_CODE_SESSION_ID: "chat", ...env };
    for (const [key, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[key];
    const child = spawn(process.execPath, [join(HUB_ROOT, "bin", "skill-hook.js")], {
      env: childEnv, stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output: output && JSON.parse(output) }));
    child.stdin.end(JSON.stringify({ session_id: "chat", hook_event_name: "PostToolUse", tool_name: "Read", ...event }));
  });
}

test("the hook says one line for calls that ran at the same time, and nothing to subagents", async (t) => {
  const dir = stateFolder(t, { preset: "medium", presetReader: { agent: "antigravity", model: "gemini-helium-medium" } });
  resetLookups(dir, "chat");
  for (let i = 0; i < 5; i += 1) noteLookup(dir, "chat", "plain");

  assert.deepEqual(await runHook(dir, { agent_id: "sub" }), { code: 0, output: {} });
  assert.equal(readFileSync(chatFile(dir, "chat", "lookups"), "utf8"), "ppppp", "a subagent's read is not counted");
  assert.deepEqual(await runHook(dir, { tool_name: "Edit" }), { code: 0, output: {} });

  const answers = await Promise.all([1, 2, 3].map(() => runHook(dir, {})));
  assert.ok(answers.every(({ code }) => code === 0));
  const texts = answers.map(({ output }) => output.hookSpecificOutput).filter(Boolean);
  assert.equal(texts.length, 1);
  assert.equal(texts[0].hookEventName, "PostToolUse");
  assert.match(texts[0].additionalContext, /^\[agent-hub reminder\] \d plain searches.*ask_antigravity \{"model":"gemini-helium-medium"/);
});

test("the hook stays quiet without a preset, without a chat id and with damaged files", async (t) => {
  const dir = stateFolder(t, { preset: null });
  resetLookups(dir, "chat");
  for (let i = 0; i < 5; i += 1) noteLookup(dir, "chat", "plain");
  assert.deepEqual(await runHook(dir, {}), { code: 0, output: {} });
  assert.deepEqual(await runHook(dir, { session_id: undefined }), { code: 0, output: {} });
  rmSync(chatFile(dir, "chat", "lookups"));
  mkdirSync(chatFile(dir, "chat", "lookups"));
  assert.deepEqual(await runHook(dir, {}), { code: 0, output: {} });
});

test("a prompt resets the lookup count so six plain lookups remind once and the next prompt starts over", async (t) => {
  const dir = stateFolder(t, { preset: "medium", presetReader: { agent: "antigravity", model: "gemini-helium-medium" } });
  const prompt = await runHook(dir, { hook_event_name: "UserPromptSubmit" });
  assert.equal(prompt.code, 0);
  assert.equal(prompt.output.hookSpecificOutput.hookEventName, "UserPromptSubmit");

  const beforeReset = [];
  for (let i = 0; i < 5; i += 1) beforeReset.push(await runHook(dir, {}));
  assert.ok(beforeReset.every(({ code, output }) => code === 0 && output.hookSpecificOutput === undefined));

  const secondPrompt = await runHook(dir, { hook_event_name: "UserPromptSubmit" });
  assert.equal(secondPrompt.code, 0);
  const calls = [];
  for (let i = 0; i < 6; i += 1) calls.push(await runHook(dir, {}));
  assert.ok(calls.every(({ code }) => code === 0));
  const reminders = calls.filter(({ output }) => output.hookSpecificOutput?.additionalContext?.startsWith("[agent-hub reminder]"));
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0], calls[5], "the sixth lookup reminds");
  assert.equal(calls[5].output.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(calls[5].output.hookSpecificOutput.additionalContext, /^\[agent-hub reminder\] 6 plain searches/);
  assert.equal(readFileSync(chatFile(dir, "chat", "lookups"), "utf8"), "ppppppr");

  const thirdPrompt = await runHook(dir, { hook_event_name: "UserPromptSubmit" });
  assert.equal(thirdPrompt.code, 0);
  assert.equal(readFileSync(chatFile(dir, "chat", "lookups"), "utf8"), "");
  assert.equal(existsSync(chatFile(dir, "chat", "reminder-0")), false);
  const next = await runHook(dir, {});
  assert.deepEqual(next, { code: 0, output: {} });
  assert.equal(readFileSync(chatFile(dir, "chat", "lookups"), "utf8"), "p");
});

test("a Codex PostToolUse Bash search counts and reminds without Claude session variables", async (t) => {
  const dir = stateFolder(t, { preset: "medium", presetReader: { agent: "antigravity", model: "gemini-helium-medium" } });
  resetLookups(dir, "codex-chat");
  for (let i = 0; i < 5; i += 1) noteLookup(dir, "codex-chat", "plain");
  const result = await runHook(dir, {
    session_id: "codex-chat",
    turn_id: "t1",
    model: "gpt-test",
    tool_name: "Bash",
    tool_input: { command: "grep -rn needle src" },
  }, {
    CLAUDE_CODE_SESSION_ID: undefined,
    CLAUDE_PID: undefined,
    CLAUDECODE: undefined,
  });
  assert.equal(result.code, 0);
  assert.equal(result.output.hookSpecificOutput?.hookEventName, "PostToolUse");
  assert.match(result.output.hookSpecificOutput.additionalContext, /^\[agent-hub reminder\] 6 plain searches/);
  assert.equal(readFileSync(chatFile(dir, "codex-chat", "lookups"), "utf8"), "ppppppr");
});
