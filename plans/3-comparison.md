# Step 3: does it beat today's Medium?

Status: done on 2026-12-25. **The chain missed the limits and stays an option**,
see [the result](#the-result). Part of [the whole plan](README.md). Needs [step 2](2-queue-and-chain.md). GPT-6.3 Astra (high) asked for a rework of the first draft. This is the reworked one.

## The result

Every run was right: it passed the hidden tests and the project's own. Medians of six runs each:

| | Today | Chain | Limit | |
| --- | --- | --- | --- | --- |
| Right | 6 of 6 | 6 of 6 | at least 5, and not less than today | reached |
| Blocking or major bugs, all runs together | 5 | 6 | not more than today | missed by one |
| Time | 17.8 min | 31.2 min | 25% faster | missed, 75% slower |
| Work for the architect | 346,000 | 378,000 | or 30% less | missed, 9% more |
| Weighted usage | 1.79 million | 3.32 million | at most twice | reached, 1.85 times |

| Run | Task | Way | Time | Architect | Usage | Calls |
| --- | --- | --- | --- | --- | --- | --- |
| r01 | three | today | 22.6 min | 316,407 | 2,222,216 | 5 |
| r02 | three | chain | 36.1 min | 326,252 | 3,782,631 | 11 |
| r03 | four | chain | 27.4 min | 327,304 | 2,871,617 | 12 |
| r04 | four | today | 12.7 min | 360,533 | 1,005,712 | 2 |
| r05 | three | chain | 39.0 min | 382,885 | 4,289,890 | 15 |
| r06 | three | today | 20.1 min | 292,804 | 2,190,033 | 6 |
| r07 | four | today | 29.6 min | 361,394 | 2,064,575 | 4 |
| r08 | four | chain | 19.9 min | 501,416 | 2,620,248 | 11 |
| r09 | three | today | 15.5 min | 333,112 | 1,520,570 | 3 |
| r10 | three | chain | 35.1 min | 422,318 | 3,451,122 | 10 |
| r11 | four | chain | 24.9 min | 373,727 | 3,180,537 | 14 |
| r12 | four | today | 12.8 min | 359,176 | 1,028,932 | 2 |

**The second round was disturbed.** Antigravity's limit ran out near the end of r05, so r07 and r08 had no Gemini audit at
all. In r07 DeepSeek stepped in, and one of its calls timed out. In r08 the chain asked its architect, went on without the
audits and said so. That makes r08 the only chain run that was faster than its partner. By the rule below these runs
count. Without r05 to r08 the picture is clearer: 14.2 against 31.2 minutes, and 2.6 times the usage.

**Why it was slower**

- I expected today's workers to run one after the other, because only one helper may edit a folder. But the architect gave
  each worker its own subfolder (`src/triggers`, `src/metrics`, `src/history`), and those don't block each other. These tasks
  happen to split that way. Parts that share a folder would still have to wait, which this comparison didn't measure.
- In four of today's six runs the architect used no worker at all and wrote everything itself in about six minutes or less.
- A chain run made 4 or 5 audits, at most two at a time. Today's way made one, or two in r07.
- In r02, r05 and r10 the hub's own review check asked for a second audit and debloat after landing, which took another 5 to
  10 minutes. In r02 and r10 the architect had applied the debloater's suggestions after landing instead of through
  `apply`, and one changed line makes the whole file count as new work. In r05 the combined audit was missing. Without
  this the chain would still have been slower.

**What the steps did.** The 6 chain runs called a worker back 7 times and the test writer 3 times, all in r03, r05 and r11.
In r02 and r10 nobody was called back after any audit. The merger was needed once each in r03, r05, r08 and r11.

**The bugs.** GPT-6.3 Astra reviewed the results under random letters. Every blocking or major bug it named became a
check that ran on every result of the same task, so a bug counts wherever it is, not only where the reviewer saw it. The
minor ones don't count, and nearly every result of both ways has some. Most of the counted ones come from the task and
not from the way of working:

| Bug, as the reviewer rated it | Today | Chain |
| --- | --- | --- |
| Blocking: a rename that fails while saving, then a second try, forgets the trigger's last run | 2 of 3 | 2 of 3 |
| Major: renaming a trigger while the hub runs can start its job a second time | 3 of 3 | 3 of 3 |
| Major: `history find` can't search for text that starts with a dash | 0 of 3 | 1 of 3 |

**What to change before trying again**

- Give it parts that keep a worker busy for 20 minutes or more. These took 2 to 6 minutes, too little to win anything.
- Include a task whose parts share a folder, because today's way can't run those at the same time.
- Audit small parts once, all together. The audits per part did not leave fewer bugs.
- Let the review check look only at what changed after landing, or make the architect use `apply` for simplifications.

## What I expect

The hub's own call log (last 400 calls) gives a median of 6 minutes for an Antigravity call and 4 for a Codex call. They
cover all kinds of calls, so this is only a rough count, for three equal parts:

| | Today | Chain |
| --- | --- | --- |
| Workers | 3 in a row: 19 min | side by side: 6 min |
| Audit and fixes | once: about 8 min | per part, side by side: about 11 min, then combined: 4 min |
| Merges | none | about 1 min each with a saved test command, 4 or more with a merger |

So three parts are only a little faster. The gain grows with more and larger parts. The other hoped-for gains are fewer
bugs and an architect whose chat stays short. The price is about twice as many helper calls.

## The two ways

- **Today:** Medium as in the last release before step 2, frozen, so that later changes do not blur the comparison.
- **Chain:** the same models, task text, starting files, time limit and help.

Both work in the way that is natural for them. The order changes from run to run.

## The tasks

The first draft wanted to reuse the old benchmark tasks, which remove finished features and let an agent build them
again. That does not work here: the agent can read the tests that judge it, and the solution lies on the same computer.

So the tasks are **new small features that exist nowhere yet**, on a fixed version of agent-hub:

- one with three separate parts
- one with four parts, two of which change the same file

The tests that judge them are written first and stay out of reach until a run is over. The project's normal tests pass
at the start and after every single part, so a correct part is never sent back because another one is missing.

## What is measured

| Measured | How |
| --- | --- |
| Right | the judging tests pass, in a clean copy with everything the run delivered |
| Bugs left | an auditor reads each result without knowing which way made it. Each finding is checked by hand, and the same bug counts once |
| Time | from the prompt to the landed and tested result, waiting and setup included |
| Usage | all agents, retries included: new input 1, cached input 0.1, output 4, as in the earlier benchmark. Calls are shown separately |
| Architect | everything it read and wrote over the whole run, so that a shortened conversation does not look cheap |
| Help | how often a person had to step in |

**Every started run counts.** A crash or timeout is a wrong result with its full time, and is never left out. If token
numbers are missing, the usage question stays open instead of being guessed.

The run records also show what each step was worth: bugs found per part or only in the combined audit, how often the
merger was needed, and what the debloater changed. That can later show which step to drop.

Decided while building it, before the first counted run:

- Both ways use one frozen copy of the hub, the working tree of 2026-12-25. Only `workerChain` differs. The released
  version does not record tokens yet, and without the switch it works the same.
- The two runs of a pair start at the same moment, so that a slow hour at a provider hits both. That replaces the changing
  order. When more than 60% of the 5-hour limit of the Claude plan is used, the next pair waits.
- "Work for the architect" is its own weighted tokens, by the same formula as the usage.
- A run is right only when its chat also ended by itself without an error. The architect is told that nobody can answer
  before it is finished, so "Help" is the number of runs that stopped unfinished.
- The auditor for the bugs left is GPT-6.3 Astra, because Gemini already audits inside both ways.
- The project's packages lie above every copy, so no copy has to install them. With a `prepareCommand` such as `npm ci` the
  chain would take longer.
- The hidden tests use only what the task text says. A helper that saw nothing but the text wrote the samples, and I made
  the text clearer where it was open.

## What it costs

- A trial first: one task, each way once. It checks the measuring, and I compare its numbers with the logs by hand.
- Then both tasks, both ways, three times: 12 runs and roughly 130 helper calls, about 40 of them Codex audits.
- It uses your plans, so nothing starts without your yes, and it can be spread over days.

## How to read the result

These limits are fixed before the first run.

**Good enough to suggest as the default for two or more parts in Medium:**

1. Right in at least 5 of 6 runs, and not less often than today.
2. No more blocking or major bugs than today.
3. At least 25% faster, or at least 30% less work for the architect.
4. At most twice the weighted usage.

**Clearly worse:** it stays an option, and the run records show what to change.

**In between:** it stays an option, and your real work with it gives more numbers. Twelve runs show only large
differences, so I would not read more into them.

Either way you decide. Low gets its own small comparison with two parts before anything changes there.

## Work pieces

1. **Token use per call in the call log.** Built: `tokens: {v:1, newInput, cached, generated}`. Before the runs, mind that
   DeepSeek reports nothing as a worker, so it must run as single calls here, that Claude leaves its own subagents out,
   and that the log does not name the model, which the report needs.
2. `bin/benchmark-team.js`: starts a real architect chat with its own hub, settings, home folder and project copy for
   each run. The old benchmark starts helpers, which cannot use the pipeline, so only its fixed version, cost formula
   and report are reused.
3. Two tasks with judging tests and one sample solution each. A free check shows that the sample passes and that leaving
   out any one part fails.
4. The report, in `docs/pipeline.md`.

## Known limits

- One project and one architect model. Other projects can behave differently.
- An agent with a full terminal could look outside its folder. The run's logs are searched for that, and such a run is
  repeated and reported.
- Not checked yet: whether an architect chat started from the command line behaves like one in the app.
