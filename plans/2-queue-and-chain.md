# Step 2: the queue and the automatic chain

Status on 2026-12-25: built and tested, and tried with real helpers, once here and seven times for
[step 3](3-comparison.md). It's switched off (`workerChain` in `agents.config.json`) and not released yet. Part of
[the whole plan](README.md). Needs [step 1](1-worker-copies.md). GPT-6.3 Astra (high) called the chain itself sound, but wanted the rules on testing, restarts and
approvals rethought. This is the reworked version. How to use it is in
[Runs of parts](../docs/pipeline.md#runs-of-parts).

## What you get

The architect splits the work once and starts the run. From then on the hub's own code passes every part along:
worker, auditor, fixes, merge. The architect waits in one call and comes back when something needs a decision or
everything is ready. Then it looks at the result, lands it and asks you before it commits or pushes.

No agent sits and waits. A helper is started when there is work for it. Its conversation continues when the next piece
comes soon enough (20 minutes, 12 calls), and otherwise the hub tells a new one everything it needs.

## The way of one part

| Step | Who | Then |
| --- | --- | --- |
| Work | worker, in its own copy | done: audit. Stuck: architect |
| Audit | auditor, reads this part's changes only | blocking or major findings: fixes. Tests missing: tests. Otherwise: merge |
| Fixes | the same worker | tests if the auditor asked for them, then second look or merge |
| Tests | test writer, only when the auditor asks for it | second look or merge |
| Second look | the same auditor, only after blocking findings | solved: merge. Otherwise: fixes. After two rounds: architect |
| Merge | git, then the project's tests | passed: done. Conflict or failed test: merger |
| Merger | merger, in `merged` | passed: done. The part itself is wrong: fixes. Cannot solve it: architect |

Fixed major findings get no second look of their own. The combined audit receives the list and checks them.

When all parts are in:

1. **Combined audit** of everything: do the parts fit together, and are the major findings solved? The merger fixes what
   it finds, and the tests run again. Blocking findings get a second look here too.
2. **Debloater**, once, on the combined result. It only reports.
3. **Architect.** It gets a short summary and picks the debloat findings worth taking. The merger applies them, and the
   tests run again. If they fail, the version before the debloating stays, and the architect hears about it.
4. **Land.** Only a run in the state "ready" can land.

Every step ends with a small result block that the hub checks, also a clean audit. Without a valid block the hub asks
once more, and then the architect. Today a worker that politely gives up counts as finished.

## Several workers finish at once

There is no separate queue that could get out of order. The hub saves the state of every part, and one function
answers: which steps can start now? It decides in this order:

1. Merges, always one at a time.
2. Fixes, tests and second looks.
3. Audits, at most two at once.
4. New parts.

Within a group, the part that has waited longest goes first. So finished work moves out before new work starts.

A run uses at most 5 helpers at once, and never more workers than the preset allows. The hub allows 6 on this computer,
and the architect needs one for its own reader. When other chats use them, a step tries again for up to 15 minutes and
then asks. A refusal that cannot go away by waiting, such as a forbidden role, goes to the architect at once.

## Who runs the tests

**With a saved test command, the hub does.** Then a clean merge needs no helper call, and the exit code is measured, not
reported. That keeps merges short: with a merger for every part, three parts could take longer than today.

- You save two commands per project in the terminal with `agent-hub workspaces`: one that prepares a fresh copy, for
  example `npm ci`, and one that tests, for example `npm test`. An agent can neither set nor change them.
- **They run code that workers wrote, with your account's permissions.** It is the same as when your agent runs
  `npm test` today, but nobody confirms each run. The terminal says so when you save them.
- They get no keys or hub settings from the environment, have a time limit, and end together with everything they
  started. The project's gates apply: where helpers may not use a shell, the hub does not run the commands either.
- The preparation runs again when a merge changes a list of dependencies.

**Without saved commands, the merger does,** for every part. With a DeepSeek, Qwen or GLM worker on Windows that is not
possible, so the run says so before it starts.

## When the architect is needed

- a worker or the merger is stuck or has a question
- two rounds did not solve a finding, or the worker disagrees with it
- a plan's limit is used up, or the run reached its own limit of helper calls (8 per part, plus 10 that are kept for the
  final steps)
- everything is ready

Each question has a number. The other parts go on meanwhile. An answer names the number, so a late or repeated answer
cannot land on another question.

Before it starts, the run checks every role, permission and test possibility. It is better to hear at the start that the
auditor cannot be called than after an hour.

## Restart

The hub writes down each step before it starts and its result before it goes on. When the chat closes, running helpers
are stopped. The next `parts_run` compares what is there with what was written down: reading steps start again, and a
worker or merger is told that it was interrupted and should check its folder. If the hub cannot tell what happened, it
keeps the files and asks.

