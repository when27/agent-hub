import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModelOptionsFromCatalog, discoverSelectableModels } from "./models-catalog.js";
import { roleOverrideError } from "./presets.js";
import { dshProfileSnapshot, dshProfiles } from "../dsh-models.js";
import { selectDshRoute } from "../dsh-route.js";

function cliAgent(overrides = {}) {
  return {
    enabled: true,
    title: "CLI Agent",
    command: "codex",
    responseFormat: "codex",
    args: ["exec", "{mode}", "{model}", "{effort}", "-"],
    modeArgs: { edit: ["--approve-for-me"], read: ["--sandbox", "read-only"] },
    modelArgs: ["--model={model}"],
    effortArgs: ["-c", "model_reasoning_effort={effort}"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
    ...overrides,
  };
}

function deepseekAgent(overrides = {}) {
  return {
    enabled: true,
    title: "DeepSeek Harness",
    command: "dsh",
    responseFormat: "dsh",
    args: ["--profile", "headless", "{effort}", "{mode}", "-"],
    modeArgs: { edit: ["--permission-mode", "workspace-write"], read: ["--permission-mode", "read-only"] },
    effortArgs: ["--patch", "{effort}"],
    efforts: ["low", "high", "max"],
    dynamicRoutes: true,
    alibaba: { model: "deepseek-v4.1-flash-1214", efforts: ["low", "medium", "high", "max"] },
    ...overrides,
  };
}

function geminiAgent(overrides = {}) {
  return {
    enabled: true,
    title: "Gemini API reader",
    provider: "gemini",
    model: "gemini-3.5-flash-lite",
    ...overrides,
  };
}

function catalog(agent, overrides = {}) {
  return {
    agent,
    title: overrides.title ?? agent,
    enabled: true,
    selectable: true,
    defaultModel: null,
    defaultEffort: null,
    efforts: [],
    aliases: [],
    source: "configured",
    fallback: false,
    models: [],
    ...overrides,
  };
}

function assertCleanOverrides(options) {
  for (const option of options) {
    assert.equal(roleOverrideError(option.override), undefined, `invalid override ${JSON.stringify(option.override)}`);
    assert.equal(Object.hasOwn(option.override, "effort"), false, `override should not carry effort: ${option.key}`);
  }
}

test("buildModelOptionsFromCatalog marks Gemini models as auditor-only", () => {
  const config = geminiAgent();
  const options = buildModelOptionsFromCatalog(catalog("gemini", {
    title: "Gemini API reader",
    selectable: true,
    source: "configured",
    fallback: false,
    models: [
      { id: "gemini-3.5-flash-lite", default: true },
      { id: "gemini-3.5-flash" },
      { id: "gemini-3.5-flash" },
      { id: "" },
      { id: "bad id" },
      null,
    ],
  }), config);

  assert.equal(options.length, 2);
  assert.deepEqual(options.map((option) => option.override.model), ["gemini-3.5-flash-lite", "gemini-3.5-flash"]);
  for (const option of options) {
    assert.equal(option.agent, "gemini");
    assert.equal(option.supportsEdit, false);
    assert.equal(option.supportsReadOnly, true);
    assert.equal(option.source, "configured");
    assert.equal(option.fallback, false);
    assert.equal(option.key, `gemini::model:${option.model}`);
    assert.deepEqual(option.override, { agent: "gemini", model: option.model });
    assert.match(option.label, /Gemini API reader — /);
    assert.match(option.label, new RegExp(option.model));
    assert.deepEqual(option.efforts, []);
  }
  assertCleanOverrides(options);
  assert.deepEqual(buildModelOptionsFromCatalog(null, config), []);
  assert.deepEqual(buildModelOptionsFromCatalog([], config), []);
  assert.deepEqual(buildModelOptionsFromCatalog({}, config), []);
});

test("buildModelOptionsFromCatalog emits native and Alibaba routes for dynamic agents", () => {
  const config = deepseekAgent();
  const options = buildModelOptionsFromCatalog(catalog("deepseek", {
    title: "DeepSeek Harness",
    dynamicRoutes: true,
    selectable: true,
    defaultModel: "deepseek-flash",
    defaultEffort: "high",
    efforts: ["low", "high", "max"],
    alibaba: { model: "deepseek-v4.1-flash-1214", efforts: ["low", "medium", "high", "max"] },
    source: "configured",
    fallback: false,
  }), config);

  assert.equal(options.length, 2);
  const [native, alibaba] = options;
  assert.equal(native.key, "deepseek::default");
  assert.deepEqual(native.override, { agent: "deepseek" });
  assert.deepEqual(native.efforts, ["low", "high", "max"]);
  assert.equal(native.effortDefault, "high");
  assert.equal(native.model, undefined);
  assert.equal(native.alibaba, undefined);
  assert.equal(native.supportsEdit, true);
  assert.equal(native.supportsReadOnly, true);
  assert.match(native.label, /DeepSeek Harness — Native default \(deepseek-flash\)/);

  assert.equal(alibaba.key, "deepseek::alibaba");
  assert.deepEqual(alibaba.override, { agent: "deepseek", alibaba: true });
  assert.equal(alibaba.alibaba, true);
  assert.equal(alibaba.model, undefined);
  assert.deepEqual(alibaba.efforts, ["low", "medium", "high", "max"]);
  assert.equal(alibaba.effortDefault, "high");
  assert.match(alibaba.label, /DeepSeek Harness \(Alibaba\) — deepseek-v4\.1-flash-1214/);
  assertCleanOverrides(options);

  const editOnlyConfig = { ...deepseekAgent(), args: ["--profile", "headless", "{effort}"], modeArgs: {} };
  const editOnly = buildModelOptionsFromCatalog(catalog("deepseek", {
    title: "DeepSeek Harness",
    dynamicRoutes: true,
    selectable: true,
    efforts: ["low", "high"],
    alibaba: { model: "m", efforts: ["low"] },
  }), editOnlyConfig);
  assert.ok(editOnly.every((option) => option.supportsEdit === true));
  assert.ok(editOnly.every((option) => option.supportsReadOnly === false));
});

test("buildModelOptionsFromCatalog reads saved DSH profiles and disambiguates shared pairs", () => {
  const profiles = [
    {
      profile: "desktop",
      providers: [
        {
          provider: "alibaba-deepseek",
          models: [
            { id: "qwen4-max", efforts: ["high", "max"] },
            { id: "shared-model", efforts: ["medium"] },
            { id: "discovery-model", efforts: ["high"], discoveryOnly: true },
            { id: "invalid-model", invalid: true },
            { id: "error-model", error: "bad" },
            { id: "non-ok-model", status: "error" },
            { efforts: ["high"] },
            { id: "", efforts: ["high"] },
            { id: "bad model", efforts: ["high"] },
          ],
        },
        { provider: "only-desktop", models: [{ id: "m1", efforts: ["low"] }] },
        { provider: "solo", models: [{ id: "one-sided", efforts: ["high"] }] },
        { provider: "discovery-provider", discoveryOnly: true, models: [{ id: "m2", efforts: [] }] },
        { provider: "bad provider!", models: [{ id: "m9", efforts: [] }] },
      ],
      discoveryOnly: [{ provider: "incomplete", ids: ["example/v1"] }],
      skipped: true,
    },
    {
      profile: "headless",
      providers: [
        { provider: "alibaba-deepseek", models: [{ id: "shared-model", efforts: ["low", "max"] }] },
        { provider: "only-headless", models: [{ id: "m3" }] },
        {
          provider: "solo",
          models: [{ id: "one-sided", efforts: ["low"], discoveryOnly: true }],
        },
      ],
    },
  ];
  const options = buildModelOptionsFromCatalog(catalog("deepseek", {
    title: "DeepSeek Harness",
    dynamicRoutes: true,
    selectable: true,
    defaultModel: "deepseek-flash",
    efforts: ["low", "high", "max"],
    alibaba: { model: "deepseek-v4.1-flash-1214", efforts: ["low", "medium", "high", "max"] },
    profiles,
    source: "configured",
  }), deepseekAgent());

  const byKey = new Map(options.map((option) => [option.key, option]));
  assert.equal(options.length, 8);
  assert.ok(byKey.has("deepseek::default"));
  assert.ok(byKey.has("deepseek::alibaba"));

  const unique = byKey.get("deepseek::dsh:alibaba-deepseek:qwen4-max");
  assert.ok(unique);
  assert.deepEqual(unique.override, { agent: "deepseek", provider: "alibaba-deepseek", model: "qwen4-max" });
  assert.equal(Object.hasOwn(unique, "profile"), false);
  assert.equal(Object.hasOwn(unique.override, "profile"), false);
  assert.equal(unique.provider, "alibaba-deepseek");
  assert.equal(unique.model, "qwen4-max");
  assert.deepEqual(unique.efforts, ["high", "max"]);
  assert.equal(unique.label, "DeepSeek Harness — alibaba-deepseek / qwen4-max");
  assert.equal(unique.supportsEdit, true);
  assert.equal(unique.supportsReadOnly, true);

  const desktop = byKey.get("deepseek::dsh:alibaba-deepseek:shared-model:desktop");
  const headless = byKey.get("deepseek::dsh:alibaba-deepseek:shared-model:headless");
  assert.ok(desktop && headless);
  assert.deepEqual(desktop.override, {
    agent: "deepseek",
    provider: "alibaba-deepseek",
    model: "shared-model",
    profile: "desktop",
  });
  assert.deepEqual(headless.override, {
    agent: "deepseek",
    provider: "alibaba-deepseek",
    model: "shared-model",
    profile: "headless",
  });
  assert.equal(desktop.profile, "desktop");
  assert.equal(headless.profile, "headless");
  assert.deepEqual(desktop.efforts, ["medium"]);
  assert.deepEqual(headless.efforts, ["low", "max"]);
  assert.equal(desktop.label, "DeepSeek Harness — alibaba-deepseek / shared-model (desktop)");
  assert.equal(headless.label, "DeepSeek Harness — alibaba-deepseek / shared-model (headless)");

  const oneSided = byKey.get("deepseek::dsh:solo:one-sided");
  assert.ok(oneSided);
  assert.deepEqual(oneSided.override, { agent: "deepseek", provider: "solo", model: "one-sided" });
  assert.equal(Object.hasOwn(oneSided.override, "profile"), false);
  assert.deepEqual(oneSided.efforts, ["high"]);

  const desktopOnly = byKey.get("deepseek::dsh:only-desktop:m1");
  assert.ok(desktopOnly);
  assert.deepEqual(desktopOnly.efforts, ["low"]);
  const headlessOnly = byKey.get("deepseek::dsh:only-headless:m3:headless");
  assert.ok(headlessOnly);
  assert.deepEqual(headlessOnly.override, {
    agent: "deepseek",
    provider: "only-headless",
    model: "m3",
    profile: "headless",
  });
  assert.equal(headlessOnly.label, "DeepSeek Harness — only-headless / m3 (headless)");
  assert.deepEqual(headlessOnly.efforts, []);

  const skippedIds = [
    "discovery-model", "invalid-model", "error-model", "non-ok-model", "m2", "m9", "bad model",
  ];
  for (const option of options) {
    assert.equal(skippedIds.includes(option.model), false, `${option.key} should have been skipped`);
    assert.equal(option.source, "configured");
    assert.equal(option.fallback, false);
  }
  assert.ok(options.every((option) => option.override.provider !== "discovery-provider"));
  assertCleanOverrides(options);
});

test("saved DSH profile options stay callable with selectDshRoute", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hub-dsh-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const safe = `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKeyEnv: LAB_KEY
        api: openai-responses
        baseURL: https://lab.invalid/v1
        models:
          - id: model-a
            name: Model A
            reasoningEfforts: { low: low, high: high }
`;
  const rejectedProvider = `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKey: inline-secret
        api: openai-responses
        baseURL: https://lab.invalid/v1
        models:
          - id: model-a
`;
  const cases = [
    { name: "both profiles define the pair", files: { desktop: safe, headless: safe } },
    { name: "only one profile file exists", files: { desktop: safe } },
    { name: "the other profile cannot be read", files: { desktop: safe, headless: "- [broken YAML" } },
    { name: "the other profile skipped a rejected provider", files: { desktop: safe, headless: rejectedProvider } },
  ];
  for (const [index, scenario] of cases.entries()) {
    const home = join(root, `case-${index}`);
    for (const [profile, text] of Object.entries(scenario.files)) {
      mkdirSync(join(home, "profiles", profile), { recursive: true });
      writeFileSync(join(home, "profiles", profile, "cordis.patch.yml"), text);
    }
    const profiles = await dshProfiles(home);
    const snapshot = await dshProfileSnapshot(home);
    const options = buildModelOptionsFromCatalog(catalog("deepseek", {
      title: "DeepSeek Harness",
      dynamicRoutes: true,
      selectable: true,
      defaultModel: "deepseek-flash",
      efforts: ["low", "high", "max"],
      alibaba: { model: "deepseek-v4.1-flash-1214", efforts: ["low", "medium", "high", "max"] },
      profiles,
      source: "configured",
    }), deepseekAgent());
    const dshOptions = options.filter((option) => option.key.startsWith("deepseek::dsh:"));
    assert.ok(dshOptions.length > 0, scenario.name);
    for (const option of dshOptions) {
      const result = selectDshRoute(snapshot, option.override);
      assert.equal(result.ok, true, `${scenario.name}: ${option.key}: ${result.message}`);
    }
  }
});

