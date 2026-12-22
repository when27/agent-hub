// Portable operation preset documents: versioned, label-free JSON that carries the active
// preset and the twelve role routes between hubs without local preferences, commands or secrets.
import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import {
  PRESET_IDS,
  PRESET_OVERRIDE_SETTING_KEYS,
  PRESET_ROLE_KEYS,
  PRESET_ROLE_SETTING_MAP,
  formatRoleOverride,
  normalizePreset,
  normalizeRoleOverride,
  roleOverrideError,
} from "./presets.js";
import { preflightPreset } from "./preflight.js";

export const PORTABLE_PRESET_VERSION = 1;
export const MAX_PORTABLE_PRESET_BYTES = 64 * 1024;
export const PORTABLE_OVERRIDE_KEYS = Object.freeze(["agent", "model", "effort", "alibaba", "provider", "profile"]);

const TOP_LEVEL_KEYS = Object.freeze(["version", "preset", "overrides"]);
const PORTABLE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const URI_SCHEME_PATTERN = /^(?:file|data|javascript|vbscript|https?|ftp):/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const MAX_ERROR_KEY_LENGTH = 80;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function displayKey(key) {
  const text = String(key);
  return JSON.stringify(text.length > MAX_ERROR_KEY_LENGTH ? `${text.slice(0, MAX_ERROR_KEY_LENGTH - 3)}...` : text);
}

// Existing role validation allows any non-space model id; portable files also refuse URL, path,
// environment and shell-looking values so a shared preset cannot point at local things.
function modelProblem(model) {
  if (typeof model !== "string") return undefined;
  if (!PORTABLE_MODEL_PATTERN.test(model) || model.includes("://") || model.includes("..")
      || URI_SCHEME_PATTERN.test(model) || WINDOWS_DRIVE_PATTERN.test(model)) {
    return "must be a plain model id, not a URL, path, environment reference or script text";
  }
  return undefined;
}

function overrideKeyError(value, fieldName) {
  const unknown = Object.keys(value).find((key) => !PORTABLE_OVERRIDE_KEYS.includes(key));
  if (unknown === undefined) return undefined;
  if (unknown === "label") {
    return `${fieldName} has key "label"; labels are local-only and not allowed in portable presets. Allowed keys: ${PORTABLE_OVERRIDE_KEYS.join(", ")}.`;
  }
  return `${fieldName} has unknown key ${displayKey(unknown)}. Allowed keys: ${PORTABLE_OVERRIDE_KEYS.join(", ")}.`;
}

/** Null or a clean portable override, or { error }. Uses the shared role override rules. */
function normalizePortableOverride(value, fieldName) {
  if (value === null) return { override: null };
  if (!isPlainObject(value)) return { error: `${fieldName} must be null or a plain object.` };
  const keyError = overrideKeyError(value, fieldName);
  if (keyError) return { error: keyError };
  const baseError = roleOverrideError(value, fieldName);
  if (baseError) return { error: baseError };
  const problem = modelProblem(value.model);
  if (problem) return { error: `${fieldName}.model ${problem}.` };
  const normalized = normalizeRoleOverride(value);
  if (!normalized || typeof normalized !== "object") return { error: `${fieldName} is not a valid role override.` };
  const override = {};
  for (const key of PORTABLE_OVERRIDE_KEYS) {
    if (normalized[key] !== undefined) override[key] = normalized[key];
  }
  return { override };
}

function exportOverride(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeRoleOverride(raw);
  if (normalized === undefined) {
    const reason = roleOverrideError(raw, fieldName) ?? `${fieldName} is not a valid role override.`;
    throw new Error(`${fieldName}: ${reason}`);
  }
  if (normalized === null) return null;
  const problem = modelProblem(normalized.model);
  if (problem) throw new Error(`${fieldName}.model ${problem}.`);
  const override = {};
  for (const key of PORTABLE_OVERRIDE_KEYS) {
    if (normalized[key] !== undefined) override[key] = normalized[key];
  }
  return override;
}

