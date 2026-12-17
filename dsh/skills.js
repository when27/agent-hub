import { compactGuide, findFilesAvailable, skillContext } from "../src/skill-context.js";
import { currentDepth } from "../src/config.js";

export const name = "agent-hub-skills";
export const inject = ["systemPrompt"];

const HELPER_WORKSPACE_REMINDER = "[agent-hub workspace tools] Prefer the read-only workspace tools in your prompt " +
  "(find_files, find_symbol, hybrid_search, keyword_search, semantic_search, get_symbol_source, file_outline, " +
  "text_search, symbol_context, find_references, find_callers, find_dependencies, impact_analysis, lsp_lookup, changed_symbols) over full-file reads.";

// A hub helper already has the index and full workspace tool guide in its prompt; repeat only the concise reminders.
function helperText() {
  const hasWorkspace = findFilesAvailable();
  if (process.env.AGENT_HUB_SHARED_SKILLS === "0") {
    return hasWorkspace ? HELPER_WORKSPACE_REMINDER : "";
  }
  return "[agent-hub skills] The core rules and skill index for this assignment are in the prompt. " +
    compactGuide + (hasWorkspace ? "\n\n" + HELPER_WORKSPACE_REMINDER : "");
}

// DeepSeek refreshes required runtime context when assembling a model request.
export function apply(ctx) {
  ctx.systemPrompt.context({
    name,
    order: 100,
    required: true,
    interpolate: false,
    text() {
      try {
        return currentDepth() > 0 ? helperText() : skillContext("always");
      } catch {
        return "Shared skills unavailable. Retry agent-hub get_skills before working.";
      }
    },
  });
}