test("buildModelOptionsFromCatalog emits one fixed option for shortcut DSH agents", () => {
  const qwenConfig = {
    enabled: true,
    title: "Qwen (Alibaba via dsh)",
    command: "dsh",
    responseFormat: "dsh",
    args: ["--profile", "headless", "{effort}", "{mode}", "-"],
    modeArgs: { read: ["--permission-mode", "read-only"] },
    efforts: ["low", "medium", "high", "max"],
  };
  const options = buildModelOptionsFromCatalog(catalog("qwen", {
    title: "Qwen (Alibaba via dsh)",
    selectable: false,
    defaultModel: "qwen4-max",
    efforts: ["low", "medium", "high", "max"],
    source: "configured",
    models: [],
  }), qwenConfig);

  assert.equal(options.length, 1);
  const [option] = options;
  assert.equal(option.key, "qwen::default");
  assert.deepEqual(option.override, { agent: "qwen" });
  assert.deepEqual(option.efforts, ["low", "medium", "high", "max"]);
  assert.equal(option.label, "Qwen (Alibaba via dsh) — qwen4-max");
  assert.equal(option.model, undefined);
  assert.equal(option.supportsEdit, true);
  assert.equal(option.supportsReadOnly, true);
  assertCleanOverrides(options);

  const fallbackLabel = buildModelOptionsFromCatalog(catalog("glm", {
    title: "GLM (Alibaba via dsh)",
    selectable: false,
    defaultModel: null,
    efforts: ["high"],
  }), qwenConfig);
  assert.equal(fallbackLabel[0].label, "GLM (Alibaba via dsh) — glm");
});

