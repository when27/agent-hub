import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { apply } from "../dsh/skills.js";
import { apply as applyHelper } from "../dsh/helper-skills.js";
import { hookOutput } from "./skill-hooks.js";
import { HUB_ROOT } from "./config.js";
import { writeWindowRecord } from "./harness-hub/protocol.js";
import { saveSettings } from "./harness-hub/settings.js";
import { getSkills } from "./skills.js";
import { indexDatabasePath } from "./project-index.js";
import { indexQuestionGuide, largeIndexGuide } from "./skill-context.js";
import { withEnv } from "../dev/test-kit.js";

const index = getSkills();
// Lifecycle context carries the index only; skill text is loaded on demand.
function assertIndexOnly(text) {
  assert.ok(text.includes(index), "index missing");
  assert.doesNotMatch(text, /^## programming-principles\//m, "skill text was injected");
}

// Hooks run with the client's environment; keep the hub and Claude variables of the test runner out.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:AGENT_HUB_|CLAUDE)/.test(key)));
function runHook(event, env = {}, cwd = undefined) {
  const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], {
    input: JSON.stringify({ hook_event_name: "SessionStart", ...event }), encoding: "utf8", env: { ...cleanEnv, ...env }, cwd,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("a helper's own hooks stay quiet at startup and resume but still give the reload notice after compaction", () => {
  const helper = { AGENT_HUB_DEPTH: "1", AGENT_HUB_MODE: "skills-only", AGENT_HUB_SHARED_SKILLS: "1" };
  for (const source of ["startup", "resume", "clear"]) assert.deepEqual(runHook({ source }, helper), {});
  const compact = runHook({ source: "compact" }, helper).hookSpecificOutput.additionalContext;
  assertIndexOnly(compact);
  assert.doesNotMatch(compact, /allow_large/);
  assert.match(compact, /Context was compacted/);
  assert.match(compact, /Use this hub for skills only\./);
  assert.doesNotMatch(compact, /skills array/);
  assert.doesNotMatch(compact, /\[agent-hub workspace tools\]/);
  // Shared skills off for this helper without an assigned workspace: nothing, even after compaction.
  assert.deepEqual(runHook({ source: "compact" }, { ...helper, AGENT_HUB_SHARED_SKILLS: "0" }), {});
  // With an assigned workspace root (even in read-only mode), compaction keeps the helper guide without project_index.
  const root = mkdtempSync(join(tmpdir(), "hub-hook-root-"));
  try {
    const withWs = { ...helper, AGENT_HUB_READ_ONLY: "1", AGENT_HUB_WORKSPACE_ROOT: root };
    assert.deepEqual(runHook({ source: "startup" }, withWs), {});
    const withSkillsAndWs = runHook({ source: "compact" }, withWs).hookSpecificOutput.additionalContext;
    assertIndexOnly(withSkillsAndWs);
    assert.match(withSkillsAndWs, /\[agent-hub workspace tools\]/);
    assert.match(withSkillsAndWs, /hybrid_search.*text_search.*find_files.*get_symbol_source.*find_callers/s);
    assert.doesNotMatch(withSkillsAndWs, /lsp_lookup|find_symbol/);
    assert.doesNotMatch(withSkillsAndWs, /project_index/);
    const wsOnly = runHook({ source: "compact" }, { ...withWs, AGENT_HUB_SHARED_SKILLS: "0" }).hookSpecificOutput.additionalContext;
    assert.match(wsOnly, /\[agent-hub workspace tools\] Context was compacted/);
    assert.doesNotMatch(wsOnly, /\[agent-hub workspace tools\] Context was compacted.*\[agent-hub workspace tools\]/s);
    assert.match(wsOnly, /hybrid_search.*text_search.*find_files.*get_symbol_source.*find_callers/s);
    assert.doesNotMatch(wsOnly, /impact_analysis|lsp_lookup|find_symbol/);
    assert.doesNotMatch(wsOnly, /project_index|Skill index|programming-principles/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // Standalone skills-only never gets workspace tools even if AGENT_HUB_WORKSPACE_ROOT is set.
  const standalone = runHook({ source: "startup" }, { AGENT_HUB_MODE: "skills-only", AGENT_HUB_DEPTH: "0", AGENT_HUB_WORKSPACE_ROOT: HUB_ROOT }).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(standalone, /\[agent-hub workspace tools\]/);
  // Antigravity helper startup is quiet too.
  withEnv(helper, () => assert.deepEqual(hookOutput({ hookEventName: "SessionStart" }), {}));
});

test("helper compaction context names only the configured tools", t => {
  const base = mkdtempSync(join(tmpdir(), "hub-hook-config-"));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const configPath = join(base, "agents.config.json");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(configPath, JSON.stringify({
    helperTools: ["text_search", "find_callers"],
  }));
  const env = {
    AGENT_HUB_DEPTH: "1", AGENT_HUB_MODE: "skills-only", AGENT_HUB_SHARED_SKILLS: "1",
    AGENT_HUB_WORKSPACE_ROOT: root, AGENT_HUB_CONFIG: configPath,
  };
  const compact = () => withEnv(env, () =>
    hookOutput({ hook_event_name: "SessionStart", source: "compact" }).hookSpecificOutput.additionalContext);
  const text = compact();
  assert.match(text, /text_search.*find_callers/s);
  assert.doesNotMatch(text, /hybrid_search|find_files|get_symbol_source|lsp_lookup|find_symbol/);
  const wsOnly = withEnv({ ...env, AGENT_HUB_SHARED_SKILLS: "0" }, () =>
    hookOutput({ hook_event_name: "SessionStart", source: "compact" }).hookSpecificOutput.additionalContext);
  assert.match(wsOnly, /\[agent-hub workspace tools\] Context was compacted/);
  assert.match(wsOnly, /text_search.*find_callers/s);
  assert.doesNotMatch(wsOnly, /hybrid_search|find_files|get_symbol_source|lsp_lookup/);
  writeFileSync(configPath, JSON.stringify({ helperTools: ["find_files"] }));
  const changed = compact();
  assert.match(changed, /find_files/);
  assert.doesNotMatch(changed, /text_search|find_callers/);
});

test("a resumed session is told skill text may still be there", () => {
  const text = runHook({ source: "resume" }).hookSpecificOutput.additionalContext;
  assertIndexOnly(text);
  assert.ok(text.includes(largeIndexGuide));
  assert.match(text, /^\[agent-hub skills\] Session resumed\./);
});

test("Codex and Claude get the index on startup and a reload notice after compaction, over stdio", () => {
  const run = event => {
    const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], {
      input: JSON.stringify({ hook_event_name: "SessionStart", ...event }), encoding: "utf8", env: cleanEnv,
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(output.hookEventName, "SessionStart");
    assertIndexOnly(output.additionalContext);
    assert.ok(output.additionalContext.includes(largeIndexGuide));
    assert.match(output.additionalContext, /skills array.*ask_gemini/);
    assert.match(output.additionalContext, /\[agent-hub workspace tools\].*project_index \{/s);
    assert.match(output.additionalContext, /Keep a line naming the agent-hub skills you have loaded/);
    return output.additionalContext;
  };
  for (const source of ["startup", "clear", undefined]) {
    const text = run({ source });
    assert.match(text, /^\[agent-hub skills\] Core rules and skill index\./);
    assert.doesNotMatch(text, /compacted/);
  }
  assert.match(run({ source: "compact" }), /^\[agent-hub skills\] Context was compacted\..*reload the skills your summary lists/);
});

test("a hook that cannot read the catalog fails loudly instead of injecting nothing", () => {
  const result = spawnSync(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], { input: "not json", encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could not load shared skills/);
});

test("Antigravity gets the index at startup and a reload notice once per completed checkpoint", t => {
  const state = mkdtempSync(join(tmpdir(), "hub-checkpoint-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const transcriptPath = join(state, "transcript.jsonl");
  const invoke = (path = transcriptPath) => hookOutput({ hookEventName: "PreInvocation", transcriptPath: path }, state);
  const message = result => result.injectSteps[0].systemMessage.systemMessage;
  const start = message(hookOutput({ hookEventName: "SessionStart" }));
  assertIndexOnly(start);
  assert.ok(start.includes(largeIndexGuide));
  assert.doesNotMatch(start, /compacted/);
  assert.deepEqual(invoke(), {});

  const otherPath = join(state, "other.jsonl");
  writeFileSync(otherPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 1 }) + "\n");
  assert.deepEqual(invoke(otherPath), {});

  // Steps that must not trigger: incomplete/failed checkpoints, non-checkpoint steps
  // (even when their text mentions CHECKPOINT), bad/missing step_index, and malformed JSON.
  const ignored = [
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "RUNNING", step_index: 1 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "ERROR", step_index: 2 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", step_index: 3 }),
    JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", step_index: 4, content: "CHECKPOINT" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 5 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE" }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: "6" }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 6.5 }),
    JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: -1 }),
    '{"type":"CHECKPOINT","status":"DONE","step_index":7',
  ];
  writeFileSync(transcriptPath, ignored.join("\n") + "\n");
  assert.deepEqual(invoke(), {});

  // Any completed CHECKPOINT triggers once regardless of source, without echoing transcript text.
  const completed = [
    { type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 0, content: "PRIVATE_SUMMARY_TEXT" },
    { type: "CHECKPOINT", source: "USER_EXPLICIT", status: "DONE", step_index: 6, content: "PRIVATE_SUMMARY_TEXT" },
    { type: "CHECKPOINT", status: "DONE", step_index: 9, content: "PRIVATE_SUMMARY_TEXT" },
  ];
  for (const step of completed) {
    appendFileSync(transcriptPath, JSON.stringify(step) + "\n");
    const text = message(invoke());
    assertIndexOnly(text);
    assert.ok(text.includes(largeIndexGuide));
    assert.match(text, /Context was compacted/);
    assert.ok(!text.includes("PRIVATE_SUMMARY_TEXT"), "transcript text was echoed");
    assert.deepEqual(invoke(), {});
  }

  // An in-progress checkpoint after a claimed one stays quiet until it completes.
  appendFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "RUNNING", step_index: 15 }) + "\n");
  assert.deepEqual(invoke(), {});
  appendFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 15 }) + "\n");
  assert.match(message(invoke()), /Context was compacted/);
  assert.deepEqual(invoke(), {});
});

