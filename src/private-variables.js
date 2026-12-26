// The variables that helpers start without: those with the secrets of connections and web hooks, which only the hub itself
// needs, and those that the user names in "hideFromHelpers" of agents.config.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SETTINGS_FILES = ["connections.json", "triggers.json"];
// Looks at the text, so that a name still counts when something else in the file is broken.
const NAMED_VARIABLE = /"(env|urlEnv|secretEnv)"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;
// An agent keeps its own key ("env"), even when a connection sends the same one. Addresses and secrets of web hooks are never one.
const OF_AN_AGENT = /^(?:AGENT_HUB|ALIBABA|ANTHROPIC|CLAUDE|CODEX|DASHSCOPE|DEEPSEEK|DSH|GEMINI|GOOGLE_(?:API|APPLICATION|CLOUD|GENAI)|OPENAI)_/i;

const PATTERN = /^\*?[A-Za-z_][A-Za-z0-9_]*\*?$/;
// Without these, programs don't find themselves, their folders or their settings.
const NEEDED = ["PATH", "PATHEXT", "HOME", "USER", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "PROGRAMFILES", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "SHELL", "AGENT_HUB_CALLER", "AGENT_HUB_CONFIG",
  "AGENT_HUB_STATE_DIR"];

/** Whether `name` fits one with a `*` at its start or end. Upper and lower case are the same, as on Windows. */
function fits(pattern, name) {
  const text = pattern.toUpperCase().replaceAll("*", ""), upper = name.toUpperCase();
  if (pattern.startsWith("*")) return pattern.endsWith("*") ? upper.includes(text) : upper.endsWith(text);
  return pattern.endsWith("*") ? upper.startsWith(text) : upper === text;
}

/** Why hideFromHelpers is invalid, or undefined when it is valid. */
export function hideFromHelpersError(config) {
  const patterns = config?.hideFromHelpers;
  if (patterns === undefined) return undefined;
  if (!Array.isArray(patterns)) return "hideFromHelpers in agents.config.json must be a list of variable names.";
  const wrong = patterns.find((pattern) => typeof pattern !== "string" || !PATTERN.test(pattern));
  if (wrong !== undefined) {
    return `hideFromHelpers in agents.config.json has ${JSON.stringify(wrong)}, which is not the name of a variable. A * is allowed at its start and end.`;
  }
  for (const pattern of patterns) {
    const needed = NEEDED.find((name) => fits(pattern, name));
    if (needed) return `hideFromHelpers in agents.config.json would hide ${needed} with ${JSON.stringify(pattern)}, and helpers can't run without it.`;
  }
  return undefined;
}

/** The variables of `env` that the user hides from helpers. */
export function hiddenVariables(config, env = process.env) {
  const patterns = config?.hideFromHelpers ?? [];
  return Object.keys(env).filter((name) => patterns.some((pattern) => fits(pattern, name)));
}

/** The names of the variables of connections and web hooks as saved right now, those of switched-off entries included. */
export function privateVariables(stateDir) {
  const names = new Set();
  for (const file of SETTINGS_FILES) {
    let text;
    try {
      text = readFileSync(join(stateDir, "local", file), "utf8");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error.code)) continue; // nothing saved
      throw new Error(`local/${file} of the hub could not be read (${error.code}), so the helper would see the secrets that it names.`);
    }
    for (const [, key, name] of text.matchAll(NAMED_VARIABLE)) {
      if (!(key === "env" && OF_AN_AGENT.test(name)) && !NEEDED.includes(name.toUpperCase())) names.add(name);
    }
  }
  return [...names].sort();
}
