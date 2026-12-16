import { resumePhase } from "./manager.js";
let input = "";
for await (const chunk of process.stdin) input += chunk;
process.stdout.write(JSON.stringify(await resumePhase(JSON.parse(input))));
