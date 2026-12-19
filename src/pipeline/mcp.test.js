import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "../hub-server.js";
import { HUB_ROOT } from "../config.js";

function initGitRepo(dir) {
  const git = (...args) => {
    const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(dir, "src", "a"), { recursive: true });
  writeFileSync(join(dir, "src", "a", "index.js"), "export const a = 0;\n");
  git("add", ".");
  git("commit", "-m", "initial");
}

async function connectHub(t, { mode = "full", depth = 0, readOnly = false, stateDir, cwd } = {}) {
  const prevState = process.env.AGENT_HUB_STATE_DIR;
  const prevRo = process.env.AGENT_HUB_READ_ONLY;
  if (stateDir) process.env.AGENT_HUB_STATE_DIR = stateDir;
  if (readOnly) process.env.AGENT_HUB_READ_ONLY = "1";
  else delete process.env.AGENT_HUB_READ_ONLY;
  const hub = await createHubServer({
    requested: mode,
    depth,
    cwd: cwd ?? HUB_ROOT,
    env: {
      ...process.env,
      AGENT_HUB_MODE: mode,
      AGENT_HUB_DEPTH: String(depth),
      AGENT_HUB_CALLER: "claude",
      ...(readOnly ? { AGENT_HUB_READ_ONLY: "1" } : {}),
      ...(stateDir ? { AGENT_HUB_STATE_DIR: stateDir } : {}),
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "pipeline-mcp-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await hub.closeWorkspace();
    if (prevState === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = prevState;
    if (prevRo === undefined) delete process.env.AGENT_HUB_READ_ONLY;
    else process.env.AGENT_HUB_READ_ONLY = prevRo;
  });
  return client;
}

test("pipeline tool is registered in full mode depth 0 only (skills-only and depth>=1 tested separately) and ask_panel exposes blind_billboard", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-pipe-state-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const fullClient = await connectHub(t, { mode: "full", depth: 0, stateDir });
  const { tools } = await fullClient.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes("pipeline"), "full mode exposes pipeline");
  const pipelineTool = tools.find((tool) => tool.name === "pipeline");
  assert.equal(pipelineTool?.inputSchema?.properties?.diff_text, undefined, "production compile must not expose diff_text bypass");
  const panelTool = tools.find((tool) => tool.name === "ask_panel");
  assert.ok(panelTool?.inputSchema?.properties?.blind_billboard);
  assert.ok(panelTool?.inputSchema?.properties?.run_id);

  // skills-only at depth 0 excludes pipeline
  const skillsOnlyClient = await connectHub(t, { mode: "skills-only", depth: 0, stateDir });
  assert.ok(!(await skillsOnlyClient.listTools()).tools.some((tool) => tool.name === "pipeline"));

  // full mode at depth 1 excludes pipeline
  const depthOneClient = await connectHub(t, { mode: "full", depth: 1, stateDir });
  assert.ok(!(await depthOneClient.listTools()).tools.some((tool) => tool.name === "pipeline"));
});

