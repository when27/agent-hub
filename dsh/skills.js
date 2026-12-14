import { skillContext } from "../src/skill-context.js";

export const name = "agent-hub-skills";
export const inject = ["systemPrompt"];

// DeepSeek refreshes required runtime context when assembling a model request.
export function apply(ctx) {
  ctx.systemPrompt.context({
    name,
    order: 100,
    required: true,
    interpolate: false,
    text() {
      try {
        return skillContext();
      } catch {
        return "Shared skills unavailable. Retry agent-hub get_skills before working.";
      }
    },
  });
}
