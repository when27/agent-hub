import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_ANTIGRAVITY_WAIT_SEC,
  DEFAULT_ANTIGRAVITY_YIELD_SEC,
  DEFAULT_WAIT_SEC,
  MAX_ANTIGRAVITY_RPC_SEC,
  createJobRegistry,
  defaultWaitSec,
  defaultYieldAfterSec,
  formatCancelResult,
  formatStatusResult,
  formatWaitResult,
  formatYieldedJob,
  resolveWaitMs,
  resolveYieldMs,
} from "./async-jobs.js";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("defaultYieldAfterSec, defaultWaitSec, and resolveYieldMs handle caller defaults and env overrides", () => {
  assert.equal(defaultYieldAfterSec("antigravity", {}), DEFAULT_ANTIGRAVITY_YIELD_SEC);
  assert.equal(defaultYieldAfterSec("Antigravity", {}), DEFAULT_ANTIGRAVITY_YIELD_SEC);
  assert.equal(defaultYieldAfterSec("claude", {}), null);
  assert.equal(defaultYieldAfterSec("codex", {}), null);
  assert.equal(defaultYieldAfterSec("antigravity", { AGENT_HUB_YIELD_AFTER_SEC: "0" }), null);
  assert.equal(defaultYieldAfterSec("antigravity", { AGENT_HUB_YIELD_AFTER_SEC: "off" }), null);
  assert.equal(defaultYieldAfterSec("claude", { AGENT_HUB_YIELD_AFTER_SEC: "90" }), 90);
  assert.equal(defaultYieldAfterSec("claude", { AGENT_HUB_YIELD_AFTER_SEC: "0.25" }), 0.25);
  assert.equal(defaultYieldAfterSec("antigravity", { AGENT_HUB_YIELD_AFTER_SEC: "invalid" }), DEFAULT_ANTIGRAVITY_YIELD_SEC);

  assert.equal(defaultWaitSec("antigravity"), DEFAULT_ANTIGRAVITY_WAIT_SEC);
  assert.equal(defaultWaitSec("claude"), DEFAULT_WAIT_SEC);

  assert.equal(resolveYieldMs({ background: true, yieldAfterSec: 120, defaultYieldSec: 150 }), 0);
  assert.equal(resolveYieldMs({ background: false, yieldAfterSec: 45, defaultYieldSec: 150 }), 45_000);
  assert.equal(resolveYieldMs({ background: false, yieldAfterSec: 300, defaultYieldSec: 150, maxYieldSec: MAX_ANTIGRAVITY_RPC_SEC }), MAX_ANTIGRAVITY_RPC_SEC * 1000);
  assert.equal(resolveWaitMs({ waitSec: 300, defaultSec: 150, maxWaitSec: MAX_ANTIGRAVITY_RPC_SEC }), MAX_ANTIGRAVITY_RPC_SEC * 1000);
  assert.equal(resolveWaitMs({ waitSec: 60, defaultSec: 150, maxWaitSec: MAX_ANTIGRAVITY_RPC_SEC }), 60_000);
  assert.equal(resolveYieldMs({ background: false, defaultYieldSec: 150 }), 150_000);
  assert.equal(resolveYieldMs({ background: false, defaultYieldSec: null }), null);
});

test("fast job completes before yieldMs without yielding and leaves registry clean", async () => {
  const registry = createJobRegistry();
  const outcome = await registry.startAndAwait({
    label: "ask_claude",
    yieldMs: 200,
    run: async () => {
      await delay(10);
      return { isError: false, text: "quick answer" };
    },
  });
  assert.equal(outcome.yielded, false);
  assert.deepEqual(outcome.result, { isError: false, text: "quick answer" });
  assert.equal(registry.size(), 0);
});

