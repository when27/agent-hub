import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeWindowRecord } from "./harness-hub/protocol.js";
import { buildReport, reportHook } from "./harness-report.js";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "harness-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENT_HUB_")) delete env[key];
  return { ...env, ...extra };
}

test("Claude prompt and stop reports use the hook fields and mask secrets", () => {
  const before = Date.now();
  const prompt = buildReport({
    hook_event_name: "UserPromptSubmit",
    session_id: "claude-session",
    transcript_path: "/home/me/.claude/projects/project/chat.jsonl",
    cwd: "C:\\work\\repo\\app",
    prompt: "fix token sk-abcdefghijklmnop please",
    effort: { level: "high" },
  }, { CLAUDE_PID: "456", CLAUDE_EFFORT: "low" });
  assert.equal(prompt.harness, "claude");
  assert.equal(prompt.id, "claude-session");
  assert.equal(prompt.pid, 456);
  assert.equal(prompt.event, "prompt");
  assert.equal(prompt.folder, "repo/app");
  assert.equal(prompt.prompt, "fix token *** please");
  assert.equal(prompt.effort, "high");
  assert.equal(prompt.transcript, "/home/me/.claude/projects/project/chat.jsonl");
  assert.ok(prompt.at >= before && prompt.at <= Date.now());
  assert.equal(Object.hasOwn(prompt, "model"), false);

  const stop = buildReport({
    hook_event_name: "Stop",
    session_id: "claude-session",
    transcript_path: "/home/me/.claude/projects/project/chat.jsonl",
    cwd: "/work/repo",
  }, { CLAUDE_EFFORT: "medium" });
  assert.equal(stop.event, "stop");
  assert.equal(stop.pid, undefined, "the hook's own parent is a shell that ends at once");
  assert.equal(stop.effort, "medium");
  assert.equal(Object.hasOwn(stop, "prompt"), false);

  const projects = buildReport({
    hook_event_name: "UserPromptSubmit",
    session_id: "s",
    transcript_path: "C:\\Users\\me\\.claude\\projects\\p\\t.jsonl",
    cwd: "/a/b",
    prompt: "hi",
  }, {});
  assert.equal(projects.harness, "claude");
  assert.equal(projects.effort, undefined);
  assert.equal(buildReport({
    hook_event_name: "UserPromptSubmit", session_id: "helper", transcript_path: "/p/projects/t.jsonl", cwd: "/a/b", prompt: "x",
  }, { CLAUDE_PID: "1", AGENT_HUB_DEPTH: "1" }), undefined, "helpers never report a chat");
});

test("Codex reports are told apart by turn_id and model and carry no effort", () => {
  const report = buildReport({
    hook_event_name: "UserPromptSubmit",
    session_id: "codex-session",
    transcript_path: "/home/me/.codex/sessions/2026/t.jsonl",
    cwd: "/work/repo",
    model: "gpt-test",
    turn_id: "turn-1",
    prompt: "review sk-abcdefghijklmnop",
  }, {});
  assert.equal(report.harness, "codex");
  assert.equal(report.id, "codex-session");
  assert.equal(report.pid, undefined);
  assert.equal(report.event, "prompt");
  assert.equal(report.model, "gpt-test");
  assert.equal(report.effort, undefined);
  assert.equal(report.prompt, "review ***");

  const stop = buildReport({
    hook_event_name: "Stop",
    session_id: "codex-session",
    transcript_path: "/home/me/.codex/sessions/2026/t.jsonl",
    cwd: "/work/repo",
    model: "gpt-test",
    turn_id: "turn-1",
  }, { CLAUDE_EFFORT: "high", CLAUDE_PID: "12", CLAUDECODE: "1" });
  assert.equal(stop.harness, "codex", "Codex started from a Claude Code terminal is still Codex");
  assert.equal(stop.pid, undefined);
  assert.equal(stop.event, "stop");
  assert.equal(stop.effort, undefined);

  const turnOnly = buildReport({
    hook_event_name: "Stop", session_id: "c", cwd: "/x", turn_id: "t",
  }, {});
  assert.equal(turnOnly.harness, "codex");
  assert.equal(buildReport({ hook_event_name: "Stop", session_id: "c", cwd: "/x" }, {}), undefined);
});

