import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HUB = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "hub.js");
const temp = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
};
const runCli = (args, { stateDir, config, input = "" } = {}) => spawnSync(process.execPath, [HUB, ...args], {
  encoding: "utf8",
  input,
  env: {
    ...process.env,
    AGENT_HUB_WINDOW: "0",
    ...(stateDir ? { AGENT_HUB_STATE_DIR: stateDir } : {}),
    ...(config ? { AGENT_HUB_CONFIG: config } : {}),
  },
});

test("stats CLI reports observed tool counts and incomplete legacy coverage", (t) => {
  const state = temp(t, "hub-cli-stats-");
  mkdirSync(join(state, "logs"), { recursive: true });
  const now = Date.now();
  const entries = [
    { id: "c1", at: new Date(now - 1000).toISOString(), caller: "claude", agent: "codex", ms: 1200, exitCode: 0, outputChars: 50, toolCounts: { v: 1, hub: 2, other: 3, unknown: 1 } },
    { id: "c2", at: new Date(now - 2000).toISOString(), caller: "claude", agent: "claude", ms: 500, failed: true, outputChars: 10, prompt: "SECRET PROMPT" },
  ];
  writeFileSync(join(state, "logs", "calls.jsonl"), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const json = runCli(["stats", "--since", "24h", "--json"], { stateDir: state });
  assert.equal(json.status, 0, json.stderr);
  const summary = JSON.parse(json.stdout);
  assert.equal(summary.calls, 2);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.toolCounts, { hub: 2, other: 3, unknown: 1 });
  assert.equal(summary.coverage.callsWithToolCounts, 1);
  assert.equal(summary.coverage.callsWithoutToolCounts, 1);
  assert.equal(summary.coverage.complete, false);
  assert.equal(summary.byAgent.codex.toolCounts.other, 3);
  assert.equal(json.stdout.includes("SECRET PROMPT"), false);
  const text = runCli(["stats", "--since", "24h"], { stateDir: state });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /not machine-wide tool usage/i);
  assert.match(text.stdout, /Tools \(observed\): hub 2 \| other 3 \| unknown 1/);
  const invalid = runCli(["stats", "--since", "yesterday"], { stateDir: state });
  assert.notEqual(invalid.status, 0);
});

/** The shipped agent config with every command replaced, so a test does not depend on the agents installed here. */
function writeAgentConfig(file, command) {
  const config = JSON.parse(readFileSync(join(dirname(HUB), "..", "agents.config.json"), "utf8"));
  for (const agent of Object.values(config.agents)) if (agent.command) agent.command = command;
  writeFileSync(file, JSON.stringify(config));
  return file;
}

test("presets CLI exports, validates and explicitly applies a portable preset", (t) => {
  const state = temp(t, "hub-cli-presets-");
  const file = join(state, "portable.json");
  const config = writeAgentConfig(join(state, "agents.json"), "node");
  const missing = writeAgentConfig(join(state, "agents-missing.json"), "agent-hub-test-missing-command");
  const exported = runCli(["presets", "export"], { stateDir: state, config });
  assert.equal(exported.status, 0, exported.stderr);
  const document = JSON.parse(exported.stdout);
  assert.equal(document.version, 1);
  assert.equal(document.preset, null);
  assert.equal(Object.keys(document.overrides).length, 12);
  document.preset = "medium";
  document.overrides.worker = { agent: "deepseek", alibaba: true, effort: "high" };
  writeFileSync(file, JSON.stringify(document));
  const blocked = runCli(["presets", "validate", file], { stateDir: state, config: missing });
  assert.equal(blocked.status, 1, "agents that are not installed block the import");
  assert.match(blocked.stdout, /command "agent-hub-test-missing-command" for agent "deepseek" was not found on PATH/);
  assert.match(blocked.stdout, /Import blocked\./);
  const validated = runCli(["presets", "validate", file], { stateDir: state, config });
  assert.equal(validated.status, 0, validated.stdout + validated.stderr);
  assert.match(validated.stdout, /Preset: unset -> medium/);
  assert.match(validated.stdout, /Import allowed\./);
  assert.equal(existsSync(join(state, "local", "harness-hub.json")), false, "validation writes nothing");
  const dry = runCli(["presets", "import", file, "--dry-run"], { stateDir: state, config });
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(existsSync(join(state, "local", "harness-hub.json")), false, "dry-run writes nothing");
  const apply = runCli(["presets", "import", file, "--apply"], { stateDir: state, config });
  assert.equal(apply.status, 0, apply.stdout + apply.stderr);
  const saved = JSON.parse(readFileSync(join(state, "local", "harness-hub.json"), "utf8"));
  assert.equal(saved.preset, "medium");
  assert.deepEqual(saved.presetWorker, { agent: "deepseek", alibaba: true, effort: "high" });
  assert.equal(saved.theme, "system", "unrelated settings keep their defaults");
  const ambiguous = runCli(["presets", "import", file], { stateDir: state, config });
  assert.equal(ambiguous.status, 2, "neither --dry-run nor --apply is refused");
});

