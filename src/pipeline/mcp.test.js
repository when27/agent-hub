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

test("runs of parts are offered only where the user switched them on, and a read-only chat can only look", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "hub-parts-state-"));
  const savedConfig = process.env.AGENT_HUB_CONFIG;
  t.after(() => {
    if (savedConfig === undefined) delete process.env.AGENT_HUB_CONFIG;
    else process.env.AGENT_HUB_CONFIG = savedConfig;
    rmSync(folder, { recursive: true, force: true });
  });
  const project = join(folder, "project");
  mkdirSync(project);
  initGitRepo(project);
  mkdirSync(join(folder, "local"));
  writeFileSync(join(folder, "local", "harness-hub.json"), JSON.stringify({ preset: "medium" }));
  process.env.AGENT_HUB_CONFIG = join(folder, "config.json");
  const connect = async (workerChain, options) => {
    writeFileSync(process.env.AGENT_HUB_CONFIG, JSON.stringify({ workerChain, agents: { codex: { enabled: true, command: "no-such-agent", args: [] } } }));
    const client = await connectHub(t, { stateDir: folder, ...options });
    const tool = (await client.listTools()).tools.find(({ name }) => name === "pipeline");
    const actions = (tool?.inputSchema.properties.action.enum ?? []).filter((name) => name.startsWith("parts_"));
    const call = async (args) => {
      const { isError = false, content: [{ text }] } = await client.callTool({ name: "pipeline", arguments: args });
      return { isError, text };
    };
    return { client, tool, actions, call };
  };
  for (const workerChain of [undefined, { enabled: false }, { enabled: "true" }, true]) {
    const { tool, actions, client } = await connect(workerChain);
    assert.deepEqual([actions, tool.inputSchema.properties.parts], [[], undefined], JSON.stringify(workerChain));
    assert.doesNotMatch(tool.description + client.getInstructions(), /parts_/);
  }
  assert.equal((await connect({ enabled: true }, { depth: 1 })).tool, undefined, "a helper cannot start more helpers this way");
  const { actions, tool, client, call } = await connect({ enabled: true });
  assert.deepEqual(actions, ["parts_start", "parts_run", "parts_land", "parts_status", "parts_end"]);
  assert.match(tool.description, /parts_start makes the copies/);
  assert.match(client.getInstructions(), /"action":"parts_start"/);
  assert.match((await call({ action: "preset_info" })).text, /parts_start/);
  const listed = await call({ action: "parts_status", cwd: project });
  assert.deepEqual([listed.isError, JSON.parse(listed.text).runs], [false, []]);
  const parts = [{ name: "api", task: "Build it" }];
  const refused = await call({ action: "parts_start", cwd: project, parts });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /The run cannot start/);
  assert.equal((await call({ action: "parts_start", cwd: project, parts: [{ ...parts[0], owner: "x" }] })).isError, true);
  const reader = await connect({ enabled: true }, { readOnly: true });
  assert.equal((await reader.call({ action: "parts_status", cwd: project })).isError, false);
  for (const action of ["parts_start", "parts_run", "parts_land", "parts_end"]) {
    const { isError, text } = await reader.call({ action, cwd: project, run_id: "x", parts });
    assert.ok(isError && /read-only/i.test(text), `${action}: ${text}`);
  }
});