test("Antigravity reports prompts once per prompt and stops unless not fully idle", () => {
  const prompt = buildReport({
    hookEventName: "PreInvocation",
    conversationId: "agy-chat",
    transcriptPath: "/tmp/transcript.jsonl",
    cwd: "/work/repo",
    modelName: "gemini-4-neon-high",
    lastUserInput: "do it sk-abcdefghijklmnop",
    invocationNum: 0,
  }, {});
  assert.equal(prompt.harness, "antigravity");
  assert.equal(prompt.id, "agy-chat");
  assert.equal(prompt.pid, undefined);
  assert.equal(prompt.event, "prompt");
  assert.equal(prompt.model, "gemini-4-neon-high");
  assert.equal(prompt.effort, "high");
  assert.equal(prompt.folder, "work/repo");
  assert.equal(prompt.prompt, "do it ***");
  assert.equal(prompt.transcript, "/tmp/transcript.jsonl");

  assert.equal(buildReport({
    hookEventName: "PreInvocation", conversationId: "agy-chat", invocationNum: 1, lastUserInput: "x",
  }, {}), undefined);
  assert.equal(buildReport({ hookEventName: "Stop", conversationId: "agy-chat" }, {}).event, "stop");
  assert.equal(buildReport({ hookEventName: "Stop", conversationId: "agy-chat", fullyIdle: true }, {}).event, "stop");
  assert.equal(buildReport({ hookEventName: "Stop", conversationId: "agy-chat", fullyIdle: false }, {}), undefined);
  const noSuffix = buildReport({
    hookEventName: "PreInvocation", conversationId: "a", invocationNum: 0, modelName: "gemini-4", lastUserInput: "x",
  }, {});
  assert.equal(Object.hasOwn(noSuffix, "effort"), false);
});

test("reportHook sends the built report once and ignores unusable events", async (t) => {
  const dir = tempDir(t);
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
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
  const record = { v: 2, id: randomUUID(), state: "ready", pid: process.pid, port: server.address().port, token: "report-token", at: Date.now() };
  writeWindowRecord(dir, record);

  const saved = { depth: process.env.AGENT_HUB_DEPTH, window: process.env.AGENT_HUB_WINDOW };
  delete process.env.AGENT_HUB_DEPTH;
  delete process.env.AGENT_HUB_WINDOW;
  t.after(() => {
    if (saved.depth === undefined) delete process.env.AGENT_HUB_DEPTH;
    else process.env.AGENT_HUB_DEPTH = saved.depth;
    if (saved.window === undefined) delete process.env.AGENT_HUB_WINDOW;
    else process.env.AGENT_HUB_WINDOW = saved.window;
  });

  const event = {
    hook_event_name: "UserPromptSubmit", session_id: "s1", transcript_path: "/p/projects/t.jsonl",
    cwd: "/a/b", prompt: "hello sk-abcdefghijklmnop", effort: { level: "low" },
  };
  const sent = await reportHook(event, {
    env: cleanEnv({ CLAUDE_PID: "55" }), stateDir: dir, config: { harnessHub: { enabled: true } },
  });
  assert.equal(sent.prompt, "hello ***");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/session");
  assert.equal(requests[0].headers.authorization, "Bearer report-token");
  assert.equal(requests[0].headers.origin, undefined);
  assert.equal(requests[0].body.v, 2);
  assert.equal(requests[0].body.session.harness, "claude");
  assert.equal(requests[0].body.session.pid, 55);

  const ignored = await reportHook({ hookEventName: "Stop", conversationId: "a", fullyIdle: false }, {
    stateDir: dir, config: { harnessHub: { enabled: true } },
  });
  assert.equal(ignored, undefined);
  assert.equal(requests.length, 1);
});