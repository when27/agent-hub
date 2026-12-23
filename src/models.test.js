import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HUB_ROOT, loadConfig } from "./config.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { createHubServer } from "./hub-server.js";
import { formatModelCatalog, listModels, newerClaudeModels, parseAgyModels, parseClaudeModels, parseCodexModels, runDiscoveryProbe } from "./models.js";
import { HubRefusal } from "./runner.js";

test("parseAgyModels parses tab-separated ID and display name", () => {
  const out = [
    "",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
    "custom-single-token",
    "ignored header with spaces",
  ].join("\n");
  assert.deepEqual(parseAgyModels(out), [
    { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    { id: "custom-single-token" },
  ]);
  assert.equal(parseAgyModels("   \n\n"), null);
});

test("parseCodexModels filters visibility=list and extracts supported_reasoning_levels", () => {
  const payload = JSON.stringify({
    models: [
      {
        slug: "gpt-hidden",
        display_name: "Hidden",
        visibility: "hide",
        supported_reasoning_levels: ["low"],
      },
      {
        slug: "gpt-6.3-astra",
        display_name: "GPT-6.3 Astra",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, "high"],
      },
    ],
  });
  assert.deepEqual(parseCodexModels(payload), [
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", efforts: ["low", "medium", "high"] },
  ]);
  assert.equal(parseCodexModels("not json"), null);
  assert.equal(parseCodexModels("{}"), null);
});

test("parseClaudeModels reads only type=control_response models", () => {
  const ndjson = [
    JSON.stringify({ type: "system", subtype: "init", message: "ignore me" }),
    "non-json noise",
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "catalog",
        response: {
          models: [
            { value: "claude-opus-live", displayName: "Opus Live", supportedEffortLevels: ["low", "high", "max"] },
            { value: "claude-sonnet-live", displayName: "Sonnet Live", supportedEffortLevels: ["medium"] },
          ],
        },
      },
    }),
  ].join("\n");
  assert.deepEqual(parseClaudeModels(ndjson), [
    { id: "claude-opus-live", name: "Opus Live", efforts: ["low", "high", "max"] },
    { id: "claude-sonnet-live", name: "Sonnet Live", efforts: ["medium"] },
  ]);
  assert.equal(parseClaudeModels(JSON.stringify({ type: "assistant", message: {} })), null);
});

const claudeOutput = (version, models) => JSON.stringify({
  type: "control_response",
  response: {
    response: {
      ...(version ? { claude_code_version: version } : {}),
      models: models.map(([value, resolvedModel, displayName, supportedEffortLevels = ["low", "max", "wild"]]) =>
        ({ value, resolvedModel, displayName, supportedEffortLevels })),
    },
  },
}) + "\n";
const OLD_CLAUDE = [["default", "claude-opus-5-5", "Default"], ["opus", "claude-opus-5-5", "Opus 5.5"], ["claude-opus-5", "claude-opus-5", "Opus 5"]];
const NEW_CLAUDE = [
  ["default", "claude-opus-5-6", "Default"], ["opus", "claude-opus-5-6", "Opus 5.6"], ["fast", "claude-opus-5-6", "Again"],
  ["claude-opus-5-5", "claude-opus-5-5", "Opus 5.5"], ["claude-extra-1", undefined, "Extra"], ["custom", "other-model", "Not Claude"],
];

