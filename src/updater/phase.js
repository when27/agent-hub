import { resumePhase } from "./manager.js";
import { installProgressWriter } from "./platform.js";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const payload = JSON.parse(input);
installProgressWriter(payload?.options);
process.stdout.write(JSON.stringify(await resumePhase(payload)));
