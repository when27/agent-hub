// Settings the user changes in the Harness Hub window. They live in local/, which updates keep and
// Git ignores; agents.config.json only decides whether the window is allowed at all.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "./protocol.js";

const CHOICES = Object.freeze({
  open: ["prompt", "helpers", "never"], // what opens the window
  reopen: ["new-chat", "prompt"], // after the user closed it
  theme: ["system", "light", "dark"],
  show: ["task", "active", "all"], // which helpers the canvas shows
  closeWithHarnesses: [true, false],
  alwaysOnTop: [true, false],
  minimap: [true, false],
});

export const DEFAULT_SETTINGS = Object.freeze({
  open: "prompt", reopen: "new-chat", theme: "system", show: "task",
  closeWithHarnesses: true, alwaysOnTop: false, minimap: true,
});

export function settingsPath(stateDir) {
  return join(stateDir, "local", "harness-hub.json");
}

/** Why a change is invalid, or undefined. */
export function settingsError(change) {
  if (change === null || typeof change !== "object" || Array.isArray(change)) return "Settings must be an object.";
  for (const [key, value] of Object.entries(change)) {
    if (!Object.hasOwn(CHOICES, key)) return "Unknown setting.";
    if (!CHOICES[key].includes(value)) return `Invalid value for ${key}.`;
  }
  return undefined;
}

/** Every setting, with the default for anything missing or invalid. Never throws. */
export function readSettings(stateDir) {
  const out = { ...DEFAULT_SETTINGS };
  let saved;
  try { saved = JSON.parse(readFileSync(settingsPath(stateDir), "utf8")); } catch { return out; }
  if (saved === null || typeof saved !== "object") return out;
  for (const key of Object.keys(CHOICES)) {
    if (Object.hasOwn(saved, key) && CHOICES[key].includes(saved[key])) out[key] = saved[key];
  }
  return out;
}

/** Save a change and return all settings. Throws when the change is invalid or cannot be written. */
export function saveSettings(stateDir, change) {
  const error = settingsError(change);
  if (error) throw new Error(error);
  const next = { ...readSettings(stateDir), ...change };
  writeJsonFile(settingsPath(stateDir), next);
  return next;
}
