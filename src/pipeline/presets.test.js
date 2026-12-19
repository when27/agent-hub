import test from "node:test";
import assert from "node:assert/strict";
import {
  PRESETS,
  PRESET_IDS,
  PRESET_OVERRIDE_SETTING_KEYS,
  PRESET_ROLE_SETTING_MAP,
  formatPresetGuide,
  formatRoleOverride,
  getPreset,
  isValidPresetChoice,
  normalizePreset,
  normalizeRoleOverride,
  presetOverridesFromSettings,
  resolvePreset,
  roleOverrideError,
} from "./presets.js";

test("defines the three operation presets with no default", () => {
  assert.deepEqual([...PRESET_IDS], ["low", "medium", "high"]);
  assert.ok(Object.isFrozen(PRESET_IDS));
  assert.ok(Object.isFrozen(PRESETS));
  for (const id of PRESET_IDS) assert.ok(Object.isFrozen(PRESETS[id]));
  assert.equal(Object.hasOwn(PRESETS, "default"), false);
});

test("normalizePreset treats null, undefined, empty and none as no preset", () => {
  assert.equal(normalizePreset(null), null);
  assert.equal(normalizePreset(undefined), null);
  assert.equal(normalizePreset(""), null);
  assert.equal(normalizePreset("none"), null);
  assert.equal(normalizePreset("NONE"), null);
  assert.equal(normalizePreset("low"), "low");
  assert.equal(normalizePreset("medium"), "medium");
  assert.equal(normalizePreset("high"), "high");
  assert.equal(normalizePreset("HIGH"), "high");
  assert.equal(normalizePreset("unknown"), undefined);
  assert.equal(normalizePreset(123), undefined);
  assert.equal(normalizePreset({}), undefined);
});

test("isValidPresetChoice only accepts null and the exact preset ids", () => {
  assert.equal(isValidPresetChoice(null), true);
  assert.equal(isValidPresetChoice("low"), true);
  assert.equal(isValidPresetChoice("medium"), true);
  assert.equal(isValidPresetChoice("high"), true);
  assert.equal(isValidPresetChoice(undefined), false);
  assert.equal(isValidPresetChoice(""), false);
  assert.equal(isValidPresetChoice("none"), false);
  assert.equal(isValidPresetChoice("HIGH"), false);
  assert.equal(isValidPresetChoice("invalid"), false);
  assert.equal(isValidPresetChoice(2), false);
});

test("low and medium presets have scoped workers, reader, auditor and rosters", () => {
  for (const [id, workers] of [["low", 2], ["medium", 6]]) {
    const preset = getPreset(id);
    assert.equal(preset.id, id);
    assert.equal(preset.workers, workers);
    assert.equal(preset.implementation.count, workers);
    assert.equal(preset.implementation.agent, "deepseek");
    assert.equal(preset.implementation.alibaba, true);
    assert.equal(preset.implementation.effort, "high");
    assert.equal(preset.panelMode, "standard");
    assert.equal(preset.maxPatchCycles, 0);
    assert.equal(preset.reader.count, 1);
    assert.deepEqual([...preset.reader.agents], ["gemini", "antigravity"]);
    assert.equal(preset.auditor.model, "gpt-6.3-astra");
    assert.equal(preset.auditor.effort, "high");
    assert.ok(Array.isArray(preset.roster) && preset.roster.length >= 4);
    for (const row of preset.roster) {
      assert.deepEqual(Object.keys(row).sort(), ["model", "responsibility", "setting", "stage"]);
    }
  }
  assert.match(getPreset("low").summary, /2 DeepSeek workers/);
  assert.match(getPreset("medium").summary, /6 DeepSeek workers/);
});

test("high preset defines the multi-model DevOps pipeline and blind billboard", () => {
  const high = getPreset("high");
  assert.equal(high.workers, 6);
  assert.equal(high.panelMode, "blind-billboard");
  assert.equal(high.maxPatchCycles, 2);
  assert.equal(high.orchestrator.agent, "claude");
  assert.equal(high.orchestrator.mode, "normal (ultracode off)");
  assert.equal(high.architect.agent, "codex");
  assert.equal(high.architect.transitionModel, "opus-5.5");
  assert.equal(high.architect.transitionEffort, "xhigh");
  assert.equal(high.compiler.agent, "antigravity");
  assert.equal(high.compiler.model, "gemini-helium-high");
  assert.equal(high.finalJudge.agent, "claude");
  assert.equal(high.finalJudge.model, "opus");
  assert.equal(high.finalJudge.effort, "xhigh");
  assert.ok(Array.isArray(high.billboard));
  assert.ok(Object.isFrozen(high.billboard));
  assert.deepEqual(high.billboard.map(slot => slot.slot), ["glm", "qwen", "opus", "neon"]);
  assert.deepEqual(
    high.billboard.map(slot => [slot.file, slot.model, slot.effort]),
    [
      ["note_glm.md", "glm-5.4", "high"],
      ["note_qwen.md", "qwen4-max", "high"],
      ["note_opus.md", "opus", "xhigh"],
      ["note_neon.md", "gemini-4-neon-high", "high"],
    ],
  );
  assert.ok(Array.isArray(high.stages));
  assert.ok(Object.isFrozen(high.stages));
  assert.deepEqual(high.stages.map(stage => stage.id), [
    "plan", "implement", "compile", "billboard", "reconcile", "verify_push",
  ]);
  assert.deepEqual(high.roster.map(row => row.stage), [
    "Orchestrator",
    "Architect (Planner)",
    "Implementation",
    "Compiler / Gate",
    "Blind Billboard",
    "Final Judge",
  ]);
});

test("getPreset returns frozen presets or null", () => {
  assert.equal(getPreset("high"), PRESETS.high);
  assert.ok(Object.isFrozen(getPreset("high").finalJudge));
  assert.equal(getPreset("none"), null);
  assert.equal(getPreset(null), null);
  assert.equal(getPreset("__proto__"), null);
});

test("formatPresetGuide returns concise guidance for valid presets only", () => {
  for (const id of PRESET_IDS) {
    const guide = formatPresetGuide(id);
    assert.equal(typeof guide, "string");
    assert.ok(guide.length > 0 && guide.length <= 450, `${id} guide is ${guide.length} chars`);
    assert.match(guide, new RegExp(PRESETS[id].label));
  }
  assert.match(formatPresetGuide("high"), /blind billboard|Blind Billboard/i);
  assert.match(formatPresetGuide("high"), /combined\.diff/);
  assert.match(formatPresetGuide("low"), /DeepSeek/);
  assert.equal(formatPresetGuide(null), undefined);
  assert.equal(formatPresetGuide("invalid"), undefined);
});

