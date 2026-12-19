# Pipeline and operation presets

Operation Presets choose the orchestration scale and roster for a task. They are not thinking effort: `effort` still
sets the reasoning effort of each model call, while the preset only selects who works, how many workers run and how
reviews are gathered. No preset is set by default. The user chooses `low`, `medium`, `high`, or leaves the preset
unset. The choice is saved as `preset` in `local/harness-hub.json` (`null` while unset; see
[configuration](configuration.md#harness-hub-settings)).

- [Operation presets](#operation-presets)
- [High preset pipeline](#high-preset-pipeline)
- [Execution flow](#execution-flow)
- [Workspace layout](#workspace-layout)
- [Guardrails](#guardrails)
- [The pipeline tool](#the-pipeline-tool)
- [Blind billboard panels](#blind-billboard-panels)
- [Harness Hub GUI controls](#harness-hub-gui-controls)

## Operation presets

| Preset | Roster |
| --- | --- |
| `low` | 1 Architect (the user's active harness), 2 Alibaba DeepSeek implementor workers, 1 reader (Gemini / Helium), 1 auditor (GPT-6.3 Astra) |
| `medium` | 1 Architect (the user's active harness), 6 Alibaba DeepSeek implementor workers, 1 reader (Gemini / Helium), 1 auditor (GPT-6.3 Astra) |
| `high` | Single-branch, multi-model DevOps pipeline with a blind billboard and an Opus judge, described below |

No preset is chosen until the user picks one. Leaving `preset` unset keeps the ordinary manual workflow without a
preset roster. A preset only records the orchestration scale: the architect is still the user's active harness, and it
starts the readers, workers and auditors the preset describes.

- **Low** is for small, focused tasks: one architect, two Alibaba DeepSeek implementor workers, one read-only
  Gemini / Helium reader and one GPT-6.3 Astra auditor.
- **Medium** is for standard feature work: the same architect, reader and auditor, with six Alibaba DeepSeek
  implementor workers divided by area.
- **High** runs the single-branch, multi-model DevOps pipeline below. It avoids `git worktree` overhead: all workers
  edit one branch, and non-overlapping folder locks keep them apart.

## High preset pipeline

The High preset runs one branch with several model families and no `git worktree` overhead. Workers edit disjoint
folders in the same working tree, and a blind billboard reviews the result before a final judge acts.

| Role | Model | Count | Notes |
| --- | --- | --- | --- |
| Orchestrator | Normal Claude (`ultracode` off) | 1 | Coordinates the single-branch run |
| Architect / Planner | GPT-6.3 Astra temporary, then Opus 5.5 (`xhigh`) | 1 | Plans the task, then locks the implementation directories |
| Implementation | Alibaba DeepSeek workers | 6 | Non-overlapping folder locks, each with `report.md` and `scratch/` |
| Compiler / Gate | Gemini Helium (`high`) | 1 | Checks worker reports against raw `combined.diff` and test output, then writes `compiled_brief.md` |
| Blind Billboard | GLM-5.4, Qwen4-Max, Opus 5.5 (`xhigh`), Neon (`high`) | 4 | Read-isolated panel slots |
| Final Judge | Opus 5.5 (`xhigh`) | 1 | Unlocks the billboard only after all 4 slots lock, reconciles `accept` / `reject` / `defer`, and dispatches blocking patches |

## Execution flow

1. **Plan & Lock.** The architect writes `task_spec.md` and records non-overlapping folder locks in `locks.json`.
   Locks keep parallel workers out of each other's folders.
2. **Parallel Implementation.** Up to six Alibaba DeepSeek workers edit their locked folders. Each maintains
   `worker_NN/report.md` and its own `worker_NN/scratch/` folder, heartbeats its locks while working and releases
   them when done.
3. **Compile Brief & Check Ground Truth.** Gemini Helium (`high`) acts as compiler and gate: it checks each worker
   report against the raw `combined.diff` and test output, then writes `compiled_brief.md`.
4. **Post Blind Billboard Reviews.** Four read-isolated panel slots review the run context through
   `ask_panel` with `blind_billboard`. Each slot writes its own `billboard/note_*.md` and cannot read another slot's
   note.
5. **Reconcile Verdict & Dispatch Patches.** After all four slots lock (submit their notes), Opus 5.5 (`xhigh`) as
   Final Judge unlocks the billboard, reads every note, reconciles the `accept` / `reject` / `defer` verdicts into
   `billboard/final_verdict.md` and dispatches blocking patches.
6. **Re-Verify & Push.** Patches are re-verified against the raw diff, tests and reports before pushing. Patching is
   capped at **2 patch cycles**; after that the run escalates to the user instead of looping.

## Workspace layout

Each run keeps its state under `temporary/run_01/` (later runs use `run_02`, `run_03` and so on):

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
```

- `run.json` holds the run state: current stage, patch cycle, worker status and billboard slot status.
- `task_spec.md` is the agreed plan from Plan & Lock.
- `locks.json` holds the non-overlapping folder locks, with TTLs and heartbeats.
- `combined.diff` is the raw diff generated with `src/safe-git.js`; it is the ground truth for the compiler and the
  billboard.
- `compiled_brief.md` is the gate's brief built from worker reports, the raw diff and test output.
- `worker_01` to `worker_06` hold each worker's `report.md` plus its private `scratch/` folder.
- `billboard/` holds the four slot notes plus the judge's `final_verdict.md`.

Agent Hub's own `.gitignore` includes `temporary/`. Add `temporary/` to `.gitignore` in any external target project as well so run artifacts stay local and out of Git; `src/safe-git.js` also excludes `temporary/` and sensitive files when capturing `combined.diff`. While a Blind Billboard is locked (`< 4/4`), notes are sealed in the hub's isolated vault directory outside the project workspace and materialized into `temporary/<runId>/billboard/note_*.md` only once all four slots lock.

## Guardrails

Four rules are built into the pipeline server and do not depend on a prompt being followed:

1. **Stale-lock timeout.** Locks in `locks.json` have a TTL and a heartbeat. A crashed or hung worker's lock is
   released automatically after its TTL expires, so a run does not stay blocked on a dead worker.
2. **Diff over prose.** The compiler and reviewers never receive only `compiled_brief.md`. The hub requires the raw
   `combined.diff`, generated through `src/safe-git.js`, so claims can always be checked against the actual change.
3. **Enforced blindness at the tool layer.** Reading `billboard/note_*.md` is blocked until all four slots have
   locked in. The rule is enforced by the tools, not left to the prompt.
4. **Evidence-gated findings and a 2-cycle cap.** Findings need a file, a line range and a concrete failure path.
   The patch loop stops after two cycles and escalates to the user instead of continuing.

## The pipeline tool

`pipeline` is a full-mode tool at depth zero. Helpers do not get it. Actions:

| Action | Does |
| --- | --- |
| `preset_info` | Shows the available presets, the current preset and each preset's roster |
| `set_preset` | Chooses `"low"`, `"medium"`, `"high"` or clears the preset (`"none"` -> `null`), and optionally overrides role models: `worker`, `auditor`, `reader` (dedicated reader), `architect`, `orchestrator`, `compiler`, and the four High Blind Billboard slots (`billboard_glm`, `billboard_qwen`, `billboard_opus`, `billboard_neon`). Pass `"default"` for any role to reset it. Saved in `local/harness-hub.json` |
| `init` | Creates a run workspace and its starting files under `temporary/run_NN/` |
| `status` | Shows a run's stage, worker reports, locks, billboard slots and patch cycle |
| `list` | Lists known runs |
| `lock_acquire` | Takes a folder lock for a worker |
| `lock_heartbeat` | Refreshes a held lock's TTL |
| `lock_release` | Releases a held lock |
| `lock_list` | Lists held locks and their remaining TTLs |
| `submit_report` | Records a worker's `report.md` and changed files |
| `compile` | Captures the authoritative raw `combined.diff` via `src/safe-git.js` (excluding `temporary/` and sensitive files), writes `compiled_brief.md`, and advances the run to `billboard` |
| `billboard_context` | Returns the read-only context for one billboard slot |
| `submit_note` | Records one billboard slot's note |
| `read_billboard` | Returns all billboard notes after all four slots have locked in; blocked before that |
| `submit_verdict` | Records the Final Judge's verdict and blocking patch list |
| `start_patch_cycle` | Starts a patch cycle; refused once the 2-cycle cap is reached |

## Blind billboard panels

For the High preset pipeline, `ask_panel` accepts the optional `blind_billboard` and `run_id` parameters. With
`blind_billboard: true` and a run's `run_id`, the panel runs the four read-isolated slots (GLM-5.4, Qwen4-Max,
Opus 5.5 `xhigh` and Neon `high`) against the run context, and each slot returns its own note. Slots never see each
other's notes. Any saved `presetBillboard*` slot overrides in `local/harness-hub.json` are respected; unset slots keep
their default model. The hub enforces this at the tool layer: reading `billboard/note_*.md` stays blocked until all
four slots lock in, whether the caller uses `ask_panel` or the `pipeline` tool. See
[Panels](agents.md#panels) for ordinary panels.

## Harness Hub GUI controls

The Harness Hub window exposes the presets and the pipeline run alongside the usual agent tree:

- **Topbar Preset Switcher.** Choose Low, Medium or High, or leave the operation preset unset. The choice is the same
  `preset` value saved in `local/harness-hub.json`, controls orchestration scale rather than thinking effort, and takes
  effect on your very next prompt in Claude Code, Codex and Antigravity without interrupting in-flight tasks.
- **Presets & Pipeline view.** Shows the selected preset's roster, **Preset Role Models** with dedicated **Preferred
  Worker**, **Preferred Reader** and **Preferred Auditor** model/effort selectors plus customizable **Architect**,
  **Orchestrator**, **Compiler / Gate** and all four **Blind Billboard** slots—each showing the active preset's model
  and thinking effort inline on its `Preset default (<model · effort>)` option and populated automatically via
  `list_models` (`GET /models`, with on-demand refresh), with per-role **Reset** and **Reset all** actions—and the
  active pipeline run: stage, worker locks, compiled brief, billboard slots, verdict and patch cycle.
- **Canvas search, role filters and alignment guides.** Search node text and filter nodes by role (`reader`, `planner`,
  `implementor`, `auditor`, panel) to find helpers in a busy tree. Dragging or arrow-nudging a node shows positioning
  guide lines and tick marks for edge/center alignment against neighboring nodes (`Alt+drag` bypasses snapping;
  `Shift+drag` snaps to the 20 px grid).
- **App & Updates (Settings & sidebar).** Harness Hub checks GitHub releases on launch (`GET /update`). Settings
  includes an **App & Updates** section with a **Check for updates** action and a **Restart** button (`POST /restart`).
  When a newer release is available, an **Update & Restart** button (`POST /update`) appears in both Settings and the
  sidebar footer.
- **HUD.** Shows live overview counters on the canvas for the tree's calls and helpers.
- **Inspector.** Resize the inspector, filter its steps, and move between sibling calls without returning to the
  canvas.
- **`?` shortcuts modal.** Press `?` to open the list of keyboard shortcuts.
