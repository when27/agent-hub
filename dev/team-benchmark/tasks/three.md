Please add three things to this project. They do not depend on each other.

**1. `agent-hub triggers next NAME [--count N] [--json]`** shows when a schedule runs next.

- Export `nextRuns(schedule, afterMs, count)` from `src/triggers/schedule.js`. It takes the same `schedule` as `nextRun` and
  returns up to `count` times in milliseconds, each later than the one before. The list is shorter when `nextRun` finds no
  further time.
- `parseSchedule` also accepts the shortcuts `@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly`, in any case. They
  mean `0 * * * *`, `0 0 * * *`, `0 0 * * 0`, `0 0 1 * *` and `0 0 1 1 *`. The parsed schedule keeps what the user
  wrote in `text`. Any other word that starts with `@` is an error that names the word.
- The command starts from now and prints one time per line, in local time, written like the times in `triggers list`.
  `--count` is a whole number from 1 to 50, and 5 when it is missing. Anything else is wrong usage.
- With `--json` it prints `{ "name", "schedule", "enabled", "runs": [{ "at", "local" }] }`. `at` is in milliseconds and
  `local` is the time as the plain output shows it.
- A trigger that is switched off still shows its times. The plain output then also contains the word `disabled`.
- When a schedule never runs again (`0 0 30 2 *`), it prints `No run in the next five years.` and exits with 0. With
  `--json`, `runs` is empty.
- An unknown trigger, or one without a schedule, is reported on stderr and exits with 1.

**2. `agent-hub stats` says more about time.** The numbers come from `readCallMetrics` in `src/metrics/report.js`.

- The summary gets `durations: { "count", "medianMs", "p95Ms" }` over all calls in the range that have a usable `ms`
  (a finite number, 0 or more). The median of an even number of calls is the mean of the two in the middle, rounded.
  `p95Ms` is the nearest-rank value: the smallest time that at least 95% of the calls do not exceed. Both are `null`
  when `count` is 0.
- The summary gets `byDay`: a list of `{ "day", "calls", "notCompleted", "totalDurationMs" }`, oldest first. `day` is the
  local calendar day as `YYYY-MM-DD`. Only days with calls are listed, and at most the 31 newest of them.
  `notCompleted` counts every call whose outcome is not `completed`.
- `formatStatsReport` shows both: a line with the median and the 95th percentile, and a line per day under `By day:`. A
  summary without these fields, saved by an older version, is still printed without an error. All existing fields and
  lines stay as they are.

**3. `agent-hub history find TEXT [--agent A] [--here] [--limit N] [--json]`** searches the recorded runs.

- Put the search into a new file `src/history/find.js` with `findInRuns(runs, text, { limit })`. It looks at the prompt,
  the answer, the error, and the issue and location of each finding in the handoff. Upper and lower case do not matter,
  the text is plain text and not a pattern, and any run of spaces or line breaks counts as one space, in the text
  searched for and in the runs.
- It returns, newest run first, `{ "id", "at", "agent", "status", "matches": [{ "field", "count", "snippet" }] }` for each run
  that contains the text. `field` is `prompt`, `answer`, `error` or `finding`, in this order and each at most once.
  `count` is how often the text occurs there, without overlaps. `snippet` is one line around the first place: the match as
  it is written in the run, with up to 40 characters before and after it and `…` on each side where something was cut off.
  Every run of spaces and line breaks is written as one space, also before the characters are counted, and control
  characters are left out.
- The command searches every recorded run, not only the newest ones. `--limit` is the highest number of runs to show, from
  1 to 200, and 20 when it is missing. `--agent` and `--here` work as in `history list`.
- The plain output has the run's line as in `history list`, then one indented line per match with the field, the count and
  the snippet. `--json` prints the list. When nothing is found it prints `No recorded run contains that text.`, or `[]`
  with `--json`, and exits with 0. An empty text, or one longer than 200 characters, is wrong usage.

Wrong usage always exits with 2 and prints the usage line on stderr, as the other commands do. Update the usage texts of the
commands, and add tests for everything new. Leave the change log, the README and the docs alone, I write those myself.

The work is finished when all changes are in this folder, not committed, and `npm test` passes. I am away until then and
cannot answer questions, so decide open points yourself and tell me about them at the end.