test("roleOverrideError accepts null and valid role overrides", () => {
  assert.equal(roleOverrideError(null), undefined);
  assert.equal(roleOverrideError(undefined), undefined);
  assert.equal(roleOverrideError({ agent: "codex" }), undefined);
  assert.equal(roleOverrideError({ agent: "codex", model: "gpt-6.3-astra", effort: "high" }), undefined);
  assert.equal(roleOverrideError({ agent: "deepseek", alibaba: true, effort: "max" }), undefined);
  assert.equal(roleOverrideError({ agent: "deepseek", alibaba: false }), undefined);
  assert.equal(roleOverrideError({
    agent: "deepseek",
    provider: "alibaba-deepseek",
    model: "qwen4-max",
    profile: "desktop",
    effort: "xhigh",
    label: "Qwen 4 Max",
  }), undefined);
  assert.equal(roleOverrideError({ agent: "claude", model: "opus", label: "Opus 5.5 (xhigh)" }), undefined);
  assert.equal(roleOverrideError({ agent: "codex", model: "m".repeat(120), effort: "HIGH" }), undefined);
  assert.equal(roleOverrideError({ agent: "a".repeat(32) }), undefined);
  assert.equal(Object.getPrototypeOf(normalizeRoleOverride({ agent: "codex" })), Object.prototype);
});

test("roleOverrideError rejects invalid shapes, keys and field values", () => {
  for (const value of ["codex", "", "default", "none", 42, true, [], new Date(), () => {}]) {
    const error = roleOverrideError(value, "presetWorker");
    assert.equal(typeof error, "string");
    assert.match(error, /^presetWorker /);
  }
  assert.match(roleOverrideError({ agent: "codex", unknown: 1 }), /unknown key "unknown".*Allowed keys: agent, model, effort, alibaba, provider, profile, label/);
  assert.match(roleOverrideError({}), /override\.agent/);
  for (const agent of ["", "Codex", "1codex", "code x", "a".repeat(33), "-codex"]) {
    assert.match(roleOverrideError({ agent }), /override\.agent/, JSON.stringify(agent));
  }
  assert.match(roleOverrideError({ agent: "deepseek", alibaba: "true" }), /override\.alibaba must be true or false/);
  for (const value of [
    { agent: "deepseek", alibaba: true, model: "m" },
    { agent: "deepseek", alibaba: true, provider: "p", model: "m" },
    { agent: "deepseek", alibaba: true, provider: "p", model: "m", profile: "desktop" },
  ]) {
    assert.match(roleOverrideError(value), /override\.alibaba cannot be combined with provider, model or profile/);
  }
  for (const provider of ["", ".bad", "bad provider", "p".repeat(65), "p/ath"]) {
    assert.match(roleOverrideError({ agent: "deepseek", provider, model: "m" }), /override\.provider/, JSON.stringify(provider));
  }
  assert.match(roleOverrideError({ agent: "deepseek", provider: "p" }), /override\.provider requires model/);
  assert.match(roleOverrideError({ agent: "deepseek", provider: "p", model: "m", profile: "acp" }), /override\.profile must be "desktop" or "headless"/);
  assert.match(roleOverrideError({ agent: "deepseek", profile: "desktop", model: "m" }), /override\.profile requires provider and model/);
  assert.match(roleOverrideError({ agent: "deepseek", provider: "p", profile: "headless" }), /override\.provider requires model/);
  for (const model of ["", "m 1", "m\n1", "m\t1", "m\u00071", "m\u007f", "m\u2028", "m".repeat(121)]) {
    assert.match(roleOverrideError({ agent: "codex", model }), /override\.model/, JSON.stringify(model));
  }
  for (const effort of ["", "high!", "hi gh", "e".repeat(33), 5]) {
    assert.match(roleOverrideError({ agent: "codex", effort }), /override\.effort/, JSON.stringify(effort));
  }
  for (const label of ["", "   ", "\n", "bad\u0007label", "l".repeat(121), 7]) {
    assert.match(roleOverrideError({ agent: "codex", label }), /override\.label/, JSON.stringify(label));
  }
  const throwing = {};
  Object.defineProperty(throwing, "agent", { enumerable: true, get() { throw new Error("boom"); } });
  assert.match(roleOverrideError(throwing), /override could not be read/);
});

test("normalizeRoleOverride normalizes defaults, trims labels and rejects invalid values", () => {
  for (const value of [null, undefined, "", "default", "DEFAULT", "none", " NONE "]) {
    assert.equal(normalizeRoleOverride(value), null, JSON.stringify(value));
  }
  for (const value of ["low", "codex", 0, true, [], { agent: "Bad" }, { agent: "codex", unknown: 1 }]) {
    assert.equal(normalizeRoleOverride(value), undefined, JSON.stringify(value));
  }
  assert.deepEqual(normalizeRoleOverride({ agent: "codex" }), { agent: "codex" });
  const input = {
    agent: "deepseek",
    provider: "alibaba-deepseek",
    model: "qwen4-max",
    profile: "desktop",
    effort: "high",
    label: "  Qwen 4 Max  ",
  };
  const normalized = normalizeRoleOverride(input);
  assert.deepEqual(normalized, {
    agent: "deepseek",
    model: "qwen4-max",
    effort: "high",
    provider: "alibaba-deepseek",
    profile: "desktop",
    label: "Qwen 4 Max",
  });
  assert.equal(input.label, "  Qwen 4 Max  ");
  assert.deepEqual(Object.keys(normalizeRoleOverride({ agent: "codex", alibaba: false })), ["agent", "alibaba"]);
});

