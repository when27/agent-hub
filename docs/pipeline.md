# Pipeline and operation presets

A preset decides who helps with your work: which agents write code, which one looks things up, and who checks the result.
Pick `low` for small tasks, `medium` for everyday features and `high` when you want a whole team with several reviewers.
Until you pick one, nothing is set and your agent works as usual.

A preset doesn't change how hard a model thinks; that's still `effort`. The number of workers is a maximum, not a target:
"up to 6" means your agent takes as many as the task can use. Your choice is saved as `preset` in
`local/harness-hub.json` (`null` while unset; see [configuration](configuration.md#harness-hub-settings)).

- [Operation presets](#operation-presets)
- [What the agent is told](#what-the-agent-is-told)
- [Review check](#review-check)
- [Runs of parts](#runs-of-parts)
- [Dynamic capacity and specialists](#dynamic-capacity-and-specialists)
- [Preflight](#preflight)
- [Portable presets](#portable-presets)
- [High preset pipeline](#high-preset-pipeline)
- [Execution flow](#execution-flow)
- [Workspace layout](#workspace-layout)
- [Guardrails](#guardrails)
- [The pipeline tool](#the-pipeline-tool)
- [Blind billboard panels](#blind-billboard-panels)
- [Presets and runs in Harness Hub](#presets-and-runs-in-harness-hub)

## Operation presets

| Preset | Roster |
| --- | --- |
| `low` | 1 Architect (your active harness), up to 2 Alibaba DeepSeek implementor workers as needed, 1 reader (Gemini / Helium), 1 auditor (GPT-6.3 Astra), then a read-only Debloater, with an optional Test Writer |
| `medium` | 1 Architect (your active harness), up to 6 Alibaba DeepSeek implementor workers as needed, 1 reader (Gemini / Helium), 1 auditor (GPT-6.3 Astra), then a read-only Debloater, with an optional Test Writer |
| `high` | A single-branch, multi-model DevOps pipeline with up to 6 workers as needed, a blind billboard, an Opus judge, a debloat step before the push and an optional Test Writer, all described below |

The architect is always the agent you're chatting with. It starts the readers, workers and auditors that the preset
describes. Without a preset, you tell your agent yourself which helpers to use.

- Low is for small, focused tasks: one architect, up to two Alibaba DeepSeek implementor workers as needed, one
  read-only Gemini / Helium reader and one GPT-6.3 Astra auditor.
- Medium is for standard feature work: the same architect, reader and auditor, with capacity for up to six Alibaba
  DeepSeek implementor workers divided by area as needed.
- High runs the single-branch, multi-model DevOps pipeline below. It avoids `git worktree` overhead: all workers edit
  one branch, and non-overlapping folder locks keep them apart.

In every preset the Debloater comes last. Once the auditor's blocking and major findings are fixed (in High, the
final judge's), it looks for dead code, duplication and repeated work in the change. It reports. The architect applies
what is worth it and runs the tests again.

## What the agent is told

While a preset is selected, every chat gets it as an instruction: at the start, after compaction and with each
prompt. Selecting a preset is your permission to call its helpers, so the agent does not ask again. What you say in a
chat wins, for example "no helpers this time".

For Low and Medium the instruction gives this order, with the exact call for each role:

1. Before the first edit, split the work. Parts with separate files go to workers, small or linked parts it does itself.
2. Before reading a third file to understand code, ask the reader.
3. After changing code, run the auditor, fix its blocking and major findings, add missing tests and run the tests.
4. Run the debloater, apply what is worth it and test again.

Agents follow an order better when they know what it is for. So next to the preset they get a short explanation of the
hub: search tools and a reader keep the chat from filling up with files, workers do parts at the same time, and an
auditor sees what the author overlooks. The preset and this explanation are the only answer they get to "which helper?":
the general [helper jobs](configuration.md#helper-jobs) stay out of the way.

An agent can still forget during a long task. When it has searched and read six times in a row without the hub while a
preset is selected, a hook reminds it of the search tools and the reader, at most three times per prompt. It works in Claude Code and Codex. To turn it
off, remove the PostToolUse entry of `bin/skill-hook.js` from the app's hooks. Updating or repairing the hub adds it again.

A step may be left out for questions, documentation and an edit of a few lines, or when you say so. The agent has to
name the step it left out in its answer. A role that you saved for the agent you are chatting with cannot be called
through the hub, so the agent is told to do that step itself in a separate pass.

The auditor and the debloater need no access to Git. When a call passes `role: "auditor"` or `"debloater"`, the hub
adds the changes of `cwd` to the prompt, new files included. It compares with the last commit. When it knows the chat,
it uses the commit from before the work began instead, so commits made meanwhile are reviewed too. Up to 150,000
characters are added, code first. The names of files that did not fit, and of lock files, are listed. Blind reviews
get the diff of their run instead.

## Review check

When an agent wants to finish under Low or Medium, a hook checks whether code changed since the work began and
whether the auditor and the debloater ran after that. If a step is missing, the agent is sent back **once** with the
call to make. It can also answer that the work is not finished, that the changes are not its own or that you left the
step out.

- An edit of up to 3 files and 20 lines does not count, and neither do documents, pictures and lock files.
- It counts a review only when the call named the role, succeeded, came from the same chat and was given changes to
  read. With several changed projects, each needs its own.
- It works in Git projects. It looks at the folders of the chat, the folders of its hub calls and, in Claude Code, the
  folders of the files it edited. Files that somebody else changes in the same project at that time count too.
- Antigravity does not tell the hub which chat a call comes from. There, a review counts for every chat of that
  project, and only the folders of the chat itself are checked.
- An app's own subagents are not asked. The chat that started them is.
- While something runs in the background, it waits at most twice and asks after that.
- High is not checked this way. A run tracks its own [debloat step](#execution-flow).
- [Harness Hub](agents.md#harness-hub) shows the result on the chat: audit and debloat step done, missing or skipped.

It works in Claude Code, Codex and Antigravity. Set `"reviewCheck": false` in `agents.config.json` to turn it off, or
select no preset. Each chat has a small file in `local/review-work/` with the time, folder and state of its work. It
never holds a prompt or answer, and it is removed after two days.

## Runs of parts

When a task splits into parts, your agent usually does the walking: it starts the workers, waits, calls the auditor,
collects the fixes, merges and tests. In a run of parts the hub does that. Your agent, the architect, splits the work
once, answers questions and looks at the result.

It's switched off until you want it. Set this in `agents.config.json` and restart your agent apps:

```json
"workerChain": { "enabled": true }
```

You also need the Low or Medium preset, because its roles are the helpers of the run. The project has to be a Git
repository with at least one commit.

Checked-out submodules and other Git repositories inside the project take part as ordinary files of the project. Their
`.git` folders stay out of the copies, so a worker sees one project, and their `.git` folders are never changed. A
submodule that is not checked out is left out with a note. Files that Git keeps out of the working tree (skip-worktree
in a sparse checkout) are not in the copies either; the run says how many there are and names up to five folders in its
notes and in the workers' prompts, because tests may need them. A worker's file at such a path stops the landing with
a clear reason and is never written. The sparse settings of your project are not changed.

### What happens to a part

1. A worker builds it in its own copy of your project, so workers can't get in each other's way.
2. The auditor reads what changed. Blocking and major findings go back to the worker, and missing tests go to the test
   writer. After a blocking finding, the auditor looks a second time.
3. The hub merges the part with the others, one at a time, and the project's tests run. If there's a conflict or a test
   fails, the merger works on it. That's the same model as your workers, with the job of putting parts together. If the
   part itself is wrong, it goes back to its worker.

Nobody waits for the slowest part: whatever is finished moves on. When all parts are in, one more audit checks whether they
fit together, and the debloater looks at the whole. A run with a single part skips that second audit when nothing has
changed since the first one. Your agent then sees the result, picks the simplifications worth
taking and brings the changes into your project. They arrive as uncommitted changes, and it still asks you before it
commits or pushes.

If you edit files in your project meanwhile, that's fine. Your changes are merged on top and tested again before
anything lands, and a file that changes in the last moment is never overwritten.

### Let the hub run the tests

Without a saved command, the merger runs your project's tests after every merge. It skips that only when the result is
exactly one worker's copy and that worker already ran them. It's quicker and safer when the hub does it, because then it
sees the exit code itself. If the merger reports no test run, it is asked again, and after three tries your agent decides
whether to take the result untested. You save the commands once per project, in a terminal:

```powershell
agent-hub workspaces add game C:\code\game
agent-hub workspaces set game prepareCommand "npm ci"
agent-hub workspaces set game testCommand "npm test"
```

`prepareCommand` is optional. It installs what a fresh copy needs, and runs again when a merge changes the list of packages.
See [Test commands](projects-and-remotes.md#test-commands) for what the hub does and doesn't do with them.

DeepSeek, Qwen and GLM can't start programs on Windows, so with such a worker you need a saved command. While one of the
`approvalGates` takes the shell away from helpers, nobody can test, and the hub doesn't run a saved command either. In both
cases the run says so before it starts, and your agent can only go on if it says on purpose that nobody will test.

### When your agent is asked

- A helper is stuck or has a question.
- Two rounds of fixes didn't solve a finding, or a part came back from the merge twice.
- The tests already fail before anything is merged.
- The run has used up its helper calls: 8 per part, plus 10 that are kept for the last steps.

Each question has a number and says which answers it understands. The other parts go on in the meantime.

A run stops when the chat closes, and nothing is lost. `parts_run` picks it up again, also from another chat once the
first one is gone. You can also go on in a terminal:

```powershell
agent-hub parts                  # list this project's runs (--all for every project, --json for JSON)
agent-hub parts run ID           # drive the run until it is ready or asks a question
agent-hub parts land ID          # bring a finished run into the project; asks y/N first, or pass --yes
agent-hub parts end ID --discard # delete the run and its copies
```

`parts run` prints a short line when the state changes. On an interactive terminal it asks each question and takes
the number of an offered answer or a free text; otherwise it prints the question and exits with code 3. Ctrl+C stops
it cleanly, and the run can be continued later, from a chat or here. The settings, helpers and gates are the ones of
a chat of the project, with the caller name the run started with. Only one chat or terminal drives a run at a time:
the lock in `state/driver` decides, and the other side says who holds it.

If landing stops halfway at a file that is locked or in the way, `parts_land` (or `agent-hub parts land ID`) picks it up
where it left off. `parts_end` with `discard: true` (or `agent-hub parts end ID --discard`) takes the landing back first
and then deletes the copies. A file that you changed meanwhile stays as it is, and you're told which one.

The copies lie in `.agent-hub/parts` in your home folder until `parts_end` deletes them. Old ones show up in
the [cleanup](update-manager.md).

The [review check](#review-check) knows what a run has audited and debloated, and doesn't ask for it again. As soon as
somebody changes one of those files, it counts as new work. The same goes for a file that already held other changes
when the run started, or that you edited meanwhile: the run's auditor didn't look at those, so `parts_land` names them.

### Is it worth switching on?

For small parts, not yet. We gave the same two tasks to both ways, three times each, on this project. A task had three or
four small features, and Claude Opus 5.6 was the architect with the Medium preset. All 12 results passed the project's
tests and a set of hidden tests. These are the medians of six runs each:

| | Without the switch | Run of parts |
| --- | --- | --- |
| Time | 18 min | 31 min |
| What the architect read and wrote (weighted tokens) | 346,000 | 378,000 |
| What everybody read and wrote (weighted tokens) | 1.8 million | 3.3 million |
| Helper calls | 3.5 | 11.5 |

Two things explain most of it. Your agent already starts workers side by side when every part has its own subfolder, as it
did here, or builds small parts by itself in a few minutes. So there was little waiting to save. And a run audits every part,
then all of them together, which takes time even when nothing is found.

We haven't tested large parts that keep a worker busy for a long time, or parts that share a folder, where workers without
copies have to take turns. That's where a run has the best chance to pay off. How we measured is under
[Comparing two ways of working](development.md#comparing-two-ways-of-working).

### The actions

These are actions of the [`pipeline` tool](#the-pipeline-tool). They only exist while the switch is on.

| Action | Does |
| --- | --- |
| `parts_start` | Takes `parts`, each with a `name`, a `task` and, if you like, `files` and `skills`. Checks every role first, then makes the copies. Returns `run_id` |
| `parts_run` | Works until there's a question or a result. Takes `answers` by question number, and `apply` with the numbers of the simplifications to take. A long wait becomes a job for `wait_jobs`. Cancelling it pauses the run |
| `parts_land` | Brings a finished run into the project |
| `parts_status` | Shows where every part is, or lists the project's runs without a `run_id` |
| `parts_end` | Gives up one `part`, or deletes the copies of the whole run. Work that never landed is only deleted with `discard: true`, which also takes back a landing that stopped halfway |

## Dynamic capacity and specialists

Worker counts are capacity, not a fixed number of agents that must start. A run creates up to `workerLimit` slots;
slots with no assignment are `unassigned`, not pending work. An explicit assignment, an acquired folder lock or a
report on an active slot counts as participation. Existing run records without `workerLimit` stay readable. The limit
falls back to the preset or the existing worker count, and a later folder lock can activate an unassigned slot. The
hub reports `workerLimit`, `activeWorkerIds`, `activeWorkerCount` and `unassignedWorkerIds` in `status`. Assignments
beyond the limit are refused before the run is written, and `submit_report` for an unassigned slot is refused with
`WORKER_UNASSIGNED`.

Every preset also carries routes for the `test-writer` and `debloater` roles. The Test Writer is optional, and the
Debloater runs after the auditor:

| Role | Setting key | Default route | Access |
| --- | --- | --- | --- |
| `test-writer` | `presetTestWriter` | DeepSeek Alibaba (`alibaba: true`), with effort `high` | Can edit when called without `read_only` |
| `debloater` | `presetDebloater` | DeepSeek Alibaba (`alibaba: true`), with effort `low` | Marked read-only. Call it with `read_only: true` unless editing is explicitly intended |

The `test-writer` route follows a `worker` override unless `presetTestWriter` is set separately. The `debloater`
route uses its own `presetDebloater` override and stays read-only. Both are dispatched with `ask_<agent>` and `role`
(see [Roles and handoffs](agents.md#roles-and-handoffs)). The [instruction for the agent](#what-the-agent-is-told)
contains these routes as calls, for example `ask_deepseek {"alibaba":true,"effort":"high"}`.

## Preflight

`pipeline {"action":"preflight","preset":"high"}` checks a preset's configured routes before any helper starts. It
uses the `preset` from the argument, or the saved preset when the argument is omitted; `"none"` checks the no-preset
error. It uses the currently saved role overrides and never starts agents, reads secrets or changes settings. Save new
routes with `set_preset` before checking them.

The result contains `ok` (true when there are no blockers), `preset`, `workerLimit`, `roles`, `warnings` and
`blockers`. Each role entry reports `role`, `settingKey`, `agent`, optional `model`, `effort`, `alibaba`, `provider`
and `profile`, `readOnly`, `available`, and `reasons` when unavailable. Blockers cover unknown or disabled agents,
commands missing from `PATH`, models or efforts the route does not support, roles that run read-only without a
no-edit mode, editing roles pointed at the read-only Gemini API reader, contradictory `alibaba` plus provider/model
selectors, and self-calls.

The orchestrator, architect and final judge may be the calling harness itself. That is a warning to do the role in
your own session. Fixed-model billboard shortcuts such as GLM and Qwen are checked using the arguments actually
dispatched. A billboard slot owned by the calling harness is a warning to submit that slot manually with `submit_note`,
not a blocker. Saved DSH provider/model routes produce a warning that they are checked when called. Invalid overrides
passed directly to the preflight function are ignored with a warning (invalid saved values are already treated as
unset). A `workerLimit` above `maxInFlight` warns that fewer calls can run at once. A read-only connection also warns
that editing roles cannot edit.

## Templates and preview

**Templates** at the top right of the Presets & Pipeline page sets the preset and all twelve role models in one step. In a
terminal:

```sh
node bin/hub.js presets templates                              # list them
node bin/hub.js presets import template:no-alibaba --dry-run   # see what would change
node bin/hub.js presets preview medium                         # who would run, without starting anyone
```

There are five: `standard-medium`, `small-change`, `no-gemini-api`, `no-alibaba` and `thorough-review`. They live in
`src/pipeline/templates.js`. `presets preview` shows, for each role, the agent, model, effort and access, whether it
can be called here, and about how many tokens of notes and skills it starts with. It then shows the order of the
steps. Your task and the files a helper reads come on top. Without a level, it uses the selected preset, and `--json`
prints the same as data.

## Portable presets

The CLI can export the selected preset and the 12 role overrides as a portable JSON file, then import it on another
machine. In a checkout, use `node bin/hub.js presets ...`; an installed copy exposes the same commands as
`agent-hub presets ...`.

```sh
node bin/hub.js presets export > my-presets.json
node bin/hub.js presets validate my-presets.json
node bin/hub.js presets import my-presets.json --dry-run
node bin/hub.js presets import my-presets.json --apply
node bin/hub.js presets validate https://example.com/team-preset.json
```

`validate` and `import` take a file, `template:ID` or an `https` link. A link must lead to a public address, may
redirect three times and may be 64 KiB. It is read once and never updated by itself. Look at the dry run before you
apply a preset from someone else: it chooses which agents get your code.

The version 1 document is plain JSON with exactly the top-level keys `version`, `preset` and `overrides`:

```json
{
  "version": 1,
  "preset": "medium",
  "overrides": {
    "worker": { "agent": "deepseek", "alibaba": true, "effort": "high" },
    "reader": null
  }
}
```

`preset` is `"low"`, `"medium"`, `"high"` or `null` (unset). `overrides` uses the 12 role keys `worker`, `reader`,
`auditor`, `orchestrator`, `architect`, `compiler`, `billboardGlm`, `billboardQwen`, `billboardOpus`,
`billboardNeon`, `testWriter` and `debloater`. Omitted roles are read as `null`. Each value is `null` (preset default)
or an object with `agent` and optionally `model`, `effort`, `alibaba`, `provider` and `profile`. In
`local/harness-hub.json` these roles correspond to `presetWorker`, `presetReader`, `presetAuditor`,
`presetOrchestrator`, `presetArchitect`, `presetCompiler`, `presetBillboardGlm`, `presetBillboardQwen`,
`presetBillboardOpus`, `presetBillboardNeon`, `presetTestWriter` and `presetDebloater`.

- Export (`exportPortablePreset`, `formatPortablePreset` in `src/pipeline/portable.js`) prints readable JSON with
  every role key present. The same settings always give the same text. Display `label`s are local-only and stripped. A
  `testWriter` override that only inherits the worker stays `null` in the file, so an import keeps inheriting the
  worker instead of baking in the exporter's current worker route.
- Validate (`parsePortablePreset` plus `previewPresetImport`) checks the file against the current settings and config,
  prints the preview and writes nothing. It exits 1 when the document is invalid or blocked. The preview runs
  preflight whenever `preset` is non-null, so a blocked route stops the import. `null` unsets the preset without
  preflight.
- Import needs exactly one explicit flag. `--dry-run` previews changes, warnings and blockers and never writes.
  `--apply` is the only form that saves. It previews first, then re-reads settings and refuses if they changed
  between preview and save. In that case nothing is written; retry. Passing neither flag or both flags exits 2.
- When it is applied, only `preset` and the 12 role override keys are written, in one atomic settings update.
  Unrelated preferences in `local/harness-hub.json` are left untouched. A document with no changes still reports
  success without rewriting. No other program can save between the check for changed settings and the saving, so
  nobody's change is lost.
- What is rejected: documents over 64 KiB (`MAX_PORTABLE_PRESET_BYTES`), any version other than 1, unknown top-level
  keys, unknown roles, unknown override keys, `label` (labels stay local and must be set again after an import), wrong
  shapes or types, and model or text values that look like scripts, URLs, environment references or paths.
  You're told what is wrong, and your settings stay as they are. In code, `parsePortablePreset` returns
  `{ok: true, document}` or `{ok: false, error}` and never throws, and `exportPortablePreset` throws when the saved
  settings are damaged.

The module also exports `PORTABLE_PRESET_VERSION` (1), `MAX_PORTABLE_PRESET_BYTES` (65536), `PORTABLE_OVERRIDE_KEYS`
(`agent`, `model`, `effort`, `alibaba`, `provider`, `profile`), `previewPresetImport`, `sameSettings` and
`formatPortablePreview`, all re-exported from `src/pipeline/index.js`.

## High preset pipeline

The High preset runs one branch with several model families and no `git worktree` overhead. Workers edit disjoint
folders in the same working tree. A blind billboard reviews the result before a final judge acts.

| Role | Model | Count | Notes |
| --- | --- | --- | --- |
| Orchestrator | Normal Claude, with `ultracode` off | 1 | Keeps the single-branch run coordinated |
| Architect / Planner | GPT-6.3 Astra (temporary), then Opus (`xhigh`) | 1 | Plans the task first, then locks the implementation directories |
| Implementation | Alibaba DeepSeek workers | Up to 6 as needed | Non-overlapping folder locks, each with its `report.md` and `scratch/` |
| Compiler / Gate | Gemini Helium (`high`) | 1 | Checks worker reports against the raw `combined.diff` and test output, then writes `compiled_brief.md` |
| Blind Billboard | GLM-5.4, Qwen4-Max, Opus (`xhigh`), Neon (`high`) | 4 | Panel slots that read in isolation |
| Final Judge | Opus (`xhigh`) | 1 | Unlocks the billboard only after all 4 slots lock. Reconciles `accept` / `reject` / `defer` and dispatches blocking patches |
| Debloater | Alibaba DeepSeek (`low`) | 1 | A read-only pass over the approved change, before the push |

The optional Test Writer route is available in High runs as well. It is dispatched through `ask_*` with its role
rather than being a pipeline stage.

## Execution flow

1. Plan & Lock: the architect writes `task_spec.md` and records non-overlapping folder locks in `locks.json`. The
   locks keep parallel workers out of each other's folders.
2. Parallel Implementation: up to six Alibaba DeepSeek workers as needed edit their locked folders. Each one keeps
   `worker_NN/report.md` and its own `worker_NN/scratch/` folder, heartbeats its locks while it works and releases
   them when done.
3. Compile Brief & Check Ground Truth: Gemini Helium (`high`) acts as compiler and gate. It checks each worker report
   against the raw `combined.diff` and test output, then writes `compiled_brief.md`.
4. Post Blind Billboard Reviews: four read-isolated panel slots review the run context through `ask_panel` with
   `blind_billboard`. Each slot writes its own `billboard/note_*.md` and cannot read another slot's note.
5. Reconcile Verdict & Dispatch Patches: after all four slots lock (submit their notes), Opus (`xhigh`) as Final
   Judge unlocks the billboard and reads every note. It reconciles the `accept` / `reject` / `defer` verdicts into
   `billboard/final_verdict.md` and dispatches blocking patches.
6. Debloat: a verdict with `approve_push` moves the run to `debloat`. The debloater reviews the approved change, the
   architect applies what is worth it, and `submit_debloat` records the result in `debloat.md`. When files changed, it
   needs the checks that ran afterwards, each with its command and exit code 0, because no reviewer sees those edits.
7. Re-Verify & Push: the run is `ready_to_push`. Patches are re-verified against the raw diff, tests and reports
   before pushing. Patching is capped at **2 patch cycles**; after that the run escalates to the user instead of
   looping. A completed run takes no new verdict (`RUN_COMPLETED`). Start a patch cycle or a new run instead. Runs
   started before the debloat step existed go from the verdict straight to `ready_to_push`, and Harness Hub leaves
   that step out.

## Workspace layout

Each run keeps its state under `temporary/run_01/`; later runs use `run_02`, `run_03` and so on:

```text
temporary/run_01/
  run.json
  task_spec.md
  locks.json
  combined.diff
  compiled_brief.md
  worker_01/report.md
  worker_01/scratch/
  ...
  worker_06/report.md
  worker_06/scratch/
  billboard/note_glm.md
  billboard/note_qwen.md
  billboard/note_neon.md
  billboard/note_opus.md
  billboard/final_verdict.md
  debloat.md
```

- `run.json` holds the run state: the current stage, patch cycle, worker status and billboard slot status.
- `task_spec.md` is the agreed plan from Plan & Lock.
- `locks.json` holds the non-overlapping folder locks, with TTLs and heartbeats.
- `combined.diff` is the raw diff generated with `src/safe-git.js`. It is the ground truth for the compiler and the
  billboard.
- `compiled_brief.md` is the gate's brief built from worker reports, the raw diff and test output.
- `worker_01` to `worker_06` hold each worker's `report.md` plus its private `scratch/` folder.
- `billboard/` holds the four slot notes plus the judge's `final_verdict.md`.
- `debloat.md` says what the debloat step removed, or that nothing needed it.

Agent Hub's own `.gitignore` includes `temporary/`. Add `temporary/` to `.gitignore` in any external target project as
well, so run artifacts stay local and out of Git. `src/safe-git.js` also excludes `temporary/` and sensitive files
when it captures `combined.diff`.

While a Blind Billboard is locked (`< 4/4`), its notes wait in a vault outside your project: `run/pipeline-vault` in the hub's
folder, or `.agent-hub/pipeline-vault` in your home folder when the hub's folder lies in the project. They are copied into
`temporary/<runId>/billboard/note_*.md` only once all four slots lock. A vault that nobody has written to for 30 days is
removed when the next one is made.

## Guardrails

Four rules are built into the pipeline server. They do not depend on a prompt being followed:

1. Stale-lock timeout: locks in `locks.json` have a TTL and a heartbeat. When a crashed or hung worker's TTL expires,
   its lock is released automatically, so a run does not stay blocked on a dead worker.
2. Diff over prose: the compiler and reviewers never receive only `compiled_brief.md`. The hub requires the raw
   `combined.diff`, generated through `src/safe-git.js`, so claims can always be checked against the actual change.
3. Enforced blindness at the tool layer: reading `billboard/note_*.md` is blocked until all four slots have locked
   in. The tools enforce the rule, not the prompt.
4. Findings need proof, and the patch loop has a 2-cycle cap. Each finding needs a file, a line range and a concrete
   failure path. The patch loop stops after two cycles and escalates to the user instead of continuing.

## The pipeline tool

`pipeline` is a full-mode tool at depth zero. Helpers do not get it. Its actions are:

| Action | Does |
| --- | --- |
| `preset_info` | Shows the available presets, the current preset, and each preset's roster, role settings and fresh guide |
| `set_preset` | Chooses `"low"`, `"medium"`, `"high"` or clears the preset (`"none"` -> `null`). It can also override role models: `worker`, `auditor`, `reader` (dedicated reader), `architect`, `orchestrator`, `compiler`, `test_writer`, `debloater`, and the four High Blind Billboard slots (`billboard_glm`, `billboard_qwen`, `billboard_opus`, `billboard_neon`). Pass `"default"` for any role to reset it. Saved in `local/harness-hub.json` |
| `preflight` | Checks the configured routes for a preset and its saved overrides without starting agents. Returns `ok`, `preset`, `workerLimit`, `roles`, `warnings` and `blockers` |
| `init` | Creates a run workspace and its starting files under `temporary/run_NN/`. Slots with no assignment start `unassigned` |
| `status` | Shows where a run stands: its stage, `workerLimit`, `activeWorkerIds`, `activeWorkerCount`, `unassignedWorkerIds`, worker reports, locks, billboard slots and patch cycle |
| `list` | Lists the runs the hub knows about |
| `lock_acquire` | Locks a folder for a worker |
| `lock_heartbeat` | Refreshes the TTL of a held lock |
| `lock_release` | Releases a lock that is held |
| `lock_list` | Lists the held locks and how much of their TTL remains |
| `submit_report` | Records a worker's `report.md` and changed files. For an unassigned slot it is refused with `WORKER_UNASSIGNED` |
| `compile` | Captures the authoritative raw `combined.diff` with `src/safe-git.js`, leaving out `temporary/` and sensitive files. Writes `compiled_brief.md` and moves the run to `billboard` |
| `billboard_context` | Returns the read-only context for a single billboard slot |
| `submit_note` | Records the note for one billboard slot |
| `read_billboard` | Returns all billboard notes after all four slots have locked in. Before that it is blocked |
| `submit_verdict` | Records the Final Judge's verdict and list of blocking patches. With `approve_push`, the run moves on to `debloat` |
| `submit_debloat` | Records the debloat step (`summary`, and `files_touched` with passing `commands` when files changed), then clears the push |
| `start_patch_cycle` | Starts a patch cycle. Once the 2-cycle cap is reached, it is refused |
| `parts_start`, `parts_run`, `parts_land`, `parts_status`, `parts_end` | A [run of parts](#runs-of-parts). Only while `workerChain` is switched on |

## Blind billboard panels

For the High preset pipeline, `ask_panel` accepts the optional `blind_billboard` and `run_id` parameters. With
`blind_billboard: true` and a run's `run_id`, the panel runs the four read-isolated slots (GLM-5.4, Qwen4-Max,
Opus `xhigh` and Neon `high`) against the run context, and each slot returns its own note. Slots never see each
other's notes. Any saved `presetBillboard*` slot overrides in `local/harness-hub.json` are respected, and unset slots
keep their default model. The hub enforces this at the tool layer. Reading `billboard/note_*.md` stays blocked until
all four slots lock in, whether the caller uses `ask_panel` or the `pipeline` tool. See [Panels](agents.md#panels) for
ordinary panels. Blind slots answer only with their dedicated reviewer JSON (`summary` plus `findings`). The generic
role-contract and handoff block is not injected into a blind review. When a slot belongs to the calling harness, the
caller submits that slot manually with `pipeline {"action":"submit_note"}`.

## Presets and runs in Harness Hub

The Harness Hub window shows the presets and the pipeline run next to your chats and helpers:

- **None**, **Low**, **Medium** and **High** in the top bar choose the preset. It's the `preset` value in
  `local/harness-hub.json`. It decides how many helpers take part, not how hard they think, and it counts from your very
  next prompt in Claude Code, Codex and Antigravity. Work that is under way goes on as it is.
- **Presets & Pipeline** in the sidebar shows the four choices as teams, so you see who would work for you. Below them,
  **Who does what** lists every role with its job and its model: architect, reader, implementor, auditor, test writer and
  debloater, and for High also the orchestrator, the compiler, the four reviewers and the final judge.
- Choose another model or effort for a role right in that list. What you choose counts for every preset, and the
  auditor's model is also the final judge's in High. Each list starts with the default, such as
  "Default: DeepSeek Alibaba · high", so you know what you go back to. An arrow next to a role puts its default back, and
  **Reset all** does it for every role. The model pickers let you search models from your agents (`list_models`,
  `GET /models`) or type a custom model ID directly; **Refresh models** asks them again, and **Copy preset** copies the
  current preset as JSON.
- **Templates** at the top right are ready-made choices of preset and models.
- **Pipeline** on the same page follows a run of High: which step it's at, who works in which locked folder, what each
  reviewer handed in, the verdict and the round of fixes. With several runs, you choose which one to show.
- You can search the cards and filter them by role. When you drag a card or move it with the arrow keys, thin lines show
  when it's in line with another one. Hold Alt while you drag to turn that off, or Shift to move in steps of 20 pixels.
- The last line of a card names the program that runs it. Programs without a chat or helper are listed in the sidebar
  under **Other AI programs**. See [Harness Hub](agents.md#other-ai-programs).
- **Updates** in the Settings has **Check for updates** and **Restart**. Harness Hub looks for a new version on GitHub when
  it opens (`GET /update`). When there is one, you can install it there or at the bottom of the sidebar (`POST /update`).
- Press `?` to see the keyboard shortcuts.
