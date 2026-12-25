// Stops helpers whose hub was killed. A hub that ends by itself stops them on its way out (src/workers.js), but when the hub is
// killed, nothing of it runs any more. So while helpers run, a small second process (src/helper-guard-main.js) holds the other
// end of a pipe and knows their process ids. When the pipe breaks, it stops whatever is still on its list.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "helper-guard-main.js");
const START_DELAY_MS = 1500; // most programs the hub starts for a moment need no guard
const PASSED_ON = /^(?:SystemRoot|windir|PATH|TEMP|TMP|TMPDIR)$/i;

const helpers = new Map(); // process id -> when it was started
let guard;
let startTimer;

const send = (line) => guard?.stdin.write(`${line}\n`);

function startGuard() {
  startTimer = undefined;
  let child;
  try {
    child = spawn(process.execPath, [MAIN], {
      // Its own group and no folder of the user's, so that it outlives the hub and blocks nothing.
      cwd: dirname(MAIN), detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => PASSED_ON.test(name))),
    });
  } catch {
    return; // a sandbox can forbid it; the helpers run without a guard then
  }
  const forget = () => { if (guard === child) guard = undefined; };
  child.on("error", forget);
  child.on("exit", forget);
  child.stdin.on("error", forget);
  // It must never keep the hub open.
  child.unref();
  child.stdin.unref?.();
  guard = child;
  for (const [pid, startedAt] of helpers) send(`+${pid} ${startedAt}`);
}

/** Have this program stopped if the hub is killed while it runs. */
export function guardHelper(pid) {
  if (!pid) return;
  const startedAt = Date.now();
  helpers.set(pid, startedAt);
  if (guard) send(`+${pid} ${startedAt}`);
  else startTimer ??= setTimeout(startGuard, START_DELAY_MS).unref();
}

/** It has ended by itself. The guard goes with the last one. */
export function releaseHelper(pid) {
  if (!helpers.delete(pid)) return;
  send(`-${pid}`);
  if (helpers.size) return;
  clearTimeout(startTimer);
  startTimer = undefined;
  guard?.stdin.end();
  guard = undefined;
}

/** The process id of the guard, or undefined while there is none. */
export const guardPid = () => guard?.pid;
