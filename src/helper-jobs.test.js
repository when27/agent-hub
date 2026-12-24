import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HUB_ROOT, loadConfig } from "./config.js";
import { apply as applyDeepSeekSkills } from "../dsh/skills.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { HELPER_JOBS_LIMIT, helperJobsError, helperJobsGuide, readHelperJobsGuide } from "./helper-jobs.js";
import { createHubServer } from "./hub-server.js";
import { clearFileIndexes } from "./file-index.js";
import { delegationGuide, purposeGuide, helperSkillsNote, skillContext } from "./skill-context.js";
import { hookOutput } from "./skill-hooks.js";

const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));

function baseConfig(jobs) {
  return {
    agents: {
      gemini: { enabled: true, provider: "gemini", title: "Gemini", model: "gemini-3.5-flash-lite" },
      deepseek: {
        enabled: true,
        title: "DeepSeek",
        args: ["{mode}", "{effort}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
        effortArgs: ["--effort", "{effort}"],
        efforts: ["low", "high", "max"],
        alibaba: {
          model: "alibaba-model",
          args: ["{mode}", "{effort}"],
          effortArgs: ["--effort", "{effort}"],
          efforts: ["low", "medium", "high", "max"],
        },
      },
      antigravity: {
        enabled: true,
        title: "Antigravity",
        args: ["{mode}", "{model}", "{effort}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
        modelArgs: ["--model", "{model}"],
        effortArgs: ["--effort", "{effort}"],
        efforts: ["low", "high"],
      },
      plain: { enabled: true, title: "Plain", args: [], modeArgs: {} },
    },
    jobs,
  };
}

function withEnv(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function textOf(result) {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

async function connectHub(t, options = {}) {
  const hub = await createHubServer({ registerAgentTools: () => {}, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "helper-jobs-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.server.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
    clearFileIndexes();
  });
  return { ...hub, client };
}

async function withServer({ base, configPath, caller }, fn) {
  const client = new Client({ name: "helper-jobs-stdio-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(HUB_ROOT, "src", "server.js")],
    cwd: base,
    env: {
      AGENT_HUB_CONFIG: configPath,
      AGENT_HUB_CALLER: caller,
      AGENT_HUB_STATE_DIR: base,
      AGENT_HUB_MANAGER_PROBE: "1",
      ...(process.platform === "win32" ? { PATHEXT: process.env.PATHEXT } : {}),
    },
  }));
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function configAtLength(target) {
  const names = ["job-0", "job-1", "job-2", "job-3", "job-4"];
  const jobs = Object.fromEntries(names.map((name) => [name, { use: "x", agent: "gemini" }]));
  let remaining = target - helperJobsGuide(baseConfig(jobs)).length;
  for (const name of names) {
    const extra = Math.min(99, remaining);
    jobs[name].use = "x".repeat(1 + extra);
    remaining -= extra;
  }
  assert.equal(remaining, 0, `could not build a ${target}-character table`);
  const config = baseConfig(jobs);
  if (target <= HELPER_JOBS_LIMIT) assert.equal(helperJobsGuide(config).length, target);
  return config;
}

test("the shipped job table is valid and fits inside the 700 character limit", () => {
  assert.equal(helperJobsError(shipped), undefined);
  const text = helperJobsGuide(shipped);
  assert.ok(text);
  assert.ok(text.length <= HELPER_JOBS_LIMIT, `text is ${text.length} characters`);
  assert.ok(text.startsWith("[agent-hub helper jobs] "));
  assert.match(text, /^- find \(Find or explain code\): ask_gemini$/m);
  assert.match(text, /^- implement \(Write or change code\): ask_deepseek \{"alibaba":true,"effort":"max"\}$/m);
  assert.match(text, /^- small-edit \(A small, clearly described change\): ask_deepseek \{"alibaba":true,"effort":"low"\}$/m);
  assert.match(
    text,
    /^- second-opinion \(Review a plan, or audit a finished change\): ask_antigravity \{"model":"gemini-4-neon-high","effort":"high","read_only":true\}$/m,
  );
});

test("a missing or empty job table produces no guide and no error", () => {
  for (const config of [{ agents: shipped.agents }, { agents: shipped.agents, jobs: {} }, {}, null]) {
    assert.equal(helperJobsError(config), undefined);
    assert.equal(helperJobsGuide(config), undefined);
  }
  assert.equal(readHelperJobsGuide({}), undefined);
});

test("top-level job table mistakes name the limits and invalid names", () => {
  const agents = baseConfig().agents;
  for (const jobs of [null, [], "find", true, 2]) {
    assert.match(
      helperJobsError({ agents, jobs }),
      /^jobs in agents\.config\.json must be an object whose keys are job names\.$/,
    );
  }
  const tooMany = Object.fromEntries(
    Array.from({ length: 7 }, (_, index) => [`job-${index}`, { use: "Find code", agent: "gemini" }]),
  );
  assert.match(helperJobsError({ agents, jobs: tooMany }), /7 jobs; use at most 6\./);
  for (const name of ["Bad", "1job", "has_under", "a".repeat(31), ""]) {
    const error = helperJobsError({ agents, jobs: { [name]: { use: "Find code", agent: "gemini" } } });
    assert.match(error, /has invalid job name /);
    assert.match(error, /1 to 30 lowercase letters, digits or hyphens, starting with a letter/);
  }
  assert.match(
    helperJobsError({ agents, jobs: { find: [] } }),
    /job "find" in agents\.config\.json must be an object\./,
  );
});

test("each job field rejects bad values with the job name and allowed values", () => {
  const cases = [
    {
      label: "unknown key",
      job: { use: "Write code", agent: "deepseek", effort: "low", readonly: true },
      pattern: /job "edit" in agents\.config\.json has unknown key "readonly"\. Allowed keys: use, agent, model, effort, alibaba, readOnly\./,
    },
    {
      label: "missing use",
      job: { agent: "deepseek" },
      pattern: /job "edit" in agents\.config\.json needs "use": one line of 1 to 100 characters without control characters\./,
    },
    ...[
      ["empty use", ""],
      ["blank use", "   "],
      ["long use", "x".repeat(101)],
      ["use with newline", "line\nbreak"],
      ["use with tab", "tab\tcharacter"],
      ["use with control character", "nul\u0000character"],
      ["use with unicode line separator", "line\u2028break"],
      ["non-string use", 42],
    ].map(([label, value]) => ({
      label,
      job: { use: value, agent: "deepseek" },
      pattern: /job "edit" in agents\.config\.json has invalid use .*Use one line of 1 to 100 characters without control characters\./,
    })),
    {
      label: "missing agent",
      job: { use: "Write code" },
      pattern: /job "edit" in agents\.config\.json needs "agent"\. Use an agent from agents\.config\.json: gemini, deepseek, antigravity, plain\./,
    },
    {
      label: "constructor is not an agent",
      job: { use: "Write code", agent: "constructor" },
      pattern: /job "edit" in agents\.config\.json has invalid agent "constructor"\. Use an agent from agents\.config\.json: gemini, deepseek, antigravity, plain\./,
    },
    {
      label: "unknown agent",
      job: { use: "Write code", agent: "missing" },
      pattern: /job "edit" in agents\.config\.json has invalid agent "missing"\. Use an agent from agents\.config\.json: gemini, deepseek, antigravity, plain\./,
    },
    {
      label: "non-string agent",
      job: { use: "Write code", agent: 42 },
      pattern: /job "edit" in agents\.config\.json has invalid agent .*Use an agent from agents\.config\.json: gemini, deepseek, antigravity, plain\./,
    },
    {
      label: "non-boolean alibaba",
      job: { use: "Write code", agent: "deepseek", alibaba: "true" },
      pattern: /job "edit" in agents\.config\.json has invalid alibaba .*Use true or false\./,
    },
    {
      label: "alibaba on an agent without a block",
      job: { use: "Write code", agent: "antigravity", alibaba: true },
      pattern: /job "edit" in agents\.config\.json sets alibaba true, but agent "antigravity" has no alibaba block\. Agents with alibaba: deepseek\./,
    },
    {
      label: "native effort from the Alibaba list",
      job: { use: "Write code", agent: "deepseek", effort: "medium" },
      pattern: /job "edit" in agents\.config\.json has invalid effort "medium"\. Agent "deepseek" allows: low, high, max\.$/,
    },
    {
      label: "Alibaba effort outside its list",
      job: { use: "Write code", agent: "deepseek", alibaba: true, effort: "xhigh" },
      pattern: /job "edit" in agents\.config\.json has invalid effort "xhigh"\. Agent "deepseek" allows: low, medium, high, max\.$/,
    },
    {
      label: "non-string effort",
      job: { use: "Write code", agent: "deepseek", effort: 1 },
      pattern: /job "edit" in agents\.config\.json has invalid effort .*Agent "deepseek" allows: low, high, max\.$/,
    },
    {
      label: "effort on an agent without effort support",
      job: { use: "Find code", agent: "plain", effort: "low" },
      pattern: /job "edit" in agents\.config\.json uses effort "low", but agent "plain" has no effort setting\.$/,
    },
    ...[
      ["empty model", ""],
      ["model with whitespace", "has space"],
      ["model with control character", "bad\u0000model"],
      ["long model", "m".repeat(101)],
      ["non-string model", 42],
    ].map(([label, value]) => ({
      label,
      job: { use: "Review", agent: "antigravity", model: value },
      pattern: /job "edit" in agents\.config\.json has invalid model .*Use a non-empty string up to 100 characters without whitespace or control characters\.$/,
    })),
    {
      label: "Gemini model outside the allowlist",
      job: { use: "Find code", agent: "gemini", model: "not-an-allowed-model" },
      pattern: /job "edit" in agents\.config\.json has invalid model "not-an-allowed-model" for the Gemini reader\. Allowed models: .+\.$/,
    },
    {
      label: "model on an agent without modelArgs",
      job: { use: "Write code", agent: "deepseek", model: "some-model" },
      pattern: /job "edit" in agents\.config\.json sets model "some-model", but agent "deepseek" has no model option\.$/,
    },
    {
      label: "non-boolean readOnly",
      job: { use: "Write code", agent: "deepseek", readOnly: "true" },
      pattern: /job "edit" in agents\.config\.json has invalid readOnly .*Use true or false\.$/,
    },
    {
      label: "readOnly on an agent without a read-only mode",
      job: { use: "Find code", agent: "plain", readOnly: true },
      pattern: /job "edit" in agents\.config\.json sets readOnly true, but agent "plain" has no read-only mode\.$/,
    },
  ];

  for (const entry of cases) {
    const config = baseConfig({ edit: entry.job });
    const error = helperJobsError(config);
    assert.ok(error, entry.label);
    assert.match(error, entry.pattern, entry.label);
    assert.ok(error.includes('job "edit"'), `${entry.label}: job name missing`);
    assert.equal(helperJobsGuide(config), undefined, `${entry.label}: invalid table must stay hidden`);
  }
});

test("valid route choices are accepted; medium needs alibaba and readOnly follows agent support", () => {
  const config = baseConfig({
    "native-low": { use: "Native", agent: "deepseek", effort: "low" },
    "alibaba-medium": { use: "Alibaba", agent: "deepseek", alibaba: true, effort: "medium" },
    review: { use: "Review", agent: "antigravity", model: "gemini-4-neon-high", effort: "high", readOnly: true },
    "gemini-model": { use: "Read", agent: "gemini", model: ALLOWED_MODELS[0], readOnly: true },
    "false-flags": { use: "Other", agent: "antigravity", alibaba: false, readOnly: false },
  });
  assert.equal(helperJobsError(config), undefined);
  const text = helperJobsGuide(config);
  assert.match(text, /^- native-low \(Native\): ask_deepseek \{"effort":"low"\}$/m);
  assert.match(text, /^- alibaba-medium \(Alibaba\): ask_deepseek \{"alibaba":true,"effort":"medium"\}$/m);
  assert.match(text, /^- review \(Review\): ask_antigravity \{"model":"gemini-4-neon-high","effort":"high","read_only":true\}$/m);
  assert.match(text, new RegExp(`^- gemini-model \\(Read\\): ask_gemini \\{"model":${JSON.stringify(ALLOWED_MODELS[0])}\\}$`, "m"));
  assert.match(text, /^- false-flags \(Other\): ask_antigravity$/m);
});

test("the full job text is limited to 700 characters with every job included", () => {
  const jobs = Object.fromEntries(
    Array.from({ length: 5 }, (_, index) => [`job-${index}`, { use: "x".repeat(100), agent: "gemini" }]),
  );
  const config = baseConfig(jobs);
  assert.match(
    helperJobsError(config),
    /makes \d+ characters of helper job text; the limit is 700\. Shorten use or remove a job\./,
  );
  assert.equal(helperJobsGuide(config), undefined);
});

test("error messages quote bounded values instead of echoing the whole setting", () => {
  const huge = "x".repeat(5000);
  const useError = helperJobsError(baseConfig({ edit: { use: huge, agent: "deepseek" } }));
  assert.ok(useError.includes("…"));
  assert.ok(useError.length < 400, `use error is ${useError.length} characters`);
  assert.ok(!useError.includes(huge));
  const agentError = helperJobsError({ agents: {}, jobs: { edit: { use: "Write code", agent: huge } } });
  assert.ok(agentError.includes("…"));
  assert.ok(agentError.length < 400, `agent error is ${agentError.length} characters`);
  assert.ok(!agentError.includes(huge));
  const nameError = helperJobsError({ agents: baseConfig().agents, jobs: { [huge]: { use: "Write code", agent: "gemini" } } });
  assert.ok(nameError.includes("…"));
  assert.ok(nameError.length < 400, `name error is ${nameError.length} characters`);
  assert.ok(!nameError.includes(huge));
  const longAgent = "a".repeat(5000);
  const agentNameError = helperJobsError({
    agents: { [longAgent]: { enabled: true } },
    jobs: { edit: { use: "Write code", agent: longAgent, alibaba: true } },
  });
  assert.ok(agentNameError.includes("…"));
  assert.ok(agentNameError.length < 400, `long agent error is ${agentNameError.length} characters`);
  assert.ok(!agentNameError.includes(longAgent));
});

test("the guide leaves out disabled agents, the caller and uninstalled programs", () => {
  const jobs = {
    find: { use: "Find code", agent: "gemini" },
    edit: { use: "Write code", agent: "deepseek" },
  };
  const config = baseConfig(jobs);
  const byCaller = helperJobsGuide(config, { caller: "deepseek" });
  assert.match(byCaller, /^- find /m);
  assert.doesNotMatch(byCaller, /^- edit /m);
  assert.match(helperJobsGuide(config, { caller: "DEEPSEEK" }), /^- find /m);
  assert.match(helperJobsGuide(config, { caller: "gemini" }), /^- edit /m);
  assert.doesNotMatch(helperJobsGuide(config, { caller: "gemini" }), /^- find /m);

  const disabled = baseConfig(jobs);
  disabled.agents.deepseek.enabled = false;
  assert.equal(helperJobsError(disabled), undefined);
  assert.match(helperJobsGuide(disabled), /^- find /m);
  assert.doesNotMatch(helperJobsGuide(disabled), /^- edit /m);
  assert.equal(helperJobsGuide(disabled, { caller: "gemini" }), undefined);

  const installed = helperJobsGuide(config, { isInstalled: (agent, name) => name !== "gemini" });
  assert.doesNotMatch(installed, /^- find /m);
  assert.match(installed, /^- edit /m);
  assert.equal(helperJobsGuide(config, { isInstalled: () => false }), undefined);
  assert.equal(helperJobsGuide(config, { isInstalled: () => { throw new Error("boom"); } }), undefined);
});

test("the job helpers never throw on odd input", () => {
  const config = baseConfig({ find: { use: "Find code", agent: "gemini" } });
  for (const odd of [null, undefined, 42, "x", [], {}, { agents: null }, { agents: {}, jobs: null }, { agents: {}, jobs: { find: null } }]) {
    assert.doesNotThrow(() => helperJobsError(odd));
    assert.doesNotThrow(() => helperJobsGuide(odd));
  }
  assert.equal(helperJobsGuide(null), undefined);
  assert.equal(helperJobsGuide({ agents: null }), undefined);
  assert.match(helperJobsGuide(config, null), /^- find /m);
});

test("readHelperJobsGuide loads the config when none is given and survives broken or missing files", (t) => {
  const base = tempDir(t, "hub-helper-jobs-");
  const missing = join(base, "missing.json");
  const broken = join(base, "broken.json");
  const configPath = join(base, "agents.config.json");
  writeFileSync(broken, "{ not json");
  const config = baseConfig({ find: { use: "Find code", agent: "gemini" } });
  writeFileSync(configPath, JSON.stringify(config));
  const expected = helperJobsGuide(config);
  withEnv({ AGENT_HUB_CONFIG: missing }, () => {
    assert.equal(readHelperJobsGuide(undefined), undefined);
    assert.equal(readHelperJobsGuide(config), expected);
  });
  withEnv({ AGENT_HUB_CONFIG: broken }, () => {
    assert.equal(readHelperJobsGuide(undefined), undefined);
  });
  withEnv({ AGENT_HUB_CONFIG: configPath }, () => {
    assert.equal(readHelperJobsGuide(undefined), expected);
  });
});

test("main agents see the job guide in skillContext and hooks; helpers never see it", (t) => {
  const config = baseConfig({
    find: { use: "Find code", agent: "gemini" },
    edit: { use: "Write code", agent: "deepseek" },
  });
  const base = tempDir(t, "hub-helper-jobs-context-");
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify(config));
  const expected = helperJobsGuide(config);
  const clean = {
    AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_STATE_DIR: base, // not this computer's own preset
    AGENT_HUB_CALLER: undefined,
    AGENT_HUB_DEPTH: undefined,
    AGENT_HUB_MODE: undefined,
  };
  withEnv(clean, () => {
    for (const source of ["startup", "resume", "compact"]) {
      const text = skillContext(source, { config, findFiles: false });
      assert.ok(text.includes(`${delegationGuide}\n\n${purposeGuide}\n\n${expected}`), `${source}: guide must follow purposeGuide`);
      const hook = hookOutput({ hook_event_name: "SessionStart", source });
      assert.match(hook.hookSpecificOutput.additionalContext, /\[agent-hub helper jobs\]/, source);
    }
    assert.doesNotMatch(helperSkillsNote([], { findFiles: false }), /\[agent-hub helper jobs\]/);
    assert.doesNotMatch(helperSkillsNote([], { api: true }), /\[agent-hub helper jobs\]/);
  });
  const helperEnv = {
    AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_CALLER: undefined,
    AGENT_HUB_DEPTH: "1",
    AGENT_HUB_MODE: "skills-only",
    AGENT_HUB_SHARED_SKILLS: "1",
  };
  withEnv(helperEnv, () => {
    for (const source of ["startup", "resume", "compact"]) {
      assert.doesNotMatch(skillContext(source, { config, findFiles: false }), /\[agent-hub helper jobs\]/, source);
    }
    assert.deepEqual(hookOutput({ hook_event_name: "SessionStart", source: "startup" }), {});
    const compact = hookOutput({ hook_event_name: "SessionStart", source: "compact" });
    assert.doesNotMatch(compact.hookSpecificOutput.additionalContext, /\[agent-hub helper jobs\]/);
  });
});

test("Antigravity hooks and DeepSeek context leave out their own jobs; Claude Code lists every job", (t) => {
  const config = baseConfig({
    find: { use: "Find code", agent: "gemini" },
    review: { use: "Review code", agent: "antigravity" },
    edit: { use: "Write code", agent: "deepseek" },
  });
  const base = tempDir(t, "hub-helper-jobs-caller-");
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify(config));
  const transcriptPath = join(base, "transcript.jsonl");
  writeFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", status: "DONE", step_index: 1 }) + "\n");
  const state = join(base, "state");
  withEnv({
    AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_STATE_DIR: base,
    AGENT_HUB_CALLER: undefined,
    AGENT_HUB_DEPTH: undefined,
    AGENT_HUB_MODE: undefined,
    AGENT_HUB_SHARED_SKILLS: undefined,
  }, () => {
    const session = hookOutput({ hookEventName: "SessionStart" });
    const sessionText = session.injectSteps[0].systemMessage.systemMessage;
    assert.match(sessionText, /^- find \(Find code\): ask_gemini$/m);
    assert.match(sessionText, /^- edit \(Write code\): ask_deepseek$/m);
    assert.doesNotMatch(sessionText, /^- review \(Review code\)/m);

    const compact = hookOutput({ hookEventName: "PreInvocation", transcriptPath }, state);
    const compactText = compact.injectSteps[0].systemMessage.systemMessage;
    assert.match(compactText, /^- find \(Find code\): ask_gemini$/m);
    assert.match(compactText, /^- edit \(Write code\): ask_deepseek$/m);
    assert.doesNotMatch(compactText, /^- review \(Review code\)/m);

    const claude = hookOutput({ hook_event_name: "SessionStart", source: "startup" });
    const claudeText = claude.hookSpecificOutput.additionalContext;
    assert.match(claudeText, /^- find \(Find code\): ask_gemini$/m);
    assert.match(claudeText, /^- review \(Review code\): ask_antigravity$/m);
    assert.match(claudeText, /^- edit \(Write code\): ask_deepseek$/m);

    let provider;
    applyDeepSeekSkills({ systemPrompt: { context(entry) { provider = entry; } } });
    const deepseekText = provider.text();
    assert.match(deepseekText, /^- find \(Find code\): ask_gemini$/m);
    assert.match(deepseekText, /^- review \(Review code\): ask_antigravity$/m);
    assert.doesNotMatch(deepseekText, /^- edit \(Write code\)/m);
  });
});

test("full MCP instructions show the job guide directly after delegationGuide; restricted connections do not", async (t) => {
  const root = tempDir(t, "hub-helper-jobs-mcp-");
  const config = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const expected = helperJobsGuide(config);
  const full = await connectHub(t, {
    requested: "full", depth: 0, cwd: root, stateBase: root, env: { AGENT_HUB_STATE_DIR: root }, config,
  });
  const instructions = full.client.getInstructions();
  assert.ok(instructions.includes(`${delegationGuide}\n\n${purposeGuide}\n\n${expected}`));
  assert.match(instructions, /A newer preset text in the chat wins\./);
  assert.ok(instructions.indexOf("[agent-hub helper jobs]") > instructions.indexOf(delegationGuide));

  const restricted = await connectHub(t, {
    requested: "skills-only", depth: 0, cwd: root, stateBase: root, env: {}, config,
  });
  assert.doesNotMatch(restricted.client.getInstructions(), /\[agent-hub helper jobs\]/);

  const deep = await connectHub(t, {
    requested: "full", depth: 1, cwd: root, stateBase: root, env: {}, config: { ...config, helperTools: "all" },
  });
  assert.doesNotMatch(deep.client.getInstructions(), /\[agent-hub helper jobs\]/);
});

test("full MCP instructions leave out jobs for the caller in env.AGENT_HUB_CALLER", async (t) => {
  const root = tempDir(t, "hub-helper-jobs-caller-mcp-");
  const config = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const hub = await connectHub(t, {
    requested: "full", depth: 0, cwd: root, stateBase: root, env: { AGENT_HUB_STATE_DIR: root, AGENT_HUB_CALLER: "deepseek" }, config,
  });
  const instructions = hub.client.getInstructions();
  assert.match(instructions, /- find \(Find or explain code\): ask_gemini/);
  assert.match(instructions, /- second-opinion \(Review a plan, or audit a finished change\)/);
  assert.doesNotMatch(instructions, /- implement \(Write or change code\)/);
  assert.doesNotMatch(instructions, /- small-edit \(A small, clearly described change\)/);
  assert.doesNotMatch(instructions, /ask_deepseek/);
});

test("Low and Medium replace the job list, so that only one reader and one worker are named", async (t) => {
  const root = tempDir(t, "hub-helper-jobs-preset-");
  const config = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const settingsFile = join(root, "local", "harness-hub.json");
  mkdirSync(join(root, "local"));
  const textsWith = async (preset) => {
    writeFileSync(settingsFile, JSON.stringify({ preset, presetReader: { agent: "antigravity", model: "gemini-helium-medium" } }));
    const hub = await connectHub(t, {
      requested: "full", depth: 0, cwd: root, stateBase: root, env: { AGENT_HUB_STATE_DIR: root, AGENT_HUB_CALLER: "claude" }, config,
    });
    let hookText;
    withEnv({ AGENT_HUB_STATE_DIR: root, AGENT_HUB_DEPTH: undefined, AGENT_HUB_MODE: undefined }, () => {
      hookText = skillContext("startup", { config, findFiles: false, caller: "claude" });
    });
    return [hub.client.getInstructions(), hookText];
  };
  for (const preset of ["low", "medium"]) {
    for (const text of await textsWith(preset)) {
      assert.match(text, /call ask_antigravity \{"model":"gemini-helium-medium","read_only":true\}/, preset);
      assert.doesNotMatch(text, /\[agent-hub helper jobs\]/, preset);
      assert.doesNotMatch(text, /: ask_gemini/, preset);
    }
  }
  for (const preset of ["high", null]) {
    for (const text of await textsWith(preset)) assert.match(text, /\[agent-hub helper jobs\]/, String(preset));
  }
});

test("model and readOnly validate against the routed agent and dynamic routes refuse job models", () => {
  const dynamicConfig = baseConfig();
  dynamicConfig.agents.dynamic = {
    enabled: true,
    title: "Dynamic",
    args: ["{mode}", "{model}"],
    modeArgs: { edit: ["--rw"], read: ["--ro"] },
    modelArgs: ["--model", "{model}"],
    dynamicRoutes: true,
  };
  const dynamicJob = { use: "Use a saved route", agent: "dynamic", model: "some-model" };
  assert.match(
    helperJobsError({ ...dynamicConfig, jobs: { use: dynamicJob } }),
    /takes a model only together with a provider, which jobs do not support\.$/,
  );
  assert.equal(helperJobsGuide({ ...dynamicConfig, jobs: { use: dynamicJob } }), undefined);
  assert.equal(
    helperJobsError({ ...dynamicConfig, jobs: { use: { use: "Use a saved route", agent: "dynamic" } } }),
    undefined,
  );

  const customConfig = baseConfig();
  customConfig.agents.custom = {
    enabled: true,
    title: "Custom",
    args: ["{mode}", "{model}"],
    modeArgs: { edit: ["--rw"], read: ["--ro"] },
    modelArgs: ["--model", "{model}"],
    alibaba: { args: ["--no-mode"], modelArgs: [] },
  };
  const withJob = (job) => ({ ...customConfig, jobs: { edit: job } });
  const readOnlyJob = { use: "Review code", agent: "custom", readOnly: true };
  assert.match(
    helperJobsError(withJob({ ...readOnlyJob, alibaba: true })),
    /sets readOnly true, but agent "custom" has no read-only mode\.$/,
  );
  assert.equal(helperJobsError(withJob(readOnlyJob)), undefined);
  const modelJob = { use: "Edit code", agent: "custom", model: "some-model" };
  assert.match(
    helperJobsError(withJob({ ...modelJob, alibaba: true })),
    /sets model "some-model", but agent "custom" has no model option\.$/,
  );
  assert.equal(helperJobsError(withJob(modelJob)), undefined);

  const baseMissingModelArgs = baseConfig();
  baseMissingModelArgs.agents.custom = {
    enabled: true,
    title: "Custom",
    args: ["{mode}"],
    modeArgs: { edit: ["--rw"], read: ["--ro"] },
    modelArgs: [],
    alibaba: { args: ["{mode}"], modelArgs: ["--model", "{model}"] },
  };
  assert.match(
    helperJobsError({ ...baseMissingModelArgs, jobs: { edit: { ...modelJob, alibaba: true } } }),
    /sets model "some-model", but agent "custom" has no model option\.$/,
  );
});

test("the 700-character limit is exact and counts jobs for disabled agents", () => {
  const atLimit = configAtLength(700);
  assert.equal(helperJobsError(atLimit), undefined);
  assert.equal(helperJobsGuide(atLimit).length, 700);
  const over = configAtLength(701);
  assert.match(
    helperJobsError(over),
    /makes 701 characters of helper job text; the limit is 700\. Shorten use or remove a job\./,
  );
  assert.equal(helperJobsGuide(over), undefined);

  const visibleJobs = Object.fromEntries(
    Array.from({ length: 4 }, (_, index) => [`job-${index}`, { use: "x".repeat(100), agent: "gemini" }]),
  );
  const visible = baseConfig(visibleJobs);
  assert.equal(helperJobsError(visible), undefined);
  assert.ok(helperJobsGuide(visible).length < 700);
  const withDisabled = baseConfig({ ...visibleJobs, off: { use: "x".repeat(100), agent: "plain" } });
  withDisabled.agents.plain.enabled = false;
  const error = helperJobsError(withDisabled);
  assert.match(error, /makes \d+ characters of helper job text; the limit is 700\./);
  assert.ok(Number(/makes (\d+) characters/.exec(error)[1]) > 700);
});

test("JSON-parsed __proto__ as a job name, job key or agent value is refused without throwing", () => {
  const cases = [
    {
      label: "job name",
      json: '{"agents":{"gemini":{"enabled":true,"provider":"gemini"}},"jobs":{"__proto__":{"use":"Find code","agent":"gemini"}}}',
      pattern: /invalid job name "__proto__"/,
    },
    {
      label: "job key",
      json: '{"agents":{"gemini":{"enabled":true,"provider":"gemini"}},"jobs":{"find":{"use":"Find code","agent":"gemini","__proto__":true}}}',
      pattern: /unknown key "__proto__"/,
    },
    {
      label: "agent value",
      json: '{"agents":{"gemini":{"enabled":true,"provider":"gemini"}},"jobs":{"find":{"use":"Find code","agent":"__proto__"}}}',
      pattern: /invalid agent "__proto__"/,
    },
  ];
  for (const entry of cases) {
    const config = JSON.parse(entry.json);
    let error;
    assert.doesNotThrow(() => { error = helperJobsError(config); }, entry.label);
    assert.match(error, entry.pattern, entry.label);
    assert.doesNotThrow(() => helperJobsGuide(config), entry.label);
    assert.equal(helperJobsGuide(config), undefined, entry.label);
  }
});

test("a hub with an invalid job table still starts and list_agents reports why the table was left out", async (t) => {
  const base = tempDir(t, "hub-helper-jobs-invalid-");
  const configPath = join(base, "agents.config.json");
  writeFileSync(configPath, JSON.stringify({
    agents: {
      gemini: { enabled: true, provider: "gemini", title: "Gemini", model: "gemini-3.5-flash-lite" },
    },
    jobs: {
      implement: { use: "Write code", agent: "gemini", readonly: true },
    },
  }));
  await withServer({ base, configPath, caller: "unknown" }, async (client) => {
    assert.doesNotMatch(client.getInstructions(), /\[agent-hub helper jobs\]/);
    const result = await client.callTool({ name: "list_agents", arguments: {} });
    assert.equal(result.isError, undefined);
    const text = textOf(result);
    assert.match(text, /\[agent-hub helper jobs\] Left out:/);
    assert.match(text, /job "implement" in agents\.config\.json has unknown key "readonly"/);
    assert.match(text, /Allowed keys: use, agent, model, effort, alibaba, readOnly/);
  });
});

test("list_agents shows the job guide at the end and leaves out the caller, disabled and uninstalled agents", async (t) => {
  const base = tempDir(t, "hub-helper-jobs-list-");
  const configPath = join(base, "agents.config.json");
  const missingCommand = `agent-hub-no-such-command-${process.pid}-xyz`;
  writeFileSync(configPath, JSON.stringify({
    agents: {
      gemini: { enabled: true, provider: "gemini", title: "Gemini", model: "gemini-3.5-flash-lite" },
      deepseek: { enabled: true, provider: "gemini", title: "DeepSeek" },
      off: { enabled: false, provider: "gemini", title: "Off" },
      missing: {
        enabled: true,
        title: "Missing CLI",
        command: missingCommand,
        args: ["{mode}", "{effort}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
        effortArgs: ["--effort", "{effort}"],
        efforts: ["low"],
      },
    },
    jobs: {
      find: { use: "Find code", agent: "gemini" },
      edit: { use: "Write code", agent: "deepseek" },
      gone: { use: "Missing program", agent: "missing" },
      off: { use: "Disabled agent", agent: "off" },
    },
  }));
  await withServer({ base, configPath, caller: "deepseek" }, async (client) => {
    const result = await client.callTool({ name: "list_agents", arguments: {} });
    assert.equal(result.isError, undefined);
    const text = textOf(result);
    assert.ok(text.includes("You are: deepseek."));
    assert.match(text, /\[agent-hub helper jobs\]/);
    assert.match(text, /^- find \(Find code\): ask_gemini$/m);
    assert.doesNotMatch(text, /^- edit \(Write code\)/m);
    assert.doesNotMatch(text, /^- gone \(Missing program\)/m);
    assert.doesNotMatch(text, /^- off \(Disabled agent\)/m);
    assert.ok(text.trimEnd().endsWith("- find (Find code): ask_gemini"), "job guide must be the last block");
    assert.match(text, /Missing CLI.*unavailable.*not on PATH/);
  });
});

test("list_agents leaves out the helper jobs list under Low and Medium, and shows it for High and no preset", async (t) => {
  const root = tempDir(t, "hub-helper-jobs-list-preset-");
  const config = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const configPath = join(root, "agents.config.json");
  const settingsFile = join(root, "local", "harness-hub.json");
  mkdirSync(join(root, "local"));
  writeFileSync(configPath, JSON.stringify(config));
  await withEnv({
    AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_STATE_DIR: root,
    AGENT_HUB_CALLER: "claude",
    AGENT_HUB_DEPTH: undefined,
    AGENT_HUB_MODE: undefined,
    AGENT_HUB_READ_ONLY: undefined,
  }, async () => {
    const hub = await connectHub(t, {
      requested: "full", depth: 0, cwd: root, stateBase: root,
      env: { AGENT_HUB_STATE_DIR: root, AGENT_HUB_CALLER: "claude" }, config,
      registerAgentTools: undefined, // register the real tools so list_agents runs
    });
    for (const preset of ["low", "medium", "high", null]) {
      writeFileSync(settingsFile, JSON.stringify({ preset, presetReader: { agent: "antigravity", model: "gemini-helium-medium" } }));
      const result = await hub.client.callTool({ name: "list_agents", arguments: {} });
      assert.equal(result.isError, undefined, String(preset));
      const text = textOf(result);
      if (preset) assert.match(text, /\[agent-hub operation preset\]/, preset);
      if (preset === "low" || preset === "medium") {
        assert.doesNotMatch(text, /\[agent-hub helper jobs\]/, preset);
        assert.doesNotMatch(text, /: ask_gemini/, preset);
      } else {
        assert.match(text, /\[agent-hub helper jobs\]/, String(preset));
        assert.match(text, /- find \(Find or explain code\): ask_gemini/, String(preset));
      }
    }
  });
});
