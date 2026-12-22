import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PORTABLE_PRESET_BYTES,
  PORTABLE_OVERRIDE_KEYS,
  PORTABLE_PRESET_VERSION,
  exportPortablePreset,
  formatPortablePreset,
  formatPortablePreview,
  parsePortablePreset,
  previewPresetImport,
  sameSettings,
} from "./portable.js";
import {
  PRESET_IDS,
  PRESET_OVERRIDE_SETTING_KEYS,
  PRESET_ROLE_KEYS,
  PRESET_ROLE_SETTING_MAP,
  resolvePreset,
} from "./presets.js";
import * as pipeline from "./index.js";

function baseSettings(overrides = {}) {
  return {
    open: "prompt",
    reopen: "new-chat",
    theme: "system",
    show: "task",
    closeWithHarnesses: true,
    alwaysOnTop: false,
    minimap: true,
    preset: null,
    ...Object.fromEntries(PRESET_OVERRIDE_SETTING_KEYS.map((key) => [key, null])),
    ...overrides,
  };
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function everyOverride() {
  return {
    presetWorker: { agent: "deepseek", alibaba: true, effort: "high", label: "Worker Label" },
    presetReader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Reader Label" },
    presetAuditor: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Auditor Label" },
    presetOrchestrator: { agent: "claude", model: "opus", effort: "xhigh", label: "Orchestrator Label" },
    presetArchitect: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Architect Label" },
    presetCompiler: { agent: "antigravity", model: "gemini-helium-high", effort: "high", label: "Compiler Label" },
    presetBillboardGlm: { agent: "glm", model: "glm-5.4", effort: "high", label: "GLM Label" },
    presetBillboardQwen: { agent: "qwen", model: "qwen4-max", effort: "high", label: "Qwen Label" },
    presetBillboardOpus: { agent: "claude", model: "opus", effort: "xhigh", label: "Opus Label" },
    presetBillboardNeon: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high", label: "Neon Label" },
    presetTestWriter: { agent: "claude", model: "opus", effort: "xhigh", label: "Test Writer Label" },
    presetDebloater: {
      agent: "deepseek",
      provider: "alibaba-deepseek",
      model: "qwen4-max",
      profile: "desktop",
      effort: "high",
      label: "Debloater Label",
    },
  };
}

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

function expectParseError(input, pattern) {
  let result;
  assert.doesNotThrow(() => {
    result = parsePortablePreset(input);
  });
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.ok(result.error.length > 0);
  assert.equal(Object.hasOwn(result, "document"), false);
  if (pattern) assert.match(result.error, pattern);
  return result;
}

test("exports the codec through the pipeline index with version 1 and a 64 KiB limit", () => {
  assert.equal(PORTABLE_PRESET_VERSION, 1);
  assert.equal(MAX_PORTABLE_PRESET_BYTES, 64 * 1024);
  assert.deepEqual([...PORTABLE_OVERRIDE_KEYS], ["agent", "model", "effort", "alibaba", "provider", "profile"]);
  assert.ok(Object.isFrozen(PORTABLE_OVERRIDE_KEYS));
  assert.equal(pipeline.exportPortablePreset, exportPortablePreset);
  assert.equal(pipeline.formatPortablePreset, formatPortablePreset);
  assert.equal(pipeline.parsePortablePreset, parsePortablePreset);
  assert.equal(pipeline.previewPresetImport, previewPresetImport);
  assert.equal(pipeline.formatPortablePreview, formatPortablePreview);
  assert.equal(pipeline.sameSettings, sameSettings);
});

test("exportPortablePreset emits a version 1 document with all twelve roles null by default", () => {
  const document = exportPortablePreset({ preset: null });
  assert.deepEqual(Object.keys(document), ["version", "preset", "overrides"]);
  assert.equal(document.version, 1);
  assert.equal(document.preset, null);
  assert.deepEqual(Object.keys(document.overrides), [...PRESET_ROLE_KEYS]);
  assert.equal(Object.keys(document.overrides).length, 12);
  for (const role of PRESET_ROLE_KEYS) assert.equal(document.overrides[role], null);

  const empty = exportPortablePreset({});
  assert.deepEqual(empty, document);
  const normalizedDefaults = exportPortablePreset({ presetWorker: "default", presetReader: "none", presetAuditor: "" });
  assert.deepEqual(normalizedDefaults, document);

  const withPreferences = exportPortablePreset({
    open: "never", theme: "dark", show: "active", closeWithHarnesses: false,
    alwaysOnTop: true, minimap: false, preset: null,
  });
  assert.deepEqual(withPreferences, document);

  const text = formatPortablePreset(document);
  assert.equal(text, `${JSON.stringify(document, null, 2)}\n`);
  assert.deepEqual(parsePortablePreset(text), { ok: true, document });
  assert.equal(formatPortablePreset(parsePortablePreset(text).document), text);
  assert.throws(() => formatPortablePreset({ version: 2, preset: "low", overrides: {} }), /version must be exactly 1/);
  assert.throws(() => formatPortablePreset("not an object"), /JSON object/);
});

test("round-trips every preset and all twelve overrides including individual resets", () => {
  const settings = { preset: "low", ...everyOverride() };
  const snapshot = structuredClone(settings);
  const labels = Object.values(everyOverride()).map((override) => override.label);
  for (const preset of [...PRESET_IDS, null]) {
    settings.preset = preset;
    const document = exportPortablePreset(settings);
    assert.equal(document.version, 1);
    assert.equal(document.preset, preset);
    assert.deepEqual(Object.keys(document.overrides), [...PRESET_ROLE_KEYS]);
    for (const role of PRESET_ROLE_KEYS) {
      const expected = { ...everyOverride()[PRESET_ROLE_SETTING_MAP[role]] };
      delete expected.label;
      assert.deepEqual(document.overrides[role], expected, `${preset} ${role}`);
      assert.equal(Object.hasOwn(document.overrides[role], "label"), false);
      assert.deepEqual(
        Object.keys(document.overrides[role]),
        PORTABLE_OVERRIDE_KEYS.filter((key) => expected[key] !== undefined),
        `${preset} ${role} key order`,
      );
      for (const key of Object.keys(document.overrides[role])) assert.ok(PORTABLE_OVERRIDE_KEYS.includes(key));
    }
    const text = formatPortablePreset(document);
    for (const label of labels) assert.equal(text.includes(label), false, `label leaked into ${preset} export`);
    const parsed = parsePortablePreset(text);
    assert.equal(parsed.ok, true, parsed.error);
    assert.deepEqual(parsed.document, document);
    assert.equal(formatPortablePreset(parsed.document), text);
    assert.deepEqual(parsePortablePreset(structuredClone(document)), { ok: true, document });
  }
  settings.preset = "low";
  assert.deepEqual(settings, snapshot);

  for (const role of PRESET_ROLE_KEYS) {
    const settingKey = PRESET_ROLE_SETTING_MAP[role];
    const reset = { preset: "medium", ...everyOverride() };
    delete reset[settingKey];
    const document = exportPortablePreset(reset);
    assert.equal(document.overrides[role], null, `${role} missing key must export null`);
    reset[settingKey] = null;
    assert.deepEqual(exportPortablePreset(reset), document);
    const parsed = parsePortablePreset(formatPortablePreset(document));
    assert.equal(parsed.ok, true, parsed.error);
    assert.equal(parsed.document.overrides[role], null);
    for (const other of PRESET_ROLE_KEYS) {
      if (other === role) continue;
      assert.notEqual(parsed.document.overrides[other], null, `${role} reset must leave ${other} overridden`);
    }
    const explicitNull = structuredClone(document);
    explicitNull.overrides[role] = null;
    assert.deepEqual(parsePortablePreset(explicitNull).document, document);
  }
});

test("keeps inherited testWriter null on export when only a worker override exists", () => {
  const settings = {
    preset: "low",
    presetWorker: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Worker" },
  };
  const document = exportPortablePreset(settings);
  assert.deepEqual(document.overrides.worker, { agent: "codex", model: "gpt-6.3-astra", effort: "high" });
  assert.equal(document.overrides.testWriter, null);
  assert.equal(document.overrides.debloater, null);
  const resolved = resolvePreset("low", document.overrides);
  assert.equal(resolved.testWriter.agent, "codex");
  assert.equal(resolved.testWriter.model, "gpt-6.3-astra");
  assert.equal(resolved.implementation.agent, "codex");
  const parsed = parsePortablePreset(formatPortablePreset(document));
  assert.equal(parsed.document.overrides.testWriter, null);
  assert.deepEqual(parsed.document, document);

  const explicit = {
    preset: "high",
    presetWorker: { agent: "codex" },
    presetTestWriter: { agent: "claude", model: "opus", effort: "xhigh", label: "Test Writer" },
    presetDebloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low", label: "Debloater" },
  };
  const explicitDocument = exportPortablePreset(explicit);
  assert.deepEqual(explicitDocument.overrides.worker, { agent: "codex" });
  assert.deepEqual(explicitDocument.overrides.testWriter, { agent: "claude", model: "opus", effort: "xhigh" });
  assert.deepEqual(explicitDocument.overrides.debloater, { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" });
  const explicitParsed = parsePortablePreset(formatPortablePreset(explicitDocument));
  assert.equal(explicitParsed.ok, true, explicitParsed.error);
  assert.equal(explicitParsed.document.overrides.worker.agent, "codex");
  assert.deepEqual(explicitParsed.document.overrides.testWriter, { agent: "claude", model: "opus", effort: "xhigh" });
  assert.deepEqual(explicitParsed.document.overrides.debloater, { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" });
});

test("exportPortablePreset fails safely on malformed stored settings", () => {
  for (const value of [null, undefined, [], "settings", 42, true, new Date()]) {
    assert.throws(() => exportPortablePreset(value), /settings must be a plain object/);
  }
  for (const preset of ["none", "HIGH", "ultra", "", 1, {}, []]) {
    assert.throws(() => exportPortablePreset({ preset }), /preset must be low, medium, high, or null/);
  }
  const secret = "fake-token-123";
  const cases = [
    [{ presetWorker: { agent: "Bad" } }, /presetWorker\.agent/],
    [{ presetWorker: { agent: "codex", unknown: 1 } }, /unknown key "unknown"/],
    [{ presetWorker: { agent: "deepseek", alibaba: false, model: "m" } }, /alibaba cannot be combined/],
    [{ presetWorker: { agent: "deepseek", alibaba: "true" } }, /alibaba must be true or false/],
    [{ presetWorker: { agent: "codex", label: 7 } }, /presetWorker\.label/],
    [{ presetWorker: { agent: "codex", model: `https://user:${secret}@example.invalid/m` } }, /model must be a plain model id/],
    [{ presetDebloater: "codex" }, /presetDebloater/],
  ];
  for (const [settings, pattern] of cases) {
    assert.throws(() => exportPortablePreset(settings), (error) => {
      assert.match(error.message, /^Cannot export portable preset: /);
      assert.match(error.message, pattern);
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  }
  const throwing = {};
  Object.defineProperty(throwing, "presetWorker", { enumerable: true, get() { throw new Error("boom"); } });
  assert.throws(() => exportPortablePreset(throwing), /presetWorker could not be read/);
});

test("export and JSON formatting are deterministic regardless of settings key order", () => {
  const first = {
    preset: "high",
    presetWorker: { label: "Worker", effort: "high", alibaba: true, agent: "deepseek" },
    presetReader: null,
    theme: "dark",
  };
  const second = {
    theme: "light",
    presetReader: null,
    presetWorker: { agent: "deepseek", alibaba: true, effort: "high", label: "Worker" },
    preset: "high",
  };
  const firstDocument = exportPortablePreset(first);
  const secondDocument = exportPortablePreset(second);
  assert.deepEqual(firstDocument, secondDocument);
  assert.equal(formatPortablePreset(firstDocument), formatPortablePreset(secondDocument));
  assert.deepEqual(Object.keys(firstDocument), ["version", "preset", "overrides"]);
  assert.deepEqual(Object.keys(firstDocument.overrides), [...PRESET_ROLE_KEYS]);
  assert.deepEqual(Object.keys(firstDocument.overrides.worker), ["agent", "effort", "alibaba"]);
  const reorderedDocument = {
    overrides: { worker: { effort: "high", alibaba: true, agent: "deepseek" } },
    preset: "high",
    version: 1,
  };
  assert.equal(formatPortablePreset(reorderedDocument), formatPortablePreset(firstDocument));
  const parsed = parsePortablePreset(JSON.stringify(reorderedDocument));
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(formatPortablePreset(parsed.document), formatPortablePreset(firstDocument));
});

test("parsePortablePreset fills omitted role keys with null and returns a clean unaliased copy", () => {
  const input = {
    preset: "high",
    version: 1,
    overrides: {
      worker: { effort: "high", alibaba: true, agent: "deepseek" },
      reader: null,
    },
  };
  const result = parsePortablePreset(input);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(Object.keys(result.document), ["version", "preset", "overrides"]);
  assert.deepEqual(Object.keys(result.document.overrides), [...PRESET_ROLE_KEYS]);
  assert.deepEqual(Object.keys(result.document.overrides.worker), ["agent", "effort", "alibaba"]);
  assert.deepEqual(result.document.overrides.worker, { agent: "deepseek", effort: "high", alibaba: true });
  assert.equal(result.document.overrides.reader, null);
  for (const role of PRESET_ROLE_KEYS) {
    if (role === "worker") continue;
    assert.equal(result.document.overrides[role], null, role);
  }
  assert.deepEqual(Object.keys(input.overrides.worker), ["effort", "alibaba", "agent"]);
  result.document.overrides.worker.agent = "changed";
  assert.equal(input.overrides.worker.agent, "deepseek");

  const frozenInput = deepFreeze({ version: 1, preset: "low", overrides: { worker: { agent: "codex" } } });
  const frozenResult = parsePortablePreset(frozenInput);
  assert.equal(frozenResult.ok, true, frozenResult.error);
  assert.deepEqual(frozenResult.document.overrides.worker, { agent: "codex" });

  const withBom = `\uFEFF${JSON.stringify(input)}`;
  const bomResult = parsePortablePreset(withBom);
  assert.equal(bomResult.ok, true, bomResult.error);
  assert.equal(bomResult.document.preset, "high");

  const nullPrototype = Object.assign(Object.create(null), { version: 1, preset: "low", overrides: {} });
  assert.equal(parsePortablePreset(nullPrototype).ok, true);
});

test("parsePortablePreset rejects invalid JSON, markup, scripts and non-object inputs without throwing", () => {
  for (const input of [
    "", "   ", "not json", "version: 1\npreset: low\noverrides: {}", "<preset>low</preset>",
    "<script>alert(1)</script>", "() => 1", "alert(1)", "null", "[]", "\"low\"", "1", "true",
  ]) {
    expectParseError(input, /valid JSON object text|plain JSON object/);
  }
  for (const input of [null, undefined, 42, true, [], new Date(), () => {}]) {
    expectParseError(input, /JSON object or JSON object text/);
  }
  const cyclic = { version: 1, preset: "low", overrides: {} };
  cyclic.self = cyclic;
  expectParseError(cyclic, /plain JSON data/);
  const hostileKeys = new Proxy({}, { ownKeys() { throw new Error("denied"); } });
  expectParseError(hostileKeys, /plain JSON data|could not be read/);
  const hostilePrototype = new Proxy({}, { getPrototypeOf() { throw new Error("denied"); } });
  expectParseError(hostilePrototype, /could not be read/);
  const inherited = Object.create({ version: 1, preset: "low", overrides: {} });
  expectParseError(inherited, /JSON object or JSON object text/);
});

test("parsePortablePreset enforces the 64 KiB input limit for text and object inputs", () => {
  const text = JSON.stringify({ version: 1, preset: "low", overrides: {} });
  const padding = MAX_PORTABLE_PRESET_BYTES - Buffer.byteLength(text, "utf8");
  const exact = text + " ".repeat(padding);
  assert.equal(Buffer.byteLength(exact, "utf8"), MAX_PORTABLE_PRESET_BYTES);
  assert.equal(parsePortablePreset(exact).ok, true);
  expectParseError(`${exact} `, /too large; maximum size is 65536 bytes/);
  expectParseError(`${exact}é`, /too large/);
  expectParseError(JSON.stringify({ version: 1, preset: "low", overrides: {}, junk: "x".repeat(MAX_PORTABLE_PRESET_BYTES) }), /too large/);
  expectParseError({ version: 1, preset: "low", overrides: {}, junk: "x".repeat(MAX_PORTABLE_PRESET_BYTES) }, /too large/);
});

test("parsePortablePreset enforces version 1, required fields, known keys and preset ids", () => {
  const base = { version: 1, preset: "low", overrides: {} };
  for (const field of ["version", "preset", "overrides"]) {
    const copy = { ...base };
    delete copy[field];
    expectParseError(copy, new RegExp(`missing required field "${field}"`));
    expectParseError(JSON.stringify(copy), new RegExp(`missing required field "${field}"`));
  }
  for (const version of [0, 2, "1", 1.5, null, true, {}, []]) {
    expectParseError({ ...base, version }, /version must be exactly 1/);
  }
  for (const key of ["label", "script", "command", "args", "env", "url", "permissions", "settings", "theme", "worker", "extra"]) {
    expectParseError({ ...base, [key]: "x" }, new RegExp(`unknown top-level key "${key}"`));
  }
  for (const preset of ["none", "HIGH", "low ", "mediumx", "", 1, true, {}, []]) {
    expectParseError({ ...base, preset }, /"preset" must be null or one of: low, medium, high/);
  }
  for (const overrides of [null, [], "x", 1, true]) {
    expectParseError({ ...base, overrides }, /"overrides" must be a plain object/);
  }
  for (const role of ["finalJudge", "presetWorker", "unknown", "__proto__", "constructor", "label"]) {
    const json = `{"version":1,"preset":"low","overrides":{${JSON.stringify(role)}:null}}`;
    expectParseError(json, /overrides has unknown role/);
  }
  const partial = parsePortablePreset({ version: 1, preset: null, overrides: {} });
  assert.equal(partial.ok, true, partial.error);
  assert.deepEqual(partial.document, exportPortablePreset({ preset: null }));
  expectParseError('{"__proto__":{"polluted":true},"version":1,"preset":"low","overrides":{}}', /unknown top-level key "__proto__"/);
  expectParseError(JSON.parse('{"version":1,"preset":"low","overrides":{"__proto__":{"agent":"codex"}}}'), /unknown role "__proto__"/);
  expectParseError('{"version":1,"preset":"low","overrides":{"worker":{"agent":"codex","__proto__":{"x":1}}}}', /unknown key "__proto__"/);
  assert.equal({}.polluted, undefined);
});

test("parsePortablePreset accepts valid role overrides and rejects invalid shapes, labels and conflicts", () => {
  const valid = parsePortablePreset({
    version: 1,
    preset: "low",
    overrides: {
      worker: { agent: "deepseek", alibaba: false },
      reader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high" },
      auditor: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
      orchestrator: { agent: "claude", model: "opus", effort: "xhigh" },
      architect: { agent: "deepseek", provider: "alibaba-deepseek", model: "qwen4-max", profile: "headless", effort: "high" },
      compiler: null,
      billboardGlm: { agent: "glm", model: "glm-5.4", effort: "high" },
      billboardQwen: { agent: "qwen", model: "qwen4-max", effort: "high" },
      billboardOpus: { agent: "claude", model: "opus", effort: "xhigh" },
      billboardNeon: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high" },
      testWriter: { agent: "claude", model: "opus", effort: "xhigh" },
      debloater: { agent: "deepseek", alibaba: true, effort: "low" },
    },
  });
  assert.equal(valid.ok, true, valid.error);
  assert.deepEqual(valid.document.overrides.worker, { agent: "deepseek", alibaba: false });
  assert.deepEqual(valid.document.overrides.architect, {
    agent: "deepseek", model: "qwen4-max", effort: "high", provider: "alibaba-deepseek", profile: "headless",
  });
  assert.equal(valid.document.overrides.compiler, null);

  const withWorker = (value) => ({ version: 1, preset: "low", overrides: { worker: value } });
  for (const value of ["default", "none", "codex", "", 42, true, [], undefined]) {
    expectParseError(withWorker(value), /overrides\.worker must be null or a plain object/);
  }
  for (const value of [
    {}, { model: "m" }, { agent: "" }, { agent: "Codex" }, { agent: "1codex" }, { agent: "-codex" },
    { agent: "a".repeat(33) }, { agent: "code x" }, { agent: "codex;calc" }, { agent: "$HOME" },
    { agent: "../../evil" }, { agent: "C:\\evil.exe" }, { agent: "https://evil.example" },
  ]) {
    expectParseError(withWorker(value), /overrides\.worker\.agent/);
  }
  for (const alibaba of ["true", "false", 1, 0, null, {}, []]) {
    expectParseError(withWorker({ agent: "deepseek", alibaba }), /overrides\.worker\.alibaba must be true or false/);
  }
  for (const value of [
    { agent: "deepseek", alibaba: true, model: "m" },
    { agent: "deepseek", alibaba: false, model: "m" },
    { agent: "deepseek", alibaba: true, provider: "p", model: "m" },
    { agent: "deepseek", alibaba: false, provider: "p", model: "m" },
    { agent: "deepseek", alibaba: true, profile: "desktop" },
    { agent: "deepseek", alibaba: false, profile: "desktop" },
    { agent: "deepseek", alibaba: true, provider: "p", model: "m", profile: "desktop" },
  ]) {
    expectParseError(withWorker(value), /alibaba cannot be combined with provider, model or profile/);
  }
  for (const value of [
    { agent: "deepseek", provider: "p" },
    { agent: "deepseek", provider: "p", profile: "desktop" },
    { agent: "deepseek", profile: "desktop", model: "m" },
    { agent: "deepseek", provider: "", model: "m" },
    { agent: "deepseek", provider: "bad provider", model: "m" },
    { agent: "deepseek", provider: "https://evil.example", model: "m" },
    { agent: "deepseek", provider: "../evil", model: "m" },
    { agent: "deepseek", provider: "p", model: "m", profile: "acp" },
    { agent: "codex", model: "" },
    { agent: "codex", model: "bad model" },
    { agent: "codex", model: "m\n1" },
    { agent: "codex", model: "m".repeat(121) },
    { agent: "codex", effort: "" },
    { agent: "codex", effort: "high!" },
    { agent: "codex", effort: "high;calc" },
    { agent: "codex", effort: "e".repeat(33) },
    { agent: "codex", effort: 5 },
  ]) {
    expectParseError(withWorker(value), /overrides\.worker\.(provider|profile|model|effort)/);
  }
  for (const key of ["label", "command", "args", "env", "url", "script", "path", "cwd", "permissions", "unknown"]) {
    const value = { agent: "codex", [key]: "x" };
    const pattern = key === "label" ? /has key "label".*not allowed in portable presets/ : new RegExp(`unknown key "${key}"`);
    expectParseError(withWorker(value), pattern);
  }
  for (const role of PRESET_ROLE_KEYS) {
    expectParseError(
      { version: 1, preset: "low", overrides: { [role]: { agent: "codex", label: "Injected prompt text" } } },
      new RegExp(`overrides\\.${role} has key "label"`),
    );
  }
});

test("parsePortablePreset rejects scripts, URLs, environment references and paths in every field", () => {
  const badModels = [
    "https://evil.example/model", "http://evil.example/m", "file:///etc/passwd", "C:/Windows/System32/cmd.exe",
    "C:\\Windows\\System32\\cmd.exe", "../../etc/passwd", "../model", "/usr/bin/env", "./model",
    "$(whoami)", "${HOME}", "$HOME", "%PATH%", "`id`", "model;calc", "model|calc", "model&&calc", "model>out",
    "model'quote", "model\"quote", "model$(x)", "model{0}", "model[0]", "~~/model", "a..b",
  ];
  for (const model of badModels) {
    expectParseError(
      { version: 1, preset: "low", overrides: { worker: { agent: "codex", model } } },
      /overrides\.worker\.model must be a plain model id|overrides\.worker\.model must be a non-empty model id/,
    );
  }
  for (const model of ["meta/llama-3.1-70b", "llama3:8b", "claude-3-5-sonnet@20240620", "openai/gpt-oss-120b"]) {
    const parsed = parsePortablePreset({ version: 1, preset: "low", overrides: { worker: { agent: "codex", model } } });
    assert.equal(parsed.ok, true, `${model}: ${parsed.error}`);
    assert.equal(parsed.document.overrides.worker.model, model);
  }
  for (const key of ["script", "command", "args", "env", "envVars", "url", "urls", "path", "paths", "cwd", "permissions", "executable", "token", "apiKey"]) {
    expectParseError({ version: 1, preset: "low", overrides: {}, [key]: "x" }, new RegExp(`unknown top-level key "${key}"`));
    expectParseError(
      { version: 1, preset: "low", overrides: { worker: { agent: "codex", [key]: "x" } } },
      new RegExp(`unknown key "${key}"`),
    );
  }
  for (const value of ["https://evil.example/preset.json", "C:\\evil.json", "$HOME/preset", "<script>alert(1)</script>"]) {
    expectParseError({ version: 1, preset: "low", overrides: { worker: value } }, /must be null or a plain object/);
  }
  for (const text of ["<script>alert(1)</script>", "#!/bin/sh\nrm -rf /", "preset: low", "[preset]\nlow"]) {
    expectParseError(text, /valid JSON object text/);
  }
});

test("previewPresetImport computes ordered changes and next settings without mutating current settings", () => {
  const current = deepFreeze(baseSettings({
    open: "never",
    theme: "dark",
    show: "active",
    closeWithHarnesses: false,
    alwaysOnTop: true,
    minimap: false,
    preset: "low",
    presetWorker: { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "Local Worker" },
    presetReader: { agent: "antigravity", model: "gemini-4-neon-high", effort: "high" },
    presetAuditor: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  }));
  const snapshot = structuredClone(current);
  const document = parsePortablePreset({
    version: 1,
    preset: "medium",
    overrides: {
      worker: { agent: "deepseek", alibaba: true, effort: "high" },
      auditor: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
      debloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
    },
  }).document;
  const context = { config: preflightConfig(), isAvailable: () => true };
  const preview = previewPresetImport(current, document, context);
  assert.equal(preview.ok, true, preview.blockers.join("; "));
  assert.equal(preview.changed, true);
  assert.equal(preview.preflight.preset, "medium");
  assert.equal(preview.preflight.ok, true);
  assert.deepEqual(preview.warnings, preview.preflight.warnings);
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.document, document);
  assert.deepEqual(preview.currentSettings, snapshot);
  assert.deepEqual(current, snapshot);

  assert.equal(preview.nextSettings.preset, "medium");
  assert.deepEqual(
    Object.keys(preview.nextSettings).filter((key) => PRESET_OVERRIDE_SETTING_KEYS.includes(key)),
    [...PRESET_OVERRIDE_SETTING_KEYS],
  );
  for (const role of PRESET_ROLE_KEYS) {
    assert.deepEqual(preview.nextSettings[PRESET_ROLE_SETTING_MAP[role]], document.overrides[role], role);
  }
  assert.equal(Object.hasOwn(preview.nextSettings.presetWorker, "label"), false);
  for (const key of ["open", "reopen", "theme", "show", "closeWithHarnesses", "alwaysOnTop", "minimap"]) {
    assert.deepEqual(preview.nextSettings[key], snapshot[key], key);
  }
  assert.equal(resolvePreset(preview.nextSettings.preset, preview.document.overrides).testWriter.agent, "deepseek");

  assert.deepEqual(
    preview.changes.map((change) => change.field),
    ["preset", "presetWorker", "presetReader", "presetDebloater"],
  );
  assert.deepEqual(preview.changes[0], { kind: "preset", field: "preset", from: "low", to: "medium" });
  assert.deepEqual(preview.changes[1], {
    kind: "role", field: "presetWorker", role: "worker", from: snapshot.presetWorker, to: document.overrides.worker,
  });
  assert.deepEqual(preview.changes[2], {
    kind: "role", field: "presetReader", role: "reader", from: snapshot.presetReader, to: null,
  });
  assert.deepEqual(preview.changes[3], {
    kind: "role",
    field: "presetDebloater",
    role: "debloater",
    from: null,
    to: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
  });

  const again = previewPresetImport(preview.nextSettings, document, context);
  assert.equal(again.ok, true, again.blockers.join("; "));
  assert.equal(again.changed, false);
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.nextSettings, preview.nextSettings);
  assert.equal(formatPortablePreview(again), "No changes.\nImport allowed.");

  const fromText = previewPresetImport(current, JSON.stringify(document), context);
  assert.equal(fromText.ok, true, fromText.blockers.join("; "));
  assert.deepEqual(fromText.nextSettings, preview.nextSettings);

  preview.nextSettings.presetWorker.agent = "mutated";
  assert.equal(document.overrides.worker.agent, "deepseek");
  assert.equal(preview.document.overrides.worker.agent, "deepseek");
  assert.equal(current.presetWorker.agent, "codex");

  const labelOnlyCurrent = baseSettings({ preset: "low", presetWorker: { agent: "codex", label: "Local Only" } });
  const labelOnlyDocument = parsePortablePreset({
    version: 1, preset: "low", overrides: { worker: { agent: "codex" } },
  }).document;
  const labelPreview = previewPresetImport(labelOnlyCurrent, labelOnlyDocument, context);
  assert.equal(labelPreview.ok, true, labelPreview.blockers.join("; "));
  assert.equal(labelPreview.changed, true);
  assert.equal(Object.hasOwn(labelPreview.nextSettings.presetWorker, "label"), false);
  assert.match(formatPortablePreview(labelPreview), /Role worker \(presetWorker\): Local Only -> codex/);
});

test("previewPresetImport allows unsetting the preset without preflight blockers", () => {
  const current = baseSettings({
    preset: "high",
    presetWorker: { agent: "codex", model: "m", effort: "high" },
    presetAuditor: { agent: "claude", model: "opus", effort: "xhigh" },
  });
  const snapshot = structuredClone(current);
  const document = parsePortablePreset({
    version: 1,
    preset: null,
    overrides: {
      worker: { agent: "ghost", model: "m" },
      testWriter: { agent: "claude", model: "opus", effort: "xhigh" },
    },
  }).document;
  const preview = previewPresetImport(current, document, {});
  assert.equal(preview.ok, true, preview.blockers.join("; "));
  assert.equal(preview.preflight, null);
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.warnings, []);
  assert.equal(preview.changed, true);
  assert.equal(preview.nextSettings.preset, null);
  assert.deepEqual(preview.nextSettings.presetWorker, { agent: "ghost", model: "m" });
  assert.deepEqual(preview.nextSettings.presetTestWriter, { agent: "claude", model: "opus", effort: "xhigh" });
  assert.equal(preview.nextSettings.presetAuditor, null);
  assert.equal(preview.nextSettings.theme, "system");
  assert.deepEqual(current, snapshot);
  const lines = formatPortablePreview(preview);
  assert.match(lines, /^Preset: high -> unset$/m);
  assert.match(lines, /^Role worker \(presetWorker\): codex \/ m \(high\) -> ghost \/ m$/m);
  assert.match(lines, /^Role testWriter \(presetTestWriter\): built-in default -> claude \/ opus \(xhigh\)$/m);
  assert.match(lines, /Import allowed\.$/);
  assert.doesNotMatch(lines, /Blockers:/);

  const cleared = previewPresetImport(current, { version: 1, preset: null, overrides: {} }, {});
  assert.equal(cleared.ok, true, cleared.blockers.join("; "));
  assert.equal(cleared.preflight, null);
  assert.equal(cleared.nextSettings.preset, null);
  for (const role of PRESET_ROLE_KEYS) assert.equal(cleared.nextSettings[PRESET_ROLE_SETTING_MAP[role]], null, role);

  const unchanged = previewPresetImport(baseSettings({ preset: null }), { version: 1, preset: null, overrides: {} }, {});
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.changed, false);
  assert.equal(formatPortablePreview(unchanged), "No changes.\nImport allowed.");
});

test("previewPresetImport reports invalid documents and invalid current settings as blockers", () => {
  const current = baseSettings({ preset: "low" });
  const snapshot = structuredClone(current);
  const badDocument = previewPresetImport(current, { version: 2, preset: "low", overrides: {} }, {});
  assert.equal(badDocument.ok, false);
  assert.equal(badDocument.changed, false);
  assert.deepEqual(badDocument.changes, []);
  assert.deepEqual(badDocument.nextSettings, snapshot);
  assert.deepEqual(current, snapshot);
  assert.equal(badDocument.preflight, null);
  assert.equal(badDocument.document, null);
  assert.equal(badDocument.blockers.length, 1);
  assert.match(badDocument.blockers[0], /version must be exactly 1/);
  const lines = formatPortablePreview(badDocument);
  assert.match(lines, /^No changes\.$/m);
  assert.match(lines, /^Blockers:\n- Portable preset version must be exactly 1\.$/m);
  assert.match(lines, /Import blocked\.$/);

  for (const invalidCurrent of [null, undefined, [], "settings", 42]) {
    const preview = previewPresetImport(invalidCurrent, { version: 1, preset: null, overrides: {} }, {});
    assert.equal(preview.ok, false);
    assert.equal(preview.changed, false);
    assert.equal(preview.nextSettings, null);
    assert.match(preview.blockers.join(" "), /Current settings must be a plain object/);
  }
});

test("previewPresetImport surfaces preflight blockers so blocked imports are not ok", () => {
  const config = preflightConfig();
  const current = baseSettings({ preset: "low" });
  const document = {
    version: 1,
    preset: "medium",
    overrides: { worker: { agent: "deepseek", alibaba: true, effort: "high" } },
  };

  const missingCommand = previewPresetImport(current, document, {
    config,
    isAvailable: (command) => command !== "dsh",
  });
  assert.equal(missingCommand.ok, false);
  assert.equal(missingCommand.changed, true);
  assert.equal(missingCommand.preflight.ok, false);
  assert.ok(missingCommand.blockers.some((blocker) => (
    /^worker \(presetWorker\): .*command "dsh" for agent "deepseek" was not found on PATH/.test(blocker)
  )));
  assert.ok(missingCommand.blockers.some((blocker) => /^test-writer \(presetTestWriter\):/.test(blocker)));
  assert.equal(missingCommand.nextSettings.preset, "medium");
  const blockedText = formatPortablePreview(missingCommand);
  assert.match(blockedText, /^Preset: low -> medium$/m);
  assert.match(blockedText, /^Blockers:\n- worker \(presetWorker\): /m);
  assert.match(blockedText, /Import blocked\.$/);

  const unknownAgentDocument = {
    version: 1,
    preset: "low",
    overrides: { auditor: { agent: "ghost" }, testWriter: { agent: "also-ghost" } },
  };
  const unknownAgent = previewPresetImport(current, unknownAgentDocument, { config, isAvailable: () => true });
  assert.equal(unknownAgent.ok, false);
  assert.equal(unknownAgent.preflight.ok, false);
  assert.ok(unknownAgent.blockers.some((blocker) => /^auditor \(presetAuditor\): .*unknown agent "ghost"/.test(blocker)));
  assert.ok(unknownAgent.blockers.some((blocker) => (
    /^test-writer \(presetTestWriter\): .*unknown agent "also-ghost"/.test(blocker)
  )));

  const missingConfig = previewPresetImport(current, document, {});
  assert.equal(missingConfig.ok, false);
  assert.equal(missingConfig.preflight.ok, false);
  assert.ok(missingConfig.blockers.some((blocker) => /Hub config is missing or invalid/.test(blocker)));

  const selfCall = previewPresetImport(current, document, { config, isAvailable: () => true, caller: "deepseek" });
  assert.equal(selfCall.ok, false);
  assert.ok(selfCall.blockers.some((blocker) => /agent "deepseek" is the calling harness; self-calls are refused/.test(blocker)));

  const readOnly = previewPresetImport(current, document, { config, isAvailable: () => true, readOnly: true });
  assert.equal(readOnly.ok, true, readOnly.blockers.join("; "));
  assert.equal(readOnly.preflight.ok, true);
  assert.ok(readOnly.warnings.includes("Connection is read-only; role worker cannot edit files."));
  assert.match(formatPortablePreview(readOnly), /Warnings:\n- Connection is read-only; role worker cannot edit files\./);
});

test("formatPortablePreview is deterministic and prints changed routes, warnings and blockers", () => {
  const config = preflightConfig();
  const current = baseSettings({
    preset: "low",
    presetWorker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  });
  const document = {
    version: 1,
    preset: "high",
    overrides: {
      worker: { agent: "deepseek", alibaba: true, effort: "high" },
      billboardOpus: { agent: "claude", model: "opus", effort: "xhigh" },
    },
  };
  const preview = previewPresetImport(current, document, { config, isAvailable: () => true });
  assert.equal(preview.ok, true, preview.blockers.join("; "));
  const expected = [
    "Preset: low -> high",
    "Role worker (presetWorker): codex / gpt-6.3-astra (high) -> deepseek (alibaba, high)",
    "Role billboardOpus (presetBillboardOpus): built-in default -> claude / opus (xhigh)",
    "Import allowed.",
  ].join("\n");
  assert.equal(formatPortablePreview(preview), expected);
  assert.equal(formatPortablePreview(preview), formatPortablePreview(preview));
  assert.equal(formatPortablePreview(structuredClone(preview)), expected);
  assert.equal(formatPortablePreview(preview), formatPortablePreview(previewPresetImport(current, document, { config, isAvailable: () => true })));

  // Reset lines show the built-in default and warnings come from preflight.
  const resetPreview = previewPresetImport(preview.nextSettings, { version: 1, preset: "low", overrides: {} }, {
    config: { ...config, maxInFlight: 1 },
    isAvailable: () => true,
  });
  assert.equal(resetPreview.ok, true, resetPreview.blockers.join("; "));
  const resetText = formatPortablePreview(resetPreview);
  assert.match(resetText, /^Preset: high -> low$/m);
  assert.match(resetText, /^Role worker \(presetWorker\): deepseek \(alibaba, high\) -> built-in default$/m);
  assert.match(resetText, /^Warnings:\n- Worker capacity is 2, but hub maxInFlight is 1; at most 1 helper calls run at once\.$/m);
  assert.match(resetText, /Import allowed\.$/);
  assert.equal(formatPortablePreview({ ok: false, changed: false, changes: [], warnings: [], blockers: ["broken"] }), "No changes.\nBlockers:\n- broken\nImport blocked.");
});

test("sameSettings compares settings structurally for stale-settings checks", () => {
  assert.equal(sameSettings({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true);
  assert.equal(sameSettings(null, null), true);
  assert.equal(sameSettings(null, undefined), false);
  assert.equal(sameSettings({ preset: "low" }, { preset: "high" }), false);
  assert.equal(sameSettings({ presetWorker: null }, {}), false);
  assert.equal(
    sameSettings({ presetWorker: { agent: "codex", model: "m" } }, { presetWorker: { model: "m", agent: "codex" } }),
    true,
  );
  const current = baseSettings({ preset: "low" });
  const readBack = structuredClone(current);
  const preview = previewPresetImport(current, { version: 1, preset: "high", overrides: {} }, {
    config: preflightConfig(),
    isAvailable: () => true,
  });
  assert.equal(preview.ok, true, preview.blockers.join("; "));
  assert.equal(sameSettings(preview.currentSettings, readBack), true);
  readBack.theme = "dark";
  assert.equal(sameSettings(preview.currentSettings, readBack), false);
});

test("portable model ids reject file URIs and Windows drive-relative forms but keep model tags", () => {
  const document = (model) => ({
    version: 1,
    preset: null,
    overrides: { worker: { agent: "deepseek", model } },
  });
  for (const model of ["file:/tmp/example", "file:relative/path", "C:folder/model", "FILE:private", "https:example"] ) {
    const parsed = parsePortablePreset(document(model));
    assert.equal(parsed.ok, false, model);
    assert.match(parsed.error, /model must be a plain model id/, model);
    assert.throws(
      () => exportPortablePreset(baseSettings({ presetWorker: { agent: "deepseek", model } })),
      /model must be a plain model id/,
      model,
    );
  }
  for (const model of ["llama3:8b", "meta/llama-3.1-70b", "model@2026-01"]) {
    const parsed = parsePortablePreset(document(model));
    assert.equal(parsed.ok, true, `${model}: ${parsed.error}`);
    assert.equal(parsed.document.overrides.worker.model, model);
    assert.equal(exportPortablePreset(baseSettings({ presetWorker: { agent: "deepseek", model } })).overrides.worker.model, model);
  }
});

test("parsePortablePreset truncates long unknown keys to 80 characters in its errors", () => {
  const exact = "k".repeat(80);
  const long = "k".repeat(200);
  const shownLong = JSON.stringify("k".repeat(77) + "...");

  const topExact = expectParseError({ version: 1, preset: "low", overrides: {}, [exact]: "x" });
  assert.ok(topExact.error.includes(`unknown top-level key ${JSON.stringify(exact)}.`), topExact.error);

  const topLong = expectParseError({ version: 1, preset: "low", overrides: {}, [long]: "x" });
  assert.ok(topLong.error.includes(`unknown top-level key ${shownLong}.`), topLong.error);
  assert.equal(topLong.error.includes("k".repeat(81)), false);

  const roleLong = expectParseError({ version: 1, preset: "low", overrides: { [long]: null } });
  assert.ok(roleLong.error.includes(`overrides has unknown role ${shownLong}.`), roleLong.error);

  const keyLong = expectParseError({ version: 1, preset: "low", overrides: { worker: { agent: "codex", [long]: "x" } } });
  assert.ok(keyLong.error.includes(`overrides.worker has unknown key ${shownLong}.`), keyLong.error);
});

test("parsePortablePreset rejects object values that are not plain JSON data", () => {
  expectParseError({
    version: 1,
    preset: "low",
    overrides: {},
    toJSON() {
      return undefined;
    },
  }, /must be plain JSON data/);
  expectParseError({ version: 1, preset: "low", overrides: {}, huge: 1n }, /must be plain JSON data/);
});

test("previewPresetImport deep-copies unrelated arrays and objects from current settings", () => {
  const current = baseSettings({
    preset: null,
    history: [1, { nested: [2, 3] }],
    windowState: { width: 800, nested: { tab: "a" } },
  });
  const snapshot = structuredClone(current);
  const preview = previewPresetImport(current, { version: 1, preset: null, overrides: {} }, {});
  assert.equal(preview.ok, true, preview.blockers.join("; "));
  assert.deepEqual(preview.currentSettings, snapshot);
  assert.deepEqual(preview.nextSettings.history, snapshot.history);
  assert.deepEqual(preview.nextSettings.windowState, snapshot.windowState);
  assert.notEqual(preview.currentSettings.history, current.history);
  assert.notEqual(preview.currentSettings.history[1], current.history[1]);
  assert.notEqual(preview.currentSettings.history[1].nested, current.history[1].nested);
  assert.notEqual(preview.currentSettings.windowState, current.windowState);
  assert.notEqual(preview.currentSettings.windowState.nested, current.windowState.nested);
  assert.notEqual(preview.nextSettings.history, current.history);
  assert.notEqual(preview.nextSettings.windowState.nested, current.windowState.nested);

  current.history.push(4);
  current.history[1].nested.push(5);
  current.windowState.nested.tab = "mutated";
  assert.deepEqual(preview.currentSettings, snapshot);
  assert.deepEqual(preview.nextSettings.history, snapshot.history);
  assert.deepEqual(preview.nextSettings.windowState, snapshot.windowState);
});

test("previewPresetImport reports exact blockers for invalid or unreadable current settings", () => {
  const validDocument = { version: 1, preset: null, overrides: {} };
  const canonicalDocument = exportPortablePreset({ preset: null });
  for (const invalidCurrent of [null, undefined, [], "settings", 42]) {
    const preview = previewPresetImport(invalidCurrent, validDocument, {});
    assert.equal(preview.ok, false);
    assert.equal(preview.changed, false);
    assert.deepEqual(preview.changes, []);
    assert.equal(preview.nextSettings, null);
    assert.equal(preview.currentSettings, null);
    assert.deepEqual(preview.document, canonicalDocument);
    assert.equal(preview.preflight, null);
    assert.deepEqual(preview.warnings, []);
    assert.deepEqual(preview.blockers, ["Current settings must be a plain object."]);
  }

  const unreadable = {};
  Object.defineProperty(unreadable, "presetWorker", {
    enumerable: true,
    get() {
      throw new Error("boom");
    },
  });
  const failedClone = previewPresetImport(unreadable, validDocument, {});
  assert.equal(failedClone.ok, false);
  assert.equal(failedClone.changed, false);
  assert.equal(failedClone.nextSettings, null);
  assert.equal(failedClone.currentSettings, null);
  assert.deepEqual(failedClone.document, canonicalDocument);
  assert.deepEqual(failedClone.blockers, ["Current settings could not be read."]);

  const both = previewPresetImport([], { version: 2, preset: "low", overrides: {} }, {});
  assert.equal(both.ok, false);
  assert.equal(both.document, null);
  assert.deepEqual(both.blockers, [
    "Portable preset version must be exactly 1.",
    "Current settings must be a plain object.",
  ]);
});

test("previewPresetImport normalizes stored presets and role strings before reporting changes", () => {
  const normalized = previewPresetImport(
    baseSettings({ preset: "HIGH" }),
    { version: 1, preset: "high", overrides: {} },
    { config: preflightConfig(), isAvailable: () => true },
  );
  assert.equal(normalized.ok, true, normalized.blockers.join("; "));
  assert.equal(normalized.changed, false);
  assert.deepEqual(normalized.changes, []);
  assert.equal(normalized.currentSettings.preset, "HIGH");
  assert.equal(normalized.nextSettings.preset, "high");
  assert.equal(formatPortablePreview(normalized), "No changes.\nImport allowed.");

  const none = previewPresetImport(baseSettings({ preset: "none" }), { version: 1, preset: null, overrides: {} }, {});
  assert.equal(none.ok, true, none.blockers.join("; "));
  assert.equal(none.changed, false);

  const unknown = previewPresetImport(baseSettings({ preset: "ultra" }), { version: 1, preset: null, overrides: {} }, {});
  assert.equal(unknown.ok, true, unknown.blockers.join("; "));
  assert.equal(unknown.changed, true);
  assert.deepEqual(unknown.changes, [{ kind: "preset", field: "preset", from: "ultra", to: null }]);
  assert.equal(formatPortablePreview(unknown), "Preset: ultra -> unset\nImport allowed.");

  const invalidRole = previewPresetImport(
    baseSettings({ preset: null, presetWorker: { agent: "Bad" } }),
    { version: 1, preset: null, overrides: {} },
    {},
  );
  assert.equal(invalidRole.ok, true, invalidRole.blockers.join("; "));
  assert.deepEqual(invalidRole.changes, [
    { kind: "role", field: "presetWorker", role: "worker", from: { agent: "Bad" }, to: null },
  ]);
  assert.match(formatPortablePreview(invalidRole), /^Role worker \(presetWorker\): \{"agent":"Bad"\} -> built-in default$/m);

  const stringRole = previewPresetImport(
    baseSettings({ preset: null, presetWorker: "codex", presetReader: "default" }),
    { version: 1, preset: null, overrides: {} },
    {},
  );
  assert.equal(stringRole.ok, true, stringRole.blockers.join("; "));
  assert.deepEqual(stringRole.changes, [
    { kind: "role", field: "presetWorker", role: "worker", from: "codex", to: null },
  ]);
  const stringText = formatPortablePreview(stringRole);
  assert.match(stringText, /^Role worker \(presetWorker\): codex -> built-in default$/m);
  assert.doesNotMatch(stringText, /presetReader/);
});

test("previewPresetImport forwards a commandExists function to preflight", () => {
  const config = preflightConfig();
  const missing = "agent-hub-missing-command-for-test";
  config.agents.deepseek.command = missing;
  config.agents.deepseek.alibaba.command = missing;
  const preview = previewPresetImport(
    baseSettings({ preset: null }),
    { version: 1, preset: "low", overrides: {} },
    { config, commandExists: () => true },
  );
  assert.equal(preview.ok, true, preview.blockers.join("; "));
  assert.equal(preview.preflight.ok, true);
  assert.deepEqual(preview.blockers, []);
  assert.ok(preview.preflight.roles.every((role) => role.available === true));
});

test("formatPortablePreview handles legacy change shapes and missing summaries", () => {
  const changes = [
    { field: "preset", from: "low", to: "high" },
    { field: "presetWorker", role: "worker", from: "codex", to: null },
    { kind: "other", field: "preset", from: "ignored", to: "ignored" },
    { field: "theme", from: "dark", to: "light" },
  ];
  assert.equal(formatPortablePreview({ ok: true, changes }), [
    "Preset: low -> high",
    "Role worker (presetWorker): codex -> built-in default",
    "Import allowed.",
  ].join("\n"));
  assert.equal(formatPortablePreview({ ok: true, changes: [] }), "No changes.\nImport allowed.");
  assert.equal(formatPortablePreview({}), "No changes.\nImport blocked.");
  assert.equal(formatPortablePreview(), "No changes.\nImport blocked.");
  assert.equal(
    formatPortablePreview({ ok: true, changes: [], warnings: null, blockers: "bad" }),
    "No changes.\nImport allowed.",
  );
});