test("slow job yields after yieldMs, ignores subsequent requestSignal abort, and completes via waitJobs", async () => {
  const registry = createJobRegistry();
  const initialReq = new AbortController();
  let jobSignal = null;

  const outcome = await registry.startAndAwait({
    label: "ask_claude",
    describeStatus: () => "claude is working: reading src/server.js",
    yieldMs: 30,
    requestSignal: initialReq.signal,
    run: async (signal) => {
      jobSignal = signal;
      await delay(120);
      assert.equal(signal.aborted, false, "yielded job must stay alive after initial RPC returns");
      return { isError: false, text: "deep audit complete" };
    },
  });

  assert.equal(outcome.yielded, true);
  assert.match(outcome.job.id, /^job_ask_claude_[0-9a-f]{8}$/);
  assert.equal(outcome.job.status, "running");
  assert.match(formatYieldedJob(outcome.job), /\[agent-hub background job\]/);
  assert.match(formatYieldedJob(outcome.job), /wait_jobs/);

  // Simulating client abort/cleanup on the already-returned first RPC must NOT kill the job.
  initialReq.abort();
  assert.equal(jobSignal.aborted, false);

  const statusBefore = registry.listStatus({ jobIds: [outcome.job.id] });
  assert.equal(statusBefore.running.length, 1);
  assert.equal(statusBefore.completed.length, 0);

  // Aborting a wait_jobs RPC stops waiting without cancelling the running job.
  const waitAbort = new AbortController();
  setTimeout(() => waitAbort.abort(), 15);
  const partial = await registry.waitJobs({
    jobIds: [outcome.job.id],
    waitMs: 500,
    requestSignal: waitAbort.signal,
  });
  assert.equal(partial.running.length, 1);
  assert.equal(partial.completed.length, 0);
  assert.equal(jobSignal.aborted, false);

  const done = await registry.waitJobs({ jobIds: [outcome.job.id], waitMs: 1000 });
  assert.equal(done.running.length, 0);
  assert.equal(done.completed.length, 1);
  assert.deepEqual(formatWaitResult({ ...done, requestedIds: [outcome.job.id] }), {
    isError: false,
    text: "deep audit complete",
  });
});

test("requestSignal abort BEFORE yielding cancels the underlying job", async () => {
  const registry = createJobRegistry();
  const reqAbort = new AbortController();
  let aborted = false;

  setTimeout(() => reqAbort.abort(), 20);
  const outcome = await registry.startAndAwait({
    label: "ask_deepseek",
    yieldMs: 500,
    requestSignal: reqAbort.signal,
    run: async (signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        resolve({ isError: true, text: "cancelled" });
      }, { once: true });
    }),
  });

  assert.equal(aborted, true);
  assert.equal(outcome.yielded, false);
  assert.equal(outcome.job.status, "cancelled");
  assert.equal(outcome.result.isError, true);
  assert.equal(registry.size(), 0, "cancelled foreground call must not stay in background registry");
});

test("foreground calls are hidden from waitJobs and cancelJobs until they yield, and aborted waitJobs preserves undelivered results", async () => {
  const registry = createJobRegistry();
  let foregroundAborted = false;
  const fgPromise = registry.startAndAwait({
    label: "ask_codex",
    yieldMs: 300,
    run: async (signal) => {
      signal.addEventListener("abort", () => { foregroundAborted = true; }, { once: true });
      await delay(80);
      return { isError: false, text: "foreground ok" };
    },
  });

  // While fgPromise is still in its foreground yield window, cancelJobs({}) and waitJobs({}) must ignore it.
  const cancelEmpty = await registry.cancelJobs({});
  assert.equal(cancelEmpty.cancelled.length, 0);
  assert.equal(foregroundAborted, false);
  const statusEmpty = registry.listStatus({});
  assert.equal(statusEmpty.running.length, 0);

  const fgOutcome = await fgPromise;
  assert.equal(fgOutcome.yielded, false);
  assert.equal(fgOutcome.result.text, "foreground ok");

  // Aborted waitJobs(mode: "all") must NOT mark already-finished job A as delivered.
  const jobA = await registry.startAndAwait({
    label: "worker_a",
    yieldMs: 0,
    run: async () => {
      await delay(20);
      return { isError: false, text: "A done" };
    },
  });
  const jobB = await registry.startAndAwait({
    label: "worker_b",
    yieldMs: 0,
    run: async () => {
      await delay(140);
      return { isError: false, text: "B done" };
    },
  });
  const abortWait = new AbortController();
  setTimeout(() => abortWait.abort(), 50);
  await registry.waitJobs({
    jobIds: [jobA.job.id, jobB.job.id],
    mode: "all",
    waitMs: 500,
    requestSignal: abortWait.signal,
  });

  // A must still be undelivered and visible to waitJobs({})!
  const afterAbort = registry.listStatus({});
  const aStatus = afterAbort.completed.find((j) => j.id === jobA.job.id);
  assert.ok(aStatus, "job A must remain undelivered after an aborted wait");
  assert.equal(aStatus.delivered, false);

  const collected = await registry.waitJobs({ mode: "all", waitMs: 1000 });
  assert.equal(collected.completed.length, 2);
  assert.equal(collected.running.length, 0);
});