test("checkpoint notes are kept in the configured state folder, and old claims are removed", t => {
  const base = mkdtempSync(join(tmpdir(), "hub-checkpoint-"));
  const saved = process.env.AGENT_HUB_STATE_DIR;
  process.env.AGENT_HUB_STATE_DIR = join(base, "state");
  t.after(() => {
    if (saved === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = saved;
    rmSync(base, { recursive: true, force: true });
  });
  const checkpointDir = join(base, "state", "local", "skill-checkpoints");
  mkdirSync(checkpointDir, { recursive: true });
  for (const [letter, days] of [["a", 31], ["b", 29]]) {
    const claim = join(checkpointDir, letter.repeat(64));
    writeFileSync(claim, "");
    const then = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    utimesSync(claim, then, then);
  }
  const transcriptPath = join(base, "transcript.jsonl");
  writeFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", source: "SYSTEM", status: "DONE", step_index: 1 }) + "\n");
  assert.ok(hookOutput({ hookEventName: "PreInvocation", transcriptPath }).injectSteps);
  const names = readdirSync(checkpointDir);
  assert.equal(names.length, 2, "the new claim and the one of 29 days ago");
  assert.ok(!names.includes("a".repeat(64)));
});

test("every harness asks about indexing at the start of a person's session, only while the project has no index", t => {
  const base = mkdtempSync(join(tmpdir(), "hub-index-question-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = join(base, "project");
  mkdirSync(project);
  const env = { AGENT_HUB_STATE_DIR: base };
  const asks = (event, extra = {}) => JSON.stringify(runHook(event, { ...env, ...extra }, project))
    .includes(JSON.stringify(indexQuestionGuide).slice(1, -1));
  const antigravity = { hook_event_name: undefined, hookEventName: "SessionStart" };
  let deepSeek;
  apply({ systemPrompt: { context(entry) { deepSeek = entry; } } });
  const deepSeekAsks = () => {
    const cwd = process.cwd();
    process.chdir(project);
    try { return withEnv(env, () => deepSeek.text()).includes(indexQuestionGuide); } finally { process.chdir(cwd); }
  };

  assert.equal(asks({ source: "startup" }), true, "Claude Code and Codex");
  assert.equal(asks(antigravity), true, "Antigravity");
  assert.equal(deepSeekAsks(), true, "DeepSeek");
  // The question was already answered, or nobody is there to answer it.
  for (const source of ["resume", "compact"]) assert.equal(asks({ source }), false, source);
  const helper = { AGENT_HUB_DEPTH: "1", AGENT_HUB_WORKSPACE_ROOT: project };
  for (const event of [{ source: "startup" }, { source: "compact" }, antigravity]) assert.equal(asks(event, helper), false);
  assert.equal(asks({ source: "startup" }, { AGENT_HUB_MODE: "skills-only" }), false);

  const db = indexDatabasePath(project, { stateBase: base });
  mkdirSync(dirname(db), { recursive: true });
  writeFileSync(db, "");
  assert.equal(asks({ source: "startup" }), false, "already indexed");
  assert.equal(asks(antigravity), false, "already indexed");
  assert.equal(deepSeekAsks(), false, "already indexed");
});

test("DeepSeek headless and ACP only register reminders inside hub calls", () => {
  const providers = [];
  const ctx = { systemPrompt: { context(entry) { providers.push(entry); } } };
  withEnv({ AGENT_HUB_DEPTH: "0" }, () => applyHelper(ctx));
  assert.equal(providers.length, 0);
  withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_WORKSPACE_ROOT: HUB_ROOT, AGENT_HUB_SHARED_SKILLS: "1" }, () => {
    applyHelper(ctx);
    assert.equal(providers.length, 1);
    assert.equal(providers[0].required, true);
    const text = providers[0].text();
    assert.match(text, /reload them by name.*Prefer the read-only workspace tools in your prompt over broad greps and full-file reads/s);
    assert.doesNotMatch(text, /find_files|hybrid_search|lsp_lookup/);
    assert.doesNotMatch(text, /allow_large|project_index/);
  });
});

test("DeepSeek registers a required runtime provider with the literal index", () => {
  let provider;
  apply({ systemPrompt: { context(entry) { provider = entry; } } });
  assert.equal(provider.required, true);
  assert.equal(provider.interpolate, false);
  const text = provider.text();
  assertIndexOnly(text);
  assert.ok(text.includes(largeIndexGuide));
  assert.ok(provider.text().includes(largeIndexGuide));
  assert.match(text, /refreshed on every request/);
  // Inside a hub helper the prompt already has the index: repeat only the reload rule, or nothing when skills are off.
  const helper = withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_SHARED_SKILLS: "1" }, () => provider.text());
  assert.match(helper, /in the prompt.*reload them by name/s);
  assert.ok(!helper.includes(index));
  const root = mkdtempSync(join(tmpdir(), "hub-dsh-root-"));
  try {
    const withRoot = withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_SHARED_SKILLS: "1", AGENT_HUB_WORKSPACE_ROOT: root }, () => provider.text());
    assert.match(withRoot, /\[agent-hub workspace tools\] Prefer the read-only workspace tools in your prompt over broad greps and full-file reads\./);
    assert.doesNotMatch(withRoot, /find_files|hybrid_search|lsp_lookup/);
    assert.doesNotMatch(withRoot, /project_index/);
    const withRootNoSkills = withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_SHARED_SKILLS: "0", AGENT_HUB_WORKSPACE_ROOT: root }, () => provider.text());
    assert.match(withRootNoSkills, /\[agent-hub workspace tools\] Prefer the read-only workspace tools in your prompt over broad greps and full-file reads\./);
    assert.doesNotMatch(withRootNoSkills, /find_files|hybrid_search|lsp_lookup/);
    assert.doesNotMatch(withRootNoSkills, /agent-hub skills|project_index/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(withEnv({ AGENT_HUB_DEPTH: "1", AGENT_HUB_SHARED_SKILLS: "0" }, () => provider.text()), "");
});

