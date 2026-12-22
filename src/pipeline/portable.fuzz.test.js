import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  MAX_PORTABLE_PRESET_BYTES,
  PORTABLE_OVERRIDE_KEYS,
  PORTABLE_PRESET_VERSION,
  exportPortablePreset,
  formatPortablePreset,
  parsePortablePreset,
} from "./portable.js";
import { PRESET_IDS, PRESET_ROLE_KEYS, PRESET_ROLE_SETTING_MAP } from "./presets.js";
import { PRESET_TEMPLATES } from "./templates.js";
import { forRounds, damageJson, damageText, randomJson } from "../../dev/generated-input.js";

const DEFAULT_ROUNDS = 400;
const PROPERTY_ROUNDS = 300;
const VALID_AGENTS = ["deepseek", "codex", "claude", "antigravity", "glm", "qwen", "gemini", "test-agent", "agent_2"];
const VALID_MODELS = [
  "opus", "gpt-6.3-astra", "qwen4-max", "glm-5.4", "gemini-helium-high",
  "meta/llama-3.1-70b", "llama3:8b", "claude-3-5-sonnet@20240620", "openai/gpt-oss-120b",
];
const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max", "none"];
const VALID_PROVIDERS = ["alibaba-deepseek", "my_provider", "p1.2"];
const VALID_PROFILES = ["desktop", "headless"];

const DOCUMENTED_ERROR_PATTERNS = [
  /^Portable preset is too large;/,
  /^Portable preset must be valid JSON object text\.$/,
  /^Portable preset must be plain JSON data\.$/,
  /^Portable preset must be a JSON object or JSON object text\.$/,
  /^Portable preset must be a plain JSON object\.$/,
  /^Portable preset has unknown top-level key /,
  /^Portable preset is missing required field /,
  /^Portable preset version must be exactly 1\.$/,
  /^Portable preset "preset" must be null or one of: /,
  /^Portable preset "overrides" must be a plain object\.$/,
  /^Portable preset overrides has unknown role /,
  /^Portable preset overrides\.[A-Za-z]+[. ]/,
  /^Portable preset could not be read\.$/,
];
const DEEP_REJECTION = /unknown top-level key|missing required field|version must be exactly 1|"preset" must be null|"overrides" must be a plain object|overrides has unknown role|overrides\.[A-Za-z]+[. ]/;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (value !== null && typeof value === "object") {
    const copy = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: cloneJsonValue(value[key]), enumerable: true, configurable: true, writable: true,
      });
    }
    return copy;
  }
  return value;
}

function shorten(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

function parsedTextObject(text) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_PORTABLE_PRESET_BYTES) return false;
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return isPlainObject(JSON.parse(body));
  } catch {
    return false; // Damaged text that is no longer JSON never reaches the field checks.
  }
}

function settingsFromDocument(document) {
  const settings = { preset: document.preset };
  for (const role of PRESET_ROLE_KEYS) settings[PRESET_ROLE_SETTING_MAP[role]] = document.overrides[role];
  return settings;
}

function checkDocument(document, label) {
  assert.equal(isPlainObject(document), true, `${label}: document must be a plain object`);
  assert.equal(Object.getPrototypeOf(document), Object.prototype, `${label}: document prototype`);
  assert.deepEqual(Object.keys(document).sort(), ["overrides", "preset", "version"], `${label}: top-level keys`);
  for (const key of Reflect.ownKeys(document)) assert.equal(typeof key, "string", `${label}: symbol key in document`);
  assert.equal(document.version, PORTABLE_PRESET_VERSION, `${label}: version`);
  assert.ok(document.preset === null || PRESET_IDS.includes(document.preset), `${label}: preset ${shorten(document.preset)}`);
  assert.equal(isPlainObject(document.overrides), true, `${label}: overrides shape`);
  assert.deepEqual(Object.keys(document.overrides).sort(), [...PRESET_ROLE_KEYS].sort(), `${label}: role keys`);
  for (const role of PRESET_ROLE_KEYS) {
    const override = document.overrides[role];
    assert.ok(override === null || isPlainObject(override), `${label}: ${role} shape`);
    if (override === null) continue;
    for (const key of Reflect.ownKeys(override)) {
      assert.equal(typeof key, "string", `${label}: symbol key in ${role}`);
      assert.ok(PORTABLE_OVERRIDE_KEYS.includes(key), `${label}: unknown override key ${String(key)} in ${role}`);
    }
    assert.equal(Object.hasOwn(override, "label"), false, `${label}: label survived in ${role}`);
    assert.equal(typeof override.agent, "string", `${label}: ${role}.agent type`);
  }
  const reparsed = parsePortablePreset(document);
  assert.equal(reparsed.ok, true, `${label}: document does not pass the parser again: ${reparsed.error}`);
  assert.deepEqual(reparsed.document, document, `${label}: second parse changed the document`);
  const formatted = formatPortablePreset(document);
  const fromText = parsePortablePreset(formatted);
  assert.equal(fromText.ok, true, `${label}: formatted document does not parse: ${fromText.error}`);
  assert.deepEqual(fromText.document, document, `${label}: formatted round trip changed the document`);
  assert.equal(formatPortablePreset(fromText.document), formatted, `${label}: format is not stable`);
}

