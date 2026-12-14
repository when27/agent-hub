import { getSkills } from "./skills.js";
import { currentDepth } from "./config.js";

export const discoveryGuide = "Read programming-principles at task start and after compaction. If the lifecycle or inline copy is missing or stale, call get_skills with {}. Check the catalog independently. For additional relevant skills missing from fresh context, call get_skills with names and optional_only=true.";

export const delegationGuide = "When an authorized task calls for a hub helper or panel, pass all optional skill names relevant to that assignment in the skills array on each call. Use names listed by get_skills. Omit skills for ask_gemini. Panels skip the Gemini API reader when distributing optional skills.";

// Hooks may run before MCP connects. Use the same reader as the tool.
export function skillContext() {
  return [
    "[agent-hub get_skills] Fresh lifecycle read. Read all principles below.",
    discoveryGuide,
    currentDepth() > 0 || process.env.AGENT_HUB_MODE === "skills-only" ? "Use this hub for skills only." : delegationGuide,
    getSkills(),
  ].join("\n\n");
}