async function reportFixture(t, { handler } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const entry = { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      requests.push(entry);
      if (handler && handler({ req, res, entry, requests }) === true) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const dir = mkdtempSync(join(tmpdir(), "hub-hook-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({ harnessHub: { enabled: true } }));
  const token = "hook-window-token";
  writeWindowRecord(dir, {
    v: 2, id: randomUUID(), state: "ready", pid: process.pid,
    port: server.address().port, token, at: Date.now(),
  });
  const env = {
    AGENT_HUB_STATE_DIR: dir,
    AGENT_HUB_CONFIG: configPath,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT || "child-v8",
  };
  return { requests, env, dir };
}

async function waitUntil(predicate, timeout = 5000, label = "condition") {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// The hook gives up after 800 ms. For tests of what it reports, its timers run 20 times slower: a busy machine must not decide.
const PATIENT = { NODE_OPTIONS: "--import=data:text/javascript,const/**/t=globalThis.setTimeout;globalThis.setTimeout=(f,ms,...a)=>t(f,ms*20,...a);" };

function runHookEvent(event, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HUB_ROOT, "bin/skill-hook.js")], {
      env: { ...cleanEnv, ...env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => resolve({ status: null, stdout, stderr: String(error) }));
    child.on("close", status => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(event));
  });
}

test("new report events print {} and exit 0 while sending the report", async (t) => {
  const fixture = await reportFixture(t);
  const prompt = await runHookEvent({
    hook_event_name: "UserPromptSubmit",
    session_id: "claude-chat",
    transcript_path: "/home/me/.claude/projects/p/chat.jsonl",
    cwd: "C:\\work\\repo",
    prompt: "secret sk-abcdefghijklmnop",
  }, { ...fixture.env, ...PATIENT, CLAUDE_PID: String(process.pid) });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.deepEqual(JSON.parse(prompt.stdout), {});
  await waitUntil(() => fixture.requests.length >= 1, 5000, "the prompt report");
  const sent = fixture.requests[0];
  assert.equal(sent.url, "/session");
  assert.equal(sent.headers.authorization, "Bearer hook-window-token");
  assert.equal(sent.body.v, 2);
  assert.deepEqual(sent.body.session, {
    harness: "claude", id: "claude-chat", pid: process.pid, event: "prompt",
    folder: "work/repo", prompt: "secret ***", transcript: "/home/me/.claude/projects/p/chat.jsonl",
    at: sent.body.session.at,
  });
  assert.equal(typeof sent.body.session.at, "number");

  const stop = await runHookEvent({
    hookEventName: "Stop", conversationId: "agy-chat", fullyIdle: true,
  }, { ...fixture.env, ...PATIENT });
  assert.equal(stop.status, 0, stop.stderr);
  assert.deepEqual(JSON.parse(stop.stdout), {});
  await waitUntil(() => fixture.requests.length >= 2, 5000, "the Antigravity stop report");
  assert.equal(fixture.requests[1].body.session.harness, "antigravity");
  assert.equal(fixture.requests[1].body.session.id, "agy-chat");
  assert.equal(fixture.requests[1].body.session.event, "stop");

  const notIdle = await runHookEvent({
    hookEventName: "Stop", conversationId: "agy-chat", fullyIdle: false,
  }, fixture.env);
  assert.equal(notIdle.status, 0, notIdle.stderr);
  assert.deepEqual(JSON.parse(notIdle.stdout), {});
  await delay(120);
  assert.equal(fixture.requests.length, 2);
});

test("Antigravity PreInvocation keeps its output and sends one prompt report", async (t) => {
  const fixture = await reportFixture(t);
  const event = {
    hookEventName: "PreInvocation",
    conversationId: "agy-chat",
    transcriptPath: join(fixture.dir, "missing-transcript.jsonl"),
    cwd: "/work/repo",
    modelName: "gemini-4-neon-high",
    lastUserInput: "please build it",
    invocationNum: 0,
  };
  const result = await runHookEvent(event, { ...fixture.env, ...PATIENT });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  await waitUntil(() => fixture.requests.length >= 1, 5000, "the PreInvocation report");
  const report = fixture.requests[0].body.session;
  assert.equal(report.harness, "antigravity");
  assert.equal(report.event, "prompt");
  assert.equal(report.model, "gemini-4-neon-high");
  assert.equal(report.effort, "high");
  assert.equal(report.prompt, "please build it");

  const later = await runHookEvent({ ...event, invocationNum: 1 }, fixture.env);
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(JSON.parse(later.stdout), {});
  await delay(120);
  assert.equal(fixture.requests.length, 1, "later invocations send no report");
});

test("slow skill text is still delivered: only the report has a time limit", async (t) => {
  const fixture = await reportFixture(t, { handler: () => true });
  const slow = join(fixture.dir, "slow-skills.mjs");
  const loader = `export async function load(url, context, next) {
    if (url.endsWith("/src/skill-hooks.js")) await new Promise((done) => setTimeout(done, 1100));
    return next(url, context);
  }`;
  writeFileSync(slow, `import { register } from "node:module"; register("data:text/javascript," + ${JSON.stringify(encodeURIComponent(loader))});`);
  const result = await runHookEvent({
    hookEventName: "PreInvocation", conversationId: "agy-slow", invocationNum: 0,
    transcriptPath: join(fixture.dir, "missing-transcript.jsonl"), cwd: "/work/repo", lastUserInput: "hi",
  }, { ...fixture.env, NODE_OPTIONS: `--import=${pathToFileURL(slow).href}` });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {}, "the agent gets its answer");
});

