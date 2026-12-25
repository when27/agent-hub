Please add four things to this project. They do not depend on each other.

**1. `agent-hub triggers rename OLD NEW`** gives a trigger a new name.

- Export `renameTrigger(stateDir, oldName, newName)` from `src/triggers/store.js`. It keeps the whole trigger as it is and
  returns it. What the hub remembers about it in `triggers-state.json` (last run, last job and so on) moves to the new
  name. If something was still remembered under the new name, it is replaced or dropped, never mixed in.
- It throws and changes nothing when the old name does not exist, the new name is taken, the new name is not a valid
  trigger name, or both names are the same.
- A trigger that cannot run at the moment, for example because its folder is gone, can still be renamed.
- The command prints `Renamed trigger "OLD" to "NEW".` and exits with 0, or reports the problem on stderr and exits with 1.
  A wrong number of names is wrong usage.

**2. `agent-hub triggers list` gets filters:** `[--kind schedule|files|git|webhook] [--enabled|--disabled]`.

- Only matching triggers are listed, in the plain output and with `--json`. Filters can be combined.
- An unknown kind, a missing kind, `--kind` given twice, or `--enabled` together with `--disabled` is wrong usage.
- When triggers are saved but none matches, the plain output is `No trigger matches.` Without any saved trigger it stays
  `No triggers configured.`
- Problems with the settings files are still reported as before, whatever the filter, with the same exit code.

**3. `agent-hub work summary [--json]`** gives an overview of the work queue.

- Put the counting into a new file `src/work-queue/summary.js` with `summarizeWork(jobs, nowMs)`. It returns
  `{ "total", "states", "oldestWaiting", "medianRunMs", "sources" }`:
  - `states` has a number for every state in `WORK_STATES`, also when it is 0.
  - `oldestWaiting` is `{ "id", "title", "state", "waitingMs" }` of the `open` or `queued` job that was created first, or
    `null`. `waitingMs` is never negative.
  - `medianRunMs` is the median time from `startedAt` to `finishedAt` of the `done` and `failed` jobs that have both, or
    `null`. The median of an even number of jobs is the mean of the two in the middle, rounded.
  - `sources` lists `{ "source", "count" }`, the most frequent first and equal ones by name, at most 5.
- The command counts every job in the queue, also when there are more than `work list` can show.
- The plain output starts with the total, then has a line for each state that has jobs, and lines for the oldest waiting job,
  the median time and the sources when there are any. Times are written for people, such as `2 h 5 min` or `45 s`. An empty
  queue prints `No work jobs.`

**4. `agent-hub history list` gets filters:** `[--status S] [--since RANGE]`.

- `--status` shows only runs with this status. A status that no run has is fine: it prints the usual line for no runs.
- `--since` takes the same ranges as `agent-hub stats --since` (`1h`, `24h`, `7d`, `all` and so on) and shows only runs that
  started within that time. A run without a readable time only shows up with `all` or without `--since`. A range that is
  not valid is wrong usage, and the message says what was wrong.
- The filters are applied before the list is cut to its 50 newest runs, work together with `--agent`, `--here`, `--tree` and
  `--json`, and are also options of `listRuns` in `src/history/store.js`: `status` (there already) and `sinceMs`, a time in
  milliseconds.
- `historyCommand` takes `now` (a function, `Date.now` when it is missing) in its second argument, as `triggersCommand` does.

Wrong usage always exits with 2 and prints the usage line on stderr, as the other commands do. Update the usage texts of the
commands, and add tests for everything new. Leave the change log, the README and the docs alone, I write those myself.

The work is finished when all changes are in this folder, not committed, and `npm test` passes. I am away until then and
cannot answer questions, so decide open points yourself and tell me about them at the end.
