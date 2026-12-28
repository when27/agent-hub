import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { COMPUTER_STATS_VERSION, collectComputerStats, formatComputerStats } from "./computer.js";
import { DEFAULT_COMPUTER_LIMITS, resolveComputerLimits } from "./chat-logs.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (offsetMs) => new Date(NOW - offsetMs).toISOString();
const MARKER = "PRIVACY_MARKER_8f4c";

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "agent-hub-computer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeHome(t) {
  const root = makeRoot(t);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home };
}

function writeLog(filePath, content, mtimeMs = NOW - 60_000) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  const date = new Date(mtimeMs);
  utimesSync(filePath, date, date);
}

function linesText(lines) {
  return lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
}

function zstdFrames(texts) {
  return Buffer.concat(texts.map((text) => zstdCompressSync(Buffer.from(text, "utf8"))));
}

function collect(home, options = {}) {
  return collectComputerStats({ home, env: {}, since: "7d", now: NOW, ...options });
}

function harnessById(report, id) {
  return report.harnesses.find((harness) => harness.id === id);
}

function claudeLog(home, project, name) {
  return join(home, ".claude", "projects", project, name);
}

function codexLog(home, name) {
  return join(home, ".codex", "sessions", "2026", "12", "22", name);
}

function antigravityLog(home, variant, id) {
  return join(home, ".gemini", variant, "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

function deepseekLog(home, folder, session) {
  return join(home, ".dsh", "sessions", folder, session, "session.v4.jsonl.zstd");
}

function linkDirectory(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

test("reads all four log formats, classifies hub/other/unknown, dedupes and keeps the app order", async (t) => {
  const { home } = makeHome(t);

  writeLog(
    claudeLog(home, "proj-1", "chat-a.jsonl"),
    linesText([
      { type: "user", timestamp: iso(2 * HOUR), message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] } },
      {
        type: "assistant",
        timestamp: iso(2 * HOUR),
        message: {
          content: [
            { type: "text", text: "hello" },
            { type: "thinking", thinking: "secret" },
            { type: "tool_use", id: "c1", name: "mcp__agent-hub__find_files", input: { query: "secret" } },
            { type: "tool_use", id: "c2", name: "Bash", input: { command: "ls" } },
            { type: "tool_use", id: "c3", name: "find_files", input: {} },
          ],
        },
      },
      { type: "assistant", timestamp: iso(90 * 60 * 1000), message: { content: [{ type: "tool_use", id: "c1", name: "mcp__agent-hub__find_files" }] } },
      {
        type: "assistant",
        timestamp: iso(80 * 60 * 1000),
        message: { content: [{ type: "tool_use", id: "c2", name: "Bash" }, { type: "tool_use", id: "c4", name: "Read" }] },
      },
    ]),
    NOW - 10 * 60 * 1000,
  );
  writeLog(
    claudeLog(home, "proj-2", "chat-b.jsonl"),
    linesText([
      {
        type: "assistant",
        timestamp: iso(2 * HOUR),
        message: {
          content: [
            { type: "tool_use", id: "c5", name: "mcp__agent-hub__ask_codex" },
            { type: "tool_use", id: "c1", name: "mcp__agent-hub__find_files" },
          ],
        },
      },
    ]),
    NOW - 10 * 60 * 1000,
  );

  writeLog(
    codexLog(home, "rollout-2026-12-22T10-00-00-abc.jsonl"),
    linesText([
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "mcp__agent-hub__find_files", call_id: "k1", arguments: "{}" } },
      { timestamp: iso(4 * HOUR), type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "k1", invocation: { server: "agent-hub", tool: "find_files" } } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "some_ambiguous_tool", call_id: "k2" } },
      { timestamp: iso(4 * HOUR), type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "k2", invocation: { server: "agent-hub", tool: "wait_jobs" } } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "find_files", namespace: "agent-hub", call_id: "k3" } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "find_files", namespace: "mcp__agent-hub", call_id: "k4" } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "create_issue", namespace: "github", call_id: "k5" } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "k6" } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "local_shell_call", call_id: "k7" } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "web_search_call", call_id: "k8" } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "mcp__agent-hub__find_files", call_id: "k1" } },
      { timestamp: iso(4 * HOUR), type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "k9", invocation: { server: "agent-hub", tool: "never_started" } } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "reasoning", summary: "secret" } },
      { timestamp: iso(4 * HOUR), type: "event_msg", payload: { type: "mcp_tool_call_end", call_id: "k10", invocation: { server: "agent-hub", tool: "get_skills" } } },
      { timestamp: iso(4 * HOUR), type: "response_item", payload: { type: "function_call", name: "mystery_name", call_id: "k10" } },
    ]),
    NOW - 10 * 60 * 1000,
  );

  const antigravityTranscript = antigravityLog(home, "antigravity-cli", "conv-1");
  writeLog(
    antigravityTranscript,
    linesText([
      { step_index: 0, type: "agent_response", created_at: iso(2 * HOUR), text: "hi" },
      {
        step_index: 1,
        type: "tool_call",
        created_at: iso(2 * HOUR),
        tool_calls: [
          { name: "read_file", args: { path: "a" } },
          { name: "mcp__agent-hub__find_files", args: { query: "q" } },
          { name: "mystery_tool", args: {} },
        ],
      },
      {
        step_index: 1,
        type: "tool_call",
        created_at: iso(2 * HOUR),
        tool_calls: [
          { name: "read_file", args: {} },
          { name: "mcp__agent-hub__find_files", args: {} },
          { name: "mystery_tool", args: {} },
        ],
      },
      { step_index: 2, type: "tool_call", created_at: iso(2 * HOUR), tool_calls: [{ name: "call_mcp_tool", args: { ServerName: '"agent-hub"', ToolName: '"pipeline"' } }] },
    ]),
    NOW - 10 * 60 * 1000,
  );
  writeLog(
    join(dirname(antigravityTranscript), "transcript_full.jsonl"),
    linesText([
      { step_index: 99, type: "tool_call", created_at: iso(2 * HOUR), tool_calls: [{ name: "Bash", args: {} }] },
    ]),
    NOW - 10 * 60 * 1000,
  );
  writeLog(
    antigravityLog(home, "antigravity", "conv-2"),
    linesText([
      { step_index: 1, type: "tool_call", created_at: iso(2 * HOUR), tool_calls: [{ name: "mcp__agent-hub__get_skills", args: {} }] },
    ]),
    NOW - 10 * 60 * 1000,
  );

  writeLog(
    deepseekLog(home, "folder-1", "session-1"),
    zstdFrames([
      linesText([
        { type: "thinking", seq: 0, time: NOW - 2 * HOUR, data: { text: "secret" } },
        { type: "tool/call", seq: 1, time: NOW - 2 * HOUR, data: { callId: "d1", name: "mcp__agent-hub__hybrid_search" } },
        { type: "tool/call", seq: 2, time: NOW - 2 * HOUR, data: { callId: "d2", name: "read_file" } },
      ]),
      linesText([
        { type: "tool/call", seq: 1, time: NOW - 2 * HOUR, data: { callId: "d1", name: "mcp__agent-hub__hybrid_search" } },
        { type: "tool/call", seq: 3, time: NOW - 2 * HOUR, data: { callId: "d3", name: "find_files" } },
      ]),
    ]),
    NOW - 10 * 60 * 1000,
  );

  const report = await collect(home);
  assert.equal(report.version, COMPUTER_STATS_VERSION);
  assert.equal(report.since, "7d");
  assert.equal(report.sinceMs, NOW - 7 * DAY);
  assert.equal(report.generatedAt, new Date(NOW).toISOString());
  assert.deepEqual(
    report.harnesses.map((harness) => [harness.id, harness.title]),
    [
      ["claude", "Claude Code"],
      ["codex", "Codex"],
      ["antigravity", "Antigravity"],
      ["deepseek", "DeepSeek Harness"],
    ],
  );
  assert.deepEqual(harnessById(report, "claude"), {
    id: "claude",
    title: "Claude Code",
    status: "ok",
    chats: 2,
    files: 2,
    toolCalls: { hub: 2, other: 2, unknown: 1 },
    skipped: { tooLarge: 0, unreadable: 0, notReached: 0 },
  });
  assert.deepEqual(harnessById(report, "codex").toolCalls, { hub: 5, other: 4, unknown: 0 });
  assert.equal(harnessById(report, "codex").chats, 1);
  assert.equal(harnessById(report, "codex").files, 1);
  assert.deepEqual(harnessById(report, "antigravity").toolCalls, { hub: 3, other: 1, unknown: 1 });
  assert.equal(harnessById(report, "antigravity").chats, 2);
  assert.equal(harnessById(report, "antigravity").files, 2);
  assert.deepEqual(harnessById(report, "deepseek").toolCalls, { hub: 1, other: 1, unknown: 1 });
  assert.deepEqual(report.totals, { hub: 11, other: 8, unknown: 3 });
  assert.equal(report.limited, false);
  for (const harness of report.harnesses) {
    assert.equal(harness.status, "ok");
    assert.deepEqual(harness.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  }

  const text = formatComputerStats(report);
  assert.match(text, /^Computer-wide tool statistics from chat logs \(range: 7d\)$/m);
  assert.match(text, /^Claude Code: 2 chats in 2 files \| hub 2, other 2, unknown 1 \| ok$/m);
  assert.match(text, /^Codex: 1 chat in 1 file \| hub 5, other 4, unknown 0 \| ok$/m);
  assert.match(text, /^Antigravity: 2 chats in 2 files \| hub 3, other 1, unknown 1 \| ok$/m);
  assert.match(text, /^DeepSeek Harness: 1 chat in 1 file \| hub 1, other 1, unknown 1 \| ok$/m);
  assert.match(text, /^Total: hub 11, other 8, unknown 3 \(22 tool calls\)$/m);
  assert.match(text, /^Hub share: 50\.0% of all counted tool calls$/m);
  assert.match(text, /Only tool names were counted\./);
  assert.match(text, /nothing was stored or sent\./);
  assert.match(text, /other AI programs are not included/i);
  assert.match(text, /^Log folders were found for all four apps\.$/m);
});

