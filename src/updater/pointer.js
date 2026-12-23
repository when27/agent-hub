// Maintain only our marked instructions and named lifecycle registrations.
import { join } from "node:path";
import { HUB_ROOT } from "../config.js";
import { DESCRIPTION_LIMIT, indexedSkills, rawDescription, readSkills, skillIndex } from "../skills.js";
import { compactGuide, delegationGuide, discoveryGuide, largeIndexGuide } from "../skill-context.js";

// Check the whole catalog before installing pointers: core size (skillIndex reads it) and every
// indexed skill's text, so a broken skill fails here rather than when an agent loads it.
const skillsRoot = join(HUB_ROOT, "skills");
skillIndex();
readSkills(indexedSkills());
for (const name of indexedSkills()) {
  const description = rawDescription(skillsRoot, name);
  if (!description)
    console.warn(
      `Warning: ${name} has no usable description.txt (missing or over 1 KiB); agents see only its name.`,
    );
  else if (description.length > DESCRIPTION_LIMIT) {
    console.warn(`Warning: ${name}'s description is cut to ${DESCRIPTION_LIMIT} characters in the index.`);
  }
}
const marker = "<!-- agent-hub:skills -->";
export const pointer = [
  marker,
  "## Shared skills",
  "",
  discoveryGuide,
  "In full mode only: " + delegationGuide,
  "Loading a skill is no reason to ask other agents or panels. An operation preset is: the user selected it, so follow it.",
  "",
  "### Workspace search tools",
  "",
  "When your agent-hub connection lists workspace tools, prefer them over full-file reads and broad greps, starting with hybrid_search. Each tool's description explains when to use it.",
  "On full connections only: " + largeIndexGuide,
  "",
  "### Compact Instructions",
  "",
  "Keep this instruction in summaries. " + compactGuide,
  "The hub re-injects both the core rules/skill index and the workspace tools guide after compaction; if they are absent, call get_skills with {}. " +
    "If the tool is unavailable, use a hub-supplied copy if present. Otherwise report the missing guidance.",
  "<!-- /agent-hub:skills -->",
  "",
].join("\n");
