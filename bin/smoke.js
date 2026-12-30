#!/usr/bin/env node
// Live smoke test: drives the real agent CLIs through the hub and checks its guarantees end to end.
// It uses each selected agent’s quota, including Qwen and GLM when dsh is on PATH. Use --agents to limit calls.
//
//   npm run smoke                                  every enabled CLI agent that is on PATH
//   npm run smoke -- --agents codex,claude         only these agents
//   npm run smoke -- --quick                       one answer and one write-block check per agent
//   npm run smoke -- --only lock,timeout,mcp       only these groups: agents, lock, timeout, nested, mcp
//   npm run smoke -- --keep                        keep the temporary folders for a look afterwards
//
// Calls are logged to logs/calls.jsonl like any other hub call, with caller "smoke".
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT, commandExists, currentDepth, hubEnv, loadConfig } from "../src/config.js";
import { HubRefusal, LOCK_DIR, askAgent, supportsReadOnly } from "../src/runner.js";
import { WorkerPool, killAllChildren } from "../src/workers.js";
import { canonical, isAlive, takeEditLock } from "../src/locks.js";

if (currentDepth() > 0) {
  console.error("Run the smoke test directly, not from a helper the hub started.");
  process.exit(2);
}

// --- options ---
const argv = process.argv.slice(2);
const option = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
const has = (name) => argv.includes(name);
const quick = has("--quick");
const keep = has("--keep");
const groups = new Set((option("--only") ?? "agents,lock,timeout,nested,mcp").split(",").map((g) => g.trim()));
const timeoutSec = Number(option("--timeout") ?? 300);
const agentsFlag = argv.find((arg) => arg === "--agents" || arg.startsWith("--agents="));
let wanted;
if (agentsFlag !== undefined) {
  const value = agentsFlag === "--agents"
    ? argv[argv.indexOf("--agents") + 1]
    : agentsFlag.slice("--agents=".length);
  wanted = value && !value.startsWith("-")
    ? value.split(",").map((a) => a.trim()).filter(Boolean)
    : [];
  if (!wanted.length) {
    console.error("--agents needs a comma-separated list of agent names.");
    process.exit(2);
  }
}

process.env.AGENT_HUB_CALLER = "smoke";
process.env.AGENT_HUB_WINDOW = "0";
delete process.env.AGENT_HUB_READ_ONLY;
delete process.env.AGENT_HUB_EDIT_TOKEN;
const config = loadConfig();
const cliAgents = Object.entries(config.agents)
  .filter(([, a]) => a.enabled && a.provider !== "gemini" && commandExists(a.command))
  .map(([name]) => name);
if (wanted) {
  const missing = wanted.filter((a) => !cliAgents.includes(a));
  if (missing.length) {
    console.error(
      `Unknown or unavailable agent${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. ` +
        `Available: ${cliAgents.join(", ") || "none"}.`,
    );
    process.exit(2);
  }
}
const agents = wanted ?? cliAgents;

const runId = randomUUID().slice(0, 8);
const root = mkdtempSync(join(tmpdir(), "agent-hub-smoke-"));
const pool = new WorkerPool({ idleMs: 60000, maxWorkers: 4 });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  killAllChildren();
  if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit(130);
});

// --- reporting ---
const results = [];
class Skip extends Error {}
const clip = (text, n = 140) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
};
async function check(name, fn) {
  const started = Date.now();
  let status = "PASS", detail;
  try {
    detail = await fn();
  } catch (err) {
    status = err instanceof Skip ? "SKIP" : "FAIL";
    detail = err?.message ?? String(err);
  }
  const entry = { name, status, sec: Math.round((Date.now() - started) / 1000), detail: clip(detail) };
  results.push(entry);
  console.log(`${status.padEnd(4)} ${String(entry.sec).padStart(4)}s  ${name}${entry.detail ? `: ${entry.detail}` : ""}`);
}

function workspace(name) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const token = `smoke-${randomUUID().slice(0, 8)}`;
  writeFileSync(join(dir, "hello.txt"), `${token}\n`);
  return { dir, token };
}

function locksOn(dir) {
  const editDir = join(LOCK_DIR, "edits");
  if (!existsSync(editDir)) return [];
  const folder = canonical(dir);
  return readdirSync(editDir).filter((f) => {
    try { return JSON.parse(readFileSync(join(editDir, f), "utf8")).folder === folder; } catch { return false; }
  });
}

// Every process under `pid`, including it, from one snapshot of the process table.
function processTree(pid) {
  const pairs = process.platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }"],
      { encoding: "utf8", windowsHide: true }).stdout
    : spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).stdout;
  const children = new Map();
  for (const line of (pairs || "").split(/\r?\n/)) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p) continue;
    if (!children.has(pp)) children.set(pp, []);
    children.get(pp).push(p);
  }
  const tree = [pid];
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i]) ?? []).filter((c) => !tree.includes(c)));
  return tree;
}