test("formatRoleOverride builds concise labels or uses a clean label", () => {
  assert.equal(formatRoleOverride({ agent: "codex", model: "gpt-6.3-astra", effort: "high" }), "codex / gpt-6.3-astra (high)");
  assert.equal(formatRoleOverride({ agent: "deepseek", alibaba: true, effort: "max" }), "deepseek (alibaba, max)");
  assert.equal(
    formatRoleOverride({ agent: "deepseek", provider: "alibaba-deepseek", model: "qwen4-max", effort: "high" }),
    "deepseek [alibaba-deepseek/qwen4-max] (high)",
  );
  assert.equal(formatRoleOverride({ agent: "claude", model: "opus", effort: "xhigh", label: "  Opus 5.5 (xhigh)  " }), "Opus 5.5 (xhigh)");
  assert.equal(formatRoleOverride({ agent: "codex", model: "m" }), "codex / m");
  assert.equal(formatRoleOverride({ agent: "deepseek", alibaba: true }), "deepseek (alibaba)");
  assert.equal(formatRoleOverride({ agent: "deepseek" }), "deepseek");
  assert.equal(formatRoleOverride({ agent: "codex", effort: "high" }), "codex (high)");
  assert.equal(
    formatRoleOverride({ agent: "deepseek", provider: "p", model: "m", profile: "headless", effort: "max" }),
    "deepseek [p/m] (headless, max)",
  );
  assert.equal(formatRoleOverride({ agent: "deepseek", provider: "p", model: "m" }), "deepseek [p/m]");
  for (const value of [null, undefined, "none", { agent: "Bad" }]) {
    assert.equal(formatRoleOverride(value), undefined);
  }
});

test("resolvePreset returns a fresh copy and applies valid worker overrides", () => {
  const base = getPreset("low");
  const plain = resolvePreset("low");
  assert.notEqual(plain, base);
  assert.notEqual(plain.roster, base.roster);
  assert.deepEqual(plain, base);
  plain.roster[0].model = "changed";
  assert.notEqual(base.roster[0].model, "changed");

  const resolved = resolvePreset("low", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Codex Astra" },
  });
  assert.deepEqual(resolved.implementation, {
    count: 2,
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    label: "Codex Astra",
    override: true,
  });
  const row = resolved.roster.find((item) => item.stage === "Implementation");
  assert.equal(row.model, "Codex Astra (2 workers, high effort)");
  assert.equal(row.setting, "Custom route");
  assert.equal(row.responsibility, base.roster.find((item) => item.stage === "Implementation").responsibility);
  assert.deepEqual(resolved.roster.find((item) => item.stage === "Auditor"), base.roster.find((item) => item.stage === "Auditor"));
  assert.deepEqual(resolved.auditor, base.auditor);
  assert.equal(getPreset("low").implementation.agent, "deepseek");
  assert.equal(getPreset("low").implementation.alibaba, true);

  const alibaba = resolvePreset("medium", { worker: { agent: "deepseek", alibaba: true, effort: "max" } });
  assert.deepEqual(alibaba.implementation, {
    count: 6,
    agent: "deepseek",
    effort: "max",
    alibaba: true,
    label: "deepseek (alibaba, max)",
    override: true,
  });
  const alibabaRow = alibaba.roster.find((item) => item.stage === "Implementation");
  assert.equal(alibabaRow.model, "deepseek (6 workers, max effort)");
  assert.equal(alibabaRow.setting, "Alibaba route");

  const native = resolvePreset("low", { worker: { agent: "deepseek" } });
  assert.deepEqual(native.implementation, { count: 2, agent: "deepseek", label: "deepseek", override: true });
  const nativeRow = native.roster.find((item) => item.stage === "Implementation");
  assert.equal(nativeRow.model, "deepseek (2 workers)");
  assert.equal(nativeRow.setting, "Native route");

  const routed = resolvePreset("low", {
    worker: { agent: "deepseek", provider: "alibaba-deepseek", model: "qwen4-max", profile: "desktop", effort: "high" },
  });
  assert.equal(routed.implementation.provider, "alibaba-deepseek");
  assert.equal(routed.implementation.profile, "desktop");
  assert.equal(routed.implementation.label, "deepseek [alibaba-deepseek/qwen4-max] (desktop, high)");
  const routedRow = routed.roster.find((item) => item.stage === "Implementation");
  assert.equal(routedRow.model, "deepseek [alibaba-deepseek/qwen4-max] (2 workers, high effort)");
  assert.equal(routedRow.setting, "Saved DSH route (desktop)");

  const builtLabel = resolvePreset("medium", { worker: { agent: "codex", model: "m", effort: "high" } });
  assert.equal(builtLabel.implementation.label, "codex / m (high)");
});

test("resolvePreset updates auditor for low/medium and finalJudge for high", () => {
  const medium = resolvePreset("medium", {
    auditor: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon" },
  });
  assert.deepEqual(medium.auditor, {
    count: 1,
    agent: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    label: "Neon",
    override: true,
  });
  assert.equal(medium.finalJudge, undefined);
  const mediumRow = medium.roster.find((item) => item.stage === "Auditor");
  assert.equal(mediumRow.model, "Neon");
  assert.equal(mediumRow.setting, "high effort");
  assert.equal(mediumRow.responsibility, getPreset("medium").roster.find((item) => item.stage === "Auditor").responsibility);
  assert.deepEqual(medium.implementation, getPreset("medium").implementation);

  const high = resolvePreset("high", { auditor: { agent: "deepseek", alibaba: true, effort: "max" } });
  assert.equal(high.auditor, undefined);
  assert.deepEqual(high.finalJudge, {
    agent: "deepseek",
    effort: "max",
    alibaba: true,
    label: "deepseek (alibaba, max)",
    override: true,
    responsibility: getPreset("high").finalJudge.responsibility,
  });
  const highRow = high.roster.find((item) => item.stage === "Final Judge");
  assert.equal(highRow.model, "deepseek");
  assert.equal(highRow.setting, "Alibaba route, max effort");
  assert.equal(highRow.responsibility, getPreset("high").finalJudge.responsibility);
  assert.deepEqual(high.billboard, getPreset("high").billboard);
  assert.deepEqual(high.stages, getPreset("high").stages);
  assert.equal(getPreset("high").finalJudge.agent, "claude");

  const both = resolvePreset("low", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    auditor: { agent: "claude", model: "opus", effort: "xhigh" },
  });
  assert.equal(both.implementation.agent, "codex");
  assert.equal(both.auditor.agent, "claude");
  assert.equal(both.auditor.label, "claude / opus (xhigh)");
});