test("background mode yields running jobs immediately but returns synchronous validation errors directly", async () => {
  const registry = createJobRegistry();

  const fastFail = await registry.startAndAwait({
    label: "ask_deepseek",
    yieldMs: 0,
    run: async () => ({ isError: true, text: "unknown skill: missing" }),
  });
  assert.equal(fastFail.yielded, false);
  assert.deepEqual(fastFail.result, { isError: true, text: "unknown skill: missing" });
  assert.equal(registry.size(), 0);

  const bg = await registry.startAndAwait({
    label: "ask_deepseek",
    yieldMs: 0,
    run: async () => {
      await delay(80);
      return { isError: false, text: "worker finished" };
    },
  });
  assert.equal(bg.yielded, true);
  assert.equal(bg.job.status, "running");

  const waited = await registry.waitJobs({ jobIds: [bg.job.id], waitMs: 1000 });
  assert.equal(waited.completed.length, 1);
  assert.equal(waited.completed[0].result.text, "worker finished");
});

test("waitJobs supports mode any vs all, status does not mark delivered, and cancelJobs aborts running jobs", async () => {
  const registry = createJobRegistry();

  const jobA = await registry.startAndAwait({
    label: "worker_a",
    yieldMs: 0,
    run: async () => {
      await delay(40);
      return { isError: false, text: "result A" };
    },
  });
  const jobB = await registry.startAndAwait({
    label: "worker_b",
    yieldMs: 0,
    run: async (signal) => new Promise((resolve) => {
      const t = setTimeout(() => resolve({ isError: false, text: "result B" }), 120);
      signal.addEventListener("abort", () => {
        clearTimeout(t);
        resolve({ isError: true, text: "aborted B" });
      }, { once: true });
    }),
  });

  // mode: "any" returns as soon as A finishes while B is still running.
  const first = await registry.waitJobs({ jobIds: [jobA.job.id, jobB.job.id], mode: "any", waitMs: 1000 });
  assert.equal(first.completed.length, 1);
  assert.equal(first.completed[0].id, jobA.job.id);
  assert.equal(first.running.length, 1);
  assert.equal(first.running[0].id, jobB.job.id);

  // Format for mixed completed + running includes both sections.
  const mixedText = formatWaitResult({ ...first, requestedIds: [jobA.job.id, jobB.job.id] });
  assert.equal(mixedText.isError, false);
  assert.match(mixedText.text, /result A/);
  assert.match(mixedText.text, /## Still running/);

  // status does not consume unretrieved results; cancel stops B.
  const statusRes = formatStatusResult(registry.listStatus({ jobIds: [jobB.job.id] }));
  assert.match(statusRes.text, /running/);

  const cancelled = await registry.cancelJobs({ jobIds: [jobB.job.id, "job_missing"] });
  assert.equal(cancelled.cancelled.length, 1);
  assert.equal(cancelled.cancelled[0].status, "cancelled");
  assert.deepEqual(cancelled.missing, ["job_missing"]);
  assert.match(formatCancelResult(cancelled).text, /cancel requested/);

  // Unknown job ID only -> error.
  const unknown = formatWaitResult(await registry.waitJobs({ jobIds: ["job_nope"], waitMs: 50 }));
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /Unknown job ID/);
});