test("models that only the newer Claude Code of the Claude app knows join the list by their full name", async () => {
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const started = [];
  const list = (outputs) => listModels(shipped, "claude", {
    commandExists: () => true,
    findClaudeApp: () => "C:/app/claude.exe",
    probe: async (command) => {
      started.push(command);
      return outputs[command] ? { ok: true, stdout: outputs[command] } : { ok: false, reason: "broken" };
    },
  });
  const catalog = await list({ claude: claudeOutput("2.1.99", OLD_CLAUDE), "C:/app/claude.exe": claudeOutput("2.1.100", NEW_CLAUDE) });
  assert.deepEqual(started, ["claude", "C:/app/claude.exe"]);
  assert.deepEqual(catalog.models.map((model) => [model.id, model.name, model.efforts]), [
    ["default", "Default", ["low", "max"]],
    ["claude-opus-5-6", "Opus 5.6", ["low", "max"]],
    ["claude-extra-1", "Extra", ["low", "max"]],
    ["opus", "Opus 5.5", ["low", "max"]],
    ["claude-opus-5", "Opus 5", ["low", "max"]],
  ]);
  assert.match(catalog.note, /version 2\.1\.99, and the Claude app already has 2\.1\.100/);
  assert.match(formatModelCatalog(catalog), /\nNote: Your claude command is version 2\.1\.99/);

  const alone = await list({ claude: claudeOutput("2.1.99", OLD_CLAUDE) });
  assert.deepEqual(alone.models.map((model) => model.id), ["default", "opus", "claude-opus-5"], "a broken copy changes nothing");
  assert.equal("note" in alone, false);
  assert.equal(formatModelCatalog(alone).includes("Note:"), false);
  const broken = await list({ "C:/app/claude.exe": claudeOutput("2.1.100", NEW_CLAUDE) });
  assert.equal(broken.fallback, true, "calls use the command, so its failure still counts");
});

test("the Claude app's list is used only when it is newer and has something to add", () => {
  const old = claudeOutput("2.1.99", OLD_CLAUDE);
  assert.equal(newerClaudeModels(old, claudeOutput("2.1.99", NEW_CLAUDE)), null);
  assert.equal(newerClaudeModels(old, claudeOutput("2.1.98", NEW_CLAUDE)), null);
  assert.equal(newerClaudeModels(old, claudeOutput("2.1.100", OLD_CLAUDE)), null);
  assert.equal(newerClaudeModels(old, claudeOutput("", NEW_CLAUDE)), null);
  assert.equal(newerClaudeModels(claudeOutput("", OLD_CLAUDE), claudeOutput("2.1.100", NEW_CLAUDE)), null);
  assert.equal(newerClaudeModels(old, "no answer"), null);
});

test("only Claude is asked twice, and never by a test that brings its own probe", async () => {
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const options = { commandExists: () => true, probe: async () => ({ ok: false }) };
  await listModels(shipped, "codex", { ...options, findClaudeApp: () => assert.fail("Codex has no Claude app") });
  const started = [];
  await listModels(shipped, "claude", { commandExists: () => true, probe: async (command) => { started.push(command); return { ok: false }; } });
  assert.deepEqual(started, ["claude"]);
});

test("listModels hands its environment to the Claude app finder", async () => {
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const env = { PATH: "test-path", LOCALAPPDATA: "/nonexistent" };
  const seen = [];
  await listModels(shipped, "claude", {
    commandExists: () => true,
    env,
    findClaudeApp: (options) => { seen.push(options); return null; },
    probe: async () => ({ ok: true, stdout: claudeOutput("2.1.99", OLD_CLAUDE) }),
  });
  assert.deepEqual(seen, [{ env }]);
});