test("resolvePreset ignores invalid/default overrides and rejects unknown presets", () => {
  for (const id of [null, undefined, "none", "invalid", "__proto__", 1, {}]) {
    assert.equal(resolvePreset(id), null, JSON.stringify(id));
  }
  assert.deepEqual(resolvePreset("low", { worker: { agent: "Bad" }, auditor: { provider: "p" } }), getPreset("low"));
  assert.deepEqual(resolvePreset("low", { worker: "none", auditor: "" }), getPreset("low"));
  assert.deepEqual(resolvePreset("low", { worker: "default", auditor: null }), getPreset("low"));
});

test("formatPresetGuide reflects worker and auditor overrides compactly", () => {
  const low = formatPresetGuide("low", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    auditor: { agent: "claude", model: "opus", effort: "xhigh", label: "Opus 5.5" },
  });
  assert.match(low, /Low preset:/);
  assert.match(low, /workers: codex \/ gpt-6\.3-astra \(high\)/);
  assert.match(low, /auditor: Opus 5\.5/);
  assert.doesNotMatch(low, /DeepSeek/);
  assert.ok(low.length <= 550);

  const medium = formatPresetGuide("medium", { worker: { agent: "deepseek", alibaba: true, effort: "max" } });
  assert.match(medium, /workers: deepseek \(alibaba, max\)/);
  assert.match(medium, /auditor: GPT-6\.3 Astra/);
  assert.ok(medium.length <= 550);

  const high = formatPresetGuide("high", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    auditor: { agent: "claude", model: "opus", effort: "xhigh" },
  });
  assert.match(high, /workers: codex \/ gpt-6\.3-astra \(high\)/);
  assert.match(high, /final judge: claude \/ opus \(xhigh\)/);
  assert.match(high, /blind billboard/i);
  assert.match(high, /combined\.diff/);
  assert.ok(high.length <= 550, `high guide is ${high.length} chars`);

  const highJudge = formatPresetGuide("high", {
    auditor: { agent: "deepseek", alibaba: true, effort: "max", label: "DeepSeek Max" },
  });
  assert.match(highJudge, /workers: DeepSeek \(6 workers\)/);
  assert.match(highJudge, /final judge: DeepSeek Max/);
  assert.ok(highJudge.length <= 550);
  assert.equal(
    formatRoleOverride({ agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "GPT-6.3 Astra" }),
    "GPT-6.3 Astra (high)",
  );

  const resolved = resolvePreset("low", { worker: { agent: "codex", model: "m", effort: "high" } });
  const fromResolved = formatPresetGuide(resolved);
  assert.match(fromResolved, /workers: codex \/ m \(high\)/);
  assert.doesNotMatch(fromResolved, /DeepSeek/);
  assert.equal(formatPresetGuide(PRESETS.medium), formatPresetGuide("medium"));
  assert.equal(formatPresetGuide({ id: "low" }), formatPresetGuide("low"));
});

test("formatPresetGuide handles invalid overrides and keeps long labels within budget", () => {
  const defaultLow = formatPresetGuide("low");
  assert.equal(formatPresetGuide("low", { worker: { agent: "Bad" } }), defaultLow);
  assert.equal(formatPresetGuide("low", { worker: null, auditor: undefined }), defaultLow);
  assert.equal(formatPresetGuide("low", null), defaultLow);
  assert.equal(formatPresetGuide("low", "weird"), defaultLow);
  assert.equal(formatPresetGuide(null, { worker: { agent: "codex" } }), undefined);

  for (const id of PRESET_IDS) {
    const guide = formatPresetGuide(id, {
      worker: { agent: "codex", model: "model-name", effort: "high", label: "W".repeat(120) },
      auditor: { agent: "claude", model: "opus", effort: "xhigh", label: "A".repeat(120) },
    });
    assert.ok(guide.length <= 550, `${id} guide with long labels is ${guide.length} chars`);
    assert.match(guide, new RegExp(PRESETS[id].label));
  }
});

test("exports the ten preset role setting keys in a frozen map and list", () => {
  const expectedMap = {
    worker: "presetWorker",
    reader: "presetReader",
    auditor: "presetAuditor",
    orchestrator: "presetOrchestrator",
    architect: "presetArchitect",
    compiler: "presetCompiler",
    billboardGlm: "presetBillboardGlm",
    billboardQwen: "presetBillboardQwen",
    billboardOpus: "presetBillboardOpus",
    billboardNeon: "presetBillboardNeon",
  };
  assert.deepEqual(PRESET_ROLE_SETTING_MAP, expectedMap);
  assert.deepEqual(Object.keys(PRESET_ROLE_SETTING_MAP), Object.keys(expectedMap));
  assert.deepEqual([...PRESET_OVERRIDE_SETTING_KEYS], Object.values(expectedMap));
  assert.equal(new Set(PRESET_OVERRIDE_SETTING_KEYS).size, 10);
  assert.ok(Object.isFrozen(PRESET_ROLE_SETTING_MAP));
  assert.ok(Object.isFrozen(PRESET_OVERRIDE_SETTING_KEYS));
  for (const settingKey of PRESET_OVERRIDE_SETTING_KEYS) {
    assert.match(settingKey, /^preset[A-Z][A-Za-z0-9]*$/);
  }
});

test("presetOverridesFromSettings returns normalized overrides and null for missing or invalid keys", () => {
  const overrides = presetOverridesFromSettings({
    presetWorker: { agent: "codex", model: "m", label: "  Worker  " },
    presetReader: "default",
    presetAuditor: { agent: "Bad" },
    presetOrchestrator: null,
    presetArchitect: { agent: "codex", alibaba: true, unknown: 1 },
    presetCompiler: "none",
    presetBillboardGlm: { agent: "glm", model: "glm-6", effort: "high" },
    presetBillboardQwen: "  NONE  ",
  });
  assert.deepEqual(overrides, {
    worker: { agent: "codex", model: "m", label: "Worker" },
    reader: null,
    auditor: null,
    orchestrator: null,
    architect: null,
    compiler: null,
    billboardGlm: { agent: "glm", model: "glm-6", effort: "high" },
    billboardQwen: null,
    billboardOpus: null,
    billboardNeon: null,
  });
  assert.deepEqual(Object.keys(overrides).sort(), Object.keys(PRESET_ROLE_SETTING_MAP).sort());
  const allNull = {
    worker: null,
    reader: null,
    auditor: null,
    orchestrator: null,
    architect: null,
    compiler: null,
    billboardGlm: null,
    billboardQwen: null,
    billboardOpus: null,
    billboardNeon: null,
  };
  for (const value of [{}, undefined, null, "presetWorker", [], 42, true]) {
    assert.deepEqual(presetOverridesFromSettings(value), allNull, JSON.stringify(value));
  }
});

