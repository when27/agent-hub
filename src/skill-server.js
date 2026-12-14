import { getSkills } from "./skills.js";
import { z } from "zod";

export const skillNames = z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)).optional();

export function registerSkills(server) {
  server.registerTool(
    "get_skills",
    {
      title: "Read shared skills",
      description: "Read all programming principles and list optional skill names. Pass names to also read selected skills. Runs locally without contacting agents.",
      inputSchema: {
        names: skillNames,
        optional_only: z.boolean().optional().describe("If you already have fresh principles, return only the named optional skills."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ names, optional_only }) => {
      try {
        return { content: [{ type: "text", text: getSkills(names, undefined, { optionalOnly: optional_only }) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err.message }] };
      }
    },
  );
}