test("listModels discovers live CLI models with expected args, stdin, trusted cwd and stripped trace env", async () => {
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const calls = [];

  const claudeCatalog = await listModels(shipped, "claude", {
    commandExists: () => true,
    probe: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return {
        ok: true,
        stdout: JSON.stringify({
          type: "control_response",
          response: {
            response: {
              models: [{ value: "claude-opus-x", displayName: "Opus X", supportedEffortLevels: ["low", "max"] }],
            },
          },
        }) + "\n",
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "claude");
  assert.deepEqual(calls[0].args, [
    "-p", "--safe-mode", "--input-format", "stream-json", "--output-format", "stream-json",
    "--verbose", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands",
  ]);
  assert.deepEqual(JSON.parse(calls[0].opts.stdin), {
    type: "control_request",
    request_id: "catalog",
    request: { subtype: "initialize" },
  });
  assert.ok(calls[0].opts.stdin.endsWith("\n"));
  assert.equal(calls[0].opts.cwd, HUB_ROOT);
  assert.equal(calls[0].opts.env.AGENT_HUB_TRACE, undefined);
  assert.equal(claudeCatalog.source, "live");
  assert.equal(claudeCatalog.fallback, false);
  assert.deepEqual(claudeCatalog.models, [
    { id: "claude-opus-x", name: "Opus X", efforts: ["low", "max"] },
  ]);
  const claudeText = formatModelCatalog(claudeCatalog);
  assert.match(claudeText, /Source: live CLI discovery/);
  assert.match(claudeText, /CLI aliases: opus, sonnet/);
  assert.match(claudeText, /claude-opus-x \(Opus X\) — efforts: low, max/);

  const codexCatalog = await listModels(shipped, "codex", {
    commandExists: () => true,
    probe: async (cmd, args) => {
      assert.equal(cmd, "codex");
      assert.deepEqual(args, ["debug", "models"]);
      return {
        ok: true,
        stdout: JSON.stringify({
          models: [{ slug: "codex-live", display_name: "Codex Live", visibility: "list", supported_reasoning_levels: ["low", "high", "persistent", "ultra"] }],
        }),
      };
    },
  });
  assert.equal(codexCatalog.source, "live");
  assert.deepEqual(codexCatalog.models, [{ id: "codex-live", name: "Codex Live", efforts: ["low", "high"] }]);

  const agyCatalog = await listModels(shipped, "antigravity", {
    commandExists: () => true,
    probe: async (cmd, args) => {
      assert.equal(cmd, "agy");
      assert.deepEqual(args, ["models"]);
      return {
        ok: true,
        stdout: "gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\n",
      };
    },
  });
  assert.equal(agyCatalog.source, "live");
  assert.equal(agyCatalog.defaultModel, "gemini-4-neon-low");
  assert.equal(agyCatalog.models[0].default, true);
  assert.deepEqual(agyCatalog.models[1].efforts, ["high"]);
  assert.match(formatModelCatalog(agyCatalog), /gemini-4-neon-low \(Gemini 4 Neon \(Low\)\) \[default\]/);
});

test("listModels handles gemini and dsh agents without spawning", async () => {
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const failProbe = async () => { throw new Error("should not spawn"); };

  const gemini = await listModels(shipped, "gemini", { probe: failProbe });
  assert.equal(gemini.source, "configured");
  assert.equal(gemini.fallback, false);
  assert.deepEqual(gemini.models.map((m) => m.id), [...ALLOWED_MODELS]);
  assert.equal(gemini.defaultModel, shipped.agents.gemini.model);

  const env = { DSH_HOME: join(HUB_ROOT, "absent-dsh-home") };
  const deepseek = await listModels(shipped, "deepseek", { probe: failProbe, env });
  assert.equal(deepseek.source, "configured");
  assert.equal(deepseek.selectable, true);
  assert.equal(deepseek.dynamicRoutes, true);
  assert.equal(deepseek.defaultModel, "deepseek-flash");
  assert.deepEqual(deepseek.efforts, ["low", "high", "max"]);
  assert.deepEqual(deepseek.alibaba, { model: "deepseek-v4.1-flash-1214", efforts: ["low", "medium", "high", "max"] });
  const deepseekText = formatModelCatalog(deepseek);
  assert.match(deepseekText, /Saved DSH routes: pass provider and model to ask_deepseek/);
  assert.match(deepseekText, /Alibaba route \(alibaba: true \/ --alibaba\): deepseek-v4\.1-flash-1214/);

  const qwen = await listModels(shipped, "qwen", { probe: failProbe, env });
  assert.equal(qwen.defaultModel, "qwen4-max");
  assert.deepEqual(qwen.efforts, ["low", "medium", "high", "max"]);

  await assert.rejects(
    listModels(shipped, "missing-agent"),
    (err) => err instanceof HubRefusal && /Unknown agent "missing-agent"/.test(err.message),
  );
});

test("listModels falls back cleanly without leaking raw errors or logs", async () => {
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));

  const missing = await listModels(shipped, "antigravity", { commandExists: () => false });
  assert.equal(missing.source, "fallback");
  assert.equal(missing.fallback, true);
  assert.match(missing.unavailableReason, /not on PATH/);
  assert.deepEqual(missing.models, [{ id: "gemini-4-neon-low", default: true }]);
  assert.match(formatModelCatalog(missing), /Live model discovery unavailable/);

  const badJson = await listModels(shipped, "codex", {
    commandExists: () => true,
    probe: async () => ({ ok: true, stdout: "SECRET_RAW_LOG_SHOULD_NOT_LEAK" }),
  });
  assert.equal(badJson.fallback, true);
  assert.doesNotMatch(formatModelCatalog(badJson), /SECRET_RAW_LOG_SHOULD_NOT_LEAK/);

  const failed = await listModels(shipped, "claude", {
    commandExists: () => true,
    probe: async () => ({ ok: false, reason: "CLI discovery exited with code 1" }),
  });
  assert.equal(failed.fallback, true);
  assert.match(formatModelCatalog(failed), /exited with code 1/);
});