test("buildModelOptionsFromCatalog discovers CLI models, efforts and CLI-default fallback", () => {
  const config = cliAgent({ title: "OpenAI Codex" });
  const options = buildModelOptionsFromCatalog(catalog("codex", {
    title: "OpenAI Codex",
    selectable: true,
    defaultModel: null,
    defaultEffort: "high",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    source: "live",
    fallback: false,
    models: [
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", default: true, efforts: ["low", "medium", "high"] },
      { id: "gpt-5" },
    ],
  }), config);

  assert.equal(options.length, 2);
  const [astra, gpt5] = options;
  assert.equal(astra.key, "codex::model:gpt-6.3-astra");
  assert.deepEqual(astra.override, { agent: "codex", model: "gpt-6.3-astra" });
  assert.equal(astra.model, "gpt-6.3-astra");
  assert.deepEqual(astra.efforts, ["low", "medium", "high"]);
  assert.equal(astra.effortDefault, "high");
  assert.equal(astra.label, "OpenAI Codex — GPT-6.3 Astra (gpt-6.3-astra)");
  assert.equal(astra.source, "live");
  assert.equal(astra.fallback, false);
  assert.equal(astra.supportsEdit, true);
  assert.equal(astra.supportsReadOnly, true);

  assert.equal(gpt5.key, "codex::model:gpt-5");
  assert.deepEqual(gpt5.override, { agent: "codex", model: "gpt-5" });
  assert.deepEqual(gpt5.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(gpt5.effortDefault, "high");
  assert.equal(gpt5.label, "OpenAI Codex — gpt-5");
  assertCleanOverrides(options);

  const limited = buildModelOptionsFromCatalog(catalog("codex", {
    title: "OpenAI Codex",
    selectable: true,
    defaultEffort: "high",
    efforts: ["low", "high"],
    models: [{ id: "m", efforts: ["low"] }],
  }), config);
  assert.equal(Object.hasOwn(limited[0], "effortDefault"), false);

  const fallback = buildModelOptionsFromCatalog(catalog("codex", {
    title: "OpenAI Codex",
    selectable: true,
    defaultEffort: "high",
    efforts: ["low", "high"],
    source: "fallback",
    fallback: true,
    models: [],
  }), config);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].key, "codex::default");
  assert.deepEqual(fallback[0].override, { agent: "codex" });
  assert.equal(fallback[0].label, "OpenAI Codex — CLI default");
  assert.deepEqual(fallback[0].efforts, ["low", "high"]);
  assert.equal(fallback[0].effortDefault, "high");
  assert.equal(fallback[0].source, "fallback");
  assert.equal(fallback[0].fallback, true);

  const filtered = buildModelOptionsFromCatalog(catalog("claude", {
    title: "Claude Code",
    selectable: true,
    efforts: ["low", "high"],
    models: [{ id: "" }, { id: "bad id" }, null, { id: "bad id" }],
  }), cliAgent({ title: "Claude Code" }));
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].key, "claude::default");
  assert.equal(filtered[0].label, "Claude Code — CLI default");

  const editOnly = buildModelOptionsFromCatalog(catalog("codex", {
    title: "OpenAI Codex",
    selectable: true,
    efforts: ["low", "high"],
    models: [{ id: "gpt-6.3-astra" }],
  }), cliAgent({ args: ["exec", "{model}", "-"], modeArgs: { edit: ["--approve-for-me"] } }));
  assert.equal(editOnly.length, 1);
  assert.equal(editOnly[0].supportsEdit, true);
  assert.equal(editOnly[0].supportsReadOnly, false);
});

