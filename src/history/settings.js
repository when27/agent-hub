// History settings and where history files live. History is off by default because prompts,
// answers and copies of project files are stored on disk.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "../harness-hub/protocol.js";

export const HISTORY_VERSION = 1;
export const DEFAULT_HISTORY_SETTINGS = Object.freeze({
  version: HISTORY_VERSION,
  enabled: false,
  checkpoints: true,
  maxRuns: 200,
  maxMegabytes: 500,
});

const MAX_RUNS_LIMIT = 100000;
const MAX_MEGABYTES_LIMIT = 1000000;

/** Every path history uses below `stateDir`. None of these are in the project folder itself. */
export function historyPaths(stateDir) {
  const root = join(stateDir, "local", "history");
  return {
    root,
    settings: join(root, "settings.json"),
    runs: join(root, "runs"),
    blobs: join(root, "blobs"),
    cache: join(root, "cache"),
    pruned: join(root, "last-prune"),
    locks: join(stateDir, "locks"),
  };
}

/** Why a change is invalid, or undefined when it is valid. */
export function historySettingsError(change) {
  if (change === null || typeof change !== "object" || Array.isArray(change)) return "History settings change must be an object.";
  for (const [key, value] of Object.entries(change)) {
    if (key === "enabled" || key === "checkpoints") {
      if (typeof value !== "boolean") return `${key} must be true or false.`;
    } else if (key === "maxRuns") {
      if (!Number.isInteger(value) || value < 1 || value > MAX_RUNS_LIMIT) {
        return `maxRuns must be a whole number between 1 and ${MAX_RUNS_LIMIT}.`;
      }
    } else if (key === "maxMegabytes") {
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_MEGABYTES_LIMIT) {
        return `maxMegabytes must be a positive number up to ${MAX_MEGABYTES_LIMIT}.`;
      }
    } else {
      return `Unknown history setting: ${JSON.stringify(key)}.`;
    }
  }
  return undefined;
}

/** The saved settings with defaults for anything missing or invalid. Never throws. */
export function readHistorySettings(stateDir) {
  const out = { ...DEFAULT_HISTORY_SETTINGS };
  let saved;
  try {
    saved = JSON.parse(readFileSync(historyPaths(stateDir).settings, "utf8"));
  } catch {
    return out;
  }
  if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return out;
  if (typeof saved.enabled === "boolean") out.enabled = saved.enabled;
  if (typeof saved.checkpoints === "boolean") out.checkpoints = saved.checkpoints;
  if (Number.isInteger(saved.maxRuns) && saved.maxRuns >= 1 && saved.maxRuns <= MAX_RUNS_LIMIT) out.maxRuns = saved.maxRuns;
  if (typeof saved.maxMegabytes === "number" && Number.isFinite(saved.maxMegabytes)
    && saved.maxMegabytes > 0 && saved.maxMegabytes <= MAX_MEGABYTES_LIMIT) {
    out.maxMegabytes = saved.maxMegabytes;
  }
  return out;
}

/** Save a change and return all settings. Throws when the change is invalid or cannot be written. */
export function saveHistorySettings(stateDir, change) {
  const error = historySettingsError(change);
  if (error) throw new Error(error);
  const next = { ...readHistorySettings(stateDir), ...change, version: HISTORY_VERSION };
  writeJsonFile(historyPaths(stateDir).settings, next);
  return next;
}