test("presetOverridesFromSettings never throws and keeps valid roles when another key throws", () => {
  const settings = {
    presetWorker: { agent: "codex" },
    presetBillboardNeon: { agent: "gemini", model: "gemini-4-neon-high", effort: "high" },
  };
  Object.defineProperty(settings, "presetReader", {
    enumerable: true,
    get() { throw new Error("boom"); },
  });
  Object.defineProperty(settings, "presetArchitect", {
    enumerable: true,
    get() { return { agent: "Bad" }; },
  });
  const overrides = presetOverridesFromSettings(settings);
  assert.deepEqual(overrides.worker, { agent: "codex" });
  assert.deepEqual(overrides.billboardNeon, { agent: "gemini", model: "gemini-4-neon-high", effort: "high" });
  assert.equal(overrides.reader, null);
  assert.equal(overrides.architect, null);
  assert.equal(overrides.auditor, null);
  assert.equal(overrides.orchestrator, null);
  assert.equal(overrides.compiler, null);
  assert.equal(overrides.billboardGlm, null);
  assert.equal(overrides.billboardQwen, null);
  assert.equal(overrides.billboardOpus, null);

  const hostile = new Proxy({}, { get() { throw new Error("denied"); } });
  assert.doesNotThrow(() => presetOverridesFromSettings(hostile));
  assert.equal(presetOverridesFromSettings(hostile).worker, null);
});

test("resolvePreset updates reader and Reader roster row for low and medium without mutating PRESETS", () => {
  const baseLow = getPreset("low");
  const low = resolvePreset("low", {
    reader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon Review" },
  });
  assert.deepEqual(low.reader, {
    count: 1,
    agents: ["gemini", "antigravity"],
    agent: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    label: "Neon Review",
    override: true,
  });
  const lowRow = low.roster.find((item) => item.stage === "Reader");
  assert.equal(lowRow.model, "Neon Review");
  assert.equal(lowRow.setting, "high effort");
  assert.equal(lowRow.responsibility, baseLow.roster.find((item) => item.stage === "Reader").responsibility);
  assert.deepEqual(low.implementation, baseLow.implementation);
  assert.deepEqual(low.auditor, baseLow.auditor);
  assert.equal(baseLow.reader.label, "Gemini / Helium");
  assert.equal(baseLow.reader.override, undefined);
  assert.equal(baseLow.roster.find((item) => item.stage === "Reader").model, "Gemini / Helium");
  assert.ok(Object.isFrozen(baseLow.reader));

  const medium = resolvePreset("medium", { reader: { agent: "antigravity", alibaba: true, effort: "max" } });
  assert.deepEqual(medium.reader, {
    count: 1,
    agents: ["gemini", "antigravity"],
    agent: "antigravity",
    alibaba: true,
    effort: "max",
    label: "antigravity (alibaba, max)",
    override: true,
  });
  const mediumRow = medium.roster.find((item) => item.stage === "Reader");
  assert.equal(mediumRow.model, "antigravity");
  assert.equal(mediumRow.setting, "Alibaba route, max effort");
  assert.equal(getPreset("medium").reader.label, "Gemini / Helium");

  const routed = resolvePreset("medium", {
    reader: { agent: "gemini", provider: "dsh", model: "gemini-helium-high", profile: "headless", effort: "high" },
  });
  assert.equal(routed.reader.label, "gemini [dsh/gemini-helium-high] (headless, high)");
  const routedRow = routed.roster.find((item) => item.stage === "Reader");
  assert.equal(routedRow.model, "gemini [dsh/gemini-helium-high]");
  assert.equal(routedRow.setting, "Saved DSH route (headless), high effort");
});

test("resolvePreset updates architect and Architect (Planner) roster row on low, medium and high", () => {
  for (const id of ["low", "medium"]) {
    const base = getPreset(id);
    const resolved = resolvePreset(id, {
      architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Planner Astra" },
    });
    assert.deepEqual(resolved.architect, {
      role: "architect",
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      label: "Planner Astra",
      override: true,
    });
    const row = resolved.roster.find((item) => item.stage === "Architect (Planner)");
    assert.equal(row.model, "Planner Astra");
    assert.equal(row.setting, "high effort");
    assert.equal(row.responsibility, base.roster.find((item) => item.stage === "Architect (Planner)").responsibility);
    assert.equal(base.architect.label, "User-facing AI agent (active harness)");
    assert.equal(base.architect.override, undefined);
    assert.equal(
      base.roster.find((item) => item.stage === "Architect (Planner)").model,
      "User-facing AI agent (active harness)",
    );
    assert.ok(Object.isFrozen(base.architect));
  }

  const mediumBuilt = resolvePreset("medium", { architect: { agent: "codex", model: "m" } });
  assert.deepEqual(mediumBuilt.architect, {
    role: "architect",
    agent: "codex",
    model: "m",
    override: true,
    label: "codex / m",
  });
  const mediumRow = mediumBuilt.roster.find((item) => item.stage === "Architect (Planner)");
  assert.equal(mediumRow.model, "codex / m");
  assert.equal(mediumRow.setting, "Custom override");

  const highBase = getPreset("high");
  const high = resolvePreset("high", {
    architect: { agent: "claude", model: "opus", effort: "xhigh", label: "Opus Planner" },
  });
  assert.deepEqual(high.architect, {
    transitionModel: "opus-5.5",
    transitionEffort: "xhigh",
    responsibility: highBase.architect.responsibility,
    agent: "claude",
    model: "opus",
    effort: "xhigh",
    label: "Opus Planner",
    override: true,
  });
  const highRow = high.roster.find((item) => item.stage === "Architect (Planner)");
  assert.equal(highRow.model, "Opus Planner");
  assert.equal(highRow.setting, "xhigh effort");
  assert.equal(highRow.responsibility, highBase.architect.responsibility);
  assert.equal(highBase.architect.agent, "codex");
  assert.equal(highBase.architect.label, "GPT-6.3 Astra (temporary) -> Opus 5.5 (xhigh)");
  assert.equal(
    highBase.roster.find((item) => item.stage === "Architect (Planner)").model,
    "GPT-6.3 Astra (temporary) -> Opus 5.5 (xhigh)",
  );

  const highAlibaba = resolvePreset("high", { architect: { agent: "deepseek", alibaba: true, effort: "max" } });
  assert.equal(highAlibaba.architect.label, "deepseek (alibaba, max)");
  assert.equal(highAlibaba.architect.alibaba, true);
  const highAlibabaRow = highAlibaba.roster.find((item) => item.stage === "Architect (Planner)");
  assert.equal(highAlibabaRow.model, "deepseek");
  assert.equal(highAlibabaRow.setting, "Alibaba route, max effort");
});

