// Settings the user changes in the Harness Hub window. They live in local/, which updates keep and
// Git ignores; agents.config.json only decides whether the window is allowed at all.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withMutex } from "../locks.js";
import { writeJsonFile } from "./protocol.js";
import { PRESET_OVERRIDE_SETTING_KEYS, normalizeRoleOverride, roleOverrideError } from "../pipeline/presets.js";

const CHOICES = Object.freeze({
  open: ["prompt", "helpers", "never"], // what opens the window
  reopen: ["new-chat", "prompt"], // after the user closed it
  theme: ["system", "light", "dark"],
  show: ["task", "active", "all"], // which helpers the canvas shows
  closeWithHarnesses: [true, false],
  alwaysOnTop: [true, false],
  minimap: [true, false],
  preset: [null, "low", "medium", "high"], // operation scale preset (unset by default)
});

const OVERRIDE_KEYS = PRESET_OVERRIDE_SETTING_KEYS;
const DEFAULT_OVERRIDES = Object.freeze(
  Object.fromEntries(OVERRIDE_KEYS.map((key) => [key, null])),
);

export const DEFAULT_SETTINGS = Object.freeze({
  open: "prompt", reopen: "new-chat", theme: "system", show: "task",
  closeWithHarnesses: true, alwaysOnTop: false, minimap: true,
  preset: null, ...DEFAULT_OVERRIDES,
});

export function settingsPath(stateDir) {
  return join(stateDir, "local", "harness-hub.json");
}

/** Why a change is invalid, or undefined. */
export function settingsError(change) {
  if (change === null || typeof change !== "object" || Array.isArray(change)) return "Settings must be an object.";
  for (const [key, value] of Object.entries(change)) {
    if (OVERRIDE_KEYS.includes(key)) {
      const err = roleOverrideError(value, key);
      if (err) return err;
      continue;
    }
    if (!Object.hasOwn(CHOICES, key)) return "Unknown setting.";
    if (!CHOICES[key].includes(value)) return `Invalid value for ${key}.`;
  }
  return undefined;
}

/** The file as saved, also with keys this version does not know. Empty when there is no valid file. */
function readSaved(stateDir) {
  try {
    const saved = JSON.parse(readFileSync(settingsPath(stateDir), "utf8"));
    return saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

/** Every setting, with the default for anything missing or invalid. Never throws. */
export function readSettings(stateDir) {
  const out = { ...DEFAULT_SETTINGS };
  const saved = readSaved(stateDir);
  for (const key of Object.keys(CHOICES)) {
    if (Object.hasOwn(saved, key) && CHOICES[key].includes(saved[key])) out[key] = saved[key];
  }
  for (const key of OVERRIDE_KEYS) {
    if (!Object.hasOwn(saved, key)) continue;
    const normalized = normalizeRoleOverride(saved[key]);
    if (normalized !== undefined) out[key] = normalized;
  }
  return out;
}

/** Save a change and return all settings. Throws when the change is invalid or cannot be written. */
export function saveSettings(stateDir, change) {
  const error = settingsError(change);
  if (error) throw new Error(error);
  const sanitized = { ...change };
  for (const key of OVERRIDE_KEYS) {
    if (Object.hasOwn(sanitized, key)) sanitized[key] = normalizeRoleOverride(sanitized[key]);
  }
  const next = { ...readSettings(stateDir), ...sanitized };
  // Settings of a newer version stay in the file, so going back a version and forward again loses nothing.
  writeJsonFile(settingsPath(stateDir), { ...readSaved(stateDir), ...next });
  return next;
}

/**
 * saveSettings for programs that run beside each other: nobody else can save between the reading and the writing.
 * `isWanted` gets the settings as they are at that moment. When it says no, nothing is saved and the result is undefined.
 */
export function updateSettings(stateDir, change, isWanted = () => true) {
  return withMutex(join(stateDir, "locks"), () => (
    isWanted(readSettings(stateDir)) ? saveSettings(stateDir, change) : undefined
  ));
}
