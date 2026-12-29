import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRoleOverride, ROLE_OVERRIDE_SETTINGS } from "../model.js";
import {
  buildCustomModelOverride,
  CUSTOM_AGENTS,
  CUSTOM_EFFORTS,
  changedCount,
  chooseEffort,
  chooseModel,
  defaultAgentForRole,
  filterModelGroups,
  inferAgentForModel,
  modelCatalog,
  modelChoice,
  modelsNote,
  portablePresetJson,
  providerForChoice,
  teamTable,
} from "./presets-model.js";

const models = (parts = {}) => ({
  loading: false,
  error: null,
  workers: [],
  auditors: [],
  agents: [],
  generatedAt: 1,
  ...parts,
});

test("every role setting can be chosen exactly once for None, Low, Medium and High", () => {
  const expected = [...ROLE_OVERRIDE_SETTINGS].sort();
  for (const presetId of [null, "low", "medium", "high"]) {
    const { rows, others } = teamTable(presetId);
    const keys = [...rows, ...others].flatMap((row) => row.models.map(([key]) => key));
    assert.deepEqual(keys.sort(), expected, String(presetId));
  }
});

test("modelChoice says when the lists are loading and when no models were found", () => {
  const loading = modelCatalog(models({ loading: true }));
  assert.equal(modelChoice(null, "presetWorker", {}, loading).hint, "Looking for models…");
  assert.equal(modelChoice(null, "presetReader", {}, loading).hint, "Looking for models…");

  const empty = modelCatalog(models());
  assert.equal(modelChoice(null, "presetWorker", {}, empty).hint, "No models found yet");
  assert.equal(modelChoice("low", "presetAuditor", {}, empty).hint, "No models found yet");

  const ready = modelCatalog(models({
    workers: [{ agent: "claude", model: "opus", label: "Opus" }],
  }));
  assert.equal(modelChoice(null, "presetWorker", {}, ready).hint, "");
  assert.equal(modelChoice(null, "presetReader", {}, ready).hint, "No models found yet");
});

test("modelChoice keeps a saved model that is not offered and offers its effort", () => {
  const catalog = modelCatalog(models({
    workers: [{ agent: "deepseek", model: "v3", label: "DeepSeek V3", efforts: ["high"] }],
  }));
  const saved = { agent: "claude", model: "gone", effort: "max", label: "Opus 5.5" };
  const choice = modelChoice("low", "presetWorker", { presetWorker: saved }, catalog);
  const offered = catalog.workers.options.map((option) => option.key);
  assert.equal(choice.value, choice.unknown.value);
  assert.equal(offered.includes(choice.value), false);
  assert.deepEqual(choice.unknown, { value: choice.value, text: "Opus 5.5" });
  assert.equal(choice.effort, "max");
  assert.deepEqual(choice.efforts, [
    { value: "", text: "Default" },
    { value: "max", text: "max" },
  ]);

  const plain = modelChoice("low", "presetWorker", {
    presetWorker: { agent: "claude", model: "gone", label: "Opus 5.5" },
  }, catalog);
  assert.equal(plain.unknown.text, "Opus 5.5");
  assert.equal(plain.effort, "");
  assert.deepEqual(plain.efforts, []);
});

test("modelChoice shows the model's efforts and keeps a saved effort it does not declare", () => {
  const catalog = modelCatalog(models({
    workers: [{ agent: "claude", model: "opus", label: "Opus 5.5", efforts: ["low", "high"], effortDefault: "low" }],
  }));
  const opusKey = catalog.workers.options[0].key;
  const choice = (effort) => modelChoice("low", "presetWorker", {
    presetWorker: { agent: "claude", model: "opus", ...(effort ? { effort } : {}) },
  }, catalog);

  const undeclared = choice("max");
  assert.equal(undeclared.value, opusKey);
  assert.equal(undeclared.unknown, null);
  assert.equal(undeclared.effort, "max");
  assert.deepEqual(undeclared.efforts, [
    { value: "", text: "Default (low)" },
    { value: "low", text: "low" },
    { value: "high", text: "high" },
    { value: "max", text: "max" },
  ]);

  const declared = choice("high");
  assert.equal(declared.effort, "high");
  assert.deepEqual(declared.efforts.map(({ value }) => value), ["", "low", "high"]);

  const none = choice();
  assert.equal(none.value, opusKey);
  assert.equal(none.unknown, null);
  assert.equal(none.effort, "");
  assert.deepEqual(none.efforts.map(({ value }) => value), ["", "low", "high"]);
});

