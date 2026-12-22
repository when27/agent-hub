// The notes the hub puts before the task of a helper. The runner sends them and the dry run counts them.
import { roleContract } from "./helper-role.js";
import { workspaceLookupGuide } from "./skill-context.js";
import { SUB_HELPER_PROMPT_NOTE } from "./sub-helper.js";

/** The agent's own prompt note: one string, or { edit, read } when it differs by mode. */
export function promptNoteFor(agent, readOnly) {
  const note = agent.promptNote;
  if (note && typeof note === "object") return note[readOnly ? "read" : "edit"];
  return note;
}

/**
 * `skillsNote` is the text for the shared skills, `helperTools` the lookup tools of the helper, and `blockedNote`
 * names the actions that are switched off. `roleNote` holds the instructions of a plugin's role. The Gemini API reader
 * gets no role contract and no tool guide.
 */
export function helperNotes(config, {
  agent, caller, api = false, blind = false, readOnly, role, roleNote, skillsNote, helperTools, subHelper, blockedNote,
}) {
  return [
    config.preamble?.replaceAll("{caller}", caller),
    promptNoteFor(agent, readOnly),
    skillsNote,
    api || blind ? undefined : roleContract(role),
    blind ? undefined : roleNote,
    api ? undefined : workspaceLookupGuide({ management: false, tools: helperTools }),
    subHelper ? SUB_HELPER_PROMPT_NOTE : undefined,
    blockedNote,
    readOnly && !api ? config.readOnlyNote : undefined,
  ].filter(Boolean);
}