test("pipeline MCP tool enforces presets, real safe-git diff, vault blindness, durable verdicts, and 2-cycle cap", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-pipe-state-"));
  const projectDir = mkdtempSync(join(tmpdir(), "hub-pipe-proj-"));
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });
  initGitRepo(projectDir);

  const client = await connectHub(t, { mode: "full", depth: 0, stateDir, cwd: projectDir });
  const callPipe = async (args) => {
    const res = await client.callTool({ name: "pipeline", arguments: { cwd: projectDir, ...args } });
    return { isError: Boolean(res.isError), text: res.content[0].text };
  };

  // Preset starts unset (null — no default!), and init without preset is refused!
  const info0 = await callPipe({ action: "preset_info" });
  assert.equal(info0.isError, false);
  assert.equal(JSON.parse(info0.text).active, null);
  const noPresetInit = await callPipe({ action: "init", run_id: "run_01", task_spec: "Spec" });
  assert.equal(noPresetInit.isError, true);

  // set_preset requires explicit preset
  const missingPreset = await callPipe({ action: "set_preset" });
  assert.equal(missingPreset.isError, true);

  const setHigh = await callPipe({
    action: "set_preset",
    preset: "high",
    worker: { agent: "deepseek", alibaba: true, effort: "max" },
    auditor: { agent: "qwen", effort: "high" },
  });
  assert.equal(setHigh.isError, false);
  const highData = JSON.parse(setHigh.text);
  assert.equal(highData.preset, "high");
  assert.deepEqual(highData.presetWorker, { agent: "deepseek", alibaba: true, effort: "max" });
  assert.deepEqual(highData.presetAuditor, { agent: "qwen", effort: "high" });
  assert.match(highData.guide, /qwen/i);

  // Init run_01 picks up active high preset and records assignment tasks
  const initRes = await callPipe({
    action: "init",
    run_id: "run_01",
    task_spec: "# Master Task\nImplement module A and B.",
    assignments: [
      { workerId: "worker_01", paths: ["src/a"], task: "Build A" },
      { workerId: "worker_02", paths: ["src/b"], task: "Build B" },
    ],
  });
  assert.equal(initRes.isError, false);
  const initPayload = JSON.parse(initRes.text);
  assert.equal(initPayload.runId, "run_01");
  assert.equal(initPayload.workers.worker_01.task, "Build A");

  // Overlapping lock acquisition is refused
  const conflict = await callPipe({
    action: "lock_acquire",
    run_id: "run_01",
    worker_id: "worker_03",
    paths: ["src/a/sub"],
  });
  assert.equal(conflict.isError, true);

  // Worker 1 edits real file in git repo and submits report
  writeFileSync(join(projectDir, "src", "a", "index.js"), "export const a = 1;\n");
  const reportRes = await callPipe({
    action: "submit_report",
    run_id: "run_01",
    worker_id: "worker_01",
    files_touched: ["src/a/index.js"],
    requirements_met: ["Built A"],
    commands: [{ command: "node --check src/a/index.js", exitCode: 0 }],
  });
  assert.equal(reportRes.isError, false);

  // Diff-over-prose: billboard_context fails before compile
  const noDiff = await callPipe({ action: "billboard_context", run_id: "run_01" });
  assert.equal(noDiff.isError, true);

  // Production compile captures authoritative combined.diff via safe-git (no diff_text!)
  const compiled = await callPipe({
    action: "compile",
    run_id: "run_01",
    compiled_brief: "Verified worker_01 report against combined.diff.",
  });
  assert.equal(compiled.isError, false);
  const ctx = JSON.parse((await callPipe({ action: "billboard_context", run_id: "run_01" })).text);
  assert.match(ctx.combinedDiff, /\+export const a = 1;/);

  // Submit 3 of 4 slots: read_billboard MUST remain refused and counts stay hidden!
  const subGlm = await callPipe({
    action: "submit_note",
    run_id: "run_01",
    slot: "glm",
    model: "GLM-5.4",
    summary: "Review from glm",
    findings: [{
      location: "src/a/index.js:1",
      issue: "Missing null guard",
      severity: "blocking",
      evidence: "Line 1 exports a without checking startup preconditions.",
    }],
  });
  assert.equal(subGlm.isError, false);
  for (const [slot, model] of [["qwen", "Qwen4-Max"], ["neon", "Neon (high)"]]) {
    const sub = await callPipe({
      action: "submit_note",
      run_id: "run_01",
      slot,
      model,
      summary: `Review from ${slot}`,
      findings: [],
    });
    assert.equal(sub.isError, false);
  }
  const blindRead = await callPipe({ action: "read_billboard", run_id: "run_01" });
  assert.equal(blindRead.isError, true);
  assert.match(blindRead.text, /opus/i);

  // 4th slot unlocks the billboard
  const subOpus = await callPipe({
    action: "submit_note",
    run_id: "run_01",
    slot: "opus",
    model: "Opus 5.5 (xhigh)",
    summary: "Opus independent review",
    findings: [],
  });
  assert.equal(subOpus.isError, false);
  assert.equal(JSON.parse(subOpus.text).allLocked, true);

  const unlocked = JSON.parse((await callPipe({ action: "read_billboard", run_id: "run_01" })).text);
  assert.ok(unlocked.notes.glm && unlocked.notes.qwen && unlocked.notes.neon && unlocked.notes.opus);
  assert.equal(unlocked.findings[0].id, "glm-1");

  // Approving push while omitting blocking finding glm-1 MUST fail!
  const skipBlocker = await callPipe({
    action: "submit_verdict",
    run_id: "run_01",
    summary: "Tried to skip blocker",
    decisions: [],
    approve_push: true,
  });
  assert.equal(skipBlocker.isError, true);

  // Accepting blocker glm-1 without approve_push succeeds
  const verdict = await callPipe({
    action: "submit_verdict",
    run_id: "run_01",
    summary: "1 blocking issue to patch",
    decisions: [{
      id: "glm-1",
      decision: "accept",
      rationale: "Confirmed in diff",
      hasEvidence: true,
    }],
    approve_push: false,
  });
  assert.equal(verdict.isError, false);

  // Patch cycle hard cap: 1 and 2 succeed, 3rd escalates permanently!
  assert.equal((await callPipe({ action: "start_patch_cycle", run_id: "run_01", reason: "Fix blocker 1" })).isError, false);
  assert.equal((await callPipe({ action: "start_patch_cycle", run_id: "run_01", reason: "Fix blocker 2" })).isError, false);
  const third = await callPipe({ action: "start_patch_cycle", run_id: "run_01", reason: "Still blocked", blockers: ["src/a/index.js:1"] });
  assert.equal(third.isError, true);
  assert.equal(JSON.parse((await callPipe({ action: "status", run_id: "run_01" })).text).status, "escalated");

  // Escalation is irreversible: subsequent verdict is refused
  const postEscalation = await callPipe({
    action: "submit_verdict",
    run_id: "run_01",
    summary: "Cannot override escalation",
    decisions: [],
    approve_push: true,
  });
  assert.equal(postEscalation.isError, true);

  // Unset preset back to null
  const unset = await callPipe({ action: "set_preset", preset: "none" });
  assert.equal(unset.isError, false);
  assert.equal(JSON.parse(unset.text).preset, null);
});

test("bin/hub.js presets command lists presets and prints a preset guide", () => {
  const list = spawnSync(process.execPath, [join(HUB_ROOT, "bin/hub.js"), "presets"], { encoding: "utf8" });
  assert.equal(list.status, 0);
  assert.match(list.stdout, /low/i);
  assert.match(list.stdout, /medium/i);
  assert.match(list.stdout, /high/i);

  const high = spawnSync(process.execPath, [join(HUB_ROOT, "bin/hub.js"), "presets", "high"], { encoding: "utf8" });
  assert.equal(high.status, 0);
  assert.match(high.stdout, /High preset/i);
  assert.match(high.stdout, /blind billboard/i);
});