test("pipeline tool is registered in full mode depth 0 only (skills-only and depth>=1 tested separately) and ask_panel exposes blind_billboard", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-pipe-state-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const fullClient = await connectHub(t, { mode: "full", depth: 0, stateDir });
  const { tools } = await fullClient.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes("pipeline"), "full mode exposes pipeline");
  const pipelineTool = tools.find((tool) => tool.name === "pipeline");
  assert.equal(pipelineTool?.inputSchema?.properties?.diff_text, undefined, "production compile must not expose diff_text bypass");
  const actions = pipelineTool?.inputSchema?.properties?.action?.enum ?? [];
  assert.ok(actions.includes("preflight"), "preflight action is exposed");
  for (const field of ["test_writer", "debloater"]) {
    assert.ok(pipelineTool?.inputSchema?.properties?.[field], `pipeline exposes ${field} override`);
  }
  for (const role of ["test-writer", "debloater"]) {
    const askTool = tools.find((tool) => tool.name === "ask_codex");
    assert.ok(askTool?.inputSchema?.properties?.role?.enum?.includes(role), `ask_* accepts role ${role}`);
    assert.ok(askTool?.inputSchema?.properties?.timeout_sec, "ask_* timeout schema is present");
  }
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
  assert.equal(initPayload.workerLimit, 6);
  assert.equal(initPayload.activeWorkerCount, 2);
  assert.deepEqual(initPayload.activeWorkerIds, ["worker_01", "worker_02"]);
  assert.deepEqual(initPayload.unassignedWorkerIds, ["worker_03", "worker_04", "worker_05", "worker_06"]);

  // Overlapping lock acquisition is refused
  const conflict = await callPipe({
    action: "lock_acquire",
    run_id: "run_01",
    worker_id: "worker_03",
    paths: ["src/a/sub"],
  });
  assert.equal(conflict.isError, true);
  const afterConflict = JSON.parse((await callPipe({ action: "status", run_id: "run_01" })).text);
  assert.equal(afterConflict.activeWorkerCount, 2);
  assert.equal(afterConflict.workers.worker_03.status, "unassigned");
  assert.ok(afterConflict.unassignedWorkerIds.includes("worker_03"));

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
    model: "Opus (xhigh)",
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

  // A second run: the approval asks for the debloat step, and only that step clears the push.
  assert.equal((await callPipe({
    action: "init", run_id: "run_02", preset: "high", task_spec: "Small follow-up",
    assignments: [{ workerId: "worker_01", paths: ["src/b"], task: "B" }],
  })).isError, false);
  mkdirSync(join(projectDir, "src", "b"), { recursive: true });
  writeFileSync(join(projectDir, "src", "b", "index.js"), "export const b = 2;\n");
  for (const args of [
    { action: "submit_report", worker_id: "worker_01", files_touched: ["src/b/index.js"] },
    { action: "compile", compiled_brief: "Checked." },
    ...["glm", "qwen", "neon", "opus"].map((slot) => ({ action: "submit_note", slot, model: slot, summary: "ok", findings: [] })),
  ]) {
    const step = await callPipe({ run_id: "run_02", ...args });
    assert.equal(step.isError, false, step.text);
  }
  const approved = await callPipe({
    action: "submit_verdict", run_id: "run_02", summary: "Good.", decisions: [], approve_push: true,
  });
  assert.equal(approved.isError, false, approved.text);
  assert.equal(JSON.parse(approved.text).stage, "debloat");
  assert.match(JSON.parse(approved.text).next, /submit_debloat/);
  const unverified = await callPipe({
    action: "submit_debloat", run_id: "run_02", summary: "Removed a helper", files_touched: ["src/b/index.js"],
  });
  assert.equal(unverified.isError, true);
  const cleared = await callPipe({
    action: "submit_debloat", run_id: "run_02", summary: "Removed a helper", files_touched: ["src/b/index.js"],
    commands: [{ command: "npm test", exitCode: 0 }],
  });
  assert.equal(cleared.isError, false, cleared.text);
  assert.equal(JSON.parse((await callPipe({ action: "status", run_id: "run_02" })).text).stage, "ready_to_push");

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

test("pipeline MCP preflight uses saved dynamic presets and specialist overrides", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-pipe-preflight-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const client = await connectHub(t, { mode: "full", depth: 0, stateDir });
  const callPipe = async (args) => {
    const res = await client.callTool({ name: "pipeline", arguments: args });
    return { isError: Boolean(res.isError), text: res.content[0].text };
  };

  const unset = await callPipe({ action: "preflight" });
  assert.equal(unset.isError, false);
  const unsetData = JSON.parse(unset.text);
  assert.equal(unsetData.ok, false);
  assert.equal(unsetData.preset, null);
  assert.match(unsetData.blockers.join(" "), /No preset selected/i);

  const saved = await callPipe({
    action: "set_preset",
    preset: "medium",
    test_writer: { agent: "deepseek", alibaba: true, effort: "high", label: "Focused Writer" },
    debloater: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Swole Hunter" },
  });
  assert.equal(saved.isError, false, saved.text);
  const savedData = JSON.parse(saved.text);
  assert.deepEqual(savedData.presetTestWriter, {
    agent: "deepseek", alibaba: true, effort: "high", label: "Focused Writer",
  });
  assert.deepEqual(savedData.presetDebloater, {
    agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Swole Hunter",
  });
  assert.match(savedData.guide, /up to 6 workers as needed/i);
  assert.match(savedData.guide, /test-writer.*debloater/i);

  const preflight = await callPipe({ action: "preflight" });
  assert.equal(preflight.isError, false, preflight.text);
  const data = JSON.parse(preflight.text);
  assert.equal(data.preset, "medium");
  assert.equal(data.workerLimit, 6);
  assert.equal(typeof data.ok, "boolean");
  assert.ok(Array.isArray(data.blockers));
  assert.ok(Array.isArray(data.warnings));
  const byRole = new Map(data.roles.map((entry) => [entry.role, entry]));
  assert.equal(byRole.get("worker").agent, "deepseek");
  assert.equal(byRole.get("worker").alibaba, true);
  assert.equal(byRole.get("test-writer").agent, "deepseek");
  assert.equal(byRole.get("test-writer").settingKey, "presetTestWriter");
  assert.equal(byRole.get("debloater").agent, "codex");
  assert.equal(byRole.get("debloater").model, "gpt-6.3-astra");
  assert.equal(byRole.get("debloater").settingKey, "presetDebloater");

  // Preflight is read-only: it may be called from a read-only full connection.
  const readOnlyClient = await connectHub(t, { mode: "full", depth: 0, readOnly: true, stateDir });
  const ro = await readOnlyClient.callTool({ name: "pipeline", arguments: { action: "preflight" } });
  assert.equal(Boolean(ro.isError), false, ro.content[0].text);
  assert.equal(JSON.parse(ro.content[0].text).preset, "medium");
});