test("discoverSelectableModels runs enabled agents in parallel and survives failures", async () => {
  const catalogs = {
    gemini: catalog("gemini", {
      title: "Gemini API reader",
      selectable: true,
      source: "configured",
      models: [{ id: "gemini-3.5-flash-lite", default: true }, { id: "gemini-3.5-flash" }],
    }),
    deepseek: catalog("deepseek", {
      title: "DeepSeek Harness",
      dynamicRoutes: true,
      selectable: true,
      defaultModel: "deepseek-flash",
      efforts: ["low", "high", "max"],
      alibaba: { model: "deepseek-v4.1-flash-1214", efforts: ["low", "medium", "high", "max"] },
      profiles: [
        { profile: "desktop", providers: [{ provider: "alibaba-deepseek", models: [{ id: "qwen4-max", efforts: ["high", "max"] }] }] },
        { profile: "headless", providers: [{ provider: "alibaba-deepseek", models: [{ id: "qwen4-max", efforts: ["low", "high", "max"] }] }] },
      ],
    }),
    codex: catalog("codex", {
      title: "OpenAI Codex",
      selectable: true,
      defaultEffort: "high",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      source: "live",
      models: [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", efforts: ["low", "medium", "high"] }],
    }),
    claude: catalog("claude", {
      title: "Claude Code",
      selectable: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      source: "live",
      models: [{ id: "opus", efforts: ["high", "xhigh", "max"] }],
    }),
    antigravity: catalog("antigravity", {
      title: "Google Antigravity",
      selectable: true,
      efforts: ["none", "low", "medium", "high", "xhigh", "max"],
      source: "live",
      models: [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", efforts: ["high"] }],
    }),
    qwen: catalog("qwen", {
      title: "Qwen (Alibaba via dsh)",
      selectable: false,
      defaultModel: "qwen4-max",
      efforts: ["low", "medium", "high", "max"],
    }),
    broken: { agent: "broken", title: "Broken Agent", enabled: true, selectable: true },
    syncbroken: { agent: "syncbroken", title: "Sync Broken", enabled: true, selectable: true },
    errorcatalog: {
      agent: "errorcatalog",
      title: "Error Catalog",
      enabled: true,
      selectable: true,
      source: "fallback",
      fallback: true,
      error: "catalog failed",
    },
    disabledcatalog: {
      agent: "disabledcatalog",
      title: "Disabled Catalog",
      enabled: false,
      selectable: true,
      source: "configured",
    },
  };
  const config = {
    agents: {
      gemini: geminiAgent(),
      deepseek: deepseekAgent(),
      codex: cliAgent({ title: "OpenAI Codex" }),
      claude: cliAgent({ title: "Claude Code", command: "claude", responseFormat: "claude" }),
      antigravity: cliAgent({ title: "Google Antigravity", command: "agy", responseFormat: "agy" }),
      qwen: {
        enabled: true,
        title: "Qwen (Alibaba via dsh)",
        command: "dsh",
        responseFormat: "dsh",
        args: ["--profile", "headless", "{effort}", "{mode}", "-"],
        modeArgs: { read: ["--permission-mode", "read-only"] },
        efforts: ["low", "medium", "high", "max"],
      },
      broken: { enabled: true, title: "Broken Agent" },
      syncbroken: { enabled: true, title: "Sync Broken" },
      errorcatalog: { enabled: true, title: "Error Catalog" },
      disabledcatalog: { enabled: true, title: "Disabled Catalog" },
      disabled: { enabled: false, title: "Disabled Agent" },
    },
  };
  const calls = [];
  const gates = [];
  const listModelsFn = (receivedConfig, name) => {
    assert.equal(receivedConfig, config);
    calls.push(name);
    if (name === "syncbroken") throw new Error("synchronous boom");
    return new Promise((resolve, reject) => {
      gates.push(() => {
        if (name === "broken") reject(new Error("simulated discovery failure"));
        else resolve(catalogs[name]);
      });
    });
  };
  const pending = discoverSelectableModels(config, { listModelsFn, now: () => 1700000000000 });
  assert.deepEqual(calls, [
    "gemini", "deepseek", "codex", "claude", "antigravity", "qwen",
    "broken", "syncbroken", "errorcatalog", "disabledcatalog",
  ]);
  assert.equal(gates.length, 9);
  for (const gate of gates) gate();
  const result = await pending;

  assert.equal(result.generatedAt, 1700000000000);
  assert.ok(result.workers.every((option) => option.supportsEdit === true));
  assert.ok(result.auditors.every((option) => option.supportsReadOnly === true));
  assert.equal(result.workers.some((option) => option.agent === "gemini"), false);
  assert.ok(result.auditors.some((option) => option.agent === "gemini"));
  assert.ok(result.auditors.every((option) => option.agent !== "gemini" || option.supportsEdit === false));

  const workerKeys = result.workers.map((option) => option.key);
  for (const key of [
    "deepseek::default",
    "deepseek::alibaba",
    "deepseek::dsh:alibaba-deepseek:qwen4-max:desktop",
    "deepseek::dsh:alibaba-deepseek:qwen4-max:headless",
    "codex::model:gpt-6.3-astra",
    "claude::model:opus",
    "antigravity::model:gemini-4-neon-high",
    "qwen::default",
  ]) {
    assert.ok(workerKeys.includes(key), `missing worker option ${key}`);
  }
  const shared = result.workers.filter((option) => option.model === "qwen4-max");
  assert.equal(shared.length, 2);
  assert.deepEqual(shared.map((option) => option.profile).sort(), ["desktop", "headless"]);
  assert.ok(result.auditors.some((option) => option.key === "codex::model:gpt-6.3-astra"));
  assert.ok(result.auditors.some((option) => option.key === "deepseek::dsh:alibaba-deepseek:qwen4-max:desktop"));
  assertCleanOverrides([...result.workers, ...result.auditors]);

  assert.deepEqual(result.agents.map((entry) => entry.agent), [
    "gemini", "deepseek", "codex", "claude", "antigravity", "qwen",
    "broken", "syncbroken", "errorcatalog", "disabledcatalog",
  ]);
  assert.deepEqual(result.agents.find((entry) => entry.agent === "gemini"), {
    agent: "gemini", title: "Gemini API reader", source: "configured", fallback: false, count: 2,
  });
  assert.deepEqual(result.agents.find((entry) => entry.agent === "deepseek"), {
    agent: "deepseek", title: "DeepSeek Harness", source: "configured", fallback: false, count: 4,
  });
  assert.deepEqual(result.agents.find((entry) => entry.agent === "codex"), {
    agent: "codex", title: "OpenAI Codex", source: "live", fallback: false, count: 1,
  });
  assert.deepEqual(result.agents.find((entry) => entry.agent === "qwen"), {
    agent: "qwen", title: "Qwen (Alibaba via dsh)", source: "configured", fallback: false, count: 1,
  });
  const broken = result.agents.find((entry) => entry.agent === "broken");
  assert.equal(broken.count, 0);
  assert.equal(broken.error, "simulated discovery failure");
  const syncbroken = result.agents.find((entry) => entry.agent === "syncbroken");
  assert.equal(syncbroken.count, 0);
  assert.equal(syncbroken.error, "synchronous boom");
  const errorCatalog = result.agents.find((entry) => entry.agent === "errorcatalog");
  assert.equal(errorCatalog.count, 0);
  assert.equal(errorCatalog.source, "fallback");
  assert.equal(errorCatalog.fallback, true);
  assert.equal(errorCatalog.error, "catalog failed");
  const disabledCatalog = result.agents.find((entry) => entry.agent === "disabledcatalog");
  assert.equal(disabledCatalog.count, 0);
  assert.equal(disabledCatalog.error, "agent is disabled");
  assert.equal(calls.includes("disabled"), false);
  assert.equal(result.agents.some((entry) => entry.agent === "disabled"), false);
});

test("discoverSelectableModels propagates fallback flags and filters non-read-only agents", async () => {
  const config = {
    agents: {
      codex: cliAgent({ title: "OpenAI Codex" }),
      editonly: cliAgent({
        title: "Edit Only",
        command: "editonly",
        responseFormat: "codex",
        args: ["exec", "{model}", "{effort}", "-"],
        modeArgs: { edit: ["--yes"] },
      }),
    },
  };
  const result = await discoverSelectableModels(config, {
    listModelsFn: async (_cfg, name) => name === "codex"
      ? catalog("codex", {
          title: "OpenAI Codex",
          selectable: true,
          source: "fallback",
          fallback: true,
          efforts: ["low", "high"],
          models: [{ id: "gpt-fallback" }],
        })
      : catalog("editonly", {
          title: "Edit Only",
          selectable: true,
          source: "live",
          efforts: ["low", "high"],
          models: [{ id: "edit-model" }],
          note: "Your command is old.",
        }),
    now: () => 42,
  });
  assert.equal(result.generatedAt, 42);
  const fallbackOption = result.workers.find((option) => option.key === "codex::model:gpt-fallback");
  assert.ok(fallbackOption);
  assert.equal(fallbackOption.source, "fallback");
  assert.equal(fallbackOption.fallback, true);
  assert.ok(result.auditors.some((option) => option.key === "codex::model:gpt-fallback"));
  const editOption = result.workers.find((option) => option.key === "editonly::model:edit-model");
  assert.ok(editOption);
  assert.equal(editOption.supportsEdit, true);
  assert.equal(editOption.supportsReadOnly, false);
  assert.equal(result.auditors.some((option) => option.key === "editonly::model:edit-model"), false);
  assert.deepEqual(result.agents.map((entry) => entry.note), [undefined, "Your command is old."]);
  assert.deepEqual(result.agents.map((entry) => [entry.agent, entry.source, entry.fallback, entry.count]), [
    ["codex", "fallback", true, 1],
    ["editonly", "live", false, 1],
  ]);
});

test("discoverSelectableModels handles empty config and malformed catalogs safely", async () => {
  const empty = await discoverSelectableModels(null, {
    listModelsFn: async () => { throw new Error("should not be called"); },
    now: () => 7,
  });
  assert.deepEqual(empty, { generatedAt: 7, workers: [], auditors: [], agents: [] });

  const noAgents = await discoverSelectableModels({ agents: {} }, {
    listModelsFn: async () => { throw new Error("nope"); },
    now: () => 8,
  });
  assert.deepEqual(noAgents, { generatedAt: 8, workers: [], auditors: [], agents: [] });

  const config = {
    agents: {
      nullcat: { enabled: true, title: "Null Catalog" },
      thrower: { enabled: true, title: "Thrower" },
      good: {
        enabled: true,
        title: "Good",
        args: ["{mode}"],
        modeArgs: { read: ["--read-only"] },
      },
    },
  };
  const result = await discoverSelectableModels(config, {
    listModelsFn: (_cfg, name) => {
      if (name === "thrower") throw new Error(`bad\n\u0007error ${"x".repeat(300)}`);
      if (name === "nullcat") return null;
      return catalog("good", {
        title: "Good",
        selectable: false,
        defaultModel: "good-model",
        efforts: ["high"],
      });
    },
    now: () => 9,
  });
  assert.equal(result.generatedAt, 9);
  assert.deepEqual(result.workers.map((option) => option.key), ["good::default"]);
  assert.deepEqual(result.auditors.map((option) => option.key), ["good::default"]);
  const thrower = result.agents.find((entry) => entry.agent === "thrower");
  assert.equal(thrower.count, 0);
  assert.equal(thrower.error.includes("\n"), false);
  assert.equal(thrower.error.includes("\u0007"), false);
  assert.ok(thrower.error.length <= 200, `error is ${thrower.error.length} chars`);
  assert.match(thrower.error, /^bad error/);
  const nullcat = result.agents.find((entry) => entry.agent === "nullcat");
  assert.equal(nullcat.count, 0);
  assert.match(nullcat.error, /no catalog/);
});
