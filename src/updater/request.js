import { manage } from "./manager.js";
import { requestErrorMessage } from "./request-error.js";
let input = "";
for await (const chunk of process.stdin) input += chunk;
try {
  const events = await manage(JSON.parse(input));
  process.stdout.write(JSON.stringify(events));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: requestErrorMessage(error) }));
}