test("counts only lines and files inside the window and falls back to file modification time", async (t) => {
  const { home } = makeHome(t);
  writeLog(
    claudeLog(home, "p1", "chat1.jsonl"),
    linesText([
      { type: "assistant", timestamp: iso(DAY), message: { content: [{ type: "tool_use", id: "b1", name: "Read" }] } },
      { type: "assistant", timestamp: iso(DAY + 1), message: { content: [{ type: "tool_use", id: "b2", name: "Bash" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "b3", name: "Grep" }] } },
      { type: "assistant", timestamp: "not-a-date", message: { content: [{ type: "tool_use", id: "b4", name: "Glob" }] } },
    ]),
    NOW - 2 * HOUR,
  );
  writeLog(
    claudeLog(home, "p1", "chat2.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(DAY + 1), message: { content: [{ type: "tool_use", id: "b5", name: "Read" }] } }]),
    NOW - 2 * HOUR,
  );
  writeLog(
    claudeLog(home, "p1", "chat3.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "b6", name: "Read" }] } }]),
    NOW - DAY - 1,
  );
  writeLog(
    deepseekLog(home, "f", "s"),
    zstdFrames([
      linesText([
        { type: "tool/call", seq: 1, time: NOW - DAY, data: { callId: "d1", name: "Read" } },
        { type: "tool/call", seq: 2, time: NOW - DAY - 1, data: { callId: "d2", name: "Bash" } },
      ]),
    ]),
    NOW - 2 * HOUR,
  );

  const report = await collect(home, { since: "24h" });
  assert.equal(report.since, "24h");
  assert.equal(report.sinceMs, NOW - DAY);
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 2, "the file modified before the cutoff is not read");
  assert.equal(claude.chats, 2);
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 3, unknown: 0 });
  const deepseek = harnessById(report, "deepseek");
  assert.deepEqual(deepseek.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(report.totals, { hub: 0, other: 4, unknown: 0 });

  const all = await collect(home, { since: "all" });
  assert.equal(all.since, "all");
  assert.equal(all.sinceMs, null);
  assert.equal(harnessById(all, "claude").files, 3);
  assert.equal(harnessById(all, "claude").chats, 3);
  assert.deepEqual(harnessById(all, "claude").toolCalls, { hub: 0, other: 6, unknown: 0 });
  assert.deepEqual(harnessById(all, "deepseek").toolCalls, { hub: 0, other: 2, unknown: 0 });
  assert.deepEqual(all.totals, { hub: 0, other: 8, unknown: 0 });
});

test("skips an oversized line and keeps reading the rest of the file", async (t) => {
  const { home } = makeHome(t);
  const line = (id, name, extra = {}) =>
    JSON.stringify({
      type: "assistant",
      timestamp: iso(HOUR),
      message: { content: [{ type: "tool_use", id, name, input: extra }] },
    });
  const oversized = line("big", "Read", { query: "x".repeat(2000) });
  writeLog(claudeLog(home, "p", "chat.jsonl"), `${line("o1", "Bash")}\n${oversized}\n${line("o2", "Grep")}\n`, NOW - HOUR);

  const report = await collect(home, { limits: { maxLineBytes: 500 } });
  const claude = harnessById(report, "claude");
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 2, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 1, unreadable: 0, notReached: 0 });
  assert.equal(claude.status, "partial");
  assert.equal(report.limited, true);
  const text = formatComputerStats(report);
  assert.match(text, /not fully read: 1 too large/);
  assert.match(text, /Skipped or not checked: 1 too large\./);
  assert.match(text, /Limits were hit/);
});

