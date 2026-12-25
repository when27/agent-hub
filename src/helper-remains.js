// Which programs of a killed hub's helpers still run on Windows. Windows ends the program that the hub started along with the
// hub, often only a command shell, but not what that one started. Those still name it as their parent.

const START_SLACK_MS = 10_000; // starting a program can take a while before the hub notes the time
const CLOCK_SLACK_MS = 1000;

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
