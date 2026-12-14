import { hookOutput } from "../src/skill-hooks.js";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
try {
  console.log(JSON.stringify(hookOutput(JSON.parse(input))));
} catch {
  console.error("agent-hub could not load shared skills. Retry get_skills via MCP.");
  process.exitCode = 1;
}