test("ignores a truncated last line and counts a complete last line without a newline", async (t) => {
  const { home } = makeHome(t);
  const line = (id, name) =>
    JSON.stringify({ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id, name }] } });
  writeLog(claudeLog(home, "p", "a.jsonl"), `${line("t1", "Bash")}\n${line("t2", "Read")}`, NOW - HOUR);
  const partial = `{"type":"assistant","timestamp":"${iso(HOUR)}","message":{"content":[{"type":"tool_use","id":"t4","name":"Bash"`;
  writeLog(claudeLog(home, "p", "b.jsonl"), `${line("t3", "Grep")}\n${partial}`, NOW - 2 * HOUR);

  const report = await collect(home);
  const claude = harnessById(report, "claude");
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 3, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(claude.status, "ok");
});

test("decodes earlier zstd frames when the last frame is unfinished or broken", async (t) => {
  const frame = (callId, name) =>
    zstdCompressSync(
      Buffer.from(
        linesText([{ type: "tool/call", seq: 1, time: NOW - HOUR, data: { callId, name } }]),
        "utf8",
      ),
    );

  const { home } = makeHome(t);
  const broken = frame("z3", "Bash");
  const tail = broken.subarray(0, Math.max(1, Math.floor(broken.length / 2)));
  writeLog(
    deepseekLog(home, "f", "s"),
    Buffer.concat([frame("z1", "mcp__agent-hub__find_files"), frame("z2", "Read"), tail]),
    NOW - HOUR,
  );
  const report = await collect(home);
  const deepseek = harnessById(report, "deepseek");
  assert.deepEqual(deepseek.toolCalls, { hub: 1, other: 1, unknown: 0 });
  assert.equal(deepseek.files, 1);
  assert.ok(deepseek.status === "ok" || deepseek.status === "partial");

  const { home: corruptedHome } = makeHome(t);
  writeLog(
    deepseekLog(corruptedHome, "f", "s"),
    Buffer.concat([
      frame("y1", "mcp__agent-hub__find_files"),
      frame("y2", "Read"),
      Buffer.from("not zstd at all", "utf8"),
    ]),
    NOW - HOUR,
  );
  const corrupted = await collect(corruptedHome);
  const corruptedDeepseek = harnessById(corrupted, "deepseek");
  assert.deepEqual(corruptedDeepseek.toolCalls, { hub: 1, other: 1, unknown: 0 });
  assert.equal(corruptedDeepseek.skipped.unreadable, 1);
  assert.equal(corruptedDeepseek.status, "partial");
  assert.equal(corrupted.limited, false);
});

test("skips symbolic links and junctions and never follows a linked base folder", async (t) => {
  const { root, home } = makeHome(t);
  const outsideProj = join(root, "outside", "proj");
  writeLog(
    join(outsideProj, "chat-outside.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "l1", name: "Bash" }] } }]),
    NOW - HOUR,
  );
  const projectsDir = join(home, ".claude", "projects");
  mkdirSync(projectsDir, { recursive: true });
  linkDirectory(outsideProj, join(projectsDir, "linked-proj"));
  writeLog(
    claudeLog(home, "real-proj", "chat-real.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "l2", name: "mcp__agent-hub__find_files" }] } }]),
    NOW - HOUR,
  );

  const report = await collect(home);
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 1);
  assert.equal(claude.chats, 1);
  assert.deepEqual(claude.toolCalls, { hub: 1, other: 0, unknown: 0 });
  assert.equal(claude.status, "ok");

  const home2 = join(root, "home2");
  mkdirSync(home2, { recursive: true });
  const outsideCodex = join(root, "outside-codex");
  writeLog(
    join(outsideCodex, "sessions", "2026", "12", "22", "rollout-x.jsonl"),
    linesText([
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", name: "Bash", call_id: "l3" } },
    ]),
    NOW - HOUR,
  );
  linkDirectory(outsideCodex, join(home2, ".codex"));
  const report2 = await collect(home2);
  const codex = harnessById(report2, "codex");
  assert.equal(codex.status, "missing");
  assert.deepEqual(codex.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.equal(codex.files, 0);
});

test("reports missing apps clearly with zero counts and a simple coverage note", async (t) => {
  const { home } = makeHome(t);
  const report = await collect(home);
  assert.equal(report.limited, false);
  assert.deepEqual(report.totals, { hub: 0, other: 0, unknown: 0 });
  for (const harness of report.harnesses) {
    assert.equal(harness.status, "missing");
    assert.equal(harness.chats, 0);
    assert.equal(harness.files, 0);
    assert.deepEqual(harness.toolCalls, { hub: 0, other: 0, unknown: 0 });
    assert.deepEqual(harness.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  }
  const text = formatComputerStats(report);
  assert.equal((text.match(/no logs found on this computer/g) ?? []).length, 4);
  assert.match(text, /No logs found here for: Claude Code, Codex, Antigravity, DeepSeek Harness\./);
  assert.match(text, /^Total: hub 0, other 0, unknown 0 \(0 tool calls\)$/m);
  assert.match(text, /^Hub share: 0% of all counted tool calls$/m);
  assert.match(text, /No files were skipped or left unchecked\./);
  assert.match(text, /Only tool names were counted\./);
  assert.match(text, /nothing was stored or sent\./);
  assert.throws(() => formatComputerStats(null), /expects a report object/);
  assert.throws(() => formatComputerStats([]), /expects a report object/);
});

test("respects CLAUDE_CONFIG_DIR, CODEX_HOME and DSH_HOME replacements", async (t) => {
  const { root, home } = makeHome(t);
  writeLog(
    join(home, ".claude", "projects", "p", "default-chat.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "e0", name: "mcp__agent-hub__find_files" }] } }]),
    NOW - HOUR,
  );
  writeLog(
    antigravityLog(home, "antigravity-cli", "conv"),
    linesText([{ step_index: 1, type: "tool_call", created_at: iso(HOUR), tool_calls: [{ name: "Read", args: {} }] }]),
    NOW - HOUR,
  );
  const claudeDir = join(root, "custom-claude");
  writeLog(
    join(claudeDir, "projects", "p", "chat.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "e1", name: "mcp__agent-hub__find_files" }] } }]),
    NOW - HOUR,
  );
  const codexDir = join(root, "custom-codex");
  writeLog(
    join(codexDir, "sessions", "2026", "12", "22", "rollout-x.jsonl"),
    linesText([{ timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", name: "Bash", call_id: "e2" } }]),
    NOW - HOUR,
  );
  const dshDir = join(root, "custom-dsh");
  writeLog(
    join(dshDir, "sessions", "f", "s", "session.v4.jsonl.zstd"),
    zstdFrames([linesText([{ type: "tool/call", seq: 1, time: NOW - HOUR, data: { callId: "e3", name: "mystery_tool" } }])]),
    NOW - HOUR,
  );

  const report = await collect(home, {
    env: { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, DSH_HOME: dshDir },
  });
  assert.deepEqual(harnessById(report, "claude").toolCalls, { hub: 1, other: 0, unknown: 0 });
  assert.deepEqual(harnessById(report, "codex").toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(harnessById(report, "deepseek").toolCalls, { hub: 0, other: 0, unknown: 1 });
  assert.deepEqual(harnessById(report, "antigravity").toolCalls, { hub: 0, other: 1, unknown: 0 });
});

test("filesPerApp keeps the newest files and counts the rest as not reached", async (t) => {
  const { home } = makeHome(t);
  const write = (name, id, offset) =>
    writeLog(
      claudeLog(home, "p", name),
      linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id, name: "Read" }] } }]),
      NOW - offset,
    );
  write("newest.jsonl", "f1", HOUR);
  write("middle.jsonl", "f2", 2 * HOUR);
  write("oldest.jsonl", "f3", 3 * HOUR);

  const report = await collect(home, { limits: { filesPerApp: 1 } });
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 3);
  assert.equal(claude.chats, 1);
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 0, unreadable: 0, notReached: 2 });
  assert.equal(claude.status, "partial");
  assert.equal(report.limited, true);
  const text = formatComputerStats(report);
  assert.match(text, /Claude Code: 1 chat in 3 files \| hub 0, other 1, unknown 0 \| partial \| not fully read: 2 not checked/);
});

