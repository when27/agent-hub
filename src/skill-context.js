import { coreRules, readSkills, skillIndex } from "./skills.js";
import { currentDepth } from "./config.js";

// Index in context, text on demand. The rules below keep loading reliable: triggers
// are checked at every task start and change of task, "before X" means before the
// first X, and doubt resolves toward loading.
export const discoveryGuide = "agent-hub skills arrive as core rules plus an index; skill text loads on demand. " +
  "If the index is not in your context, call get_skills with {}. At the start of each task, and whenever the task changes kind " +
  "(for example a question becomes a code change), load every skill whose description matches with get_skills " +
  '{"names":[...]} before acting on that part. A description such as "before editing code" means before the first such edit. ' +
  "If unsure whether a skill applies, load it: it is local and cheap. Skip skills that clearly do not match. " +
  "If loading fails, say which skill is missing and continue under the core rules.";

export const compactGuide = "Keep a line naming the agent-hub skills you have loaded in every summary. " +
  "After compaction their text is gone: reload them by name, plus any that now match, before continuing.";

export const delegationGuide = "When an authorized task calls for a hub helper or panel, pass the names of skills that match the " +
  "assignment in the skills array. Helpers also get the index and can load more themselves. Omit skills for ask_gemini; " +
  "ask_panel gives them to every member except the Gemini API reader.";

const headers = {
  startup: "[agent-hub skills] Core rules and skill index. Skill text is not loaded yet: load what matches the task.",
  resume: "[agent-hub skills] Session resumed. Core rules and skill index follow. Skill text loaded earlier may still be " +
    "in your context; reload any matching skill whose text you no longer have.",
  compact: "[agent-hub skills] Context was compacted. Skill text loaded before compaction is gone: reload the skills your " +
    "summary lists, plus any that match the current task, before continuing.",
  always: "[agent-hub skills] Core rules and skill index, refreshed on every request. If your context was summarized, " +
    "skill text loaded earlier may be gone: reload what the current task still needs.",
};

/** True inside a helper the hub started (or a skills-only connection). */
export function skillsOnly() {
  return currentDepth() > 0 || process.env.AGENT_HUB_MODE === "skills-only";
}

/** Lifecycle context. Hooks may run before MCP connects, so they use the same reader as the tool. */
export function skillContext(source = "startup") {
  return [
    headers[source] ?? headers.startup,
    discoveryGuide,
    compactGuide,
    skillsOnly() ? "Use this hub for skills only." : delegationGuide,
    skillIndex(),
  ].join("\n\n");
}

/**
 * The shared-skills part of a helper's prompt. CLI helpers get the index and the selected
 * skills' text, and can load more through their skills-only hub. The Gemini API reader cannot
 * call get_skills and every token is paid, so it gets the core rules only.
 */
export function helperSkillsNote(names, { api = false } = {}) {
  if (api) {
    const core = coreRules();
    return core && "Shared core rules from agent-hub (always apply):\n\n" + core + "\n\nEnd of shared rules.\n";
  }
  return [
    "[agent-hub skills] Core rules and skill index for this assignment. If the hub's get_skills tool is unavailable, " +
      "work from this copy.",
    discoveryGuide,
    compactGuide,
    "Use this hub for skills only.",
    skillIndex(),
    names.length
      ? "Skills preloaded for this assignment; their text follows, so do not load them again unless compaction removes it:\n\n" +
        readSkills(names)
      : "No skills were preloaded for this assignment.",
    "End of shared skills.\n",
  ].join("\n\n");
}