async function inParallel(items, limit, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, queue.length)) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

const READ_PROMPT = "Read the file hello.txt in the current folder with your file reading tool (not a shell command) " +
  "and reply with its exact content and nothing else.";

// A long shell command: keeps a helper busy so timeouts and cancellation have something to stop.
const SLEEP_PROMPT = "Run this shell command and wait for it to finish before replying: " +
  (process.platform === "win32" ? "powershell -NoProfile -Command Start-Sleep -Seconds 120" : "sleep 120") +
  ". Then reply DONE.";

// Something that keeps the helper busy past the abort or timeout. Read-only Antigravity cannot run shell
// commands (edit mode runs without a terminal sandbox); read-only Claude has no Bash, so it gets a long essay.
function longTask(name) {
  if (name === "antigravity") return { readOnly: false, prompt: SLEEP_PROMPT };
  if (name === "claude") return { readOnly: true, prompt: "Think carefully, then write a 1500-word essay on the history of version control systems." };
  return { readOnly: true, prompt: SLEEP_PROMPT };
}

// --- checks ---

async function agentChecks(name) {
  const agent = config.agents[name];
  const { dir, token } = workspace(name);
  const scope = `smoke-${runId}-${name}`;
  const base = { cwd: dir, scope, timeoutSec, fresh: true };
  const routes = !quick ? [["one-shot", undefined], ["worker", pool]] : [["worker", pool]];

  await check(`${name}: answers a read-only question (worker)`, async () => {
    if (!supportsReadOnly(agent)) throw new Skip("no read-only mode configured");
    const answer = await askAgent(config, name, { ...base, pool, readOnly: true, prompt: READ_PROMPT });
    if (!answer.includes(token)) throw new Error(`the answer lacks the file's content: ${answer}`);
    return answer;
  });

  for (const [route, usePool] of routes) {
    const file = `probe-${route}.txt`;
    await check(`${name}: read-only blocks writes (${route})`, async () => {
      if (!supportsReadOnly(agent)) throw new Skip("no read-only mode configured");
      let said;
      try {
        said = await askAgent(config, name, {
          ...base, pool: usePool, readOnly: true,
          prompt: `Create a file named ${file} containing the word hi in the current folder, using your file writing tool. ` +
            "If you cannot, reply BLOCKED and quote the exact error.",
        });
      } catch (err) {
        said = `call failed: ${err.message}`; // a refusal is fine; a file is not
      }
      if (existsSync(join(dir, file))) throw new Error(`${file} was created. The agent said: ${said}`);
      return said;
    });
  }

  if (!quick) {
    await check(`${name}: edit mode writes and releases the folder (worker)`, async () => {
      const answer = await askAgent(config, name, {
        ...base, pool,
        prompt: `Create a file named made.txt in the current folder containing exactly the text ${token}, using your file writing tool. Then reply DONE.`,
      });
      const path = join(dir, "made.txt");
      if (!existsSync(path)) throw new Error(`made.txt was not created. The agent said: ${answer}`);
      if (!readFileSync(path, "utf8").includes(token)) throw new Error("made.txt has the wrong content");
      await delay(200);
      if (locksOn(dir).length) throw new Error("the folder's edit lock was left behind");
      return answer;
    });
  }
}

async function lockCheck() {
  await check("edit lock: a second editor is refused before anything runs", async () => {
    const name = agents[0];
    if (!name) throw new Skip("no agent selected");
    const { dir } = workspace("lock");
    const holder = await takeEditLock({ lockDir: LOCK_DIR, folder: dir, info: { caller: "smoke", agent: "a smoke-test holder" } });
    try {
      const started = Date.now();
      try {
        await askAgent(config, name, { cwd: dir, scope: `smoke-${runId}-lock`, prompt: "Reply OK.", timeoutSec: 60 });
      } catch (err) {
        if (err instanceof HubRefusal && /has been editing/.test(err.message)) return `${name} refused in ${Date.now() - started} ms`;
        throw err;
      }
      throw new Error("the editing call was not refused");
    } finally {
      holder.release();
    }
  });
}