test("bytesPerFile skips too-large files as too large without reading them", async (t) => {
  const { home } = makeHome(t);
  const line = JSON.stringify({
    type: "assistant",
    timestamp: iso(HOUR),
    message: { content: [{ type: "tool_use", id: "big", name: "Read", input: { query: "x".repeat(300) } }] },
  });
  writeLog(claudeLog(home, "p", "big.jsonl"), `${line}\n`, NOW - HOUR);

  const report = await collect(home, { limits: { bytesPerFile: 100 } });
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 1);
  assert.equal(claude.chats, 0);
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 1, unreadable: 0, notReached: 0 });
  assert.equal(claude.status, "partial");
  assert.equal(report.limited, true);
});

test("bytesPerApp stops at the app budget and counts remaining files as not reached", async (t) => {
  const { home } = makeHome(t);
  const content1 = linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "a", name: "Read" }] } }]);
  const content2 = linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "b", name: "Bash" }] } }]);
  writeLog(claudeLog(home, "p", "new.jsonl"), content1, NOW - HOUR);
  writeLog(claudeLog(home, "p", "old.jsonl"), content2, NOW - 2 * HOUR);

  const report = await collect(home, {
    limits: { bytesPerApp: Buffer.byteLength(content1) + 5, bytesPerFile: 10_000, filesPerApp: 10 },
  });
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 2);
  assert.equal(claude.chats, 1);
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 0, unreadable: 0, notReached: 1 });
  assert.equal(claude.status, "partial");
  assert.equal(report.limited, true);
});

test("totalTimeMs zero leaves files not reached and counts nothing", async (t) => {
  const { home } = makeHome(t);
  writeLog(
    claudeLog(home, "p", "chat.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "t", name: "Read" }] } }]),
    NOW - HOUR,
  );
  const report = await collect(home, { limits: { totalTimeMs: 0 } });
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 1);
  assert.equal(claude.chats, 0);
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 0, unreadable: 0, notReached: 1 });
  assert.equal(claude.status, "partial");
  assert.equal(report.limited, true);
});

test("decompressedBytesPerFile caps zstd output and keeps earlier frames", async (t) => {
  const { home } = makeHome(t);
  const frame1Text = linesText([{ type: "tool/call", seq: 1, time: NOW - HOUR, data: { callId: "q1", name: "Read" } }]);
  const frame2Text = linesText([{ type: "tool/call", seq: 2, time: NOW - HOUR, data: { callId: "q2", name: "Bash" } }]);
  writeLog(
    deepseekLog(home, "f", "s"),
    Buffer.concat([
      zstdCompressSync(Buffer.from(frame1Text, "utf8")),
      zstdCompressSync(Buffer.from(frame2Text, "utf8")),
    ]),
    NOW - HOUR,
  );

  const report = await collect(home, {
    limits: { decompressedBytesPerFile: Buffer.byteLength(frame1Text) + 10 },
  });
  const deepseek = harnessById(report, "deepseek");
  assert.equal(deepseek.files, 1);
  assert.equal(deepseek.chats, 1);
  assert.deepEqual(deepseek.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(deepseek.skipped, { tooLarge: 1, unreadable: 0, notReached: 0 });
  assert.equal(deepseek.status, "partial");
  assert.equal(report.limited, true);
});

test("dedupeIds bounds duplicate memory and allows a recount after eviction", async (t) => {
  const { home } = makeHome(t);
  const blocks = [
    { type: "tool_use", id: "a", name: "Read" },
    { type: "tool_use", id: "b", name: "Read" },
    { type: "tool_use", id: "c", name: "Read" },
    { type: "tool_use", id: "a", name: "Read" },
  ];
  writeLog(
    claudeLog(home, "p", "chat.jsonl"),
    linesText([{ type: "assistant", timestamp: iso(HOUR), message: { content: blocks } }]),
    NOW - HOUR,
  );

  const report = await collect(home, { limits: { dedupeIds: 2 } });
  const claude = harnessById(report, "claude");
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 4, unknown: 0 });
  assert.equal(claude.status, "ok");
});