test("modelChoice groups models by agent and removes the agent's title from the option texts", () => {
  const catalog = modelCatalog(models({
    workers: [
      {
        agent: "claude",
        models: [
          { model: "opus", label: "Claude Code — Opus" },
          { model: "sonnet", label: "Sonnet" },
        ],
      },
      { agent: "acme", model: "one", label: "Acme Studio — One" },
      { agent: "codex", model: "gpt", label: "OpenAI Codex — GPT" },
    ],
    agents: [{ agent: "acme", title: "Acme Studio" }],
  }));
  const groups = modelChoice("low", "presetWorker", {}, catalog).groups;
  assert.deepEqual(groups.map((group) => group.label), ["Claude Code", "Acme Studio", "OpenAI Codex"]);
  assert.deepEqual(groups.map((group) => group.options.map((option) => option.text)), [
    ["Opus", "Sonnet"],
    ["One"],
    ["GPT"],
  ]);
});

test("chooseModel clears on no model, keeps effort when the model declares it, and leaves what is saved", () => {
  const catalog = modelCatalog(models({
    workers: [
      { agent: "claude", model: "opus", label: "Opus 5.5", efforts: ["low", "high"] },
      { agent: "gemini", model: "helium", label: "Helium", efforts: ["high", "low"] },
      { agent: "codex", model: "gpt", label: "GPT", efforts: ["medium"] },
      { agent: "deepseek", model: "v3", label: "DeepSeek V3", efforts: [] },
    ],
  }));
  const option = (model) => catalog.workers.options.find((one) => one.model === model);
  const opus = option("opus");
  const saved = { agent: "claude", model: "opus", effort: "high", label: "Opus 5.5" };
  const settings = { presetWorker: saved };

  assert.equal(chooseModel("presetWorker", "", settings, catalog), null);
  assert.deepEqual(chooseModel("presetWorker", opus.key, settings, catalog), normalizeRoleOverride(saved));
  assert.deepEqual(chooseModel("presetWorker", option("helium").key, settings, catalog), {
    agent: "gemini",
    model: "helium",
    effort: "high",
  });
  assert.deepEqual(chooseModel("presetWorker", option("gpt").key, settings, catalog), {
    agent: "codex",
    model: "gpt",
  });
  assert.deepEqual(chooseModel("presetWorker", option("v3").key, settings, catalog), {
    agent: "deepseek",
    model: "v3",
  });

  const withoutOpus = modelCatalog(models({
    workers: [{ agent: "gemini", model: "helium", label: "Helium", efforts: ["high"] }],
  }));
  assert.deepEqual(chooseModel("presetWorker", opus.key, settings, withoutOpus), normalizeRoleOverride(saved));
  const heliumSaved = { agent: "gemini", model: "helium", effort: "high", label: "Helium saved" };
  assert.deepEqual(
    chooseModel("presetWorker", opus.key, { presetWorker: heliumSaved }, withoutOpus),
    normalizeRoleOverride(heliumSaved),
    "a value that is no longer offered leaves what is saved",
  );
  assert.equal(chooseModel("presetWorker", opus.key, {}, withoutOpus), null);
});

test("chooseEffort sets and clears the effort only when a model is saved", () => {
  const settings = { presetWorker: { agent: "claude", model: "opus", label: "Opus 5.5" } };
  assert.deepEqual(chooseEffort("presetWorker", "high", settings), {
    agent: "claude",
    model: "opus",
    label: "Opus 5.5",
    effort: "high",
  });
  assert.deepEqual(chooseEffort("presetWorker", "", settings), {
    agent: "claude",
    model: "opus",
    label: "Opus 5.5",
  });

  const cleared = chooseEffort("presetWorker", "", {
    presetWorker: { agent: "claude", model: "opus", effort: "low" },
  });
  assert.deepEqual(cleared, { agent: "claude", model: "opus" });
  assert.equal(Object.hasOwn(cleared, "effort"), false);

  assert.equal(chooseEffort("presetWorker", "high", {}), null);
  assert.equal(chooseEffort("presetWorker", "", {}), null);
  assert.equal(chooseEffort("presetWorker", "high", { presetWorker: null }), null);
  assert.equal(chooseEffort("presetReader", "high", settings), null);
});