test("MCP integration: Antigravity auto-yields slow ask_* calls and retrieves results via wait_jobs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hub-async-mcp-"));
  const client = new Client({ name: "async-jobs-test", version: "1" });
  t.after(async () => {
    try { await client.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const slowScript = join(root, "slow-agent.mjs");
  writeFileSync(
    slowScript,
    `setTimeout(() => { process.stdout.write("finished slow helper\\n"); }, 350);\n`,
  );
  const configPath = join(root, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({
    includeSharedSkills: false,
    harnessHub: { enabled: false },
    agents: {
      slow: {
        enabled: true,
        title: "Slow Test Agent",
        description: "Slow fake agent for async yield tests.",
        command: "node",
        args: ["{mode}", slowScript],
        modeArgs: { read: ["--no-warnings"] },
        promptVia: "stdin",
      },
    },
  }));

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(HUB_ROOT, "src/server.js")],
    cwd: root,
    env: {
      ...(process.platform === "win32" ? { PATHEXT: process.env.PATHEXT, PATH: process.env.PATH } : { PATH: process.env.PATH }),
      NODE_TEST_CONTEXT: "1",
      AGENT_HUB_STATE_DIR: root,
      AGENT_HUB_CONFIG: configPath,
      AGENT_HUB_CALLER: "antigravity",
      AGENT_HUB_YIELD_AFTER_SEC: "0.1",
    },
  }));

  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "wait_jobs"), "wait_jobs is registered in full mode");
  const askSlowTool = tools.find((tool) => tool.name === "ask_slow");
  assert.ok(askSlowTool.inputSchema.properties.background, "ask_slow exposes background");
  assert.ok(askSlowTool.inputSchema.properties.yield_after_sec, "ask_slow exposes yield_after_sec");

  // 1. Slow call auto-yields after ~100ms instead of blocking or cancelling.
  const yielded = await client.callTool({ name: "ask_slow", arguments: { prompt: "take a moment", cwd: root } });
  assert.equal(yielded.isError, undefined, `unexpected error: ${yielded.content?.[0]?.text}`);
  const yieldText = yielded.content[0].text;
  assert.match(yieldText, /\[agent-hub background job\]/);
  const match = yieldText.match(/Job (job_[a-z0-9_]+)/);
  assert.ok(match, `expected job_id in: ${yieldText}`);
  const jobId = match[1];

  // 2. wait_jobs retrieves the full result seamlessly.
  const final = await client.callTool({ name: "wait_jobs", arguments: { job_ids: [jobId], wait_sec: 5 } });
  assert.equal(final.isError, undefined, `unexpected wait error: ${final.content?.[0]?.text}`);
  assert.equal(final.content[0].text.trim(), "finished slow helper");

  // 3. Explicit background: true + cancel stops the job cleanly.
  const bg = await client.callTool({
    name: "ask_slow",
    arguments: { prompt: "will cancel", cwd: root, background: true },
  });
  assert.equal(bg.isError, undefined, `unexpected bg error: ${bg.content?.[0]?.text}`);
  const bgMatch = bg.content[0].text.match(/Job (job_[a-z0-9_]+)/);
  assert.ok(bgMatch, `expected bg job_id in: ${bg.content[0].text}`);
  const cancelled = await client.callTool({
    name: "wait_jobs",
    arguments: { action: "cancel", job_ids: [bgMatch[1]] },
  });
  assert.equal(cancelled.isError, undefined);
  assert.match(cancelled.content[0].text, /cancel requested/);
});
