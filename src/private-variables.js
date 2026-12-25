// The variables that hold the secrets of connections and web hooks. Only the hub itself needs them, so helpers start
// without them.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SETTINGS_FILES = ["connections.json", "triggers.json"];
// Looks at the text, so that a name still counts when something else in the file is broken.
const NAMED_VARIABLE = /"(?:env|urlEnv|secretEnv)"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;
// An agent keeps its own key and settings, even when a connection uses the same variable.
const OF_AN_AGENT = /^(?:AGENT_HUB|ALIBABA|ANTHROPIC|CLAUDE|CODEX|DASHSCOPE|DEEPSEEK|DSH|GEMINI|GOOGLE|OPENAI)_/i;

/** The names of these variables as saved right now, those of switched-off entries included. */
export function privateVariables(stateDir) {
  const names = new Set();
  for (const file of SETTINGS_FILES) {
    let text;
    try {
      text = readFileSync(join(stateDir, "local", file), "utf8");
    } catch {
      continue; // nothing saved, or not readable, and then the hub can't use an entry of it either
    }
    for (const [, name] of text.matchAll(NAMED_VARIABLE)) if (!OF_AN_AGENT.test(name)) names.add(name);
  }
  return [...names].sort();
}