test("chooseModel returns overrides normalizeRoleOverride accepts unchanged for every offered option", () => {
  const catalog = modelCatalog(models({
    workers: [
      { agent: "claude", model: "opus", label: "Opus", efforts: ["high", "low"], effortDefault: "high" },
      { agent: "deepseek", alibaba: true, label: "DeepSeek", efforts: ["max"] },
      { agent: "acme", provider: "acme-cloud", model: "acme-1", profile: "desktop", label: "Acme 1" },
      { agent: "gemini", model: "helium", label: "Helium" },
    ],
    auditors: [
      { agent: "claude", model: "sonnet", label: "Sonnet", efforts: ["medium"] },
      { agent: "deepseek", provider: "llm-pi-ai", model: "deepseek-v3", label: "DeepSeek V3" },
      { agent: "qwen", alibaba: true, label: "Qwen" },
    ],
    agents: [{ agent: "acme", title: "Acme Studio" }],
  }));
  const allOptions = [...catalog.workers.options, ...catalog.auditors.options];
  for (const key of ROLE_OVERRIDE_SETTINGS) {
    const groups = modelChoice(null, key, {}, catalog).groups;
    const offered = groups.flatMap((group) => group.options.map((option) => option.value));
    assert.ok(offered.length > 0, key);
    for (const value of offered) {
      const option = allOptions.find((one) => one.key === value);
      assert.ok(option, `${key} offered an unknown option`);
      const efforts = option.efforts.length > 0 ? [undefined, option.efforts[0]] : [undefined];
      for (const effort of efforts) {
        const saved = effort ? { [key]: { agent: "claude", model: "saved-model", effort } } : {};
        const result = chooseModel(key, value, saved, catalog);
        assert.notEqual(result, null, `${key} ${option.label}`);
        const normalized = normalizeRoleOverride(result);
        assert.notEqual(normalized, undefined, `${key} ${option.label}`);
        assert.deepEqual(normalized, result, `${key} ${option.label}`);
        if (effort) assert.equal(result.effort, effort, `${key} ${option.label}`);
        else assert.equal(Object.hasOwn(result, "effort"), false, `${key} ${option.label}`);
      }
    }
  }
});

test("changedCount counts valid saved overrides among the named keys only", () => {
  const settings = {
    presetWorker: { agent: "deepseek", alibaba: true },
    presetReader: null,
    presetAuditor: { agent: "claude", model: "opus", effort: "high" },
    presetCompiler: { agent: "codex", unknown: true },
    presetDebloater: undefined,
  };
  assert.equal(
    changedCount(settings, ["presetWorker", "presetReader", "presetAuditor", "presetCompiler", "presetDebloater"]),
    2,
  );
  assert.equal(changedCount(settings, []), 0);
  assert.equal(changedCount({}, ["presetWorker"]), 0);
  assert.equal(changedCount(settings, ROLE_OVERRIDE_SETTINGS), 2);
});

test("modelsNote reports an error first, keeps quiet while loading, and names failures and agent notes", () => {
  assert.equal(
    modelsNote({ error: "offline", loading: true, agents: [{ agent: "claude", error: "x", note: "hello" }] }),
    "The models could not be loaded: offline",
  );
  assert.equal(modelsNote({ loading: true, agents: [{ agent: "claude", error: "x", note: "hello" }] }), "");
  assert.equal(modelsNote({ agents: [] }), "");
  assert.equal(modelsNote({}), "");
  assert.equal(modelsNote({ agents: null }), "");
  assert.equal(
    modelsNote({ agents: [{ agent: "claude", note: "Using the cached list." }] }),
    "Using the cached list.",
  );

  const text = modelsNote({
    loading: false,
    agents: [
      { agent: "claude", error: "timed out" },
      { agent: "codex", fallback: true },
      { agent: "acme", title: "Acme Studio", fallback: true },
      { agent: "gemini", title: "Gemini / Helium", note: "The cached list may be old." },
      { agent: "deepseek", note: "" },
      { agent: "qwen", note: 42 },
      { agent: "glm", fallback: false, note: "Second note." },
    ],
  });
  assert.equal(
    text,
    "Not everything could be asked for its models: Claude Code, OpenAI Codex, Acme Studio. The lists may be incomplete. "
      + "The cached list may be old. Second note.",
  );
});

test("inferAgentForModel picks the matching agent and falls back safely", () => {
  assert.equal(inferAgentForModel("claude-opus-4-6"), "claude");
  assert.equal(inferAgentForModel("deepseek-v3"), "deepseek");
  assert.equal(inferAgentForModel("gemini-2.5-pro"), "gemini");
  assert.equal(inferAgentForModel("gpt-5.4"), "codex");
  assert.equal(inferAgentForModel("qwen3-max"), "qwen");
  assert.equal(inferAgentForModel("glm-5.4"), "glm");
  assert.equal(inferAgentForModel("antigravity"), "antigravity");
  assert.equal(inferAgentForModel("mystery-model", "claude"), "claude");
  assert.equal(inferAgentForModel("mystery-model", "nonsense"), "deepseek");
  assert.equal(inferAgentForModel("", "gemini"), "gemini");
  assert.equal(inferAgentForModel("   "), "deepseek");
  assert.equal(CUSTOM_AGENTS.some((agent) => agent.id === "codex" && agent.label === "Codex"), true);
  assert.deepEqual([...CUSTOM_EFFORTS], ["low", "medium", "high", "xhigh", "max"]);
});