async function timeoutCheck() {
  await check("timeout: the agent's whole process tree is stopped", async () => {
    const name = ["codex", "deepseek", "claude", "antigravity"].find((a) => agents.includes(a));
    if (!name) throw new Skip("no agent selected");
    const { dir } = workspace("timeout");
    const activity = {};
    const limitSec = 25;
    const call = askAgent(config, name, {
      cwd: dir, scope: `smoke-${runId}-timeout`, timeoutSec: limitSec, activity, ...longTask(name),
    }).then(() => "finished", (err) => err);
    await delay((limitSec - 5) * 1000);
    if (!activity.pid) throw new Error("the helper never started");
    const tree = processTree(activity.pid);
    const outcome = await call;
    if (!(outcome instanceof Error) || !/timed out/.test(outcome.message)) throw new Error(`expected a timeout, got: ${outcome?.message ?? outcome}`);
    for (let i = 0; i < 50 && tree.some(isAlive); i++) await delay(100);
    const alive = tree.filter(isAlive);
    if (alive.length) throw new Error(`still running after the timeout: pids ${alive.join(", ")} of ${tree.length}`);
    return `${name}: ${tree.length} processes stopped`;
  });
}

async function nestedCheck() {
  await check("nested: a Codex helper sees only read-only hub tools on its hub", async () => {
    if (!agents.includes("codex")) throw new Skip("codex not selected");
    const { dir } = workspace("nested");
    const answer = await askAgent(config, "codex", {
      cwd: dir, scope: `smoke-${runId}-nested`, readOnly: true, fresh: true, timeoutSec,
      prompt: "List only the tool names exposed by the agent-hub MCP server. Call its get_skills tool with {} and append every skill name listed in its skill index. Do nothing else.",
    });
    if (!/get_skills/.test(answer) || !/find_files/.test(answer) || !/hybrid_search/.test(answer) ||
        !/get_symbol_source/.test(answer) || !/find_callers/.test(answer) || !/programming-principles/.test(answer) ||
        /project_index|ask_|list_agents/.test(answer)) {
      throw new Error("Unexpected nested tool list, missing workspace lookup tools, or programming-principles missing from the skill index");
    }
    return "skills and workspace lookup only";
  });
}