test("ask --dry-run previews a concrete delegation without writing state or exposing the prompt", (t) => {
  const state = temp(t, "hub-cli-dry-state-");
  const work = temp(t, "hub-cli-dry-work-");
  const config = join(state, "config.json");
  writeFileSync(config, JSON.stringify({
    maxInFlight: 3,
    includeSharedSkills: false,
    agents: {
      fake: {
        enabled: true, command: "node", args: ["{mode}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
      },
    },
  }));
  const dry = runCli(["ask", "fake", "SECRET TASK TEXT", "--cwd", work, "--dry-run", "--json"], { stateDir: state, config });
  assert.equal(dry.status, 0, dry.stderr);
  const preview = JSON.parse(dry.stdout);
  assert.equal(preview.agent, "fake");
  assert.equal(preview.routeKind, "native");
  assert.equal(preview.role, "implementor");
  assert.equal(preview.access, "can edit");
  assert.equal(preview.ready, true);
  assert.equal(preview.willExecute, false);
  assert.equal(dry.stdout.includes("SECRET TASK TEXT"), false);
  assert.equal(existsSync(join(state, "run")), false);
  assert.equal(existsSync(join(state, "logs")), false);
  const readOnly = runCli(["ask", "fake", "read files", "--role", "debloater", "--read-only", "--dry-run", "--json"], { stateDir: state, config });
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.equal(JSON.parse(readOnly.stdout).access, "read-only");
});

test("approval gates apply to CLI dry-run and refuse non-interactive confirmations", (t) => {
  const state = temp(t, "hub-cli-gate-state-");
  const work = temp(t, "hub-cli-gate-work-");
  const config = join(state, "config.json");
  writeFileSync(config, JSON.stringify({
    maxInFlight: 3,
    includeSharedSkills: false,
    approvalGates: { edit: { default: "confirm", roles: { debloater: "deny" } } },
    agents: {
      fake: {
        enabled: true, command: "node", args: ["{mode}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
      },
    },
  }));
  const preview = runCli(["ask", "fake", "change files", "--cwd", work, "--dry-run", "--json"], { stateDir: state, config });
  assert.equal(preview.status, 0, preview.stderr);
  const data = JSON.parse(preview.stdout);
  assert.equal(data.ready, true);
  assert.equal(data.requiresApproval, true);
  assert.equal(data.policy.decision, "confirm");
  const readOnly = runCli(["ask", "fake", "review", "--cwd", work, "--read-only", "--dry-run", "--json"], { stateDir: state, config });
  assert.equal(JSON.parse(readOnly.stdout).policy.decision, "allow");
  assert.equal(JSON.parse(readOnly.stdout).requiresApproval, false);
  const denied = runCli(["ask", "fake", "change files", "--role", "debloater", "--cwd", work, "--dry-run", "--json"], { stateDir: state, config });
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stdout).ready, false);
  assert.equal(JSON.parse(denied.stdout).policy.reasonCode, "policy_denied");
  const refused = runCli(["ask", "fake", "change files", "--cwd", work], { stateDir: state, config });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /approval_required:/);
  assert.match(refused.stderr, /requires interactive approval/i);
  assert.equal(existsSync(join(state, "logs")), false);
  writeFileSync(config, JSON.stringify({
    approvalGates: { edit: { default: "sometimes" } },
    agents: { fake: { enabled: true, command: "node", args: ["{mode}"], modeArgs: { edit: ["--rw"], read: ["--ro"] } } },
  }));
  const invalid = runCli(["ask", "fake", "change files", "--cwd", work, "--dry-run", "--json"], { stateDir: state, config });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).policy.reasonCode, "invalid_policy");
});