test("buildCustomModelOverride accepts agent:model, infers an agent and keeps effort", () => {
  assert.deepEqual(buildCustomModelOverride("claude-opus-4-6"), {
    ok: true,
    override: { agent: "claude", model: "claude-opus-4-6" },
  });
  assert.deepEqual(buildCustomModelOverride("codex:gpt-5.4", "", "deepseek", "high"), {
    ok: true,
    override: { agent: "codex", model: "gpt-5.4", effort: "high" },
  });
  assert.deepEqual(buildCustomModelOverride("gpt-5.4", "claude"), {
    ok: true,
    override: { agent: "claude", model: "gpt-5.4" },
  });
  assert.deepEqual(buildCustomModelOverride("mystery-model", "", "gemini"), {
    ok: true,
    override: { agent: "gemini", model: "mystery-model" },
  });
  assert.deepEqual(buildCustomModelOverride("  qwen3-max  "), {
    ok: true,
    override: { agent: "qwen", model: "qwen3-max" },
  });
  for (const [input, pattern] of [
    ["", /Type a model name/],
    ["   ", /Type a model name/],
    ["claude opus", /cannot contain spaces/],
    ["x".repeat(141), /too long/],
    ["bad\u0001model", /valid model ID/],
  ]) {
    const result = buildCustomModelOverride(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, pattern);
  }
});

test("filterModelGroups searches text, values, models, agents, providers and group labels", () => {
  const catalog = modelCatalog(models({
    workers: [
      { agent: "claude", model: "opus", label: "Opus 5.5" },
      { agent: "deepseek", provider: "alibaba", model: "deepseek-v3", label: "DeepSeek V3" },
      { agent: "qwen", alibaba: true, label: "Qwen Max" },
    ],
    auditors: [{ agent: "gemini", model: "helium", label: "Helium" }],
    agents: [{ agent: "claude", title: "Claude Code" }],
  }));
  const groups = modelChoice("low", "presetWorker", {}, catalog).groups;
  assert.deepEqual(filterModelGroups(groups, ""), groups);
  assert.deepEqual(filterModelGroups(groups, "opus").map((group) => group.options.map((option) => option.text)), [["Opus 5.5"]]);
  assert.deepEqual(filterModelGroups(groups, "DEEPSEEK-v3").map((group) => group.label), ["DeepSeek Harness"]);
  assert.deepEqual(filterModelGroups(groups, "qwen").map((group) => group.options.length), [1]);
  assert.deepEqual(filterModelGroups(groups, "claude code").map((group) => group.options.length), [1]);
  assert.deepEqual(filterModelGroups(groups, "nothing-matches"), []);
});

test("providerForChoice uses the offered provider, saved custom model and preset default", () => {
  const catalog = modelCatalog(models({
    workers: [
      { agent: "claude", model: "opus", label: "Opus 5.5" },
      { agent: "deepseek", model: "deepseek-v3", label: "DeepSeek V3" },
    ],
  }));
  const opus = catalog.workers.options.find((option) => option.model === "opus");
  assert.equal(providerForChoice("low", "presetWorker", {}, catalog), "deepseek");
  assert.equal(providerForChoice("low", "presetWorker", { presetWorker: { agent: "claude", model: "opus" } }, catalog), "claude");
  assert.equal(
    providerForChoice("low", "presetWorker", { presetWorker: { agent: "codex", model: "gpt-5.4" } }, catalog),
    "openai",
  );
  assert.equal(providerForChoice("high", "presetWorker", { presetWorker: { agent: "gemini", model: "not-offered" } }, catalog), "gemini");
  assert.equal(defaultAgentForRole("low", "presetWorker", { presetWorker: { agent: "qwen", model: "qwen3" } }), "qwen");
  assert.equal(defaultAgentForRole("low", "presetWorker", {}), "deepseek");
  assert.equal(catalog.workers.groups[0].options.find((option) => option.model === "opus").provider, "claude");
  assert.ok(opus, "the offered option keeps its key and efforts for choosing");
});

test("portablePresetJson leaves out null roles and local labels", () => {
  const text = portablePresetJson({
    preset: "low",
    presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high", label: "Local label" },
    presetReader: null,
    presetAuditor: { agent: "claude", model: "opus" },
  });
  assert.equal(text.includes("Local label"), false);
  assert.deepEqual(JSON.parse(text), {
    version: 1,
    preset: "low",
    roles: {
      presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high" },
      presetAuditor: { agent: "claude", model: "opus" },
    },
  });
  assert.deepEqual(JSON.parse(portablePresetJson({})), { version: 1, preset: null, roles: {} });
});
