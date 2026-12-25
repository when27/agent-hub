# From one orchestrator to a chain

Status on 2026-12-25: token use per call, step 1 and step 2 are built and tested, nothing is released or committed. The chain
is an option and switched off. Step 3, the comparison, is done: with small parts the chain was slower and used more, so it
should stay an option. See [the result](3-comparison.md#the-result).
GPT-6.3 Astra (high) reviewed every step, and most of its points are worked in. The versions after that rework were not reviewed again.

One point was left out on purpose: it wanted a locked-down environment for test commands. Today your agent already runs
`npm test` on code that workers wrote, so the hub asks you to save the command yourself instead.

The architect splits the work once. Every worker's part then passes through audit, fixes and merge by itself. The
debloater hands the combined result to the architect, who lands it and asks before pushing.

| Step | What it gives | Plan |
| --- | --- | --- |
| 1 | Workers in their own copies, merged one at a time, safe landing | [1-worker-copies.md](1-worker-copies.md) |
| 2 | The queue and the automatic chain, as an option | [2-queue-and-chain.md](2-queue-and-chain.md) |
| 3 | A comparison with today's Medium, then your decision | [3-comparison.md](3-comparison.md) |

## Build order

1. **Token use per call in the call log.** Built on 2026-12-24, not released yet. One real call
   each to Claude, Codex, Antigravity and DeepSeek gave exactly the numbers the agents reported.
2. **Step 1.** Built on 2026-12-24: the core, and its connection to the hub with settings, review, the merger role and
   cleaning up.
3. **Step 2 with pretend helpers.** Built on 2026-12-24. Every path, stop and restart was tested before a real agent ran.
4. **Step 2 with real helpers**, and one run by hand on a small task. Done on 2026-12-25, see
   [the result](2-queue-and-chain.md#the-real-run). Not released yet.
5. **Step 3.** A trial, then 12 runs. Done on 2026-12-25.
6. **You decide** whether Medium uses the chain by itself. Low is decided separately. High stays as it is.

Step 1 is not released alone. Its actions would be replaced in step 2, and agents and guides would have to learn them
twice.

## Rules for all steps

- Hub code passes work along. Agents never start agents.
- One saved state per run. Only the chat that owns the run can change it.
- What was tested or audited is an exact version of the files, never "the current folder".
- Nothing is committed, pushed or deleted without you.

## Your decisions

| When | What |
| --- | --- |
| Step 2, for each project | The test command the hub may run. Without one, the merger runs the tests |
| Now | Whether the chain becomes the default. The comparison speaks against it |