test("the dry run names switched-off actions, named files and estimated tokens, but never the task", (t) => {
  const state = temp(t, "hub-cli-estimate-state-");
  const work = temp(t, "hub-cli-estimate-work-");
  writeFileSync(join(work, "notes.md"), "x".repeat(4000));
  const config = join(state, "config.json");
  writeFileSync(config, JSON.stringify({
    includeSharedSkills: false, helperTools: ["find_files"],
    approvalGates: { network: "deny", push: "confirm" },
    agents: {
      fake: { enabled: true, command: "node", responseFormat: "claude", args: ["{mode}"], modeArgs: { edit: ["--rw"], read: ["--ro"] } },
      other: { enabled: true, command: "node", args: ["{mode}"], modeArgs: { edit: ["--rw"], read: ["--ro"] } },
    },
  }));
  const dry = (...args) => runCli(["ask", ...args, "--cwd", work, "--dry-run"], { stateDir: state, config });
  const json = dry("fake", "SECRET change in notes.md", "--json");
  assert.equal(json.status, 0, json.stderr);
  const data = JSON.parse(json.stdout);
  assert.deepEqual(data.actions, { blocked: ["network", "push"], ask: ["push"] });
  assert.equal(data.estimate.taskTokens, 7);
  assert.ok(data.estimate.notesTokens > 50, String(data.estimate.notesTokens));
  assert.deepEqual(data.estimate.files, [{ path: "notes.md", tokens: 1000 }]);
  const text = dry("fake", "SECRET change in notes.md");
  assert.match(text.stdout, /^Switched off: network$/m);
  assert.match(text.stdout, /^Asked first at a terminal, otherwise off: push$/m);
  assert.match(text.stdout, /^Files named in the task \(estimated tokens\): notes\.md \(1000\)$/m);
  assert.equal((json.stdout + text.stdout).includes("SECRET"), false);
  const refused = dry("other", "change it");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /other has no way to switch off network access/);
  assert.deepEqual(readdirSync(state), ["config.json"], "a dry run writes nothing");
});

test("stats --computer counts the chat logs of the home folder it runs in", (t) => {
  const home = temp(t, "hub-cli-computer-");
  mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
  writeFileSync(join(home, ".claude", "projects", "p", "c.jsonl"), JSON.stringify({
    type: "assistant", timestamp: new Date().toISOString(),
    message: { content: [{ type: "tool_use", id: "1", name: "Read", input: { file_path: "SECRET" } }, { type: "tool_use", id: "2", name: "mcp__agent-hub__find_files" }] },
  }) + "\n");
  const run = (...args) => spawnSync(process.execPath, [HUB, "stats", "--computer", ...args], {
    encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", DSH_HOME: "", AGENT_HUB_STATE_DIR: home, AGENT_HUB_WINDOW: "0" },
  });
  const json = run("--json");
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.since, "7d", "every log on the computer would take too long");
  assert.deepEqual(report.harnesses.map((entry) => [entry.id, entry.status]), [["claude", "ok"], ["codex", "missing"], ["antigravity", "missing"], ["deepseek", "missing"]]);
  assert.deepEqual(report.harnesses[0].toolCalls, { hub: 1, other: 1, unknown: 0 });
  assert.equal(json.stdout.includes("SECRET"), false);
  assert.match(run("--since", "24h").stdout, /range: 24h/);
  assert.equal(run("--since", "yesterday").status, 1);
  assert.equal(run("everything").status, 2);
});

test("a missing CLI option value is rejected before it can consume --dry-run", (t) => {
  const state = temp(t, "hub-cli-parse-state-");
  const work = temp(t, "hub-cli-parse-work-");
  const config = join(state, "config.json");
  writeFileSync(config, JSON.stringify({
    maxInFlight: 3,
    includeSharedSkills: false,
    agents: {
      fake: {
        enabled: true, command: "node", args: ["{mode}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
      },
    },
  }));
  for (const args of [
    ["ask", "fake", "sample", "--as", "--dry-run", "--json"],
    ["ask", "fake", "sample", "--cwd", "--dry-run", "--json"],
    ["ask", "fake", "sample", "--skills", "--dry-run", "--json"],
    ["ask", "fake", "sample", "--timeout", "--dry-run", "--json"],
  ]) {
    const result = runCli(args, { stateDir: state, config });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /Missing value for --/);
    assert.equal(result.stdout, "");
  }
  assert.equal(existsSync(join(state, "logs")), false, "nothing was delegated");
  assert.equal(existsSync(join(state, "run")), false, "no slot or route was prepared");
});