test("resolvePreset updates orchestrator and compiler slots and roster rows on high", () => {
  const base = getPreset("high");
  const orchestrated = resolvePreset("high", {
    orchestrator: { agent: "claude", model: "opus", effort: "high", label: "Lead Orchestrator" },
  });
  assert.deepEqual(orchestrated.orchestrator, {
    mode: "normal (ultracode off)",
    responsibility: base.orchestrator.responsibility,
    agent: "claude",
    model: "opus",
    effort: "high",
    label: "Lead Orchestrator",
    override: true,
  });
  const orchestratorRow = orchestrated.roster.find((item) => item.stage === "Orchestrator");
  assert.equal(orchestratorRow.model, "Lead Orchestrator");
  assert.equal(orchestratorRow.setting, "high effort");
  assert.equal(orchestratorRow.responsibility, base.orchestrator.responsibility);
  assert.equal(base.orchestrator.model, undefined);
  assert.equal(base.orchestrator.override, undefined);
  assert.equal(base.roster.find((item) => item.stage === "Orchestrator").model, "Claude");
  assert.ok(Object.isFrozen(base.orchestrator));

  const compiled = resolvePreset("high", {
    compiler: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Gate" },
  });
  assert.deepEqual(compiled.compiler, {
    responsibility: base.compiler.responsibility,
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    label: "Astra Gate",
    override: true,
  });
  const compilerRow = compiled.roster.find((item) => item.stage === "Compiler / Gate");
  assert.equal(compilerRow.model, "Astra Gate");
  assert.equal(compilerRow.setting, "high effort");
  assert.equal(compilerRow.responsibility, base.compiler.responsibility);
  assert.equal(base.compiler.label, "Gemini Helium (high)");
  assert.equal(base.compiler.override, undefined);
  assert.equal(base.roster.find((item) => item.stage === "Compiler / Gate").model, "Gemini Helium (high)");
  assert.ok(Object.isFrozen(base.compiler));

  for (const id of ["low", "medium"]) {
    assert.deepEqual(resolvePreset(id, {
      orchestrator: { agent: "claude", model: "opus" },
      compiler: { agent: "codex", model: "m" },
    }), getPreset(id), id);
  }
});

test("resolvePreset updates each billboard slot and the Blind Billboard roster row on high", () => {
  const base = getPreset("high");
  const baseRow = base.roster.find((item) => item.stage === "Blind Billboard");
  const expectedBaseModel = "GLM-5.4, Qwen4-Max, Opus 5.5 (xhigh), Neon (high)";
  assert.equal(baseRow.model, expectedBaseModel);
  const baseSlots = {
    glm: { file: "note_glm.md", agent: "glm", label: "GLM-5.4" },
    qwen: { file: "note_qwen.md", agent: "qwen", label: "Qwen4-Max" },
    opus: { file: "note_opus.md", agent: "claude", label: "Opus 5.5 (xhigh)" },
    neon: { file: "note_neon.md", agent: "antigravity", label: "Neon (high)" },
  };
  for (const [role, slotKey] of [
    ["billboardGlm", "glm"],
    ["billboardQwen", "qwen"],
    ["billboardOpus", "opus"],
    ["billboardNeon", "neon"],
  ]) {
    const resolved = resolvePreset("high", {
      [role]: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Slot Override" },
    });
    const slot = resolved.billboard.find((item) => item.slot === slotKey);
    assert.deepEqual(slot, {
      slot: slotKey,
      file: baseSlots[slotKey].file,
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      label: "Slot Override (high)",
      override: true,
    }, role);
    for (const other of resolved.billboard.filter((item) => item.slot !== slotKey)) {
      assert.deepEqual(other, base.billboard.find((item) => item.slot === other.slot), `${role} ${other.slot}`);
    }
    const expectedLabels = base.billboard.map((item) => (item.slot === slotKey ? "Slot Override (high)" : item.label));
    const row = resolved.roster.find((item) => item.stage === "Blind Billboard");
    assert.equal(row.model, expectedLabels.join(", "), role);
    assert.equal(row.setting, baseRow.setting, role);
    assert.equal(row.responsibility, baseRow.responsibility, role);
    assert.equal(base.billboard.find((item) => item.slot === slotKey).agent, baseSlots[slotKey].agent);
    assert.equal(base.billboard.find((item) => item.slot === slotKey).label, baseSlots[slotKey].label);
    assert.equal(baseRow.model, expectedBaseModel);
    assert.ok(Object.isFrozen(base.billboard));
  }

  const built = resolvePreset("high", { billboardOpus: { agent: "claude", model: "opus-6", effort: "xhigh" } });
  assert.deepEqual(built.billboard.find((item) => item.slot === "opus"), {
    slot: "opus",
    file: "note_opus.md",
    agent: "claude",
    model: "opus-6",
    effort: "xhigh",
    label: "claude / opus-6 (xhigh)",
    override: true,
  });
  assert.equal(
    built.roster.find((item) => item.stage === "Blind Billboard").model,
    "GLM-5.4, Qwen4-Max, claude / opus-6 (xhigh), Neon (high)",
  );
});