test("runDiscoveryProbe enforces bounded timeout, bounded output and hides raw stderr", async () => {
  const okRes = await runDiscoveryProbe(process.execPath, ["-e", "process.stdout.write('hello\\n'); process.stderr.write('RAW_STDERR_SECRET\\n')"]);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.stdout, "hello\n");

  const failRes = await runDiscoveryProbe(process.execPath, ["-e", "process.stderr.write('RAW_STDERR_SECRET\\n'); process.exit(2)"]);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.reason, "CLI discovery exited with code 2");
  assert.doesNotMatch(JSON.stringify(failRes), /RAW_STDERR_SECRET/);

  const bigRes = await runDiscoveryProbe(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048))"], { maxBytes: 256 });
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.reason, /exceeded limit/);

  const slowRes = await runDiscoveryProbe(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 100 });
  assert.equal(slowRes.ok, false);
  assert.match(slowRes.reason, /timed out/);
});

test("MCP registers list_models, points each ask_* description to it, and spawns nothing at startup", async (t) => {
  const prevCaller = process.env.AGENT_HUB_CALLER;
  process.env.AGENT_HUB_CALLER = "unknown";
  t.after(() => {
    if (prevCaller === undefined) delete process.env.AGENT_HUB_CALLER;
    else process.env.AGENT_HUB_CALLER = prevCaller;
  });

  const hub = await createHubServer({ requested: "full", depth: 0, cwd: HUB_ROOT });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.1.0" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await hub.closeWorkspace();
  });

  const { tools } = await client.listTools();
  const listModelsTool = tools.find((tool) => tool.name === "list_models");
  assert.ok(listModelsTool, "list_models tool is registered");
  assert.ok(listModelsTool.inputSchema.properties.agent, "list_models takes agent");
  assert.equal(listModelsTool.annotations?.readOnlyHint, true);

  for (const tool of tools.filter((entry) => entry.name.startsWith("ask_") && entry.name !== "ask_panel")) {
    const agentName = tool.name.slice("ask_".length);
    assert.match(tool.description, /list_models/);
    assert.ok(tool.description.includes(`"${agentName}"`), `${tool.name} description names "${agentName}"`);
  }
  const askDeepseek = tools.find((tool) => tool.name === "ask_deepseek");
  assert.ok(askDeepseek.inputSchema.properties.provider, "ask_deepseek takes a saved DSH provider");
  assert.ok(askDeepseek.inputSchema.properties.model, "ask_deepseek takes a saved DSH model");
  assert.deepEqual(askDeepseek.inputSchema.properties.profile.enum, ["desktop", "headless"]);
  assert.match(askDeepseek.inputSchema.properties.provider.description, /list_models/);
  assert.match(askDeepseek.description, /provider and model/);

  const res = await client.callTool({ name: "list_models", arguments: { agent: "gemini" } });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /gemini-3\.5-flash-lite \[default\]/);
});

