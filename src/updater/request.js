import { manage } from "./manager.js";
import { installProgressWriter } from "./platform.js";
import { requestErrorMessage } from "./request-error.js";
let input = "";
for await (const chunk of process.stdin) input += chunk;
try {
  const options = JSON.parse(input);
  installProgressWriter(options);
  const events = await manage(options);
  process.stdout.write(JSON.stringify(events));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: requestErrorMessage(error) }));
}