test("resolvePreset applies multiple billboard and settings-derived overrides together", () => {
  const multi = resolvePreset("high", {
    billboardGlm: { agent: "glm", model: "glm-6" },
    billboardNeon: { agent: "gemini", model: "gemini-helium-high", effort: "high", label: "Helium Neon" },
  });
  assert.deepEqual(multi.billboard.map((slot) => slot.label), [
    "glm / glm-6",
    "Qwen4-Max",
    "Opus 5.5 (xhigh)",
    "Helium Neon (high)",
  ]);
  assert.equal(
    multi.roster.find((item) => item.stage === "Blind Billboard").model,
    "glm / glm-6, Qwen4-Max, Opus 5.5 (xhigh), Helium Neon (high)",
  );
  assert.equal(multi.billboard[0].override, true);
  assert.equal(multi.billboard[1].override, undefined);
  assert.deepEqual(getPreset("high").billboard.map((slot) => slot.label), [
    "GLM-5.4", "Qwen4-Max", "Opus 5.5 (xhigh)", "Neon (high)",
  ]);

  const fromSettings = presetOverridesFromSettings({
    presetWorker: { agent: "deepseek", alibaba: true, effort: "high" },
    presetReader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon Reader" },
    presetAuditor: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Judge" },
    presetOrchestrator: { agent: "claude", model: "opus", effort: "xhigh", label: "Lead Opus" },
    presetArchitect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Planner Astra" },
    presetCompiler: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Gate" },
    presetBillboardGlm: { agent: "glm", model: "glm-6", effort: "high", label: "GLM Six" },
    presetBillboardQwen: { agent: "qwen", model: "qwen5", effort: "high", label: "Qwen Five" },
    presetBillboardOpus: { agent: "claude", model: "opus", effort: "xhigh", label: "Opus Judge" },
    presetBillboardNeon: { agent: "gemini", model: "gemini-4-neon-high", effort: "high", label: "Neon Slot" },
  });
  const resolvedHigh = resolvePreset("high", fromSettings);
  assert.equal(resolvedHigh.orchestrator.label, "Lead Opus");
  assert.equal(resolvedHigh.architect.label, "Planner Astra");
  assert.equal(resolvedHigh.compiler.label, "Astra Gate");
  assert.equal(resolvedHigh.finalJudge.label, "Astra Judge");
  assert.equal(resolvedHigh.implementation.label, "deepseek (alibaba, high)");
  assert.deepEqual(resolvedHigh.billboard.map((slot) => slot.label), [
    "GLM Six (high)",
    "Qwen Five (high)",
    "Opus Judge (xhigh)",
    "Neon Slot (high)",
  ]);
  assert.equal(
    resolvedHigh.roster.find((item) => item.stage === "Blind Billboard").model,
    "GLM Six (high), Qwen Five (high), Opus Judge (xhigh), Neon Slot (high)",
  );
  assert.equal(getPreset("high").billboard[0].label, "GLM-5.4");

  const resolvedLow = resolvePreset("low", fromSettings);
  assert.equal(resolvedLow.reader.label, "Neon Reader");
  assert.equal(resolvedLow.architect.label, "Planner Astra");
  assert.equal(resolvedLow.auditor.label, "Astra Judge");
  assert.equal(resolvedLow.implementation.label, "deepseek (alibaba, high)");
  assert.equal(resolvedLow.orchestrator, undefined);
  assert.equal(resolvedLow.billboard, undefined);
  assert.equal(resolvedLow.roster.find((item) => item.stage === "Reader").model, "Neon Reader");
  assert.equal(resolvedLow.roster.find((item) => item.stage === "Architect (Planner)").model, "Planner Astra");
  assert.equal(resolvedLow.roster.find((item) => item.stage === "Auditor").model, "Astra Judge");
});

test("resolvePreset ignores invalid overrides and non-object override maps safely", () => {
  const invalid = {
    worker: { agent: "Bad" },
    reader: { agent: "codex", unknown: 1 },
    auditor: { provider: "p" },
    orchestrator: "default",
    architect: null,
    compiler: "nonsense",
    billboardGlm: { agent: "glm", label: "   " },
    billboardQwen: [],
    billboardOpus: 42,
    billboardNeon: "none",
    unknownRole: { agent: "codex" },
  };
  for (const id of PRESET_IDS) {
    assert.deepEqual(resolvePreset(id, invalid), getPreset(id), `${id} invalid`);
    assert.deepEqual(resolvePreset(id, presetOverridesFromSettings({})), getPreset(id), `${id} empty settings`);
    for (const value of [null, undefined, [], "weird", 42]) {
      assert.deepEqual(resolvePreset(id, value), getPreset(id), `${id} ${JSON.stringify(value)}`);
    }
  }
  assert.deepEqual(resolvePreset("low", { billboardGlm: { agent: "glm" } }), getPreset("low"));
  assert.deepEqual(resolvePreset("medium", { billboardNeon: { agent: "glm" } }), getPreset("medium"));
  assert.deepEqual(
    resolvePreset("low", { orchestrator: { agent: "claude" }, compiler: { agent: "codex" } }),
    getPreset("low"),
  );
});

test("formatPresetGuide reflects custom reader and architect overrides cleanly", () => {
  const lowReader = formatPresetGuide("low", {
    reader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon Reader" },
  });
  assert.match(
    lowReader,
    /^Low preset: User-facing AI agent \(active harness\); workers: DeepSeek \(2 workers\); reader: Neon Reader; auditor: GPT-6\.3 Astra\./,
  );
  assert.doesNotMatch(lowReader, /Gemini \/ Helium/);
  assert.ok(lowReader.length <= 550);

  const mediumReader = formatPresetGuide("medium", {
    reader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon Reader" },
  });
  assert.match(
    mediumReader,
    /^Medium preset: .*; workers: DeepSeek \(6 workers\); reader: Neon Reader; auditor: GPT-6\.3 Astra\./,
  );
  assert.ok(mediumReader.length <= 550);

  const mediumBuiltReader = formatPresetGuide("medium", {
    reader: { agent: "antigravity", alibaba: true, effort: "max" },
  });
  assert.match(mediumBuiltReader, /reader: antigravity \(alibaba, max\);/);
  assert.ok(mediumBuiltReader.length <= 550);

  const lowArchitect = formatPresetGuide("low", {
    architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Planner Astra" },
  });
  assert.match(
    lowArchitect,
    /^Low preset: Planner Astra; workers: DeepSeek \(2 workers\); reader Gemini \/ Helium; auditor: GPT-6\.3 Astra\./,
  );
  assert.doesNotMatch(lowArchitect, /User-facing AI agent/);
  assert.ok(lowArchitect.length <= 550);

  const mediumBuiltArchitect = formatPresetGuide("medium", {
    architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  });
  assert.match(mediumBuiltArchitect, /^Medium preset: codex \/ gpt-6\.3-astra \(high\);/);
  assert.doesNotMatch(mediumBuiltArchitect, /User-facing AI agent/);
  assert.ok(mediumBuiltArchitect.length <= 550);

  const highArchitect = formatPresetGuide("high", {
    architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Planner Astra" },
  });
  assert.match(highArchitect, /Architect: Planner Astra;/);
  assert.doesNotMatch(highArchitect, /GPT-6\.3 Astra \(temporary\)/);
  assert.match(highArchitect, /Orchestrator manages locks and stages\./);
  assert.ok(highArchitect.length <= 550);
});