test("CLI `node bin/hub.js models <agent>` uses shared discovery and validates arguments", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-models-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const confPath = join(dir, "agents.config.json");
  writeFileSync(confPath, JSON.stringify({
    agents: {
      gemini: { enabled: true, title: "Gemini API reader", provider: "gemini", model: "gemini-3.5-flash-lite" },
    },
  }));

  const ok = spawnSync(process.execPath, [join(HUB_ROOT, "bin", "hub.js"), "models", "gemini"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, AGENT_HUB_CONFIG: confPath },
  });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /gemini-3\.5-flash-lite \[default\]/);

  const missingArg = spawnSync(process.execPath, [join(HUB_ROOT, "bin", "hub.js"), "models"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, AGENT_HUB_CONFIG: confPath },
  });
  assert.equal(missingArg.status, 2);
  assert.match(missingArg.stderr, /Usage: node bin\/hub\.js models <agent>/);

  const unknown = spawnSync(process.execPath, [join(HUB_ROOT, "bin", "hub.js"), "models", "nope"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, AGENT_HUB_CONFIG: confPath },
  });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown agent "nope"/);
});

test("DSH rereads both profiles, preserves provider boundaries and never invokes a CLI", async t => {
  const home = mkdtempSync(join(tmpdir(), "hub-dsh-models-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const shipped = loadConfig(join(HUB_ROOT, "agents.config.json"));
  const read = agent => listModels(shipped, agent, {
    env: { DSH_HOME: home },
    probe: () => assert.fail("no CLI for DSH or Gemini"),
  });
  const save = (profile, text) => {
    const dir = join(home, "profiles", profile);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cordis.patch.yml"), text);
  };
  const gemini = await read("gemini");
  assert.deepEqual((await read("deepseek")).profiles, []);
  const source = `- id: llm-pi-ai
  config:
    providers:
      lab:
        baseURL: https://private.invalid/v1
        apiKeyEnv: PRIVATE_VARIABLE
        api: openai-responses
        models:
          - id: example/v1
            name: Example V1
            reasoningEfforts: { low: low, high: high }
          - id: !!js process.exit(1)
          - id: "invalid\\nline"
          - id: hidden
            disabled: true
      empty:
        baseURL: http://127.0.0.1:11434/v1
        apiKeyEnv: EMPTY_VARIABLE
        api: openai-responses
        models: []
      disabled:
        disabled: true
        models: [ignored]
`;
  save("desktop", source);
  save("headless", "- id: llm-pi-ai\n  config: {providers: {second: {apiKeyEnv: SECOND_VARIABLE, api: openai-completions, baseURL: http://localhost:11434/v1, models: [{id: example/v1}]}}}");
  for (const agent of ["deepseek", "qwen", "glm"]) {
    const catalog = await read(agent);
    assert.deepEqual(catalog.profiles, [
      { profile: "desktop", providers: [
        { provider: "lab", models: [{ id: "example/v1", efforts: ["low", "high"] }] },
        { provider: "empty", models: [] },
      ], skipped: true },
      { profile: "headless", providers: [{ provider: "second", models: [{ id: "example/v1", efforts: [] }] }] },
    ]);
    const text = formatModelCatalog(catalog);
    assert.match(text, /Provider lab\n- example\/v1 — efforts: low, high/);
    assert.match(text, /Provider empty \(no explicit models\)/);
    assert.match(text, /Call them with ask_deepseek by passing provider and model/);
    assert.match(text, /Some saved entries in this profile were skipped/);
    assert.doesNotMatch(JSON.stringify(catalog), /private\.invalid|PRIVATE_VARIABLE|process\.exit|ignored|hidden/);
  }
  save("desktop", source.replace("example/v1", "new-model"));
  const refreshed = formatModelCatalog(await read("deepseek"));
  assert.match(refreshed, /Provider lab\n- new-model/);
  assert.equal(refreshed.match(/example\/v1/g).length, 1);
  save("desktop", "[]");
  assert.doesNotMatch(formatModelCatalog(await read("glm")), /new-model|Provider lab/);
  save("desktop", "- [bad private-content");
  const partial = formatModelCatalog(await read("deepseek"));
  assert.match(partial, /Could not read the DSH desktop profile/);
  assert.match(partial, /Provider second/);
  assert.match(partial, /deepseek-flash/);
  assert.doesNotMatch(partial, /private-content/);
  assert.deepEqual(await read("gemini"), gemini);
});
