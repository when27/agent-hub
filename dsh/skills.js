import { compactGuide, skillContext } from "../src/skill-context.js";
import { currentDepth } from "../src/config.js";

export const name = "agent-hub-skills";
export const inject = ["systemPrompt"];

// A hub helper already has the index in its prompt; repeat only the reload rule.
function helperText() {
  return process.env.AGENT_HUB_SHARED_SKILLS === "0" ? "" : "[agent-hub skills] The core rules and skill index for " +
    "this assignment are in the prompt. " + compactGuide;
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
