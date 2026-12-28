import { SKILL_NAME, getSkills } from "./skills.js";
import { z } from "zod";

export const skillNames = z.array(z.string().regex(SKILL_NAME)).optional();

export function registerSkills(server, uses) {
  server.registerTool(
    "get_skills",
    {
      title: "Read shared skills",
      description: "Shared skills. With {} returns the core rules and the skill index (each skill's name and when to use it). " +
        "With names returns those skills' full text. Load every skill whose description matches the task. Runs locally without contacting agents.",
      inputSchema: {
        names: skillNames.describe("Skill names from the index whose full text to return. Omit for the index."),
        optional_only: z.boolean().optional().describe("Ignored. Kept so older callers keep working."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ names }) => {
      try {
        const text = getSkills(names);
        uses?.countSkills(names ?? []); // it threw when one of them is wrong
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err.message }] };
      }
    },
  );
}
