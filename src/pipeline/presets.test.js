import test from "node:test";
import assert from "node:assert/strict";
import {
  PRESETS,
  PRESET_IDS,
  PRESET_OVERRIDE_SETTING_KEYS,
  PRESET_ROLE_KEYS,
  PRESET_ROLE_SETTING_MAP,
  formatPresetGuide,
  formatLookupReminder,
  formatPresetGuideFromSettings,
  formatRoleOverride,
  getPreset,
  isValidPresetChoice,
  normalizePreset,
  normalizeRoleOverride,
  presetOverridesFromSettings,
  presetWorkerLimit,
  resolveRoleRoute,
  resolvePreset,
  reviewSteps,
  roleOverrideError,
} from "./presets.js";
import { preflightPreset } from "./preflight.js";
import { loadConfig } from "../config.js";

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
  assert.match(getPreset("low").summary, /up to 2 DeepSeek workers as needed/);
  assert.match(getPreset("medium").summary, /up to 6 DeepSeek workers as needed/);
  assert.equal(getPreset("low").workerLimit, 2);
  assert.equal(getPreset("medium").workerLimit, 6);
  assert.deepEqual(getPreset("low").testWriter, {
    role: "test-writer",
    agent: "deepseek",
    alibaba: true,
    effort: "high",
    readOnly: false,
    label: "DeepSeek Alibaba · high",
  });
  assert.deepEqual(getPreset("low").debloater, {
    role: "debloater",
    agent: "deepseek",
    alibaba: true,
    effort: "low",
    readOnly: true,
    label: "DeepSeek Alibaba · low (read-only)",
  });
  assert.match(
    getPreset("low").roster.find((row) => row.stage === "Implementation").model,
    /up to 2 workers as needed/,
  );
});

test("high preset defines the multi-model DevOps pipeline and blind billboard", () => {
  const high = getPreset("high");
  assert.equal(high.workers, 6);
  assert.equal(high.workerLimit, 6);
  assert.equal(high.panelMode, "blind-billboard");
  assert.equal(high.maxPatchCycles, 2);
  assert.equal(high.orchestrator.agent, "claude");
  assert.equal(high.orchestrator.mode, "normal (ultracode off)");
  assert.equal(high.architect.agent, "codex");
  assert.equal(high.architect.transitionModel, "opus");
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
    "plan", "implement", "compile", "billboard", "reconcile", "debloat", "verify_push",
  ]);
  assert.deepEqual(high.roster.map(row => row.stage), [
    "Orchestrator",
    "Architect (Planner)",
    "Implementation",
    "Compiler / Gate",
    "Blind Billboard",
    "Final Judge",
    "Debloater",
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
    assert.ok(guide.length > 0 && guide.length <= 1000, `${id} guide is ${guide.length} chars`);
    assert.match(guide, new RegExp(`^${PRESETS[id].label} preset: chosen by the user, their permission to `));
    assert.doesNotMatch(guide, /parts_start/, "a chain that is switched off is not mentioned");
    const withChain = formatPresetGuide(id, {}, { hasChain: true });
    if (id === "high") assert.equal(withChain, guide);
    else assert.match(withChain.slice(guide.length), /^ When two or more parts .*"action":"parts_start".*land the result\.$/);
    assert.ok(withChain.length - guide.length <= 320, `${withChain.length - guide.length} more characters`);
  }
  assert.match(formatPresetGuide("high"), /blind billboard|Blind Billboard/i);
  assert.match(formatPresetGuide("high"), /combined\.diff/);
  assert.match(formatPresetGuide("low"), /up to 2 workers as needed, each ask_deepseek \{"alibaba":true,"effort":"high"\};/);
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
  assert.equal(roleOverrideError({ agent: "claude", model: "opus", label: "Opus (xhigh)" }), undefined);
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
    { agent: "deepseek", alibaba: false, model: "m" },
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
  assert.equal(formatRoleOverride({ agent: "claude", model: "opus", effort: "xhigh", label: "  Opus (xhigh)  " }), "Opus (xhigh)");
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
  assert.equal(row.model, "Codex Astra (up to 2 workers as needed, high effort)");
  assert.equal(row.setting, "Custom route");
  assert.equal(row.responsibility, base.roster.find((item) => item.stage === "Implementation").responsibility);
  assert.deepEqual(resolved.roster.find((item) => item.stage === "Auditor"), base.roster.find((item) => item.stage === "Auditor"));
  assert.deepEqual(resolved.auditor, base.auditor);
  assert.equal(resolved.testWriter.agent, "codex");
  assert.equal(resolved.testWriter.model, "gpt-6.3-astra");
  assert.equal(resolved.testWriter.readOnly, false);
  assert.equal(resolved.debloater.agent, "deepseek");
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
  assert.equal(alibabaRow.model, "deepseek (up to 6 workers as needed, max effort)");
  assert.equal(alibabaRow.setting, "Alibaba route");

  const native = resolvePreset("low", { worker: { agent: "deepseek" } });
  assert.deepEqual(native.implementation, { count: 2, agent: "deepseek", label: "deepseek", override: true });
  const nativeRow = native.roster.find((item) => item.stage === "Implementation");
  assert.equal(nativeRow.model, "deepseek (up to 2 workers as needed)");
  assert.equal(nativeRow.setting, "Native route");

  const routed = resolvePreset("low", {
    worker: { agent: "deepseek", provider: "alibaba-deepseek", model: "qwen4-max", profile: "desktop", effort: "high" },
  });
  assert.equal(routed.implementation.provider, "alibaba-deepseek");
  assert.equal(routed.implementation.profile, "desktop");
  assert.equal(routed.implementation.label, "deepseek [alibaba-deepseek/qwen4-max] (desktop, high)");
  const routedRow = routed.roster.find((item) => item.stage === "Implementation");
  assert.equal(routedRow.model, "deepseek [alibaba-deepseek/qwen4-max] (up to 2 workers as needed, high effort)");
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
  assert.match(low, /workers as needed, each ask_codex \{"model":"gpt-6\.3-astra","effort":"high"\};/);
  assert.match(low, /\(1\) ask_claude \{"model":"opus","effort":"xhigh","role":"auditor","read_only":true,"skills":\["auditing"\]\};/);
  assert.doesNotMatch(low, /Opus 5\.5/, "the route, not the saved label");
  assert.match(low, /for missing tests call ask_codex /, "the test-writer follows the worker");
  assert.ok(low.length <= 1000, `low guide is ${low.length} chars`);

  const medium = formatPresetGuide("medium", { worker: { agent: "deepseek", alibaba: true, effort: "max" } });
  assert.match(medium, /workers as needed, each ask_deepseek \{"alibaba":true,"effort":"max"\};/);
  assert.match(medium, /\(1\) ask_codex \{"model":"gpt-6\.3-astra","effort":"high","role":"auditor",/);
  assert.ok(medium.length <= 1000);

  const high = formatPresetGuide("high", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    auditor: { agent: "claude", model: "opus", effort: "xhigh" },
  });
  assert.match(high, /workers: codex \/ gpt-6\.3-astra \(high\)/);
  assert.match(high, /final judge: claude \/ opus \(xhigh\)/);
  assert.match(high, /blind billboard/i);
  assert.match(high, /combined\.diff/);
  assert.ok(high.length <= 650, `high guide is ${high.length} chars`);

  const highJudge = formatPresetGuide("high", {
    auditor: { agent: "deepseek", alibaba: true, effort: "max", label: "DeepSeek Max" },
  });
  assert.match(highJudge, /workers: DeepSeek Alibaba \[pass alibaba: true, effort high\]; up to 6 workers as needed/);
  assert.match(highJudge, /final judge: deepseek \(alibaba, max\)/);
  assert.ok(highJudge.length <= 650);
  assert.equal(
    formatRoleOverride({ agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "GPT-6.3 Astra" }),
    "GPT-6.3 Astra (high)",
  );

  const resolved = resolvePreset("low", { worker: { agent: "codex", model: "m", effort: "high" } });
  const fromResolved = formatPresetGuide(resolved);
  assert.match(fromResolved, /each ask_codex \{"model":"m","effort":"high"\};/);
  assert.doesNotMatch(fromResolved, /each ask_deepseek/);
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
    assert.ok(guide.length <= 1000, `${id} guide with long labels is ${guide.length} chars`);
    assert.doesNotMatch(guide, /WWW|AAA/, id);
    assert.match(guide, new RegExp(PRESETS[id].label));
  }
});