test("formatPresetGuide reflects custom orchestrator, compiler and billboard labels on high", () => {
  const orchestrated = formatPresetGuide("high", {
    orchestrator: { agent: "claude", model: "opus", effort: "high", label: "Custom Orchestrator" },
  });
  assert.match(
    orchestrated,
    /^High preset: multi-model DevOps pipeline\. Orchestrator: Custom Orchestrator manages locks and stages\./,
  );
  assert.doesNotMatch(orchestrated, /\. Orchestrator manages locks and stages\./);
  assert.match(orchestrated, /workers: DeepSeek \(6 workers\)/);
  assert.match(orchestrated, /Gemini Helium compiler gates combined\.diff with compiled_brief\.md;/);
  assert.match(orchestrated, /blind billboard \(GLM-5\.4, Qwen4-Max, Opus 5\.5 \(xhigh\), Neon \(high\)\) locks notes;/);
  assert.ok(orchestrated.length <= 550);

  const compiled = formatPresetGuide("high", {
    compiler: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Compiler" },
  });
  assert.match(compiled, /compiler: Astra Compiler gates combined\.diff with compiled_brief\.md;/);
  assert.doesNotMatch(compiled, /Gemini Helium compiler/);
  assert.match(compiled, /Architect plans tasks;/);
  assert.ok(compiled.length <= 550);

  const billboard = formatPresetGuide("high", {
    billboardGlm: { agent: "claude", model: "opus", effort: "high", label: "Opus GLM" },
    billboardNeon: { agent: "gemini", model: "gemini-helium-high", effort: "high", label: "Helium Neon" },
  });
  assert.match(
    billboard,
    /blind billboard \(Opus GLM \(high\), Qwen4-Max, Opus 5\.5 \(xhigh\), Helium Neon \(high\)\) locks notes;/,
  );
  assert.doesNotMatch(billboard, /GLM-5\.4/);
  assert.doesNotMatch(billboard, /Opus 5\.5 \(xhigh\), Neon \(high\)/);
  assert.match(billboard, /Architect plans tasks;/);
  assert.ok(billboard.length <= 550);

  const builtBillboard = formatPresetGuide("high", {
    billboardOpus: { agent: "claude", model: "opus-6", effort: "xhigh" },
  });
  assert.match(
    builtBillboard,
    /blind billboard \(GLM-5\.4, Qwen4-Max, claude \/ opus-6 \(xhigh\), Neon \(high\)\) locks notes;/,
  );
  assert.doesNotMatch(builtBillboard, /Qwen4-Max, Opus 5\.5 \(xhigh\), Neon/);
  assert.ok(builtBillboard.length <= 550);

  assert.equal(
    formatPresetGuide("high", { reader: { agent: "antigravity", model: "gemini-4-neon-high" } }),
    formatPresetGuide("high"),
  );
  assert.equal(
    formatPresetGuide("low", { orchestrator: { agent: "claude" } }),
    formatPresetGuide("low"),
  );
});

test("formatPresetGuide clips long custom role and billboard labels within budget", () => {
  const lowReader = formatPresetGuide("low", {
    reader: { agent: "antigravity", model: "m", label: "R".repeat(120) },
  });
  assert.ok(lowReader.includes(`${"R".repeat(79)}…`));
  assert.equal(lowReader.includes("R".repeat(81)), false);
  assert.ok(lowReader.length <= 550);

  const mediumArchitect = formatPresetGuide("medium", {
    architect: { agent: "codex", model: "m", label: "P".repeat(120) },
  });
  assert.ok(mediumArchitect.includes(`${"P".repeat(79)}…`));
  assert.equal(mediumArchitect.includes("P".repeat(81)), false);
  assert.ok(mediumArchitect.length <= 550);

  const highOrchestrator = formatPresetGuide("high", {
    orchestrator: { agent: "claude", model: "opus", label: "O".repeat(120) },
  });
  assert.ok(highOrchestrator.includes(`${"O".repeat(39)}…`));
  assert.equal(highOrchestrator.includes("O".repeat(41)), false);
  assert.ok(highOrchestrator.length <= 550);

  const highCompiler = formatPresetGuide("high", {
    compiler: { agent: "codex", model: "m", label: "C".repeat(120) },
  });
  assert.ok(highCompiler.includes(`${"C".repeat(39)}…`));
  assert.equal(highCompiler.includes("C".repeat(41)), false);
  assert.ok(highCompiler.length <= 550);

  const highBillboard = formatPresetGuide("high", {
    billboardGlm: { agent: "glm", model: "glm-6", label: "B".repeat(120) },
  });
  assert.ok(highBillboard.includes(`${"B".repeat(39)}…`));
  assert.equal(highBillboard.includes("B".repeat(41)), false);
  assert.match(highBillboard, /Qwen4-Max, Opus 5\.5 \(xhigh\), Neon \(high\)\) locks notes;/);
  assert.ok(highBillboard.length <= 550);

  const highAll = formatPresetGuide("high", {
    worker: { agent: "codex", model: "m", label: "W".repeat(120) },
    auditor: { agent: "claude", model: "m", label: "A".repeat(120) },
    orchestrator: { agent: "claude", model: "opus", label: "O".repeat(120) },
    architect: { agent: "codex", model: "m", label: "P".repeat(120) },
    compiler: { agent: "codex", model: "m", label: "C".repeat(120) },
    billboardGlm: { agent: "glm", model: "m", label: "B".repeat(120) },
    billboardQwen: { agent: "glm", model: "m", label: "Q".repeat(120) },
    billboardOpus: { agent: "glm", model: "m", label: "D".repeat(120) },
    billboardNeon: { agent: "glm", model: "m", label: "N".repeat(120) },
  });
  assert.ok(highAll.length <= 700, `high guide with every long label is ${highAll.length} chars`);
  assert.equal(highAll.includes("W".repeat(61)), false);
  assert.equal(highAll.includes("A".repeat(61)), false);
});