test("report and text contain no paths, prompts, arguments or folder names", async (t) => {
  const { home } = makeHome(t);
  writeLog(
    claudeLog(home, `proj-${MARKER}`, `chat-${MARKER}.jsonl`),
    linesText([
      {
        type: "assistant",
        timestamp: iso(HOUR),
        message: {
          content: [
            { type: "text", text: `prompt ${MARKER}` },
            { type: "tool_use", id: `id-${MARKER}`, name: "mcp__agent-hub__find_files", input: { query: MARKER } },
          ],
        },
      },
    ]),
    NOW - HOUR,
  );
  writeLog(
    codexLog(home, `rollout-${MARKER}.jsonl`),
    linesText([
      {
        timestamp: iso(HOUR),
        type: "response_item",
        payload: { type: "function_call", name: "Bash", call_id: `call-${MARKER}`, arguments: JSON.stringify({ command: MARKER }) },
      },
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "reasoning", summary: MARKER } },
    ]),
    NOW - HOUR,
  );
  writeLog(
    antigravityLog(home, "antigravity-cli", `brain-${MARKER}`),
    linesText([
      { step_index: 1, type: "tool_call", created_at: iso(HOUR), text: `prompt ${MARKER}`, tool_calls: [{ name: "Read", args: { path: MARKER } }] },
    ]),
    NOW - HOUR,
  );
  writeLog(
    deepseekLog(home, `folder-${MARKER}`, `session-${MARKER}`),
    zstdFrames([
      linesText([
        {
          type: "tool/call",
          seq: 1,
          time: NOW - HOUR,
          data: { callId: `d-${MARKER}`, name: "mcp__agent-hub__ask_codex", args: { prompt: MARKER } },
        },
      ]),
    ]),
    NOW - HOUR,
  );

  const report = await collect(home);
  assert.deepEqual(report.totals, { hub: 2, other: 2, unknown: 0 });
  const serialized = JSON.stringify(report);
  const text = formatComputerStats(report);
  for (const forbidden of [MARKER, ".claude", ".codex", ".gemini", ".dsh", "transcript", "rollout", "session.v4"]) {
    assert.equal(serialized.includes(forbidden), false, `report leaked ${forbidden}`);
    assert.equal(text.includes(forbidden), false, `text leaked ${forbidden}`);
  }
});

test("marker shortcut counts the same calls as parsing every line", async (t) => {
  const { home } = makeHome(t);
  const claudeLines = [
    `{ "type": "assistant", "timestamp": "${iso(HOUR)}", "message": { "content": [ { "type": "tool_use", "id": "m1", "name": "Bash", "input": { "command": "x" } } ] } }`,
    `{ "type": "user", "message": { "content": "a normal prompt without tools" } }`,
  ];
  const codexLines = [
    `{ "timestamp": "${iso(HOUR)}", "type": "response_item", "payload": { "type": "function_call", "name": "Read", "call_id": "m2", "arguments": "{}" } }`,
    `{ "timestamp": "${iso(HOUR)}", "type": "response_item", "payload": { "type": "reasoning", "summary": "plain text" } }`,
  ];
  const antigravityLines = [
    `{ "step_index": 5, "type": "tool_call", "created_at": "${iso(HOUR)}", "tool_calls": [ { "name": "Grep", "args": {} } ] }`,
    `{ "step_index": 6, "type": "agent_response", "created_at": "${iso(HOUR)}", "text": "plain text" }`,
  ];
  const deepseekLines = [
    `{ "type": "tool/call", "seq": 9, "time": ${NOW - HOUR}, "data": { "callId": "m4", "name": "Glob" } }`,
    `{ "type": "thinking", "seq": 10, "time": ${NOW - HOUR}, "data": { "text": "plain text" } }`,
  ];
  writeLog(claudeLog(home, "p", "chat.jsonl"), claudeLines.join("\n") + "\n", NOW - HOUR);
  writeLog(codexLog(home, "rollout-x.jsonl"), codexLines.join("\n") + "\n", NOW - HOUR);
  writeLog(antigravityLog(home, "antigravity-cli", "conv"), antigravityLines.join("\n") + "\n", NOW - HOUR);
  writeLog(
    deepseekLog(home, "f", "s"),
    zstdFrames([deepseekLines.join("\n") + "\n"]),
    NOW - HOUR,
  );

  const reference = (lines, format) => {
    let total = 0;
    for (const line of lines) {
      const obj = JSON.parse(line);
      if (format === "claude" && obj.type === "assistant" && Array.isArray(obj.message?.content)) {
        total += obj.message.content.filter((block) => block?.type === "tool_use").length;
      } else if (
        format === "codex" &&
        obj.type === "response_item" &&
        ["function_call", "custom_tool_call", "local_shell_call", "web_search_call"].includes(obj.payload?.type)
      ) {
        total += 1;
      } else if (format === "antigravity" && Array.isArray(obj.tool_calls)) {
        total += obj.tool_calls.length;
      } else if (format === "deepseek" && obj.type === "tool/call") {
        total += 1;
      }
    }
    return total;
  };
  assert.equal(reference(claudeLines, "claude"), 1);
  assert.equal(reference(codexLines, "codex"), 1);
  assert.equal(reference(antigravityLines, "antigravity"), 1);
  assert.equal(reference(deepseekLines, "deepseek"), 1);

  const report = await collect(home);
  assert.deepEqual(report.totals, { hub: 0, other: 4, unknown: 0 });
  for (const harness of report.harnesses) assert.equal(harness.status, "ok");
});

test("validates options and limits without touching the filesystem or leaking paths", async (t) => {
  const { root, home } = makeHome(t);
  await assert.rejects(() => collectComputerStats(null), /expects an options object/);
  await assert.rejects(() => collectComputerStats({ home: "", env: {}, now: NOW }), /home must be/);
  await assert.rejects(() => collectComputerStats({ home, env: null, now: NOW }), /env must be/);
  await assert.rejects(() => collectComputerStats({ home, env: {}, now: NaN }), /now must be a finite/);
  await assert.rejects(
    () => collectComputerStats({ home: root, env: {}, since: "nope", now: NOW }),
    (error) => error instanceof Error && /Invalid since range/.test(error.message) && !error.message.includes(root),
  );
  await assert.rejects(
    () => collectComputerStats({ home, env: {}, limits: { filesPerApp: -1 }, now: NOW }),
    /limits\.filesPerApp must be a non-negative integer/,
  );
  await assert.rejects(
    () => collectComputerStats({ home, env: {}, limits: { unknownLimit: 1 }, now: NOW }),
    /Unknown limits key/,
  );
});

test("default limits are the documented values and resolve to a fresh copy", () => {
  assert.deepEqual(DEFAULT_COMPUTER_LIMITS, {
    filesPerApp: 1000,
    bytesPerApp: 384 * 1024 * 1024,
    bytesPerFile: 128 * 1024 * 1024,
    decompressedBytesPerFile: 128 * 1024 * 1024,
    maxLineBytes: 1024 * 1024,
    totalTimeMs: 30_000,
    dedupeIds: 65_536,
  });
  const resolved = resolveComputerLimits(undefined);
  assert.deepEqual(resolved, DEFAULT_COMPUTER_LIMITS);
  assert.notEqual(resolved, DEFAULT_COMPUTER_LIMITS);
  assert.deepEqual(resolveComputerLimits(null), DEFAULT_COMPUTER_LIMITS);
  for (const bad of [[], "x", 42, true]) {
    assert.throws(() => resolveComputerLimits(bad), /limits must be an object/, JSON.stringify(bad));
  }
});