/**
 * Version 1 portable document from readSettings-shaped settings:
 * { version: 1, preset: "low"|"medium"|"high"|null, overrides: { <role>: null | clean override } }.
 * Every role key is present, labels are stripped, and Test Writer stays null when unset instead
 * of baking in the worker inheritance. Throws on malformed stored settings.
 */
export function exportPortablePreset(settings) {
  if (!isPlainObject(settings)) throw new Error("Cannot export portable preset: settings must be a plain object.");
  let rawPreset;
  try {
    rawPreset = settings.preset;
  } catch {
    throw new Error("Cannot export portable preset: settings.preset could not be read.");
  }
  let preset = null;
  if (rawPreset !== undefined && rawPreset !== null) {
    if (typeof rawPreset !== "string" || !PRESET_IDS.includes(rawPreset)) {
      throw new Error("Cannot export portable preset: preset must be low, medium, high, or null.");
    }
    preset = rawPreset;
  }
  const overrides = {};
  for (const role of PRESET_ROLE_KEYS) {
    const settingKey = PRESET_ROLE_SETTING_MAP[role];
    let raw;
    try {
      raw = settings[settingKey];
    } catch {
      throw new Error(`Cannot export portable preset: ${settingKey} could not be read.`);
    }
    try {
      overrides[role] = exportOverride(raw, settingKey);
    } catch (error) {
      throw new Error(`Cannot export portable preset: ${error.message}`);
    }
  }
  return { version: PORTABLE_PRESET_VERSION, preset, overrides };
}

/** Deterministic pretty JSON text for a portable preset document. Throws on invalid documents. */
export function formatPortablePreset(document) {
  const parsed = parsePortablePreset(document);
  if (!parsed.ok) throw new Error(`Cannot format portable preset: ${parsed.error}`);
  return `${JSON.stringify(parsed.document, null, 2)}\n`;
}

/**
 * Parse untrusted JSON text or an object into a clean portable document.
 * Never throws: returns { ok: true, document } or { ok: false, error }.
 */
export function parsePortablePreset(input) {
  try {
    let source = input;
    if (typeof input === "string") {
      if (Buffer.byteLength(input, "utf8") > MAX_PORTABLE_PRESET_BYTES) {
        return { ok: false, error: `Portable preset is too large; maximum size is ${MAX_PORTABLE_PRESET_BYTES} bytes.` };
      }
      const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
      try {
        source = JSON.parse(text);
      } catch {
        return { ok: false, error: "Portable preset must be valid JSON object text." };
      }
    } else if (isPlainObject(input)) {
      let serialized;
      try {
        serialized = JSON.stringify(input);
      } catch {
        return { ok: false, error: "Portable preset must be plain JSON data." };
      }
      if (typeof serialized !== "string") return { ok: false, error: "Portable preset must be plain JSON data." };
      if (Buffer.byteLength(serialized, "utf8") > MAX_PORTABLE_PRESET_BYTES) {
        return { ok: false, error: `Portable preset is too large; maximum size is ${MAX_PORTABLE_PRESET_BYTES} bytes.` };
      }
    } else {
      return { ok: false, error: "Portable preset must be a JSON object or JSON object text." };
    }
    if (!isPlainObject(source)) return { ok: false, error: "Portable preset must be a plain JSON object." };
    const unknownTop = Object.keys(source).find((key) => !TOP_LEVEL_KEYS.includes(key));
    if (unknownTop !== undefined) {
      return {
        ok: false,
        error: `Portable preset has unknown top-level key ${displayKey(unknownTop)}. Allowed keys: ${TOP_LEVEL_KEYS.join(", ")}.`,
      };
    }
    for (const field of TOP_LEVEL_KEYS) {
      if (!Object.hasOwn(source, field)) {
        return { ok: false, error: `Portable preset is missing required field ${JSON.stringify(field)}.` };
      }
    }
    if (source.version !== PORTABLE_PRESET_VERSION) {
      return { ok: false, error: `Portable preset version must be exactly ${PORTABLE_PRESET_VERSION}.` };
    }
    if (source.preset !== null && !(typeof source.preset === "string" && PRESET_IDS.includes(source.preset))) {
      return { ok: false, error: `Portable preset "preset" must be null or one of: ${PRESET_IDS.join(", ")}.` };
    }
    if (!isPlainObject(source.overrides)) {
      return { ok: false, error: 'Portable preset "overrides" must be a plain object.' };
    }
    const unknownRole = Object.keys(source.overrides).find((key) => !PRESET_ROLE_KEYS.includes(key));
    if (unknownRole !== undefined) {
      return {
        ok: false,
        error: `Portable preset overrides has unknown role ${displayKey(unknownRole)}. Allowed roles: ${PRESET_ROLE_KEYS.join(", ")}.`,
      };
    }
    const overrides = {};
    for (const role of PRESET_ROLE_KEYS) {
      if (!Object.hasOwn(source.overrides, role)) {
        overrides[role] = null;
        continue;
      }
      const result = normalizePortableOverride(source.overrides[role], `overrides.${role}`);
      if (result.error) return { ok: false, error: `Portable preset ${result.error}` };
      overrides[role] = result.override;
    }
    return { ok: true, document: { version: PORTABLE_PRESET_VERSION, preset: source.preset, overrides } };
  } catch {
    return { ok: false, error: "Portable preset could not be read." };
  }
}