test("a hook never waits more than its limit for a hanging window", async (t) => {
  const fixture = await reportFixture(t, { handler: () => true });
  const started = Date.now();
  const result = await runHookEvent({
    hook_event_name: "Stop",
    session_id: "claude-chat",
    transcript_path: "/p/projects/t.jsonl",
    cwd: "/work/repo",
  }, fixture.env);
  const elapsed = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
  assert.ok(elapsed < 1500, `hook took ${elapsed}ms`);
});

test("mid-chat UserPromptSubmit and Antigravity PreInvocation inject the active operation preset on the next prompt", async (t) => {
  const fixture = await reportFixture(t);
  const { saveSettings } = await import("./harness-hub/settings.js");
  saveSettings(fixture.dir, {
    preset: "medium",
    presetWorker: { agent: "deepseek", alibaba: true, effort: "max" },
    presetAuditor: { agent: "qwen", effort: "high" },
  });

  // Claude Code / Codex UserPromptSubmit gets the active preset guide + overrides on the next prompt
  const prompt = await runHookEvent({
    hook_event_name: "UserPromptSubmit",
    session_id: "claude-chat",
    cwd: "C:\\work\\repo",
    prompt: "next task",
  }, fixture.env);
  assert.equal(prompt.status, 0, prompt.stderr);
  const promptOut = JSON.parse(prompt.stdout);
  assert.equal(promptOut.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  assert.match(promptOut.hookSpecificOutput?.additionalContext || "", /\[agent-hub operation preset\] Medium preset.*qwen/i);

  // Antigravity PreInvocation invocationNum 0 gets the active preset guide, invocationNum 1 stays quiet
  const agy0 = await runHookEvent({
    hookEventName: "PreInvocation",
    conversationId: "agy-chat",
    transcriptPath: join(fixture.dir, "missing-transcript.jsonl"),
    cwd: "/work/repo",
    lastUserInput: "next task",
    invocationNum: 0,
  }, fixture.env);
  assert.equal(agy0.status, 0, agy0.stderr);
  const agyOut0 = JSON.parse(agy0.stdout);
  assert.match(agyOut0.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[agent-hub operation preset\] Medium preset/i);

  const agy1 = await runHookEvent({
    hookEventName: "PreInvocation",
    conversationId: "agy-chat",
    transcriptPath: join(fixture.dir, "missing-transcript.jsonl"),
    cwd: "/work/repo",
    lastUserInput: "next task",
    invocationNum: 1,
  }, fixture.env);
  assert.equal(agy1.status, 0, agy1.stderr);
  assert.deepEqual(JSON.parse(agy1.stdout), {});

  // Both name the runs of parts once the user switched them on
  assert.doesNotMatch(prompt.stdout + agy0.stdout, /parts_start/);
  writeFileSync(fixture.env.AGENT_HUB_CONFIG, JSON.stringify({ workerChain: { enabled: true } }));
  for (const event of [
    { hook_event_name: "UserPromptSubmit", session_id: "claude-chat", cwd: "C:\\work\\repo", prompt: "next task" },
    { hookEventName: "PreInvocation", conversationId: "agy-chat", cwd: "/work/repo", lastUserInput: "next task", invocationNum: 0 },
  ]) assert.match((await runHookEvent(event, fixture.env)).stdout, /parts_start/, event.hook_event_name ?? event.hookEventName);

  // Helpers (depth 1) never receive the main-agent preset guide
  const helperPrompt = await runHookEvent({
    hook_event_name: "UserPromptSubmit",
    session_id: "helper-chat",
    cwd: "C:\\work\\repo",
    prompt: "subtask",
  }, { ...fixture.env, AGENT_HUB_DEPTH: "1" });
  assert.equal(helperPrompt.status, 0, helperPrompt.stderr);
  assert.deepEqual(JSON.parse(helperPrompt.stdout), {});
});

test("the injected operation preset guide reflects saved reader and other role overrides", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-preset-overrides-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  saveSettings(stateDir, {
    preset: "medium",
    presetReader: { agent: "claude", model: "opus", effort: "xhigh" },
    presetWorker: { agent: "deepseek", alibaba: true, effort: "max" },
    presetAuditor: { agent: "qwen", model: "qwen4-max", effort: "high" },
    presetArchitect: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  });

  const prompt = runHook({
    hook_event_name: "UserPromptSubmit",
    session_id: "claude-chat",
    cwd: "C:\\work\\repo",
    prompt: "next task",
  }, { AGENT_HUB_STATE_DIR: stateDir });
  const promptContext = prompt.hookSpecificOutput?.additionalContext || "";
  const antigravity = withEnv({ AGENT_HUB_STATE_DIR: stateDir }, () =>
    hookOutput({ hookEventName: "PreInvocation", conversationId: "agy-chat", invocationNum: 0 }));
  const antigravityContext = antigravity.injectSteps?.[0]?.systemMessage?.systemMessage || "";

  assert.match(antigravityContext, /to understand code, call ask_claude \{"model":"opus","effort":"xhigh","read_only":true\}/);
  for (const text of [promptContext, antigravityContext]) {
    assert.match(text, /\[agent-hub operation preset\] Medium preset/);
    assert.match(text, /workers as needed, each ask_deepseek \{"alibaba":true,"effort":"max"\}/);
    assert.match(text, /\(1\) ask_qwen \{"effort":"high","role":"auditor"/);
    assert.match(text, /Let ask_codex \{"model":"gpt-6\.3-astra","effort":"high","role":"planner","read_only":true\} plan it/);
  }
});
