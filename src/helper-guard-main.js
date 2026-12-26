// The second process of src/helper-guard.js. It reads "+PID TIME" and "-PID" lines, and when its input ends, the hub is gone.
import { stopWindowsTree } from "./process-tree.js";
import { listWindowsProcesses, remainsOf } from "./helper-remains.js";

const helpers = new Map();
let unread = "";
let isDone = false;

function readLines(text) {
  const lines = (unread + text).split("\n");
  unread = lines.pop();
  for (const line of lines) {
    const [, sign, pid, startedAt] = /^([+-])(\d+)(?: (\d+))?$/.exec(line) ?? [];
    if (sign === "+") helpers.set(Number(pid), Number(startedAt));
    else if (sign === "-") helpers.delete(Number(pid));
  }
}

function stopHelpers() {
  if (isDone) return;
  isDone = true;
  if (!helpers.size) return;
  if (process.platform === "win32") {
    const goneAt = Date.now(); // before the list, which takes a while
    for (const pid of remainsOf(helpers, listWindowsProcesses(), goneAt)) stopWindowsTree(pid);
    return;
  }
  // Every helper leads a process group of its own, which can still be there without it. The ids need no check of the time: one that
  // ended stays taken until the hub has noticed it, and the hub was here a moment ago.
  for (const pid of helpers.keys()) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* it has ended */ }
  }
}

process.stdin.setEncoding("utf8").on("data", readLines);
for (const event of ["end", "close", "error"]) process.stdin.on(event, stopHelpers);