function cloneSettingValue(value) {
  if (Array.isArray(value)) return value.map(cloneSettingValue);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).map((key) => [key, cloneSettingValue(value[key])]));
  }
  return value;
}

function cloneSettings(settings) {
  return Object.fromEntries(Object.keys(settings).map((key) => [key, cloneSettingValue(settings[key])]));
}

/**
 * Preview applying a portable document to readSettings-shaped current settings.
 * Returns { ok, changed, changes, nextSettings, document, currentSettings, preflight, warnings, blockers }.
 * Never mutates currentSettings. Non-null presets must pass preflight or ok is false.
 */
export function previewPresetImport(currentSettings, inputDocument, context = {}) {
  const parsed = parsePortablePreset(inputDocument);
  let currentSnapshot = null;
  let cloneFailed = false;
  if (isPlainObject(currentSettings)) {
    try {
      currentSnapshot = cloneSettings(currentSettings);
    } catch {
      cloneFailed = true;
    }
  }
  if (!parsed.ok || currentSnapshot === null) {
    const blockers = [];
    if (!parsed.ok) blockers.push(parsed.error);
    if (!isPlainObject(currentSettings)) blockers.push("Current settings must be a plain object.");
    else if (cloneFailed || currentSnapshot === null) blockers.push("Current settings could not be read.");
    return {
      ok: false,
      changed: false,
      changes: [],
      nextSettings: currentSnapshot,
      document: parsed.ok ? parsed.document : null,
      currentSettings: currentSnapshot,
      preflight: null,
      warnings: [],
      blockers,
    };
  }
  const document = parsed.document;
  const changes = [];
  const rawCurrentPreset = currentSnapshot.preset === undefined ? null : currentSnapshot.preset;
  const normalizedCurrentPreset = normalizePreset(rawCurrentPreset);
  const currentPreset = normalizedCurrentPreset === undefined ? rawCurrentPreset : normalizedCurrentPreset;
  if (currentPreset !== document.preset) {
    changes.push({ kind: "preset", field: "preset", from: currentPreset, to: document.preset });
  }
  for (const role of PRESET_ROLE_KEYS) {
    const settingKey = PRESET_ROLE_SETTING_MAP[role];
    const rawCurrent = Object.hasOwn(currentSnapshot, settingKey) ? currentSnapshot[settingKey] : null;
    const normalizedCurrent = rawCurrent === null || rawCurrent === undefined ? null : normalizeRoleOverride(rawCurrent);
    const currentValue = normalizedCurrent === undefined ? rawCurrent : normalizedCurrent;
    const nextValue = document.overrides[role];
    if (!sameSettings(currentValue, nextValue)) {
      changes.push({ kind: "role", field: settingKey, role, from: currentValue, to: nextValue });
    }
  }
  const nextSettings = Object.fromEntries(
    Object.keys(currentSnapshot)
      .filter((key) => key !== "preset" && !PRESET_OVERRIDE_SETTING_KEYS.includes(key))
      .map((key) => [key, cloneSettingValue(currentSnapshot[key])]),
  );
  nextSettings.preset = document.preset;
  for (const role of PRESET_ROLE_KEYS) {
    const override = document.overrides[role];
    nextSettings[PRESET_ROLE_SETTING_MAP[role]] = override === null ? null : { ...override };
  }
  let preflight = null;
  const warnings = [];
  const blockers = [];
  if (document.preset !== null) {
    const ctx = isPlainObject(context) ? context : {};
    const options = {};
    if (typeof ctx.isAvailable === "function") options.isAvailable = ctx.isAvailable;
    else if (typeof ctx.commandExists === "function") options.commandExists = ctx.commandExists;
    if (typeof ctx.caller === "string") options.caller = ctx.caller;
    if (ctx.readOnly === true) options.readOnly = true;
    if (ctx.inheritedReadOnly === true) options.inheritedReadOnly = true;
    try {
      preflight = preflightPreset(ctx.config ?? null, document.preset, document.overrides, options);
    } catch {
      preflight = null;
      blockers.push("Preset preflight failed unexpectedly.");
    }
    if (preflight) {
      if (Array.isArray(preflight.warnings)) warnings.push(...preflight.warnings);
      if (Array.isArray(preflight.blockers)) blockers.push(...preflight.blockers);
      if (preflight.ok !== true && blockers.length === 0) blockers.push("Preset preflight failed.");
    }
  }
  return {
    ok: blockers.length === 0,
    changed: changes.length > 0,
    changes,
    nextSettings,
    document,
    currentSettings: currentSnapshot,
    preflight,
    warnings,
    blockers,
  };
}