test("same-time files sort by relative path and deep folders stop at the walk depth limit", async (t) => {
  const { home } = makeHome(t);
  const line = (id, name) =>
    JSON.stringify({ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id, name }] } });
  writeLog(join(home, ".claude", "projects", "z-root.jsonl"), linesText([line("tie-z", "mcp__agent-hub__find_files")]), NOW - HOUR);
  writeLog(
    join(home, ".claude", "projects", "reversed-mtime", "a", "chat.jsonl"),
    linesText([line("tie-a", "Bash")]),
    NOW - HOUR,
  );
  // The root-level file is walked before any nested folder regardless of directory listing order.
  const tieReport = await collect(home, { limits: { filesPerApp: 1 } });
  const tieClaude = harnessById(tieReport, "claude");
  assert.equal(tieClaude.files, 2);
  assert.equal(tieClaude.chats, 1);
  assert.deepEqual(tieClaude.toolCalls, { hub: 0, other: 1, unknown: 0 }, "the lexicographically first relative path is read first");
  assert.equal(tieClaude.skipped.notReached, 1);

  const { home: forwardHome } = makeHome(t);
  writeLog(join(forwardHome, ".claude", "projects", "a-root.jsonl"), linesText([line("tie-fa", "mcp__agent-hub__find_files")]), NOW - HOUR);
  writeLog(
    join(forwardHome, ".claude", "projects", "zproj", "chat.jsonl"),
    linesText([line("tie-fz", "Bash")]),
    NOW - HOUR,
  );
  const forwardReport = await collect(forwardHome, { limits: { filesPerApp: 1 } });
  assert.deepEqual(
    harnessById(forwardReport, "claude").toolCalls,
    { hub: 1, other: 0, unknown: 0 },
    "the ascending walk order is sorted by relative path too",
  );

  const { home: deepHome } = makeHome(t);
  let folder = join(deepHome, ".claude", "projects");
  const chain = Array.from({ length: 13 }, (_, index) => `d${index + 1}`);
  folder = join(folder, ...chain);
  writeLog(join(folder, "chat.jsonl"), linesText([line("deep-1", "Bash")]), NOW - HOUR);
  const deepReport = await collect(deepHome);
  const deepClaude = harnessById(deepReport, "claude");
  assert.equal(deepClaude.files, 0, "folders below the maximum walk depth are not visited");
  assert.equal(deepClaude.chats, 0);
  assert.deepEqual(deepClaude.toolCalls, { hub: 0, other: 0, unknown: 0 });
});

