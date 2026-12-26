// Which programs of a killed hub's helpers still run on Windows. Windows ends the program that the hub started along with the
// hub, often only a command shell, but not what that one started. Those still name it as their parent.
import { spawnSync } from "node:child_process";
import { windowsProgram } from "./process-tree.js";
import { unixMsOf } from "./updater/process-start.js";

// With its module named, PowerShell doesn't search every installed module for the command, which can take minutes.
const LIST_PROCESSES = "CimCmdlets\\Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Where-Object CreationDate | " +
  `ForEach-Object { $made = $_.CreationDate; '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ${unixMsOf("$made")} }`;
const LIST_ATTEMPTS = 3;

const START_SLACK_MS = 10_000; // starting a program can take a while before the hub notes the time
const CLOCK_SLACK_MS = 1000;

/** Every program on this computer, or none: half a list can be minutes old, and its ids may belong to other programs by now. */
export function listWindowsProcesses(run = spawnSync) {
  for (let attempt = 1; attempt <= LIST_ATTEMPTS; attempt++) {
    const { stdout, status } = run(windowsProgram("WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", LIST_PROCESSES],
      { encoding: "utf8", windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
    if (status !== 0) continue; // a busy computer can run out of time
    const rows = [...stdout.matchAll(/^(\d+) (\d+) (\d+)\r?$/gm)].map((row) => row.slice(1).map(Number));
    if (rows.length) return rows.map(([pid, parent, startedAt]) => ({ pid, parent, startedAt }));
  }
  return [];
}

/**
 * `helpers` maps process ids to the time the hub noted, `processes` lists { pid, parent, startedAt } of the computer, and the hub
 * was gone at `goneAt`. Returns the ids to stop, each with everything below it. Windows gives old ids to new programs, so the
 * times have to fit as well.
 */
export function remainsOf(helpers, processes, goneAt) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const found = new Set();
  for (const [pid, notedAt] of helpers) {
    const sameId = byPid.get(pid);
    if (sameId && sameId.startedAt >= notedAt - START_SLACK_MS && sameId.startedAt <= Math.min(notedAt + CLOCK_SLACK_MS, goneAt)) {
      found.add(pid);
      continue;
    }
    for (const entry of processes) {
      const isChild = entry.parent === pid && entry.startedAt >= notedAt - START_SLACK_MS && entry.startedAt <= goneAt;
      const isOfNewProgram = sameId && entry.startedAt >= sameId.startedAt;
      if (isChild && !isOfNewProgram) found.add(entry.pid);
    }
  }
  return [...found];
}