/** Structural settings equality that ignores object key order. Pure and null-safe. */
export function sameSettings(left, right) {
  try {
    return isDeepStrictEqual(left, right);
  } catch {
    return false;
  }
}

function formatPresetValue(value) {
  if (value === null || value === undefined) return "unset";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatOverrideValue(value) {
  if (value === null || value === undefined) return "built-in default";
  const formatted = typeof value === "object" ? formatRoleOverride(value) : undefined;
  if (typeof formatted === "string") return formatted;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Deterministic CLI lines for a preview: changed preset/roles, warnings, blockers and status. */
export function formatPortablePreview(preview) {
  const lines = [];
  const changes = Array.isArray(preview?.changes) ? preview.changes : [];
  for (const change of changes) {
    if (!change || typeof change !== "object") continue;
    if (change.kind === "preset" || (change.kind === undefined && change.field === "preset")) {
      lines.push(`Preset: ${formatPresetValue(change.from)} -> ${formatPresetValue(change.to)}`);
    } else if (change.kind === "role" || typeof change.role === "string") {
      lines.push(`Role ${change.role} (${change.field}): ${formatOverrideValue(change.from)} -> ${formatOverrideValue(change.to)}`);
    }
  }
  if (lines.length === 0) lines.push("No changes.");
  const warnings = Array.isArray(preview?.warnings) ? preview.warnings : [];
  const blockers = Array.isArray(preview?.blockers) ? preview.blockers : [];
  if (warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of warnings) lines.push(`- ${String(warning)}`);
  }
  if (blockers.length > 0) {
    lines.push("Blockers:");
    for (const blocker of blockers) lines.push(`- ${String(blocker)}`);
  }
  lines.push(preview?.ok === true ? "Import allowed." : "Import blocked.");
  return lines.join("\n");
}