test("exports the twelve preset role setting keys in a frozen map, list and role key list", () => {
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
    testWriter: "presetTestWriter",
    debloater: "presetDebloater",
  };
  assert.deepEqual(PRESET_ROLE_SETTING_MAP, expectedMap);
  assert.deepEqual(Object.keys(PRESET_ROLE_SETTING_MAP), Object.keys(expectedMap));
  assert.deepEqual([...PRESET_ROLE_KEYS], Object.keys(expectedMap));
  assert.deepEqual([...PRESET_OVERRIDE_SETTING_KEYS], Object.values(expectedMap));
  assert.equal(new Set(PRESET_OVERRIDE_SETTING_KEYS).size, 12);
  assert.ok(Object.isFrozen(PRESET_ROLE_SETTING_MAP));
  assert.ok(Object.isFrozen(PRESET_OVERRIDE_SETTING_KEYS));
  assert.ok(Object.isFrozen(PRESET_ROLE_KEYS));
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
    presetTestWriter: { agent: "codex", model: "m", effort: "high" },
    presetDebloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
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
    testWriter: { agent: "codex", model: "m", effort: "high" },
    debloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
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
    testWriter: null,
    debloater: null,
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
  assert.equal(overrides.testWriter, null);
  assert.equal(overrides.debloater, null);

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
    transitionModel: "opus",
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
  assert.equal(highBase.architect.label, "GPT-6.3 Astra (temporary) -> Opus (xhigh)");
  assert.equal(
    highBase.roster.find((item) => item.stage === "Architect (Planner)").model,
    "GPT-6.3 Astra (temporary) -> Opus (xhigh)",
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
  const expectedBaseModel = "GLM-5.4, Qwen4-Max, Opus (xhigh), Neon (high)";
  assert.equal(baseRow.model, expectedBaseModel);
  const baseSlots = {
    glm: { file: "note_glm.md", agent: "glm", label: "GLM-5.4" },
    qwen: { file: "note_qwen.md", agent: "qwen", label: "Qwen4-Max" },
    opus: { file: "note_opus.md", agent: "claude", label: "Opus (xhigh)" },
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
    "Opus (xhigh)",
    "Helium Neon (high)",
  ]);
  assert.equal(
    multi.roster.find((item) => item.stage === "Blind Billboard").model,
    "glm / glm-6, Qwen4-Max, Opus (xhigh), Helium Neon (high)",
  );
  assert.equal(multi.billboard[0].override, true);
  assert.equal(multi.billboard[1].override, undefined);
  assert.deepEqual(getPreset("high").billboard.map((slot) => slot.label), [
    "GLM-5.4", "Qwen4-Max", "Opus (xhigh)", "Neon (high)",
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
  assert.match(lowReader, /up to 2 workers as needed, .* Before reading a third file to understand code, call ask_antigravity \{"model":"gemini-4-neon-high","effort":"high","read_only":true\}\. After changing code, always in this order: \(1\) ask_codex /);
  assert.doesNotMatch(lowReader, /ask_gemini|Neon Reader/);
  assert.ok(lowReader.length <= 1100);

  const mediumReader = formatPresetGuide("medium", {
    reader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon Reader" },
  });
  assert.match(mediumReader, /^Medium preset: .* up to 6 workers as needed, .* to understand code, call ask_antigravity /);
  assert.ok(mediumReader.length <= 1100);

  const mediumBuiltReader = formatPresetGuide("medium", {
    reader: { agent: "antigravity", alibaba: true, effort: "max" },
  });
  assert.match(mediumBuiltReader, /to understand code, call ask_antigravity \{"alibaba":true,"effort":"max","read_only":true\}\./);
  assert.ok(mediumBuiltReader.length <= 1100);

  const lowArchitect = formatPresetGuide("low", {
    architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Planner Astra" },
  });
  assert.match(lowArchitect, /^Low preset: .* Let ask_codex \{"model":"gpt-6\.3-astra","effort":"high","role":"planner","read_only":true\} plan it\. Before the first edit, split the work: /);
  assert.doesNotMatch(lowArchitect, /Plan it yourself|Planner Astra/);
  assert.ok(lowArchitect.length <= 1100);

  const mediumBuiltArchitect = formatPresetGuide("medium", {
    architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  });
  assert.match(mediumBuiltArchitect, /^Medium preset: .* Let ask_codex \{"model":"gpt-6\.3-astra",/);
  assert.match(
    formatPresetGuide("medium", { architect: { agent: "codex" } }, { caller: "codex" }), /Plan it yourself\./, "the planner is the reader of the guide",
  );
  assert.ok(mediumBuiltArchitect.length <= 1100);

  const highArchitect = formatPresetGuide("high", {
    architect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Planner Astra" },
  });
  assert.match(highArchitect, /Architect: codex \/ gpt-6\.3-astra \(high\);/);
  assert.doesNotMatch(highArchitect, /GPT-6\.3 Astra \(temporary\)/);
  assert.match(highArchitect, /Orchestrator locks\/stages\./);
  assert.ok(highArchitect.length <= 650);
});

test("the reminder names the saved reader and worker, and nobody who is the agent itself", () => {
  const reader = { agent: "antigravity", model: "gemini-helium-medium" };
  const text = formatLookupReminder("medium", { reader }, { caller: "claude", count: 6 });
  assert.match(text, /^\[agent-hub reminder\] 6 plain searches or file reads in a row/);
  assert.match(text, /call ask_antigravity \{"model":"gemini-helium-medium","read_only":true\}\./);
  assert.match(text, /can go to ask_deepseek \{"alibaba":true,"effort":"high"\}\./);
  assert.match(formatLookupReminder("low", {}, { caller: "claude", count: 6 }), /call ask_gemini\./);
  assert.doesNotMatch(formatLookupReminder("medium", { reader }, { caller: "antigravity", count: 6 }), /ask_antigravity/);
  assert.doesNotMatch(formatLookupReminder("medium", { reader }, { caller: "deepseek", count: 6 }), /ask_deepseek/);
  const high = formatLookupReminder("high", { reader }, { caller: "claude", count: 6 });
  assert.match(high, /hybrid_search first/);
  assert.doesNotMatch(high, /ask_/, "a High run assigns its helpers itself");
  assert.equal(formatLookupReminder(null, {}, { count: 6 }), undefined);
  assert.ok(text.length <= 560, `the reminder is ${text.length} chars`);
});

test("formatPresetGuide reflects custom orchestrator, compiler and billboard routes on high", () => {
  const orchestrated = formatPresetGuide("high", {
    orchestrator: { agent: "claude", model: "opus", effort: "high", label: "Custom Orchestrator" },
  });
  assert.match(
    orchestrated,
    /^High preset: chosen by the user, .* DevOps pipeline\. Orchestrator: claude \/ opus \(high\) locks\/stages\./,
  );
  assert.doesNotMatch(orchestrated, /\. Orchestrator locks\/stages\./);
  assert.match(orchestrated, /workers: DeepSeek Alibaba \[pass alibaba: true, effort high\]; up to 6 workers as needed/);
  assert.match(orchestrated, /Gemini Helium gates combined\.diff\/compiled_brief\.md;/);
  assert.match(orchestrated, /blind billboard \(GLM-5\.4, Qwen4-Max, Opus \(xhigh\), Neon \(high\)\) locks 4 notes before reveal;/);
  assert.ok(orchestrated.length <= 650);

  const compiled = formatPresetGuide("high", {
    compiler: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Astra Compiler" },
  });
  assert.match(compiled, /compiler: codex \/ gpt-6\.3-astra \(high\) gates combined\.diff\/compiled_brief\.md;/);
  assert.doesNotMatch(compiled, /Gemini Helium gates/);
  assert.match(compiled, /Architect plans;/);
  assert.ok(compiled.length <= 650);

  const billboard = formatPresetGuide("high", {
    billboardGlm: { agent: "claude", model: "opus", effort: "high", label: "Opus GLM" },
    billboardNeon: { agent: "gemini", model: "gemini-helium-high", effort: "high", label: "Helium Neon" },
  });
  assert.match(
    billboard,
    /blind billboard \(claude \/ opus \(high\), Qwen4-Max, Opus \(xhigh\), gemini \/ gemini-helium-…\) locks 4 notes before reveal;/,
  );
  assert.doesNotMatch(billboard, /GLM-5\.4/);
  assert.doesNotMatch(billboard, /Opus \(xhigh\), Neon \(high\)/);
  assert.match(billboard, /Architect plans;/);
  assert.ok(billboard.length <= 650);

  const builtBillboard = formatPresetGuide("high", {
    billboardOpus: { agent: "claude", model: "opus-6", effort: "xhigh" },
  });
  assert.match(
    builtBillboard,
    /blind billboard \(GLM-5\.4, Qwen4-Max, claude \/ opus-6 \(xhigh\), Neon \(high\)\) locks 4 notes before reveal;/,
  );
  assert.doesNotMatch(builtBillboard, /Qwen4-Max, Opus \(xhigh\), Neon/);
  assert.ok(builtBillboard.length <= 650);

  assert.equal(
    formatPresetGuide("high", { reader: { agent: "antigravity", model: "gemini-4-neon-high" } }),
    formatPresetGuide("high"),
  );
  assert.equal(
    formatPresetGuide("low", { orchestrator: { agent: "claude" } }),
    formatPresetGuide("low"),
  );
});

test("formatPresetGuide clips long custom role and billboard routes within budget", () => {
  const lowReader = formatPresetGuide("low", {
    reader: { agent: "antigravity", model: "R".repeat(120) },
  });
  assert.ok(lowReader.includes(`ask_antigravity {"model":"${"R".repeat(120)}","read_only":true}`), "a call is only useful whole");
  assert.ok(lowReader.length <= 1200);
  const longest = { agent: "a".repeat(32), provider: "p".repeat(64), profile: "headless", model: "M".repeat(120), effort: "e".repeat(32) };
  const lowAll = formatPresetGuide("low", Object.fromEntries(["worker", "reader", "architect", "auditor", "testWriter", "debloater"].map((role) => [role, longest])));
  assert.equal(lowAll.split("M".repeat(120)).length - 1, 6, "all six routes are there and whole");
  assert.ok(lowAll.length <= 2800, `low guide with every longest route is ${lowAll.length} chars`);

  const mediumArchitect = formatPresetGuide("medium", {
    architect: { agent: "codex", model: "P".repeat(120) },
  });
  assert.ok(mediumArchitect.includes(`Let ask_codex {"model":"${"P".repeat(120)}","role":"planner","read_only":true} plan it.`));
  assert.ok(mediumArchitect.length <= 1200);

  const highOrchestrator = formatPresetGuide("high", {
    orchestrator: { agent: "claude", model: "O".repeat(120) },
  });
  assert.ok(highOrchestrator.includes(`claude / ${"O".repeat(30)}…`));
  assert.equal(highOrchestrator.includes("O".repeat(41)), false);
  assert.ok(highOrchestrator.length <= 650);

  const highCompiler = formatPresetGuide("high", {
    compiler: { agent: "codex", model: "C".repeat(120) },
  });
  assert.ok(highCompiler.includes(`codex / ${"C".repeat(31)}…`));
  assert.equal(highCompiler.includes("C".repeat(41)), false);
  assert.ok(highCompiler.length <= 650);

  const highBillboard = formatPresetGuide("high", {
    billboardGlm: { agent: "glm", model: "B".repeat(120) },
  });
  assert.ok(highBillboard.includes(`glm / ${"B".repeat(33)}…`));
  assert.equal(highBillboard.includes("B".repeat(41)), false);
  assert.match(highBillboard, /Qwen4-Max, Opus \(xhigh\), Neon \(high\)\) locks 4 notes before reveal;/);
  assert.ok(highBillboard.length <= 650);

  const highAll = formatPresetGuide("high", {
    worker: { agent: "codex", model: "W".repeat(120) },
    auditor: { agent: "claude", model: "A".repeat(120) },
    orchestrator: { agent: "claude", model: "O".repeat(120) },
    architect: { agent: "codex", model: "P".repeat(120) },
    compiler: { agent: "codex", model: "C".repeat(120) },
    billboardGlm: { agent: "glm", model: "B".repeat(120) },
    billboardQwen: { agent: "glm", model: "Q".repeat(120) },
    billboardOpus: { agent: "glm", model: "D".repeat(120) },
    billboardNeon: { agent: "glm", model: "N".repeat(120) },
    testWriter: { agent: "glm", model: "T".repeat(120) },
    debloater: { agent: "glm", model: "X".repeat(120) },
  });
  assert.ok(highAll.length <= 850, `high guide with every long label is ${highAll.length} chars`);
  assert.equal(highAll.includes("W".repeat(61)), false);
  assert.equal(highAll.includes("A".repeat(61)), false);
  assert.equal(highAll.includes("T".repeat(40)), false);
  assert.equal(highAll.includes("X".repeat(40)), false);
});

test("formatPresetGuide states dynamic capacity, concrete worker routes and specialist roles", () => {
  for (const [id, limit] of [["low", 2], ["medium", 6], ["high", 6]]) {
    const guide = formatPresetGuide(id);
    assert.match(guide, new RegExp(`up to ${limit} workers as needed`), id);
    if (id === "high") {
      assert.match(guide, /DeepSeek Alibaba \[pass alibaba: true, effort high\]/);
      assert.match(guide, /useful independent non-overlapping/);
      assert.match(guide, /final judge: [^;]+; then debloater \(deepseek alibaba, low\)/);
    } else {
      assert.match(guide, /split the work: parts with separate files go to/, id);
      assert.match(guide, /each ask_deepseek \{"alibaba":true,"effort":"high"\}/, id);
      const steps = ["always in this order: (1) ask_codex", "(2) fix its blocking", '"role":"test-writer"', "(3) ask_deepseek", '"role":"debloater"'];
      const places = steps.map((step) => guide.indexOf(step));
      assert.ok(places.every((place, index) => place > (places[index - 1] ?? 0)), `${id}: ${places}`);
    }
    assert.ok(guide.length <= (id === "high" ? 560 : 1000), `${id} default guide is ${guide.length} chars`);
  }
  const lowOverride = formatPresetGuide("low", {
    worker: { agent: "deepseek", alibaba: true, effort: "max" },
    testWriter: { agent: "codex", model: "m", effort: "high" },
    debloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
  });
  assert.match(lowOverride, /up to 2 workers as needed, each ask_deepseek \{"alibaba":true,"effort":"max"\};/);
  assert.match(lowOverride, /for missing tests call ask_codex \{"model":"m","effort":"high","role":"test-writer","skills":\["testing"\]\}/);
  assert.match(lowOverride, /\(3\) ask_antigravity \{"model":"gemini-4-neon-low","effort":"low","role":"debloater","read_only":true,"skills":\["debloating"\]\}/);
  assert.ok(lowOverride.length <= 1000);
  assert.equal(presetWorkerLimit(getPreset("low")), 2);
  assert.equal(presetWorkerLimit({ workers: 4 }), 4);
  assert.equal(presetWorkerLimit({ workerLimit: 3, workers: 6 }), 3);
  assert.equal(presetWorkerLimit(null), 0);
});

test("every preset ends its roster with a debloater that follows the auditor and takes an override", () => {
  const override = { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon" };
  for (const id of PRESET_IDS) {
    const stages = getPreset(id).roster.map(row => row.stage);
    const audit = stages.findIndex(stage => stage === "Auditor" || stage === "Final Judge");
    assert.ok(audit >= 0, `${id} has an auditor`);
    assert.equal(stages.indexOf("Debloater"), stages.length - 1, id);
    assert.ok(audit < stages.length - 1, id);

    const row = resolvePreset(id, { debloater: override }).roster.at(-1);
    assert.equal(row.stage, "Debloater", id);
    assert.match(row.model, /Neon/, id);
    assert.doesNotMatch(getPreset(id).roster.at(-1).model, /Neon/, id);
    assert.match(formatPresetGuide(id, { debloater: override }), id === "high"
      ? /then debloater \(antigravity \/ gemini-4-neon-high \(high\)\)/
      : /\(3\) ask_antigravity \{"model":"gemini-4-neon-high","effort":"high","role":"debloater"/, id);
  }
});

test("a role saved for the agent that reads the guide is its own work, because the hub cannot call it", () => {
  const overrides = { worker: { agent: "claude" }, reader: { agent: "claude" }, auditor: { agent: "claude", model: "opus" }, debloater: { agent: "claude" } };
  const own = formatPresetGuide("medium", overrides, { caller: "claude" });
  assert.doesNotMatch(own, /ask_claude/);
  assert.match(own, /Do the work yourself\./);
  assert.match(own, /\(1\) audit the diff yourself in a separate pass with the auditing skill;/);
  assert.match(own, /\(3\) debloat the diff yourself in a separate pass with the debloating skill,/);
  assert.doesNotMatch(own, /The hub adds the diff/);
  assert.match(formatPresetGuide("medium", { auditor: { agent: "claude" } }, { caller: "claude" }), / The hub adds the diff to \(3\)\. Skip a step /);
  assert.match(formatPresetGuide("medium"), / The hub adds the diff to \(1\) and \(3\)\. Skip a step /);
  assert.match(formatPresetGuide("medium", overrides, { caller: "codex" }), /\(1\) ask_claude \{"model":"opus","role":"auditor"/);
  assert.deepEqual(reviewSteps(resolvePreset("medium", overrides), { caller: "claude" }).map(({ step, isSelf }) => [step, isSelf]), [["audit", true], ["debloat", true]]);
  assert.deepEqual(reviewSteps(getPreset("high")), [], "a High run tracks its own steps");
  assert.deepEqual(reviewSteps(null), []);
});

test("a call in the guide leaves out what the agent would refuse", () => {
  const guide = formatPresetGuide("low", {
    auditor: { agent: "qwen", model: "qwen4-max", effort: "high" }, debloater: { agent: "gemini", model: "gemini-3.5-flash-lite" },
  });
  assert.match(guide, /\(1\) ask_qwen \{"effort":"high","role":"auditor","read_only":true,"skills":\["auditing"\]\};/, "a fixed model");
  assert.match(guide, /\(3\) ask_gemini \{"model":"gemini-3\.5-flash-lite","role":"debloater"\},/, "the API reader has no read_only and no skills");
});

test("formatPresetGuideFromSettings refreshes from current saved settings without stale cache", () => {
  const settings = {
    preset: "low",
    presetWorker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  };
  const first = formatPresetGuideFromSettings(settings);
  assert.match(first, /^Low preset:/);
  assert.match(first, /each ask_codex \{"model":"gpt-6\.3-astra","effort":"high"\};/);
  assert.doesNotMatch(first, /each ask_deepseek/);

  settings.preset = "medium";
  settings.presetWorker = { agent: "deepseek", alibaba: true, effort: "max" };
  const second = formatPresetGuideFromSettings(settings);
  assert.match(second, /^Medium preset:/);
  assert.match(second, /up to 6 workers as needed, each ask_deepseek \{"alibaba":true,"effort":"max"\};/);
  assert.notEqual(second, first);

  settings.preset = "none";
  assert.equal(formatPresetGuideFromSettings(settings), undefined);
  assert.equal(formatPresetGuideFromSettings(null), undefined);
  assert.equal(formatPresetGuideFromSettings("weird"), undefined);
});

test("resolvePreset applies specialist overrides and lets test-writer follow the worker route", () => {
  const base = getPreset("medium");
  const resolved = resolvePreset("medium", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    testWriter: { agent: "claude", model: "opus", effort: "xhigh" },
    debloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
  });
  assert.deepEqual(resolved.testWriter, {
    role: "test-writer",
    agent: "claude",
    model: "opus",
    effort: "xhigh",
    readOnly: false,
    label: "claude / opus (xhigh)",
    override: true,
  });
  assert.deepEqual(resolved.debloater, {
    role: "debloater",
    agent: "antigravity",
    model: "gemini-4-neon-low",
    effort: "low",
    readOnly: true,
    label: "antigravity / gemini-4-neon-low (low)",
    override: true,
  });
  assert.equal(base.testWriter.agent, "deepseek");
  assert.equal(base.debloater.agent, "deepseek");
  assert.equal(base.testWriter.override, undefined);
  assert.equal(base.debloater.override, undefined);

  const followed = resolvePreset("low", { worker: { agent: "codex", model: "m", effort: "high" } });
  assert.equal(followed.testWriter.agent, "codex");
  assert.equal(followed.testWriter.model, "m");
  assert.equal(followed.testWriter.effort, "high");
  assert.equal(followed.testWriter.readOnly, false);
  assert.equal(followed.debloater.agent, "deepseek");
  assert.equal(followed.debloater.effort, "low");
  assert.equal(followed.debloater.readOnly, true);

  const nativeWorker = resolvePreset("low", { worker: { agent: "deepseek" } });
  assert.equal(nativeWorker.testWriter.agent, "deepseek");
  assert.equal(nativeWorker.testWriter.alibaba, undefined);
  assert.equal(nativeWorker.testWriter.effort, undefined);
  assert.equal(nativeWorker.testWriter.readOnly, false);

  for (const id of PRESET_IDS) {
    assert.deepEqual(resolvePreset(id, { testWriter: { agent: "Bad" }, debloater: { provider: "p" } }), getPreset(id), id);
  }
});

test("resolveRoleRoute returns pure specialist routes with overrides and defaults", () => {
  assert.deepEqual(resolveRoleRoute("test-writer"), {
    agent: "deepseek",
    effort: "high",
    alibaba: true,
    readOnly: false,
  });
  assert.deepEqual(resolveRoleRoute("testWriter"), resolveRoleRoute("test-writer"));
  assert.deepEqual(resolveRoleRoute("debloater"), {
    agent: "deepseek",
    effort: "low",
    alibaba: true,
    readOnly: true,
  });
  assert.deepEqual(resolveRoleRoute("worker"), {
    agent: "deepseek",
    effort: "high",
    alibaba: true,
    readOnly: false,
  });
  assert.equal(resolveRoleRoute("unknown"), null);
  assert.equal(resolveRoleRoute(null), null);

  assert.deepEqual(resolveRoleRoute("test-writer", { worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" } }), {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    readOnly: false,
  });
  assert.deepEqual(resolveRoleRoute("test-writer", {
    worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    presetTestWriter: { agent: "claude", model: "opus", effort: "xhigh" },
  }), {
    agent: "claude",
    model: "opus",
    effort: "xhigh",
    readOnly: false,
  });
  assert.deepEqual(resolveRoleRoute("debloater", {
    presetDebloater: { agent: "antigravity", provider: "saved", model: "gemini-4-neon-low", profile: "desktop", effort: "low" },
  }), {
    agent: "antigravity",
    model: "gemini-4-neon-low",
    effort: "low",
    provider: "saved",
    profile: "desktop",
    readOnly: true,
  });
  assert.deepEqual(resolveRoleRoute("test-writer", { presetTestWriter: { agent: "Bad" } }), resolveRoleRoute("test-writer"));
  assert.deepEqual(resolveRoleRoute("worker", { presetWorker: { agent: "deepseek", alibaba: false } }), {
    agent: "deepseek",
    alibaba: false,
    readOnly: false,
  });
});

function preflightConfig() {
  const modes = { edit: ["--edit"], read: ["--read"] };
  const cli = (command, efforts = ["low", "medium", "high", "xhigh", "max"], modelArgs = ["--model", "{model}"]) => ({
    enabled: true,
    command,
    args: ["{mode}", "{model}", "{effort}"],
    modelArgs,
    effortArgs: ["--effort", "{effort}"],
    efforts: [...efforts],
    modeArgs: { edit: [...modes.edit], read: [...modes.read] },
  });
  return {
    maxInFlight: 6,
    agents: {
      gemini: { enabled: true, provider: "gemini" },
      deepseek: {
        ...cli("dsh", ["low", "high", "max"]),
        dynamicRoutes: true,
        alibaba: {
          command: "dsh",
          args: ["{mode}", "{effort}"],
          effortArgs: ["--effort", "{effort}"],
          efforts: ["low", "medium", "high", "max"],
          modeArgs: { edit: [...modes.edit], read: [...modes.read] },
        },
      },
      antigravity: cli("agy", ["none", "low", "medium", "high", "xhigh", "max"]),
      claude: cli("claude"),
      codex: cli("codex", ["low", "medium", "high", "xhigh", "max"], ["--model={model}"]),
      glm: cli("dsh", ["low", "medium", "high", "max"]),
      qwen: cli("dsh", ["low", "medium", "high", "max"]),
    },
  };
}

test("preflightPreset reports available routes and capacity for every preset", () => {
  const config = preflightConfig();
  for (const [id, limit] of [["low", 2], ["medium", 6], ["high", 6]]) {
    const result = preflightPreset(config, id, {}, { isAvailable: () => true });
    assert.deepEqual(Object.keys(result).sort(), ["blockers", "ok", "preset", "roles", "warnings", "workerLimit"]);
    assert.equal(result.ok, true, `${id}: ${result.blockers.join("; ")}`);
    assert.equal(result.preset, id);
    assert.equal(result.workerLimit, limit);
    assert.equal(result.blockers.length, 0);
    const worker = result.roles.find((role) => role.role === "worker");
    assert.deepEqual(worker, {
      role: "worker",
      settingKey: "presetWorker",
      agent: "deepseek",
      effort: "high",
      alibaba: true,
      readOnly: false,
      available: true,
    });
    const testWriter = result.roles.find((role) => role.role === "test-writer");
    assert.equal(testWriter.settingKey, "presetTestWriter");
    assert.equal(testWriter.agent, "deepseek");
    assert.equal(testWriter.alibaba, true);
    assert.equal(testWriter.effort, "high");
    assert.equal(testWriter.readOnly, false);
    assert.equal(testWriter.available, true);
    const debloater = result.roles.find((role) => role.role === "debloater");
    assert.equal(debloater.settingKey, "presetDebloater");
    assert.equal(debloater.effort, "low");
    assert.equal(debloater.readOnly, true);
    assert.equal(debloater.available, true);
    for (const role of result.roles) {
      assert.equal(typeof role.available, "boolean");
      assert.equal(typeof role.readOnly, "boolean");
      if (!role.available) assert.ok(role.reasons?.length > 0);
    }
    if (id === "high") {
      assert.deepEqual(result.roles.map((role) => role.role), [
        "orchestrator", "architect", "worker", "compiler",
        "billboardGlm", "billboardQwen", "billboardOpus", "billboardNeon",
        "finalJudge", "test-writer", "debloater",
      ]);
      const judge = result.roles.find((role) => role.role === "finalJudge");
      assert.equal(judge.settingKey, "presetAuditor");
      assert.equal(judge.agent, "claude");
      assert.equal(judge.readOnly, true);
    } else {
      assert.deepEqual(result.roles.map((role) => role.role), [
        "worker", "reader", "auditor", "test-writer", "debloater",
      ]);
      assert.equal(result.roles.find((role) => role.role === "reader").agent, "gemini");
    }
  }
});

test("preflightPreset surfaces disabled and unknown agents with actionable blockers", () => {
  const config = preflightConfig();
  const disabledConfig = structuredClone(config);
  disabledConfig.agents.codex.enabled = false;
  const disabled = preflightPreset(disabledConfig, "low", {}, { isAvailable: () => true });
  assert.equal(disabled.ok, false);
  const auditor = disabled.roles.find((role) => role.role === "auditor");
  assert.equal(auditor.available, false);
  assert.match(auditor.reasons.join(" "), /agent "codex" is disabled in agents\.config\.json/);
  assert.ok(disabled.blockers.some((blocker) => /^auditor \(presetAuditor\): .*disabled/.test(blocker)));

  const unknown = preflightPreset(config, "low", {
    presetAuditor: { agent: "ghost" },
    presetTestWriter: { agent: "also-ghost" },
  }, { isAvailable: () => true });
  assert.equal(unknown.ok, false);
  const ghostAuditor = unknown.roles.find((role) => role.role === "auditor");
  assert.equal(ghostAuditor.agent, "ghost");
  assert.equal(ghostAuditor.available, false);
  assert.match(ghostAuditor.reasons.join(" "), /unknown agent "ghost"/);
  assert.match(unknown.roles.find((role) => role.role === "test-writer").reasons.join(" "), /unknown agent "also-ghost"/);
  assert.ok(unknown.blockers.some((blocker) => /^auditor \(presetAuditor\): .*unknown agent "ghost"/.test(blocker)));

  const readerFallback = preflightPreset(config, "low", {}, { isAvailable: () => true });
  assert.equal(readerFallback.roles.find((role) => role.role === "reader").agent, "gemini");
  const noGemini = structuredClone(config);
  noGemini.agents.gemini.enabled = false;
  const fallback = preflightPreset(noGemini, "low", {}, { isAvailable: () => true });
  assert.equal(fallback.ok, true, fallback.blockers.join("; "));
  assert.equal(fallback.roles.find((role) => role.role === "reader").agent, "antigravity");
  assert.ok(fallback.warnings.some((warning) => /Role reader: preferred agent is unavailable.*using "antigravity"/.test(warning)));
  noGemini.agents.antigravity.enabled = false;
  const noReader = preflightPreset(noGemini, "low", {}, { isAvailable: () => true });
  assert.equal(noReader.ok, false);
  const reader = noReader.roles.find((role) => role.role === "reader");
  assert.equal(reader.available, false);
  assert.match(reader.reasons.join(" "), /"gemini".*disabled/);
  assert.match(reader.reasons.join(" "), /"antigravity".*disabled/);
});

test("preflightPreset surfaces missing CLI commands and availability callback failures", () => {
  const config = preflightConfig();
  const missing = preflightPreset(config, "medium", {}, { isAvailable: (command) => command !== "dsh" });
  assert.equal(missing.ok, false);
  for (const roleName of ["worker", "test-writer", "debloater"]) {
    const role = missing.roles.find((entry) => entry.role === roleName);
    assert.equal(role.available, false, roleName);
    assert.match(role.reasons.join(" "), /command "dsh" for agent "deepseek" was not found on PATH/);
  }
  assert.ok(missing.blockers.some((blocker) => /^worker \(presetWorker\): .*command "dsh"/.test(blocker)));
  assert.equal(missing.roles.find((entry) => entry.role === "auditor").available, true);

  const throwing = preflightPreset(config, "low", {}, {
    isAvailable: (command) => {
      if (command === "dsh") throw new Error("boom");
      return true;
    },
  });
  assert.equal(throwing.ok, false);
  assert.match(throwing.roles.find((role) => role.role === "worker").reasons.join(" "), /availability check failed for command "dsh"/);

  const missingCommandField = structuredClone(config);
  delete missingCommandField.agents.codex.command;
  const noCommand = preflightPreset(missingCommandField, "low", {}, { isAvailable: () => true });
  assert.equal(noCommand.ok, false);
  assert.match(noCommand.roles.find((role) => role.role === "auditor").reasons.join(" "), /has no command configured/);
});

test("preflightPreset surfaces self-call conflicts and read-only restrictions", () => {
  const config = preflightConfig();
  const selfMedium = preflightPreset(config, "medium", {}, { caller: "deepseek", isAvailable: () => true });
  assert.equal(selfMedium.ok, false);
  for (const roleName of ["worker", "test-writer", "debloater"]) {
    const role = selfMedium.roles.find((entry) => entry.role === roleName);
    assert.equal(role.available, false, roleName);
    assert.match(role.reasons.join(" "), /agent "deepseek" is the calling harness; self-calls are refused/);
  }
  assert.equal(selfMedium.roles.find((entry) => entry.role === "auditor").available, true);
  assert.equal(preflightPreset(config, "medium", {}, { caller: "codex", isAvailable: () => true }).ok, false);
  assert.equal(preflightPreset(config, "low", {}, { caller: "claude", isAvailable: () => true }).ok, true);

  const selfHigh = preflightPreset(config, "high", {}, { caller: "claude", isAvailable: () => true });
  assert.equal(selfHigh.ok, true, selfHigh.blockers.join("; "));
  for (const role of ["orchestrator", "finalJudge"]) {
    assert.ok(selfHigh.warnings.some((warning) => warning.startsWith(`Role ${role}:`) && /calling harness.*own session/.test(warning)), role);
  }
  // Work the caller cannot do itself still blocks.
  const selfWorker = preflightPreset(config, "high", {}, { caller: "deepseek", isAvailable: () => true });
  assert.ok(selfWorker.blockers.some((blocker) => blocker.startsWith("worker (")), selfWorker.blockers.join("; "));
  const selfOwnedSlot = selfHigh.roles.find((role) => role.role === "billboardOpus");
  assert.equal(selfOwnedSlot.available, true);
  assert.ok(selfHigh.warnings.some((warning) => /billboardOpus.*calling harness.*submit.*manually/i.test(warning)));

  // A billboard slot may use any allowed Gemini model, not only the configured default.
  config.agents.gemini.model = "gemini-3.5-flash-lite";
  const neonAs = (model) => preflightPreset(config, "high", { presetBillboardNeon: { agent: "gemini", model } }, { isAvailable: () => true });
  assert.equal(neonAs("gemini-3.1-flash-lite").ok, true, neonAs("gemini-3.1-flash-lite").blockers.join("; "));
  assert.match(neonAs("gemini-unlisted").blockers.join(" "), /not allowed for Gemini reader/);

  const readOnlyContext = preflightPreset(config, "low", {}, { readOnly: true, isAvailable: () => true });
  assert.equal(readOnlyContext.ok, true, readOnlyContext.blockers.join("; "));
  assert.ok(readOnlyContext.warnings.some((warning) => warning === "Connection is read-only; role worker cannot edit files."));
  assert.ok(readOnlyContext.warnings.some((warning) => warning === "Connection is read-only; role test-writer cannot edit files."));
  assert.equal(readOnlyContext.roles.find((role) => role.role === "debloater").readOnly, true);

  const noReadMode = structuredClone(config);
  delete noReadMode.agents.codex.modeArgs.read;
  const blocked = preflightPreset(noReadMode, "low", {}, { readOnly: true, isAvailable: () => true });
  assert.equal(blocked.ok, false);
  const auditor = blocked.roles.find((role) => role.role === "auditor");
  assert.equal(auditor.available, false);
  assert.match(auditor.reasons.join(" "), /agent "codex" has no read-only mode and role auditor runs read-only/);

  // A read-only role is checked even on a normal (editing-capable) connection.
  const blockedOnNormalConnection = preflightPreset(noReadMode, "low", {}, { isAvailable: () => true });
  assert.equal(blockedOnNormalConnection.ok, false);
  assert.match(
    blockedOnNormalConnection.roles.find((role) => role.role === "auditor").reasons.join(" "),
    /has no read-only mode and role auditor runs read-only/,
  );
  // The Gemini API reader cannot fill an editing role just because the connection can edit.
  const apiWorker = preflightPreset(config, "low", {
    presetWorker: { agent: "gemini", model: "gemini-3.5-flash-lite" },
  }, { isAvailable: () => true });
  assert.equal(apiWorker.ok, false);
  assert.match(
    apiWorker.roles.find((role) => role.role === "worker").reasons.join(" "),
    /read-only \(Gemini API reader\) and cannot fill editing role "worker"/,
  );
});

test("preflightPreset validates efforts and routes, and warns for saved routes and maxInFlight", () => {
  const config = preflightConfig();
  const badEffort = preflightPreset(config, "medium", {
    presetWorker: { agent: "deepseek", alibaba: true, effort: "xhigh" },
  }, { isAvailable: () => true });
  assert.equal(badEffort.ok, false);
  const worker = badEffort.roles.find((role) => role.role === "worker");
  assert.equal(worker.available, false);
  assert.match(worker.reasons.join(" "), /does not support effort "xhigh"; supported: low, medium, high, max/);
  assert.equal(badEffort.roles.find((role) => role.role === "test-writer").available, false);
  assert.equal(badEffort.roles.find((role) => role.role === "debloater").available, true);

  const badAlibaba = preflightPreset(config, "low", {
    presetTestWriter: { agent: "codex", alibaba: true },
  }, { isAvailable: () => true });
  assert.equal(badAlibaba.ok, false);
  assert.match(
    badAlibaba.roles.find((role) => role.role === "test-writer").reasons.join(" "),
    /agent "codex" has no Alibaba route \(alibaba: true is unsupported\)/,
  );

  const badGeminiModel = preflightPreset(config, "low", {
    presetDebloater: { agent: "gemini", model: "not-a-model" },
  }, { isAvailable: () => true });
  assert.equal(badGeminiModel.ok, false);
  assert.match(
    badGeminiModel.roles.find((role) => role.role === "debloater").reasons.join(" "),
    /model "not-a-model" is not allowed for Gemini reader/,
  );

  const badModelOnly = preflightPreset(config, "low", {
    presetWorker: { agent: "deepseek", model: "m" },
  }, { isAvailable: () => true });
  assert.equal(badModelOnly.ok, false);
  assert.match(
    badModelOnly.roles.find((role) => role.role === "worker").reasons.join(" "),
    /takes a model only together with provider/,
  );

  const badSavedRoute = preflightPreset(config, "low", {
    presetWorker: { agent: "codex", provider: "lab", model: "m" },
  }, { isAvailable: () => true });
  assert.equal(badSavedRoute.ok, false);
  assert.match(
    badSavedRoute.roles.find((role) => role.role === "worker").reasons.join(" "),
    /does not support saved provider\/model routes/,
  );

  const savedRoute = preflightPreset(config, "low", {
    presetWorker: { agent: "deepseek", provider: "lab", model: "m", profile: "headless", effort: "high" },
  }, { isAvailable: () => true });
  assert.equal(savedRoute.ok, true, savedRoute.blockers.join("; "));
  assert.ok(savedRoute.warnings.some((warning) => /Saved DSH route lab\/m/.test(warning)));

  const small = { ...preflightConfig(), maxInFlight: 2 };
  const capacity = preflightPreset(small, "high", {}, { isAvailable: () => true });
  assert.equal(capacity.ok, true, capacity.blockers.join("; "));
  assert.ok(capacity.warnings.some((warning) => /Worker capacity is 6, but hub maxInFlight is 2/.test(warning)));

  // Fixed-model billboard shortcuts (GLM/Qwen) are not passed a model flag by askBlindBillboard.
  const shipped = preflightPreset(loadConfig(), "high", {}, { isAvailable: () => true });
  assert.equal(shipped.ok, true, shipped.blockers.join("; "));
  assert.equal(shipped.roles.find((role) => role.role === "billboardGlm").available, true);
  assert.equal(shipped.roles.find((role) => role.role === "billboardQwen").available, true);

  const contradictory = preflightPreset(config, "low", {
    presetWorker: { agent: "deepseek", alibaba: false, provider: "lab", model: "m" },
  }, { isAvailable: () => true });
  assert.ok(contradictory.warnings.some((warning) => /Ignored invalid override presetWorker/.test(warning)));
});

test("preflightPreset handles invalid presets and overrides, object form, and never mutates config", () => {
  const config = preflightConfig();
  const none = preflightPreset(config, "none", {}, { isAvailable: () => true });
  assert.deepEqual(none, {
    ok: false,
    preset: null,
    workerLimit: 0,
    roles: [],
    warnings: [],
    blockers: ["No preset selected; choose low, medium, or high."],
  });
  const invalid = preflightPreset(config, "ultra", {}, { isAvailable: () => true });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.preset, null);
  assert.equal(invalid.workerLimit, 0);
  assert.deepEqual(invalid.roles, []);
  assert.match(invalid.blockers[0], /Unknown preset "ultra"\. Choose low, medium, or high\./);

  const invalidOverride = preflightPreset(config, "low", {
    presetTestWriter: { agent: "BAD" },
  }, { isAvailable: () => true });
  assert.equal(invalidOverride.ok, true, invalidOverride.blockers.join("; "));
  assert.ok(invalidOverride.warnings.some((warning) => /Ignored invalid override presetTestWriter for role testWriter/.test(warning)));
  assert.equal(invalidOverride.roles.find((role) => role.role === "test-writer").agent, "deepseek");

  const snapshot = structuredClone(config);
  const objectForm = preflightPreset({
    config,
    preset: "low",
    overrides: { presetWorker: { agent: "codex", model: "m", effort: "high" } },
    caller: "claude",
    isAvailable: () => true,
  });
  assert.equal(objectForm.ok, true, objectForm.blockers.join("; "));
  assert.equal(objectForm.preset, "low");
  assert.equal(objectForm.workerLimit, 2);
  assert.equal(objectForm.roles.find((role) => role.role === "worker").agent, "codex");
  assert.equal(objectForm.roles.find((role) => role.role === "test-writer").agent, "codex");
  assert.deepEqual(config, snapshot);
  assert.equal(preflightPreset(null, "low", {}, { isAvailable: () => true }).ok, false);
});