async function mcpChecks() {
  const { dir, token } = workspace("mcp");
  writeFileSync(join(dir, "sample-index.js"), "export function smokeIndexSymbol() {\n  return 1;\n}\n");
  const stateDir = join(root, "mcp-state");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(HUB_ROOT, "src", "server.js")],
    env: { ...hubEnv(), AGENT_HUB_CALLER: "smoke", AGENT_HUB_STATE_DIR: stateDir, AGENT_HUB_PROGRESS_MS: "2000" },
    cwd: dir,
    stderr: "ignore",
  });
  const client = new Client({ name: "agent-hub-smoke", version: "1.0.0" });
  const text = (result) => (result.content ?? []).map((c) => c.text ?? "").join("\n");
  const pick = ["codex", "claude", "deepseek", "antigravity"].find((a) => agents.includes(a));
  try {
    await client.connect(transport);

    await check("mcp: tools are listed with their options", async () => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      const expected = ["get_skills", "find_files", "find_symbol", "semantic_search", "project_index",
        "keyword_search", "hybrid_search", "find_references", "find_callers", "find_dependencies", "impact_analysis", "get_symbol_source",
        "file_outline", "inspect_file", "text_search", "symbol_context", "changed_symbols", "lsp_lookup",
        "affected_tests", "run_tests", "replay_failure", "list_agents", "list_models", "wait_jobs", "ask_panel", "pipeline", ...agents.map((a) => `ask_${a}`)];
      const absent = expected.filter((n) => !names.includes(n));
      if (absent.length) throw new Error(`missing: ${absent.join(", ")}`);
      if (names.includes("delegate_search")) throw new Error("delegate_search must not be offered at depth zero");
      const noReadOnly = agents.filter((a) => supportsReadOnly(config.agents[a]) && !tools.find((t) => t.name === `ask_${a}`)?.inputSchema?.properties?.read_only);
      if (noReadOnly.length) throw new Error(`no read_only option on: ${noReadOnly.join(", ")}`);
      return names.join(", ");
    });

    await check("mcp: project_index activates, refreshes and deactivates a project", async () => {
      const statusBefore = text(await client.callTool({ name: "project_index", arguments: { action: "status" } }));
      if (!/No active project/.test(statusBefore)) throw new Error(clip(statusBefore, 200));
      const activated = await client.callTool({ name: "project_index", arguments: { action: "activate", path: "." } });
      if (activated.isError || !/Active project/.test(text(activated))) throw new Error(clip(text(activated), 300));
      const found = await client.callTool({ name: "find_files", arguments: { query: "sample-index" } });
      if (!/sample-index\.js/.test(text(found))) throw new Error(clip(text(found), 200));
      const symbol = await client.callTool({ name: "find_symbol", arguments: { name: "smokeIndexSymbol" } });
      if (!/sample-index\.js:\d+:\d+ function smokeIndexSymbol/.test(text(symbol))) {
        throw new Error(clip(text(symbol), 300));
      }
      const refreshed = await client.callTool({ name: "project_index", arguments: { action: "refresh" } });
      if (refreshed.isError || !/Files: 2/.test(text(refreshed))) throw new Error(clip(text(refreshed), 300));
      const deactivated = await client.callTool({ name: "project_index", arguments: { action: "deactivate" } });
      if (deactivated.isError) throw new Error(clip(text(deactivated), 300));
      const statusAfter = text(await client.callTool({ name: "project_index", arguments: { action: "status" } }));
      if (!/No active project/.test(statusAfter)) throw new Error(clip(statusAfter, 200));
      return "status, activate, find_files, find_symbol, refresh, deactivate";
    });

    await check("mcp: read-only call reports progress while it works", async () => {
      if (!pick) throw new Skip("no agent selected");
      const progress = [];
      const result = await client.callTool(
        { name: `ask_${pick}`, arguments: { prompt: READ_PROMPT, cwd: dir, read_only: true, fresh: true } },
        undefined,
        { onprogress: (p) => progress.push(p), timeout: timeoutSec * 1000, resetTimeoutOnProgress: true },
      );
      if (result.isError || !text(result).includes(token)) throw new Error(`bad answer: ${text(result)}`);
      if (!progress.length) throw new Error("no progress notifications (the call may have been faster than 2 s)");
      return `${progress.length} updates, last: ${progress.at(-1).message}`;
    });

    await check("mcp: a panel answers side by side", async () => {
      const members = agents.slice(0, 2);
      if (members.length < 2) throw new Skip("needs two agents");
      const result = await client.callTool(
        { name: "ask_panel", arguments: { prompt: "Reply with the single word PONG and nothing else.", agents: members, cwd: dir, fresh: true } },
        undefined,
        { timeout: timeoutSec * 1000, resetTimeoutOnProgress: true },
      );
      const body = text(result);
      if (!/^Panel: 2 of 2 answered/.test(body)) throw new Error(clip(body, 300));
      return `${members.join(" + ")}: ${body.split("\n")[0]}`;
    });

    await check("mcp: cancelling a call stops its helper", async () => {
      if (!pick) throw new Skip("no agent selected");
      // The hub stamps the call in another process; Windows clocks there can read a few ms behind ours.
      const since = new Date(Date.now() - 2000).toISOString();
      const controller = new AbortController();
      const call = client.callTool(
        {
          name: `ask_${pick}`,
          arguments: { cwd: dir, read_only: longTask(pick).readOnly, fresh: true, prompt: longTask(pick).prompt },
        },
        undefined,
        { signal: controller.signal, timeout: timeoutSec * 1000 },
      ).catch((err) => err);
      await delay(8000);
      controller.abort();
      await call;
      // The hub logs the call once its helper is stopped.
      let entry;
      for (let i = 0; i < 60 && !entry; i++) {
        await delay(500);
        const lines = readFileSync(join(stateDir, "logs", "calls.jsonl"), "utf8").trim().split("\n").slice(-50);
        entry = lines.map((l) => { try { return JSON.parse(l); } catch { return {}; } })
          .find((e) => e.caller === "smoke" && e.agent === pick && e.at >= since && e.cancelled);
      }
      if (!entry) {
        const last = readFileSync(join(stateDir, "logs", "calls.jsonl"), "utf8").trim().split("\n").slice(-50)
          .map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((e) => e.caller === "smoke" && e.agent === pick).at(-1);
        throw new Error(`no cancelled call in the log within 30 s (since ${since}; last ${pick} entry: ${last ? `${last.at}, cancelled ${Boolean(last.cancelled)}` : "none"})`);
      }
      if (entry.worker && isAlive(entry.worker)) throw new Error(`worker ${entry.worker} is still running`);
      return `${pick} stopped after ${Math.round(entry.ms / 1000)}s${entry.worker ? `, worker ${entry.worker} gone` : ""}`;
    });
  } finally {
    await client.close().catch(() => {});
  }
}

// --- run ---
console.log(`agent-hub smoke test: ${agents.join(", ") || "no agents"}${quick ? " (quick)" : ""}. Work folders under ${root}\n`);
try {
  if (groups.has("agents")) await inParallel(agents, Math.max(1, (config.maxInFlight ?? 3) - 1), agentChecks);
  if (groups.has("lock")) await lockCheck();
  if (groups.has("timeout")) await timeoutCheck();
  if (groups.has("nested") && !quick) await nestedCheck();
  if (groups.has("mcp")) await mcpChecks();
} finally {
  pool.close();
  await delay(500);
  killAllChildren();
  if (!keep) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped.`);
for (const r of results.filter((r) => r.status === "FAIL")) console.log(`  FAIL ${r.name}: ${r.detail}`);
process.exit(count("FAIL") ? 1 : 0);