function checkParseResult(result, label) {
  assert.equal(isPlainObject(result), true, `${label}: result must be a plain object`);
  assert.equal(typeof result.ok, "boolean", `${label}: result.ok type`);
  for (const key of Reflect.ownKeys(result)) {
    assert.ok(["ok", "document", "error"].includes(key), `${label}: unexpected result key ${String(key)}`);
  }
  if (result.ok) {
    assert.equal(Object.hasOwn(result, "document"), true, `${label}: ok result has no document`);
    assert.equal(Object.hasOwn(result, "error"), false, `${label}: ok result has an error`);
    checkDocument(result.document, label);
    return true;
  }
  assert.equal(Object.hasOwn(result, "document"), false, `${label}: error result has a document`);
  assert.equal(typeof result.error, "string", `${label}: error type`);
  assert.ok(result.error.length > 0, `${label}: empty error`);
  assert.ok(
    DOCUMENTED_ERROR_PATTERNS.some((pattern) => pattern.test(result.error)),
    `${label}: undocumented error ${shorten(result.error)}`,
  );
  return false;
}

function baseDocuments() {
  const exported = exportPortablePreset({
    preset: "high",
    presetWorker: { agent: "deepseek", alibaba: true, effort: "high", label: "Worker Label" },
    presetReader: { agent: "antigravity", model: "gemini-helium-high", effort: "high", label: "Reader Label" },
    presetAuditor: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    presetTestWriter: { agent: "claude", model: "opus", effort: "xhigh" },
    presetDebloater: {
      agent: "deepseek", provider: "alibaba-deepseek", model: "qwen4-max", profile: "desktop", effort: "low",
    },
  });
  return [exported, ...PRESET_TEMPLATES.map((template) => template.document), exportPortablePreset({ preset: null })];
}

