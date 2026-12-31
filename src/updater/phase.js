import { failureText } from "./failure.js";
import { resumePhase } from "./manager.js";
import { installProgressWriter } from "./platform.js";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const payload = JSON.parse(input);
installProgressWriter(payload?.options);
try {
  process.stdout.write(JSON.stringify(await resumePhase(payload)));
} catch (error) {
  // The manager that started this shows the reason. Exit at once: what failed may have left something running.
  process.stdout.write(JSON.stringify({ error: failureText(error) }), () => process.exit(1));
}