test("a text line and a zstd chat spanning several read chunks are both counted", async (t) => {
  const { home } = makeHome(t);
  const makeLine = (padding) =>
    JSON.stringify({
      type: "assistant",
      timestamp: iso(HOUR),
      message: { content: [{ type: "tool_use", id: "chunk-text", name: "Bash", input: { query: "x".repeat(padding) } }] },
    });
  const baseLine = makeLine(0);
  const targetBytes = 256 * 1024 + 1;
  const padding = targetBytes - Buffer.byteLength(baseLine);
  assert.ok(padding > 0);
  const longLine = makeLine(padding);
  assert.equal(Buffer.byteLength(longLine), targetBytes);
  writeLog(claudeLog(home, "p", "chunk.jsonl"), `${longLine}\n`, NOW - HOUR);
  const textReport = await collect(home);
  const textClaude = harnessById(textReport, "claude");
  assert.deepEqual(textClaude.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(textClaude.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(textClaude.status, "ok");

  const { home: zstdHome } = makeHome(t);
  let state = 0x9e3779b9;
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const chars = [];
  for (let index = 0; index < 500_000; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    chars.push(alphabet[(state >>> 8) % alphabet.length]);
  }
  const blob = chars.join("");
  const deepseekLine = JSON.stringify({
    type: "tool/call",
    seq: 1,
    time: NOW - HOUR,
    data: { callId: "chunk-zstd", name: "Read", args: { blob } },
  });
  const frame = zstdCompressSync(Buffer.from(deepseekLine + "\n", "utf8"));
  assert.ok(frame.length > 256 * 1024, "the compressed frame spans several read chunks");
  writeLog(deepseekLog(zstdHome, "f", "s"), frame, NOW - HOUR);
  const zstdReport = await collect(zstdHome);
  const deepseek = harnessById(zstdReport, "deepseek");
  assert.deepEqual(deepseek.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(deepseek.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(deepseek.status, "ok");
});

test("zstd exact output budgets, empty files and already expired scans keep their limits", async (t) => {
  const frameText = (callId, name) =>
    linesText([{ type: "tool/call", seq: 1, time: NOW - HOUR, data: { callId, name } }]);

  const { home: exactHome } = makeHome(t);
  const firstText = frameText("e1", "Read");
  writeLog(
    deepseekLog(exactHome, "f", "s"),
    zstdFrames([firstText, frameText("e2", "Bash")]),
    NOW - HOUR,
  );
  const exactReport = await collect(exactHome, { limits: { decompressedBytesPerFile: Buffer.byteLength(firstText) } });
  const exactDeepseek = harnessById(exactReport, "deepseek");
  assert.deepEqual(exactDeepseek.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(exactDeepseek.skipped, { tooLarge: 1, unreadable: 0, notReached: 0 });
  assert.equal(exactDeepseek.status, "partial");
  assert.equal(exactReport.limited, true);

  const { home: emptyHome } = makeHome(t);
  writeLog(deepseekLog(emptyHome, "f", "s"), Buffer.alloc(0), NOW - HOUR);
  const emptyReport = await collect(emptyHome);
  const emptyDeepseek = harnessById(emptyReport, "deepseek");
  assert.equal(emptyDeepseek.files, 1);
  assert.equal(emptyDeepseek.chats, 1);
  assert.deepEqual(emptyDeepseek.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(emptyDeepseek.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(emptyDeepseek.status, "ok");
  assert.equal(emptyReport.limited, false);

  const { home: stoppedHome } = makeHome(t);
  writeLog(
    deepseekLog(stoppedHome, "f", "s"),
    zstdFrames([frameText("s1", "Read")]),
    NOW - HOUR,
  );
  const stoppedReport = await collect(stoppedHome, { limits: { totalTimeMs: 0 } });
  const stoppedDeepseek = harnessById(stoppedReport, "deepseek");
  assert.equal(stoppedDeepseek.files, 1);
  assert.equal(stoppedDeepseek.chats, 0);
  assert.deepEqual(stoppedDeepseek.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(stoppedDeepseek.skipped, { tooLarge: 0, unreadable: 0, notReached: 1 });
  assert.equal(stoppedDeepseek.status, "partial");
  assert.equal(stoppedReport.limited, true);
});

test("zstd scan stops cleanly when the deadline expires inside the read loop", async (t) => {
  const { home } = makeHome(t);
  writeLog(
    deepseekLog(home, "f", "s"),
    zstdFrames([linesText([{ type: "tool/call", seq: 1, time: NOW - HOUR, data: { callId: "deadline-1", name: "Read" } }])]),
    NOW - HOUR,
  );
  const originalNow = performance.now;
  let calls = 0;
  performance.now = () => {
    calls += 1;
    return calls <= 2 ? 0 : 20;
  };
  let report;
  try {
    report = await collect(home, { limits: { totalTimeMs: 10 } });
  } finally {
    performance.now = originalNow;
  }
  assert.ok(calls >= 3, "the deadline is checked inside the zstd reader");
  const deepseek = harnessById(report, "deepseek");
  assert.equal(deepseek.files, 1);
  assert.equal(deepseek.chats, 0);
  assert.deepEqual(deepseek.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(deepseek.skipped, { tooLarge: 0, unreadable: 0, notReached: 1 });
  assert.equal(deepseek.status, "partial");
  assert.equal(report.limited, true);
});

test("zstd counts a clean unterminated last line but drops a pending line before a corrupt tail", async (t) => {
  const line = (callId, name) =>
    JSON.stringify({ type: "tool/call", seq: 1, time: NOW - HOUR, data: { callId, name } });

  const { home: cleanHome } = makeHome(t);
  writeLog(
    deepseekLog(cleanHome, "f", "s"),
    zstdCompressSync(Buffer.from(line("clean-1", "Read"), "utf8")),
    NOW - HOUR,
  );
  const cleanReport = await collect(cleanHome);
  const cleanDeepseek = harnessById(cleanReport, "deepseek");
  assert.deepEqual(cleanDeepseek.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(cleanDeepseek.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(cleanDeepseek.status, "ok");

  const { home: corruptHome } = makeHome(t);
  writeLog(
    deepseekLog(corruptHome, "f", "s"),
    Buffer.concat([
      zstdCompressSync(Buffer.from(linesText([JSON.parse(line("complete-1", "Read"))]), "utf8")),
      zstdCompressSync(Buffer.from(line("pending-1", "Bash"), "utf8")),
      Buffer.from("junk after the last frame", "utf8"),
    ]),
    NOW - HOUR,
  );
  const corruptReport = await collect(corruptHome);
  const corruptDeepseek = harnessById(corruptReport, "deepseek");
  assert.deepEqual(corruptDeepseek.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(corruptDeepseek.skipped, { tooLarge: 0, unreadable: 1, notReached: 0 });
  assert.equal(corruptDeepseek.status, "partial");
  assert.equal(corruptReport.limited, false);
});

test("Codex namespaces, anonymous calls and orphan MCP ends classify without leaking counts", async (t) => {
  const { home } = makeHome(t);
  writeLog(
    codexLog(home, "rollout-namespaces.jsonl"),
    linesText([
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", namespace: "gh", name: "create_issue", call_id: "n1" } },
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", namespace: "agent-hub/", call_id: "n2" } },
      {
        timestamp: iso(HOUR),
        type: "response_item",
        payload: { type: "function_call", namespace: "agent-hub/", name: "agent-hub/", call_id: "n3" },
      },
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", namespace: "mcp__agent-hub", call_id: "n4" } },
      {
        timestamp: iso(HOUR),
        type: "response_item",
        payload: { type: "function_call", namespace: "mcp(agent-hub/", name: "x)", call_id: "n5" },
      },
    ]),
    NOW - HOUR,
  );
  const report = await collect(home);
  assert.deepEqual(harnessById(report, "codex").toolCalls, { hub: 2, other: 3, unknown: 0 });

  const { home: orphanHome } = makeHome(t);
  const end = {
    timestamp: iso(HOUR),
    type: "event_msg",
    payload: { type: "mcp_tool_call_end", call_id: "orphan", invocation: { server: "agent-hub", tool: "find_files" } },
  };
  writeLog(
    codexLog(orphanHome, "rollout-orphans.jsonl"),
    linesText([
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", name: "Bash" } },
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", name: "Bash" } },
      end,
      end,
    ]),
    NOW - HOUR,
  );
  const orphanReport = await collect(orphanHome);
  assert.deepEqual(harnessById(orphanReport, "codex").toolCalls, { hub: 0, other: 2, unknown: 0 });

  const { home: beginHome } = makeHome(t);
  writeLog(
    codexLog(beginHome, "rollout-begin.jsonl"),
    linesText([
      {
        timestamp: iso(HOUR),
        type: "event_msg",
        payload: { type: "mcp_tool_call_begin", call_id: "begin-1", invocation: { server: "agent-hub", tool: "find_files" } },
      },
      { timestamp: iso(HOUR), type: "response_item", payload: { type: "function_call", name: "Bash", call_id: "begin-1" } },
    ]),
    NOW - HOUR,
  );
  const beginReport = await collect(beginHome);
  assert.deepEqual(
    harnessById(beginReport, "codex").toolCalls,
    { hub: 0, other: 1, unknown: 0 },
    "only mcp_tool_call_end events can migrate a call",
  );
});

test("codex call metadata keeps entries up to the dedupeIds bound", async (t) => {
  const call = (callId) => ({
    timestamp: iso(HOUR),
    type: "response_item",
    payload: { type: "function_call", name: "Bash", call_id: callId },
  });
  const end = {
    timestamp: iso(HOUR),
    type: "event_msg",
    payload: { type: "mcp_tool_call_end", call_id: "k1", invocation: { server: "agent-hub", tool: "find_files" } },
  };

  const { home: twoCalls } = makeHome(t);
  writeLog(codexLog(twoCalls, "rollout-two.jsonl"), linesText([call("k1"), call("k2"), end]), NOW - HOUR);
  const twoReport = await collect(twoCalls, { limits: { dedupeIds: 2 } });
  assert.deepEqual(
    harnessById(twoReport, "codex").toolCalls,
    { hub: 1, other: 1, unknown: 0 },
    "two calls fit in the metadata bound and the end event migrates k1 to hub",
  );

  const { home: threeCalls } = makeHome(t);
  writeLog(codexLog(threeCalls, "rollout-three.jsonl"), linesText([call("k1"), call("k2"), call("k3"), end]), NOW - HOUR);
  const threeReport = await collect(threeCalls, { limits: { dedupeIds: 2 } });
  assert.deepEqual(
    harnessById(threeReport, "codex").toolCalls,
    { hub: 0, other: 3, unknown: 0 },
    "the oldest call metadata was evicted so the late end event cannot migrate k1",
  );
});

test("Antigravity missing roots and missing transcripts are handled without false skips", async (t) => {
  const { home: emptyGemini } = makeHome(t);
  mkdirSync(join(emptyGemini, ".gemini"), { recursive: true });
  const rootReport = await collect(emptyGemini);
  const missing = harnessById(rootReport, "antigravity");
  assert.equal(missing.status, "missing");
  assert.deepEqual(missing.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(missing.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });

  const { home: noTranscript } = makeHome(t);
  mkdirSync(join(noTranscript, ".gemini", "antigravity-cli", "brain", "conv", ".system_generated", "logs"), { recursive: true });
  const transcriptReport = await collect(noTranscript);
  const antigravity = harnessById(transcriptReport, "antigravity");
  assert.equal(antigravity.status, "ok");
  assert.equal(antigravity.files, 0);
  assert.deepEqual(antigravity.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(antigravity.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(transcriptReport.limited, false);
});

test("Antigravity folders that exist but cannot be read are partial, not missing", async (t) => {
  const { home } = makeHome(t);
  mkdirSync(join(home, ".gemini"), { recursive: true });
  const original = fs.lstatSync;
  fs.lstatSync = (path, ...rest) => {
    if (typeof path === "string" && /[\\/]\.gemini[\\/]antigravity(-cli)?$/.test(path)) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return original.call(fs, path, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = original;
    syncBuiltinESMExports();
  });
  const report = await collect(home);
  const antigravity = harnessById(report, "antigravity");
  assert.equal(antigravity.status, "partial");
  assert.deepEqual(antigravity.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.equal(antigravity.skipped.unreadable, 2);
  const text = formatComputerStats(report);
  assert.match(text, /Antigravity: .*not fully read: 2 unreadable/);
  assert.doesNotMatch(text, /Antigravity: no logs found on this computer/);
});

test("log file matching, inclusive mtime boundary and newest-first ordering select the right files", async (t) => {
  const line = (id, name) =>
    JSON.stringify({ type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id, name }] } });

  const { home: matchHome } = makeHome(t);
  writeLog(claudeLog(matchHome, "p", "chat.jsonl"), linesText([line("match-1", "Bash")]), NOW - HOUR);
  writeLog(claudeLog(matchHome, "p", "notes.txt"), linesText([line("match-2", "mcp__agent-hub__find_files")]), NOW - HOUR);
  const matchReport = await collect(matchHome);
  const matchClaude = harnessById(matchReport, "claude");
  assert.equal(matchClaude.files, 1);
  assert.deepEqual(matchClaude.toolCalls, { hub: 0, other: 1, unknown: 0 }, "files without the .jsonl suffix are ignored");

  const { home: boundaryHome } = makeHome(t);
  writeLog(claudeLog(boundaryHome, "p", "chat.jsonl"), linesText([line("boundary-1", "Bash")]), NOW - DAY);
  const boundaryReport = await collect(boundaryHome, { since: "24h" });
  const boundaryClaude = harnessById(boundaryReport, "claude");
  assert.equal(boundaryClaude.files, 1, "a file modified exactly at the cutoff is inside the window");
  assert.deepEqual(boundaryClaude.toolCalls, { hub: 0, other: 1, unknown: 0 });

  const { home: newestHome } = makeHome(t);
  writeLog(claudeLog(newestHome, "p", "a-old.jsonl"), linesText([line("newest-old", "Bash")]), NOW - 2 * HOUR);
  writeLog(claudeLog(newestHome, "p", "z-new.jsonl"), linesText([line("newest-new", "mcp__agent-hub__find_files")]), NOW - HOUR);
  const newestReport = await collect(newestHome, { limits: { filesPerApp: 1 } });
  const newestClaude = harnessById(newestReport, "claude");
  assert.equal(newestClaude.files, 2);
  assert.deepEqual(newestClaude.toolCalls, { hub: 1, other: 0, unknown: 0 }, "the newest file is read before the older one");
  assert.equal(newestClaude.skipped.notReached, 1);
});

test("non-finite JSON numbers are not used as tool ids", async (t) => {
  const { home } = makeHome(t);
  const line = `{"type":"assistant","timestamp":"${iso(HOUR)}","message":{"content":[{"type":"tool_use","id":1e999,"name":"Read"},{"type":"tool_use","id":1e999,"name":"Read"}]}}`;
  writeLog(claudeLog(home, "p", "chat.jsonl"), `${line}\n`, NOW - HOUR);
  const report = await collect(home);
  assert.deepEqual(harnessById(report, "claude").toolCalls, { hub: 0, other: 2, unknown: 0 });
});

test("bytesPerFile equal to the exact file size still reads the file", async (t) => {
  const { home } = makeHome(t);
  const content = linesText([
    { type: "assistant", timestamp: iso(HOUR), message: { content: [{ type: "tool_use", id: "exact-size", name: "Bash" }] } },
  ]);
  writeLog(claudeLog(home, "p", "chat.jsonl"), content, NOW - HOUR);
  const report = await collect(home, { limits: { bytesPerFile: Buffer.byteLength(content) } });
  const claude = harnessById(report, "claude");
  assert.equal(claude.files, 1);
  assert.equal(claude.chats, 1);
  assert.deepEqual(claude.toolCalls, { hub: 0, other: 1, unknown: 0 });
  assert.deepEqual(claude.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
  assert.equal(report.limited, false);
});

test("existing base folders with missing log folders stay missing, and unreadable folder paths count once", async (t) => {
  const { home: missingProjects } = makeHome(t);
  mkdirSync(join(missingProjects, ".claude"), { recursive: true });
  const missingReport = await collect(missingProjects);
  const claude = harnessById(missingReport, "claude");
  assert.equal(claude.status, "missing");
  assert.equal(claude.files, 0);
  assert.deepEqual(claude.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });

  const { home: unreadableHome } = makeHome(t);
  const unreadableReport = await collect(unreadableHome, { env: { CLAUDE_CONFIG_DIR: "bad\0path" } });
  const unreadableClaude = harnessById(unreadableReport, "claude");
  assert.equal(unreadableClaude.status, "partial");
  assert.deepEqual(unreadableClaude.toolCalls, { hub: 0, other: 0, unknown: 0 });
  assert.deepEqual(unreadableClaude.skipped, { tooLarge: 0, unreadable: 1, notReached: 0 });
  assert.equal(unreadableReport.limited, false);
});

test("DeepSeek entries with null data count unknown without aborting the rest of the file", async (t) => {
  const { home } = makeHome(t);
  writeLog(
    deepseekLog(home, "f", "s"),
    zstdFrames([
      linesText([
        { type: "tool/call", seq: 1, time: NOW - HOUR, data: null },
        { type: "tool/call", seq: 2, time: NOW - HOUR, data: { callId: "after-null", name: "Read" } },
      ]),
    ]),
    NOW - HOUR,
  );
  const report = await collect(home);
  const deepseek = harnessById(report, "deepseek");
  assert.equal(deepseek.status, "ok");
  assert.deepEqual(deepseek.toolCalls, { hub: 0, other: 1, unknown: 1 });
  assert.deepEqual(deepseek.skipped, { tooLarge: 0, unreadable: 0, notReached: 0 });
});