test("fuzzing damaged portable presets never crashes, mutates input or returns non-canonical documents", async () => {
  const baseDocs = baseDocuments();
  const baseSnapshot = cloneJsonValue(baseDocs);
  const baseTexts = baseDocs.flatMap((document) => [
    formatPortablePreset(document),
    JSON.stringify(document),
    `\uFEFF${formatPortablePreset(document)}`,
  ]);
  const prototypeKeys = Object.getOwnPropertyNames(Object.prototype).sort();
  const prototypeSymbols = Object.getOwnPropertySymbols(Object.prototype);
  let textReached = 0;
  let jsonReached = 0;
  let accepted = 0;
  let deepRejected = 0;

  const rounds = await forRounds(DEFAULT_ROUNDS, async (random, round) => {
    const base = random.pick(baseDocs);
    const baseText = random.pick(baseTexts);
    const damagedText = damageText(random, baseText);
    if (parsedTextObject(damagedText)) textReached += 1;
    let textResult;
    try {
      textResult = parsePortablePreset(damagedText);
    } catch (error) {
      assert.fail(`round ${round}: parser threw ${error?.name}: ${error?.message} for ${shorten(damagedText)}`);
    }
    if (checkParseResult(textResult, `round ${round} text ${shorten(damagedText)}`)) accepted += 1;
    else if (DEEP_REJECTION.test(textResult.error)) deepRejected += 1;

    const damaged = damageJson(random, base);
    const asText = random.chance(0.5);
    const input = asText ? JSON.stringify(damaged) : damaged;
    const snapshot = asText ? input : cloneJsonValue(damaged);
    const inputPrototype = !asText && damaged !== null && typeof damaged === "object" ? Object.getPrototypeOf(damaged) : null;
    if (isPlainObject(damaged)) jsonReached += 1;
    let jsonResult;
    try {
      jsonResult = parsePortablePreset(input);
    } catch (error) {
      assert.fail(`round ${round}: parser threw ${error?.name}: ${error?.message} for ${shorten(damaged)}`);
    }
    if (asText) assert.equal(input, snapshot, `round ${round}: text input changed`);
    else {
      assert.deepEqual(damaged, snapshot, `round ${round}: object input changed`);
      if (damaged !== null && typeof damaged === "object") {
        assert.equal(Object.getPrototypeOf(damaged), inputPrototype, `round ${round}: object input prototype changed`);
      }
    }
    if (checkParseResult(jsonResult, `round ${round} json ${shorten(damaged)}`)) accepted += 1;
    else if (DEEP_REJECTION.test(jsonResult.error)) deepRejected += 1;

    assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), prototypeKeys, `round ${round}: Object.prototype polluted`);
    assert.deepEqual(Object.getOwnPropertySymbols(Object.prototype), prototypeSymbols, `round ${round}: Object.prototype symbols changed`);
    assert.equal(({}).polluted, undefined, `round ${round}: Object.prototype.polluted appeared`);
  });

  // A few rounds, as when a failure is repeated, need not cover everything.
  const minimum = (share) => (rounds >= DEFAULT_ROUNDS ? rounds * share : 0);
  assert.ok(textReached >= minimum(0.08), `only ${textReached} damaged texts reached the field checks`);
  assert.ok(jsonReached >= minimum(0.7), `only ${jsonReached} damaged objects reached the field checks`);
  assert.ok(accepted >= minimum(0.1), `only ${accepted} damaged inputs were accepted`);
  assert.ok(deepRejected >= minimum(0.5), `only ${deepRejected} damaged inputs reached field rejection`);
  assert.deepEqual(baseDocs, baseSnapshot, "the valid starting documents were changed");
});

test("property: export -> parse -> export keeps the exact same text for random valid settings", async () => {
  await forRounds(PROPERTY_ROUNDS, async (random, round) => {
    const settings = { preset: random.pick([...PRESET_IDS, null]) };
    for (const role of PRESET_ROLE_KEYS) {
      const settingKey = PRESET_ROLE_SETTING_MAP[role];
      const kind = random.int(4);
      if (kind === 0) settings[settingKey] = null;
      else if (kind === 1) continue; // Omitting the key must behave like null.
      else {
        const route = { agent: random.pick(VALID_AGENTS), label: `Route label ${role} ${round}` };
        const shape = random.int(3);
        if (shape === 0) {
          if (random.chance(0.5)) route.model = random.pick(VALID_MODELS);
          if (random.chance(0.5)) route.effort = random.pick(VALID_EFFORTS);
        } else if (shape === 1) {
          route.alibaba = random.chance(0.5);
          if (random.chance(0.5)) route.effort = random.pick(VALID_EFFORTS);
        } else {
          route.provider = random.pick(VALID_PROVIDERS);
          route.model = random.pick(VALID_MODELS);
          if (random.chance(0.5)) route.profile = random.pick(VALID_PROFILES);
          if (random.chance(0.5)) route.effort = random.pick(VALID_EFFORTS);
        }
        settings[settingKey] = route;
      }
    }
    settings.theme = random.pick(["system", "dark", "light"]);
    settings.extraState = {
      history: Array.from({ length: random.int(4) }, () => randomJson(random, random.int(2))),
      nested: { flag: random.chance(0.5) },
    };
    const snapshot = cloneJsonValue(settings);
    const text = formatPortablePreset(exportPortablePreset(settings));
    assert.deepEqual(settings, snapshot, `round ${round}: export changed the settings`);
    assert.equal(text.includes("Route label"), false, `round ${round}: a label leaked into the export`);
    assert.equal(text.includes('"label"'), false, `round ${round}: a label key leaked into the export`);
    const parsed = parsePortablePreset(text);
    assert.equal(parsed.ok, true, `round ${round}: exported text does not parse: ${parsed.error}`);
    checkDocument(parsed.document, `property round ${round}`);
    assert.equal(formatPortablePreset(parsed.document), text, `round ${round}: parse -> format changed the text`);
    const again = formatPortablePreset(exportPortablePreset(settingsFromDocument(parsed.document)));
    assert.equal(again, text, `round ${round}: export -> parse -> export changed the text`);
  });
});