Only one chat owns a run. Another one can take it over when the first is gone.

## The review check

A landed run counts as audited and debloated only for exactly the contents that went through it. If you or the
architect change more than today's small limit (3 files, 20 lines) afterwards, the reminder comes as usual. If the hub
cannot prove that something was covered, the reminder comes too.

## Decisions

| Decision | Why |
| --- | --- |
| Hub code passes the work along, not an agent | It costs no tokens, forgets nothing and can be tested. |
| The run goes on inside the hub, and `wait_jobs` only watches it | A job can return once. The run has to return with a question and still continue. |
| The hub calls helpers the same way as `ask_*` | Gates, workspace rules, fallbacks and the Harness Hub cards keep working. |
| A conversation of its own per run, part and role | Otherwise a test writer on the worker's model would continue the worker's chat. |
| Every part gets its audit, also a small one | One wrong line can be serious, and the rule stays simple. |
| Merge and confirm are not visible to agents | The chain does both. Fewer actions cost fewer tokens in every chat. |
| It ends with the chat's connection | `agent-hub serve` could keep going without a chat, but needs its own permissions. Later, if you miss it. |

## Actions the architect sees

| Action | Input | Result |
| --- | --- | --- |
| `parts_start` | `parts`: name, task and files of each | run id, or what is missing for a run |
| `parts_run` | `run_id`, optional `answers` by number, optional `apply` for debloat findings | a job for `wait_jobs`. Calling it again joins the same run |
| `parts_land` | `run_id` | files changed in your folder |
| `parts_status` | `run_id` | where every part is |
| `parts_end` | `run_id`, optional `part` | drops a part that is not merged, or deletes the run |

## Work pieces

**A. With pretend helpers**

1. `src/parts/next-steps.js`: the function that decides. No files, no clock, no agents.
2. `src/parts/run.js`: starts steps, saves intent and result, retries, resumes, collects questions.
3. `src/parts/prompts.js`: what each helper is told, and the result block, checked before a long answer is shortened.
   Text from other agents goes in through `src/marked-sections.js`.

**B. With real helpers**

4. `src/parts/checks.js`, and the two commands in `src/workspaces/`.
5. `src/agent-tools.js`: the actions and the waiting.
6. `src/review/check.js`: proof from the run.
7. The setting that switches the chain on, the Low and Medium text for it, skill, guides, change log.

## Tests

- The deciding function: random runs with random outcomes. Every run ends or asks, no part is forgotten, never two
  merges at once, never more helpers than allowed, and nothing waits forever.
- Pretend helpers that are slow, fail, give up, answer without a block, or hit a limit.
- Stop the hub before and after every step, and continue.
- Two chats on one run, repeated and late answers, `parts_end` and `parts_land` in the middle.
- Test commands that hang, start other programs, change files or print endless output.
- By hand: a real run with three parts, one deliberate conflict and one deliberate bug.

## Decided while building

- A run with one part skips the combined audit when the accepted version is exactly what its auditor read.
- A file that held other changes when the run started, or that you edit meanwhile, still counts as not reviewed after
  landing. The run's auditor never saw those changes.
- Replacing or removing a workspace that has saved commands needs a person in a terminal too, not only setting them.
- The merger also gets the tasks of the parts that are already in. In the real run it spent three minutes looking for
  them in the history.

## The real run

On 2026-12-25, in a small made-up shop project: three parts, workers and merger DeepSeek V4.1 Flash, auditor Gemini 4 Neon,
debloater DeepSeek on Alibaba. Two parts changed the same lines of the README. One part changed how amounts are rounded, and
another one had to rely on the old way.

| What | Result |
| --- | --- |
| Time | 17 minutes to the result, 2 more for the simplifications |
| Helper calls | 15 of 34 allowed, and no question to the architect |
| Text conflicts | 2, both solved by the merger |
| The hidden conflict | The merger noticed it, changed nothing and sent the part back with the reason. Its worker fixed it |
| Audit of the whole | Found two things that only showed after merging: a wrong description, and tests that missed the new rounding |
| Another hub takes over | Worked, each action ran in a hub of its own |
| My edit during the run | Merged, tested, kept, and named as not reviewed |
| Tokens | 221,000 new input, 2.6 million from a cache, 161,000 output |

Whether that is better or cheaper than today's Medium is the question for [step 3](3-comparison.md).

## Not in this version

- Parts that wait for other parts. The architect makes shared groundwork first, and the copies include it.
- Running on after the chat is closed.
- A separate model for the merger.
- A line about the run on the chat's card in Harness Hub. The helpers show up there anyway.
- A locked-down environment for the test commands. Windows offers no simple one.
