# Change log

What is new, changed and fixed in each version of Agent Hub, newest first.

## Unreleased

### New

- **Agents follow the preset you chose.** Low and Medium now give every chat a short instruction instead of a list of
  names: the preset is your permission, so the agent does not ask again, and after changing code it runs the auditor,
  fixes what was found and then runs the debloater, each with the exact call to use. What you say in the chat still wins.
  See [What the agent is told](docs/pipeline.md#what-the-agent-is-told).
- **A check before the agent stops.** When code changed under Low or Medium and the audit or debloat step is missing, the
  hub sends the agent back once with the missing call. Small edits, documentation and lock files do not count. Turn it
  off with `"reviewCheck": false` in `agents.config.json`. See [Review check](docs/pipeline.md#review-check).
- **Reviewers get the changes.** A call with `role: "auditor"` or `"debloater"` now carries the diff of the folder,
  including commits made since the work began. Before, a read-only helper that may not run commands, such as
  Antigravity, saw only the finished files.
- **Harness Hub shows the review of a chat**: audit and debloat step done, missing or skipped.

### Changed

- The call log also records the role, preset and chat of a call, and for reviewers how many changed files they were given.

### Fixed

- **The preset came one prompt late in Claude Code.** Its reminder ran as a background hook, whose text Claude Code
  delivers with the next prompt. A changed preset therefore started to work only one message later.
- The preset named your own agent as auditor or debloater when you had saved it for that role, although the hub cannot
  call it. It now tells the agent to do that step itself.

### Upgrading

- Update with the manager, or run `npm run setup:skills` in a checkout, so that the hooks are registered again, then
  restart your apps. Codex asks you to trust the changed Stop hook: open `/hooks`. Until then the review check stays off.

## 0.9.1 (2026-12-22)

### Changed

- **Faster search in large projects.** The native addon lists a project's files about six times as fast on Windows, so a
  refresh takes about a third less time. Helpers on Windows now watch their folder and compare it with the index again
  only after a change, which makes `find_symbol` and `file_outline` answer in about 10 ms instead of 400 ms here.
  Scoring names in `hybrid_search` takes a third of the time it did.
- **Less work in the background.** A new chat starts the daily look for updates only when it is due, and checking whether
  an agent is installed starts no program any more. The native window draws its background dots with less work.
- **`find_symbol` names the kinds there are** when you ask for one that does not exist, instead of finding nothing.

### Fixed

- **Programs in a project folder.** On Windows a project with its own `codex.cmd`, `ssh.exe` or similar could have it
  started in place of the real one. The hub now starts agents and remotes by their full path.
- **Harness Hub.** A helper that went quiet and came back no longer stays "stopped" on the page, the end of a chat's last
  call is no longer lost when the window was away for a moment, a very large update no longer leaves a gap in a helper's steps,
  and a setting that could not be saved goes back to what it was.
- **Helper calls.** Very long output is stopped instead of ending the whole hub, a Codex turn without an answer is reported
  as such, and an agent whose output the hub could not read is no longer taken for one that did nothing. Panels refuse a
  time limit they cannot use. Other files in the `locks` folder no longer take up a place for a call.
- **Triggers, jobs and notifications.** Two `agent-hub serve` that start together no longer both run the triggers, a file
  that Windows holds for a moment no longer loses a job or the state of the triggers, and notifications also work with a time
  limit such as 1.2345 seconds.
- **Search.** Deeply nested code no longer stops the JavaScript reader, and a file that cannot be opened no longer ends
  the whole search. `file_outline` shows members that share a line next to each other, and `changed_symbols` says when it
  did not look at every changed file.
- **`inspect_file`** no longer calls long Chinese, Japanese or emoji texts binary, and reads UTF-16 in both byte orders.
- **Installing and updating.** Settings files that start with a byte order mark, and other ways to write an empty DeepSeek
  profile, are accepted. A crash can no longer leave a lock that blocks every later update. A folder name that hook
  commands cannot hold stops only the agents that need such a command. Removing the Start menu app can be repeated when
  one of its files is in use.
- **Presets.** Worker folders that differ only in upper and lower case count as the same on macOS too.
- **Guides.** Canceling a job is `DELETE /v1/work/ID`, and the guide now says which addresses may use plain `http` and how
  to put back a job that a closed chat still holds.

### Upgrading

- Restart your apps and the Harness Hub window so that they load the new version.

## 0.9.0 (2026-12-22)

### New

- **Work from other programs.** Programs on this computer can hand jobs to your agents through `agent-hub serve`
  (`/v1/work`) or `agent-hub work add`, and read the answers there. A job that names an agent is answered read-only; one
  without waits until a chat takes it. See [Work queue](docs/automation.md#work-queue).
- **Triggers** start a job at set times, after files changed, after a branch moved, or when GitHub or another program sends
  a signed web hook. They run while `agent-hub serve` is open. See [Triggers](docs/automation.md#triggers).
- **Connections and notifications.** `agent-hub connections` lets your chats call a program you choose, within the paths
  you allow, and sends a message to Slack, Discord or your own program when a job is done. Keys stay in environment
  variables. See [Connections](docs/automation.md#connections).
- **Workspaces.** Give a project folder its own default models, limits and approval gates, and ask one question in several
  projects at once with `agent-hub workspaces run`. See [Workspaces](docs/projects-and-remotes.md#workspaces).
- **Remotes.** `agent-hub remotes ask` asks the Agent Hub on another computer over `ssh`, in WSL or in a container.
  Nothing is opened to the network. See [Remotes](docs/projects-and-remotes.md#remotes).
- **History, replay and undo (off by default).** `agent-hub history on` keeps helper calls. Compare two, ask one again with
  another agent, or put back the files that an editing call changed. See [History](docs/history.md).
- **Plugins.** A folder with skills, roles, file formats and presets that you can add and share. It holds no code, and
  changed content stays off until you enable it again. See [Plugins](docs/plugins.md).
- **`inspect_file` and `agent-hub inspect`** show what is inside archives, Office files, databases, programs, media and
  game files such as Unreal and Quake PAK, Unity bundles, Valve VPK and Doom WAD. They only read. See
  [Looking inside other files](docs/file-parsers.md).
- **A `language-notes` skill** with a short page for each of 14 languages. An agent loads only the page it needs, with
  `get_skills {"names":["language-notes/rust"]}`.
- **Harness Hub in the Start menu.** **Add to Start menu** in the manager, or `agent-hub app install`, now adds
  **Harness Hub** itself (Windows). Pin it to the taskbar: the window that opens with your first chat uses the same
  button. **Manage Agent Hub** in its sidebar opens the manager in its own window, and when Harness Hub cannot start,
  the entry opens the manager so you can repair it.
- **A debloater in every preset.** Low, Medium and High now end with a read-only Debloater that runs after the auditor
  and looks for dead code, duplication and repeated work. In a High run an approved verdict moves on to a new
  **Debloat** step; `pipeline {"action":"submit_debloat"}` records it and clears the push, and asks for passing checks
  when the step changed files. Choose another agent with the **Debloater** role in Presets & Pipeline.
- **A canvas that follows the window.** Chats and helpers go into the rows that show them largest in the window you have:
  side by side in a wide one, below each other in a narrow one. They stay where they are until another arrangement is
  clearly better, and selecting a node never moves them. The automatic view keeps them clear of the small map and the
  status bar.
- **A new `debloating` skill**, and stronger `programming-principles`, `testing` and `auditing` skills. `testing` now
  says when to use fuzz, property-based, mutation, fault injection and ten other kinds of tests, and how.
- **A terminal in the Harness Hub window.** The native window has a **Terminal** page with your own shell. Its programs
  keep running while you look at another page, and the window asks before it restarts or updates with one open.
- **Fallback agents (off by default).** `readOnlyFallback` and `editFallback` in `agents.config.json` name agents to ask
  when another one has reached its limit, is overloaded, or is not signed in or installed. The answer says who gave it.
  An editing call moves only when the first agent had not started its work and no earlier conversation is needed. See
  [Fallback agents](docs/configuration.md#fallback-agents).
- **Gates for single actions.** `approvalGates` can now switch off deleting files (`delete`), network access (`network`)
  and contact with Git servers (`push`) for helpers that edit. A guard rail, not a sandbox: see
  [Approval gates](docs/configuration.md#approval-gates).
- **`agent-hub serve`**: an endpoint for programs that speak the OpenAI format. It answers on this computer only, needs a
  key and is always read-only. See [OpenAI-compatible endpoint](docs/openai-endpoint.md).
- **Preset templates and preview.** Start from one of five ready-made presets on the Presets & Pipeline page or with
  `presets import template:ID`. `presets preview` shows who would run, and `presets import` also takes an `https` link.
- **Your settings survive updates.** When you changed `agents.config.json`, an update now joins your changes with the new
  version's instead of leaving an `agents.config.json.new` to compare. Your values win, and your old file is kept.
- **`agent-hub autoupdate on`** (off by default) updates the agent apps that are connected to the hub once a day when
  Harness Hub opens. Open apps are left alone.
- **`agent-hub stats --computer`** counts the tool calls in the chat logs of Claude Code, Codex, Antigravity and DeepSeek
  Harness on this computer: names only, nothing is stored or sent.
- **Dry runs say more:** about how many tokens a call starts with, files that the task names, and switched-off actions.
- **`agent-hub clients update [ID...]`** updates the installed agent command-line tools, with `--dry-run` to see the
  commands first.
- **More checks in `agent-hub doctor`**, among them Ollama and LM Studio with the models they offer, and
  **`agent-hub cleanup`** also offers old temporary folders that stopped helpers left behind.

### Changed

- The Start menu entry **Agent Hub Manager** from 0.8.0 becomes **Harness Hub** with the first update or repair. A pinned
  Agent Hub Manager keeps working and opens the manager.
- The preset guide that every chat gets names the route of each role, such as `claude / opus (xhigh)`, instead of the
  label you gave it.
- Panel answers and the prompt of the blind billboard review use headings with a random mark, so that text in an answer or
  a diff cannot pass for another section. [Prompt safety](docs/prompt-safety.md) lists everything the hub puts into prompts.
- `submit_verdict` with `approve_push` leads a new High run to `debloat` instead of `ready_to_push`. Runs that were
  started before keep the old order.

### Fixed

- The tests of the native search addon no longer leave folders in the temporary folder on Windows.
- A High run that is already cleared for the push no longer accepts another verdict (`RUN_COMPLETED`). Start a patch
  cycle to change and review it again.

### Upgrading

- Restart your agent apps and the Harness Hub window after updating.
- If you edited `agents.config.json`, compare it with `agents.config.json.new` once more after this update. From the next
  update on, the two are joined for you.

## 0.8.0 (2026-12-21)

### New

- **Tabs on the Harness Hub canvas.** **All**, **MCP native**, **Foreign AI** and **Unknown** above the canvas choose
  which AI processes you see, each with its count. Click a tab for just that kind; tick its box or Ctrl+click to
  combine kinds. The chats and their helpers belong to **MCP native**. The choice is remembered, and the browser page
  and the native window share it.
- **Agent Hub Manager as a Windows app.** **Add to Start menu** in the manager, or `agent-hub app install`, adds an
  **Agent Hub Manager** entry that opens the manager in a window of its own. Pin it to the taskbar and start it
  whenever you like. It stays at the same place through updates; `agent-hub app remove` takes it away.
- **Open the manager with your agent apps.** Turn on **Open this manager when an agent app starts** in the manager, or
  run `agent-hub autolaunch on`. The manager opens once per start of Claude, Codex, DeepSeek or Antigravity, not once
  per chat, and not when it is already open. It is off until you turn it on.
- **Test Writer and Debloater roles.** `ask_<agent>` and `ask_panel` accept `role: "test-writer"` and
  `role: "debloater"` (CLI `--role` accepts them too), and the Harness Hub shows their labels and role filters.
  CLI helpers get focused role contracts: Test Writer adds or updates focused regression tests when the call is not
  read-only (it returns a test plan when read-only); Debloater finds dead code, duplication and unnecessary
  complexity and defaults to read-only unless the caller explicitly grants editing. A role never overrides
  `read_only`, folder locks or the normal guards.
- **Structured handoffs (version 1).** Auditor, Test Writer and Debloater answers end with a compact JSON handoff:
  `{"version":1,"requestedRole":"none"|"test-writer"|"debloater","findings":[{"location":"relative/path:line","severity":"blocking"|"major"|"minor"|"nit","issue":"...","action":"...","evidence":"..."}]}`.
  `src/handoff.js` validates the exact keys, relative `file:line` locations, severities, single-line text limits, at
  most 100 findings and 32 KiB. Read-only helpers have no `ask_*` tools: they request a follow-up role with
  `requestedRole`, and the orchestrator or main harness dispatches `ask_<agent>` with that role and the finding's
  evidence. Handoff content never grants permissions.
- **Diff-scoped `testing` and `auditing` skills.** Both start from the diff against `HEAD` (or a named base) instead
  of scanning the whole repository; `auditing` requires evidence-gated findings, and `testing` covers focused
  regression and failure-path tests without weakening existing checks. `docs/skills.md` lists the matching skills
  for each specialist role.
- **Preset preflight and specialist routes.** `pipeline {"action":"preflight"}` checks configured routes for a preset
  and saved overrides without starting agents or changing settings, returning `ok`, `preset`, `workerLimit`,
  `roles`, `warnings` and `blockers`. `set_preset` and the Presets view add `test_writer`/`presetTestWriter` and
  `debloater`/`presetDebloater` overrides. Defaults are DeepSeek Alibaba (`alibaba: true`), effort `high` for Test
  Writer (it follows the worker override unless set separately) and effort `low`, read-only for Debloater. The
  preset guide names concrete routes such as `DeepSeek Alibaba [pass alibaba: true, effort high]`.
- **Runtime variant selector.** The manager has a **Runtime variant** section with Auto, JavaScript (browser window
  and JavaScript search) and Rust (native window and native search), shows the effective window/search state and why
  fallback or environment overrides apply, and saves the choice to `local/runtime-mode.json` under the state
  directory. `agent-hub variant auto|js|rust` saves the same preference (with `--dry-run` and `--json`). Restart open
  apps and the Harness Hub window to apply it.
- **Open terminal.** The manager and `agent-hub terminal [--projects DIR]` open an allowlisted external terminal
  window in an existing folder (the app folder by default). It is not an embedded PTY and accepts no command input,
  shell, history or output capture.
- **AI Processes on the Harness Hub canvas.** The hub finds each detected AI process instance on the computer and
  draws it as its own card in a dedicated wrapping **AI Processes** lane below the session trees. A card shows the
  friendly name, `«AI Process»`, PID (or `Session · no PID` for a hub session without an OS process), a provenance
  badge (`MCP native`, `Foreign AI` or `Unknown`), status and a truthful, sanitized description. `MCP native`
  requires live hub session or call evidence; external processes say that activity is unavailable instead of
  guessing. Process cards are flat and read-only, with no command lines, window titles, termination controls or
  fabricated parent-child edges. Discovery starts as soon as the window process starts, and loading, unavailable
  and empty lanes show explicit state cards.
- **Harness Hub restart recovery.** A short-lived, sanitized snapshot restores session metadata and process records
  after a window restart or replacement without prompts, transcripts, command lines or full paths. It is bounded to
  30 sessions, 64 processes and 256 KiB, expires after 30 minutes, is removed on a clean close, and yields to live
  data as discovery arrives.
- **Longer DeepSeek runs.** `ask_*` and `ask_panel` accept `timeout_sec` up to 5400 seconds, and `wait_jobs` accepts
  `wait_sec` up to 5400. Progress notes show elapsed time, latest activity and remaining budget when a deadline
  exists. `wait_jobs` polling never stops the underlying job; the stale-lock guarantee stays at two hours.
- **Status commands for the hub and the Manager GUI.** `agent-hub status [--json]` reports the installed version,
  runtime variant and agent availability, active full-mode MCP servers, the Harness Hub window, Manager GUI
  presence and in-flight helper slots; `agent-hub gui status [--json]` reports only the Manager GUI. A running
  manager writes a sanitized heartbeat file `gui/<pid>-<random>.json` under its manager state folder holding only
  `schema`, `pid`, `startedAt`, `heartbeatAt` and `version` (no auth key, URL, token or port), rewrites it every 30
  seconds, is considered stale after 90 seconds and removes it on close. States distinguish running, starting,
  stale, stopped and unavailable. Both commands are observational: they never launch the GUI, take the manager
  lock, create or delete directories or state files, and stale presence files are not pruned. See
  [Status commands](docs/update-manager.md#status-commands).
- **Observed tool-call and execution statistics.** `agent-hub stats [--since 1h|24h|7d|30d|all] [--json]` (also
  any positive `<n>h` or `<n>d` range) summarizes this hub's call log: calls, completed, failed, cancelled,
  timedOut, refused, total and average duration, output size, worker reuse, totals per agent, tool counts and
  coverage. New calls log `toolCounts: {v:1,hub,other,unknown}` counted from observed helper output streams
  (Claude, Codex, Antigravity, DeepSeek headless and ACP): explicit Agent Hub MCP namespaces count as `hub`, known
  ordinary tools and other explicit MCP namespaces as `other`, and bare ambiguous names as `unknown`. The counter
  keeps integer counts only (no tool arguments, prompts, paths or output) and dedupes bounded opaque ids. The
  report states prominently that it covers observed helper event streams and this log only, never machine-wide
  tool usage; Gemini API calls, legacy log lines and malformed counts have missing coverage.
- **Portable presets.** `agent-hub presets export`, `presets validate FILE` and `presets import FILE
  --dry-run|--apply` move the selected preset and the 12 role overrides as version-1 JSON
  (`{version, preset, overrides}`). Labels are local: stripped on export and rejected on import. Unknown keys,
  roles or versions, files over 64 KiB, and script-like, URL-like or path-like values are rejected. A non-null
  preset must pass preflight against the current config; `testWriter: null` keeps worker inheritance; validate and
  `--dry-run` never write; import needs exactly one explicit flag (neither or both exits 2); `--apply` re-checks
  that settings did not change since the preview and then updates only the preset and 12 role keys in one atomic
  settings write, leaving unrelated preferences alone. See [Portable presets](docs/pipeline.md#portable-presets).
- **Dry-run previews for agent calls.** `agent-hub ask <agent> "<task>" --dry-run [--json]` shows the resolved
  agent and route kind (`native`, `alibaba`, `saved-dsh` or `api`), provider/profile when safe, model, effort,
  role, access (`read-only` or `can edit`), selected skills, folder, timeout, policy decision and
  `ready`/`requiresApproval`, with `willExecute: false` and an advisory. It never prints the prompt, environment,
  command arguments, endpoint, credentials or role contract, and creates no lock, session, slot, log, live feed,
  patch file or child process. The real CLI `ask` now validates through the same preparation module and maps
  `DelegationRefusal` to a friendly error; `--dry-run --json` exits 1 when the call is not ready.
- **Configurable approval gates for editing calls.** Optional `approvalGates.edit` in `agents.config.json` maps
  `default` and per-role `roles` to `allow`, `confirm` or `deny`. Only editing calls (`read_only` not true) are
  gated; read-only, panel and Gemini API calls are unaffected. A missing `default` means `allow`; role keys must
  be canonical roles (`reader`, `planner`, `implementor`, `auditor`, `test-writer`, `debloater`); any unknown key,
  role or value invalidates the whole policy and fails closed for editing; a role entry can only tighten the
  default (`allow` < `confirm` < `deny`) and is ignored if the caller supplies a forged role. `confirm` asks
  `y`/`yes` only on an interactive local CLI terminal; MCP, background and piped CLI calls are refused immediately
  with `approval_required`. Approval is never taken from MCP arguments, prompts, presets or handoffs. The gate is
  enforced in the runner before route resolution and locks. File-deletion, network and git-push gates are not
  covered and remain deferred.

### Changed

- **AI process instances moved from the sidebar onto the canvas.** The sidebar keeps only a compact detected
  count, a provenance legend (`MCP native`, `Foreign AI` and `Unknown` counts) and a **Show on canvas** button
  that fits the process lane; icons-only sidebar mode keeps the count. The dedicated lane wraps below the session
  trees with four cards per row by default and up to six on wider viewports (64 instances lay out as 16 rows at
  the default width). Known cards stay visible with a refreshing indicator while a refresh loads. Canvas search
  matches process name, harness, PID, source, status and description, and a new **Processes** filter pill limits
  the canvas to process cards. Clicking a card opens a read-only Inspector with no prompt, steps or call controls.
  The canvas HUD still counts only calls and helpers, and **Clear finished** does not remove process cards.
  Automatic fit may zoom out below the manual 25% zoom floor (down to 4%) so a full 64-card lane remains visible on
  a narrow viewport; manual zoom still stops at 25%. The original empty-canvas panel and quick preset buttons stay
  available when there are no sessions or processes.
- **Presets use capacity, not fixed headcount.** Low, Medium and High now mean "up to N workers as needed" (up to 2
  for Low, up to 6 for Medium and High). Unused slots start `unassigned` rather than `pending`, and `pipeline status`
  reports `workerLimit`, `activeWorkerIds`, `activeWorkerCount` and `unassignedWorkerIds`. `submit_report` for an
  unassigned slot is refused with `WORKER_UNASSIGNED`; folder locks and assignments remain enforced, and legacy run
  records stay readable.
- **Harness Hub roles, filters and preset controls.** The canvas role filters include Test Writer and Debloater, the
  Inspector and canvas show readable role labels, and **Preset Role Models** includes a Specialist Roles section.
  Preset cards and roster tables use capacity wording (`Up to N` / **Capacity** column).
- **Browser settings saves are serialized.** The browser page queues settings writes in order and drains the queue
  before requesting a restart or update, so a slow reply cannot overwrite a newer choice or be lost behind a restart.
- **Process inventory and role option docs are accurate.** Roles are no longer described as labels only for auditor,
  test-writer and debloater: those roles add prompt contracts and handoff instructions while permissions stay with
  `read_only` and the runner guards.
- **Rust native window parity.** The native window and protocol carry the new roles, filters, 12 role override
  settings, dynamic capacity wording and the canvas AI Processes lane with its wrapping layout, read-only
  inspector, Processes filter, compact sidebar summary and 4% automatic-fit floor. Fixtures were regenerated and
  the Rust suite covers them. The `rust` variant still falls back per component when native files are missing or
  unusable.
- **High can be planned and judged by the app you are in.** Preflight now warns, instead of blocking, when the
  orchestrator, architect or final judge is the calling app itself: do that role in your own session.
- **Agents are told to clean up after themselves.** The `programming-principles` skill now asks them to remove the
  temporary files, folders, copies, build outputs and processes they, their tests or their helpers made, and to check
  that nothing was left behind.

### Fixed

- **AI programs get the right label.** On Windows, programs with an unlisted AI name were never shown as Unknown;
  helpers started by the hub and apps connected to it were labelled Foreign AI; the Codex desktop app was not
  recognized; and one Gemini window was shown as several cards.
- **Open terminal really opens a window on Windows.** The terminal was started without a visible window.
- **Restarting the window keeps the chats.** A restart could delete the saved snapshot, and chats or programs that had
  been quiet for over 30 minutes were lost although they were still open.
- **A Gemini billboard reviewer keeps its chosen model**, and starting a patch cycle no longer turns unused worker slots
  into pending work.
- **`agent-hub ask` finds agents installed since the terminal was opened** on Windows, and its progress lines no longer
  cover the approval question.
- **The native window shows the start panel on an empty canvas** and names an inherited Test Writer model, like the
  browser page.
- **The native sidebar no longer draws Show on canvas over the helper count**, and fitting the canvas keeps the cards
  clear of the filter bar, in the browser page and the native window.
- **Native search looks up its settings once per call burst** instead of for every file.
- **AI process instances are visible where the work happens.** Process cards now sit on the canvas instead of
  hiding behind a sidebar toggle; a refresh keeps known cards in place, and foreign or unknown processes keep an
  honest "activity unavailable" description.
- **Second-pass audit hardening.** CLI option values cannot swallow a later `--dry-run` switch, and interactive
  approval requires a top-level CLI with stdin, stdout and stderr all on a terminal. Dry-run executable checks use
  a shared filesystem-only PATH lookup (no `reg`/`where` child processes) and reject file working directories or
  unsupported Gemini models. Malformed policy values are not echoed, MCP refusals keep `approval_required`,
  `policy_denied` or `invalid_policy` codes, and status never copies unknown window record states into its JSON.
  Statistics send malformed logged agent names to `(invalid)` and count signal-terminated runs as failed without
  misclassifying successful pooled/API calls. Portable preset models reject file URIs and Windows drive-relative
  forms.
- **Statistics never invent tool usage.** Calls without recorded tool counts (Gemini API calls, legacy log lines,
  malformed `toolCounts`) count toward missing coverage instead of zero, and the report always says it covers
  observed helper event streams and this hub's call log only.
- **Previews cannot leak or write.** `ask --dry-run`, `presets validate` and `presets import --dry-run` never start
  an agent, take a slot or lock, write settings or logs, or print prompts, environment, command arguments,
  endpoints or credentials.
- **Harness Hub detects AI processes promptly after a restart.** Process watching no longer waits for an initial
  five-second delay, and a restarted or replaced window restores bounded sanitized session and process metadata
  instead of starting empty. External GUI helper processes collapse into windowed instances, and hub sessions stay
  separate instances.
- **Preset guidance no longer implies fixed worker counts** and names the concrete worker route and optional
  specialists; preflight reports unavailable, disabled, conflicting or read-only-incompatible routes before any
  helper call starts.
- **Unassigned preset slots no longer appear as pending work or accept reports.**
- **Terminal launch uses the trusted system PowerShell and reports asynchronous spawn failures.** A project folder
  can no longer supply a same-named executable, and the manager only reports success after the child has started.
- **Snapshot and provenance hardening.** Restart snapshots persist generic status descriptions instead of live
  command text, unknown process names show only a basename, a reused PID with a conflicting executable is no longer
  labelled MCP-native, and folder locks refuse worker IDs outside the initialized run. Restored helper-only sessions
  return to idle when their helpers finish, and implicit sessions keep their generated key after learning an origin ID.
- **Preset and message reliability.** A delayed pipeline refresh cannot overwrite a save queued before it started,
  blind billboard reviewers keep their own JSON contract, preflight accepts fixed GLM/Qwen routes and caller-owned
  billboard slots, and the handoff parser handles mixed code fences.

### Upgrading

- Restart your agent apps and the Harness Hub window so they load the new MCP tools, hooks and window code. No
  settings migration is required; the operation preset stays unset until you choose one.
- If you want to check a preset before running it, call `pipeline {"action":"preflight"}` after selecting it. The
  Test Writer and Debloater defaults use the Alibaba route, so configure Alibaba or override those roles if you use
  them. Overrides saved in `local/harness-hub.json` are preserved.
- Existing `harnessHub.renderer` settings still work in Auto mode. Choose JavaScript or Rust in the manager or with
  `agent-hub variant`, then restart; `AGENT_HUB_NATIVE=0` still forces JavaScript search and the browser window.
- Reinstall or refresh shared skills if you edited copies, or compare the shipped `.new` files after an installed
  update, so the updated `agent-hub-use`, `agent-hub-development`, `programming-principles`, `testing` and
  `auditing` guidance is available.
- `agent-hub status`, `agent-hub gui status`, `agent-hub stats`, `agent-hub ask --dry-run` and
  `agent-hub presets export|validate|import` need no new configuration. Calls logged before this release have no
  tool counts and appear as missing coverage in `stats`. AI process cards are on the canvas lane in the browser page
  and the native window.
- The manager app and opening the manager with your agent apps are off until you choose them: **Add to Start menu**
  (or `agent-hub app install`) and `agent-hub autolaunch on`. The app needs the native bundle of this release, so in
  a developer checkout run `npm run build:native -- --install` first. Restart agent apps that were already open.
- Approval gates are off until you add `approvalGates` to `agents.config.json`. `confirm` needs an interactive
  local terminal running `agent-hub ask`; MCP callers cannot confirm, so use `allow`/`deny` for MCP-driven edits
  or keep those calls read-only. An invalid `approvalGates` setting blocks editing calls until it is fixed.
- Portable preset files are versioned JSON. Labels stay local, so re-apply labels after importing on another
  machine, and `--apply` is required to write anything.

## 0.7.1 (2026-12-20)

### Changed

- **The Harness Hub window opens faster and uses less memory on Windows.** It now tries Vulkan first, then Direct3D 12, then OpenGL. With 12 helpers on a test computer it finished its first UI pass after about 150 ms instead of 265 ms, with about 139 MB of memory instead of 166 MB. Set `WGPU_BACKEND` (for example `dx12` or `gl`) to use only one of them.
- **A first index with the native addon is faster.** The addon now hands relations to the index in the form they are stored in, instead of one object each. Files are parsed on a background thread while the next ones are read, and the search word index and the symbols of languages without a native parser are made in the same native pass. On a busy development computer a first index of this repository took about 1.5 seconds against 6.1 seconds without the addon (about 4×). The stored index is the same.
- **Files with emoji use the native word index too.** Before, any character outside the Basic Multilingual Plane sent the whole file to the JavaScript code. Now only the few characters where the two give different words do. New word indexes also use SQLite's simpler `ascii` tokenizer, which is enough because they store only hex digests. Existing indexes keep theirs, and results do not change.

### Fixed

- **Closing the window no longer loses a setting or the window position when Harness Hub is slow to answer.** The window sent its saves one at a time and gave up 5 seconds after you closed it, so later saves could be lost behind a slow one. Now it sends everything left at once when it closes, and Harness Hub ignores a save that arrives after a newer one.
- **On Windows the hub no longer loses track of the window when another program reads its state file at the wrong moment.** Windows refuses to replace a file that is open, and the hub gave up after a quarter of a second. Now it moves the open file aside and puts the new one in its place. Only the state file is moved this way, so your settings file is never missing, not even for a moment.
- Four rare characters (U+A7DD, U+A7E2, U+AB6C and U+AB6D) gave different words with and without the addon, so a search could miss them in one of the two modes.

### Upgrading from 0.7.0

- The search addon of 0.7.0 does not load with this version, because the addon's interface changed. The installer and `agent-hub repair` fetch the native files of the same release. In a developer checkout, run `npm run build:native -- --install`. Until then the JavaScript search is used.
- Restart your agent apps so they load the new hub code.

## 0.7.0 (2026-12-20)

### New

- **Harness Hub has its own window program.** It shows the same tree, inspector and settings as before without starting a browser. The title shows how many helpers are running, and the bracket keys in the inspector move between members of the same panel. If the program is missing, cannot start or cannot connect, the browser opens as before. To keep using the browser, set `"renderer": "browser"` under `harnessHub` in `agents.config.json`. See [Native files](https://github.com/when27/agent-hub/blob/main/docs/development.md#native-files).
- **Faster indexing and search.** Walking folders, searching text, reading the symbols of JavaScript, TypeScript, Python and PowerShell files, preparing the word index and comparing vectors now run in a native addon. On this repository a first index took 1.7 seconds instead of 4.8. Searches follow the same rules, limits and ignore files as before, and the JavaScript code still does the work wherever the addon is missing.
- **The installer adds these native files.** There is one package for each of Windows, macOS and Linux on x64 and arm64. The installer downloads the one for your system from the same release (about 9 MB on Windows x64), compares it with the SHA-256 in the release, starts both programs once as a test and puts them in `~/.agent-hub/app/native/<version>/`. If a step fails, the installer says so and Agent Hub works as before. `agent-hub repair` tries again, and `AGENT_HUB_NATIVE=0` turns the native files off.

### Upgrading from 0.6.0

- Restart your agent apps after installing. Settings need no changes.
- The first search in each project reads its files once more, because symbols are stored slightly differently. Stored vectors are kept.
- The native files need macOS 13.5 or newer, or glibc 2.28 or newer on Linux. Elsewhere the browser window and the JavaScript search are used as before.

## 0.6.0 (2026-12-19)

### New

- **Harness Hub: a window that shows your agents as a tree.** It opens when you prompt Claude Code, Codex, Antigravity or DeepSeek Harness. Each chat is a node called the architect, with its model, effort and folder. Every helper it asks through the hub becomes a node below it, marked as reader, planner, implementor or auditor, with its status and what it is doing. Drag the nodes, zoom, and click one to see its prompt, its steps as they happen and its answer. The sidebar lists your chats and leads to this changelog and the settings. See [Harness Hub](https://github.com/when27/agent-hub/blob/main/docs/agents.md#harness-hub).
- **The window stays until you are done.** It closes when you close it, or ten seconds after all your harnesses are closed. After you close it, it stays closed for that chat and opens again with a new one. Closing it never stops a helper. `npm run window` opens it by hand.
- **Helpers can be given a role.** The `ask_` tools and `ask_panel` take an optional `role` (`reader`, `planner`, `implementor` or `auditor`). It only labels the node. Without it, the hub picks a label from the access mode and the prompt.
- **Operation presets (`low`, `medium`, `high`) and the High single-branch DevOps pipeline.** Choose a preset in the Harness Hub topbar, Settings, or via the new `pipeline` MCP tool (unset by default; switches take effect on the very next prompt in Claude Code, Codex, and Antigravity without interrupting in-flight tasks). `low` runs 1 architect, 2 Alibaba DeepSeek workers, 1 Gemini/Helium reader, and 1 GPT-6.3 Astra auditor; `medium` scales to 6 parallel DeepSeek workers; `high` runs the 6-stage single-branch multi-model DevOps pipeline under `temporary/` (gitignored) with non-overlapping folder locks and TTL heartbeats (`locks.json`), raw `combined.diff` diff-over-prose gating via `safe-git`, a 4-family Blind Billboard (`GLM-5.4`, `Qwen4-Max`, `Opus 5.5 xhigh`, `Neon high` — sealed in a hub vault until all 4 slots lock), evidence-gated findings, Opus verdict reconciliation, and a hard 2-cycle patch cap before escalation. `ask_panel` also accepts `blind_billboard: true` with `run_id`.
- **Full preset role model customization.** In the **Presets & Pipeline** view (or via `pipeline {"action":"set_preset"}`), you can override the model and thinking effort for every preset role — **Preferred Worker**, dedicated **Preferred Reader**, **Preferred Auditor**, **Architect**, **Orchestrator**, **Compiler / Gate**, and all four **High Blind Billboard** slots — populated automatically via `list_models` (`GET /models`). Each role dropdown shows the active preset's built-in model and effort inline on its `Preset default (<model · effort>)` option, with per-role **Reset** and **Reset all** actions.
- **Canvas positioning guides and tree interaction.** Dragging or keyboard-nudging a node displays alignment guide lines and cross tick marks against neighboring node edges and centers (`Alt+drag` bypasses snapping; `Shift+drag` snaps to the 20 px grid). Also added canvas search and role/status filter pills, a live bottom-right HUD, node failure highlights, panel badges, subtree collapse/expand, zoom reset (`0`), a resizable Inspector with parent/sibling navigation, prompt copy, Markdown export, live step filtering, and a `?` keyboard shortcuts modal.
- **Restart and launch GitHub release checks in Harness Hub.** Harness Hub checks GitHub releases asynchronously on launch (`GET /update`). Settings includes an **App & Updates** card with **Check for updates** and a **Restart** button (`POST /restart`). Whenever a newer stable release is published, an **Update & Restart** button (`POST /update`) appears in both Settings and the sidebar footer.
- **Long-poll background jobs (`wait_jobs`) and automatic yielding.** `ask_*` and `ask_panel` now accept optional `background: true` and `yield_after_sec`. On Antigravity, calls automatically yield a background `job_id` after 150 seconds (clamped at 165s) so Antigravity's 3-minute MCP RPC ceiling never cancels long-running workers, panels, or Opus audits; callers continue waiting, check status, or cancel with `wait_jobs`.
- **Higher parallel capacity.** Shipped `agents.config.json` raises `maxInFlight` from `3` to `6` to support 6 simultaneous workers.

The window uses Microsoft Edge, Chrome, Brave or Chromium with a temporary profile. Without one of them nothing changes. Prompts, steps and answers stay in memory on your machine. Turn the window off with `"enabled": false` in the new `harnessHub` setting of `agents.config.json`.

### Upgrading from 0.5.2

- The installer adds two hooks, for a new prompt and for the end of a turn, next to the existing one in Claude Code, Codex and Antigravity. In a developer checkout, run `npm run setup:skills`.
- Restart your agent apps so they load the updated MCP tools (`pipeline`, `wait_jobs`) and hooks. In Codex, open `/hooks` and trust the new hooks, or the window opens only when a helper runs.
- If you edited `agents.config.json`, the installer keeps your file, and without the `harnessHub` setting the window stays off. To turn it on, copy the setting from `agents.config.json.new` into your file and restart your apps.

## 0.5.2 (2026-12-18)

### New

- **Guide for a second machine.** The install guide explains how to [use the same setup on another machine](https://github.com/when27/agent-hub/blob/main/docs/install.md#use-the-same-setup-on-another-machine): what comes with the release, which keys and settings to enter again, and what not to copy.

### Changed

- **Antigravity helpers can hand over broad searches by default.** The shipped `agents.config.json` now sets `subHelper` for `antigravity` to `gemini-helium-low` with low effort. These searches are read-only and use your Antigravity quota. Whether they save anything has not been measured. Other agents keep it off. See [Sub-helper searches](https://github.com/when27/agent-hub/blob/main/docs/agents.md#sub-helper-searches).

### Fixed

- **Replaced a package with known vulnerabilities.** `adm-zip` is now 0.6.1. Only the install script of `onnxruntime-node` uses it, to unpack a download on 64-bit Linux. The installer and updater never run that script, but a plain `npm ci` in a source checkout can. There, pull and run `npm ci` again.

### Upgrading from 0.5.1

- Restart your agent apps after installing.
- To keep broad searches off, remove the `subHelper` line under `antigravity` in `agents.config.json` and restart your apps. If you edited that file before, the installer keeps yours, so add the line from `agents.config.json.new` if you want them on.

## 0.5.1 (2026-12-18)

### New

- **A helper job table.** `agents.config.json` now has a `jobs` table that advises main agents which helper suits which job when the user names none. A helper the user names always wins, and the table is advice, not permission to call one. The guide appears in full MCP instructions, lifecycle hooks and `list_agents`; helpers never see it. An invalid table is left out without stopping the hub, a hook or a call, and `list_agents` says why. The shipped table lists `find`, `implement`, `small-edit` and `second-opinion`. See [Configuration](https://github.com/when27/agent-hub/blob/main/docs/configuration.md#helper-jobs).
- **Cheaper searches for helpers, off by default.** With the new `subHelper` setting of an agent, for example `{ "model": "gemini-helium-low", "effort": "low" }` for `antigravity`, its helpers get one extra tool, `delegate_search`. It hands one broad search to a cheaper, read-only run of the same agent and returns `file:line` places. The helper chooses only the question; the model, effort and folder are fixed. One search runs at a time, at most five per helper. It does not work for the Gemini reader or for DeepSeek, Qwen and GLM. How much it saves has not been measured. See [Sub-helper searches](https://github.com/when27/agent-hub/blob/main/docs/agents.md#sub-helper-searches).
- **Long tasks in the whole-task benchmark.** `node bin/benchmark-tasks.js --long` lets DeepSeek rebuild a removed feature and judges it with every original test file that covers it. We used it to test two ideas for saving tokens on big jobs: a cheap search run first (`scout`), and a helper that may delegate its search (`manager`). Neither saved anything: the first cost 37% more (95% range 16% to 65%), and helpers never used the second. So DeepSeek helpers work as before. See [Scout and manager on long tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#scout-and-manager-on-long-tasks).

### Changed

- **Fairer ranges in the whole-task benchmark.** The 95% range now includes the variation between repeats of the same task, the report shows the median time, and runs with incomplete token counts are left out.

### Fixed

- **Ranges published for 0.5.0 were a little too narrow.** Recalculated from the same runs, helpers used 35% fewer tokens with a 95% range of 24% to 46%, not 26% to 43%. The averages did not change. This counts all tokens, cached ones included, so the saving in money is smaller. Looked at on its own, the prompt note's effect on new input tokens and on the number of requests is no longer certain. The tables in [Measuring whole tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#measuring-whole-tasks) are corrected.

### Upgrading from 0.5.0

- Restart your agent apps after installing.
- If you edited `agents.config.json`, the installer keeps your file and saves the new one as `agents.config.json.new`. Copy the `jobs` setting from `agents.config.json.new` into your file, then restart your apps. To use `subHelper` with Claude, also copy the `mcp__agent-hub__delegate_search` entries in its two `modeArgs` lists.
- To use `subHelper` with Codex, run the installer's update so Codex also passes on `AGENT_HUB_SUB_HELPER`, or add that name to `env_vars` as shown in [the Codex example](https://github.com/when27/agent-hub/blob/main/examples/codex.md).
- If you added your own rules to `agy/edit.settings.json` or `agy/read-only.settings.json`, the installer replaces these files and keeps your copies in `~/.agent-hub/app/local/replaced/<old version>/agy/`. Copy your rules back from there.
- If you edited a skill in `skills/`, the installer keeps your file and saves the new one next to it with the ending `.new`.

## 0.5.0 (2026-12-18)

### New

- **A prompt note for DeepSeek, Qwen and GLM helpers.** It tells them to read only the lines they need, to send independent lookups together and, when they may edit, how to run Node tests on Windows. Their sandbox there blocks `node --test` and `npm test`, and helpers lost many requests finding a way around that. The note is the `promptNote` setting of each agent in `agents.config.json`.
- **Switch for unused DeepSeek Harness tools.** The new file `dsh/lean.patch.yml` turns off 12 tools that helpers never used in 104 real sessions: workflows, subagents and messages to them, goals, and MCP resources. It applies only to helpers the hub starts. Your own DeepSeek Harness profiles do not change. To get the tools back, see [Configuration](https://github.com/when27/agent-hub/blob/main/docs/configuration.md).

### Changed

- **Helpers use fewer tokens.** Every request of a DeepSeek, Qwen or GLM helper is about 3,000 tokens smaller. In our benchmark, DeepSeek helpers used 35% fewer tokens in total (95% range 26% to 43%) and 19% fewer requests than with 0.4.3, and every task still came out right. Most of the saved tokens are cached ones, so how much money this saves depends on their price. This was measured with one model on this repository. See [Measuring whole tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#measuring-whole-tasks).
- **Fairer whole-task benchmark.** In `node bin/benchmark-tasks.js`, helpers now get the packages, a Git repository that does not give the planted bug away, and a temporary folder of their own. Every run uses the same fixed commit, and fixes are judged in a separate clean folder. The new ways `lean` and `tips` measure the two changes above.

### Upgrading from 0.4.3

- Restart your agent apps after installing.
- If you changed `agents.config.json`, the installer keeps your file and saves the new one as `agents.config.json.new`. To get the savings, copy two things from it for `deepseek`, `qwen` and `glm`: the `--patch` and `{hubRoot}/dsh/lean.patch.yml` pair in `args` (also in the `alibaba` block of `deepseek`) and the `promptNote` setting. Without them, helpers work as before.

## 0.4.3 (2026-12-17)

### New

- **Whole-task benchmark.** `node bin/benchmark-tasks.js` asks DeepSeek reading and bug-fix tasks with and without the lookup tools and compares correctness, tokens, tool calls and time. Checking the tasks is free; only `--run` spends quota. In this repository the lookup tools did not lower the total number of tokens, but they did lower the number of new, uncached ones. Correction (2026-12-18): helpers in that measurement had no packages and no Git repository, so most of them could not test their fixes, and the numbers do not compare the lookup tools fairly. A corrected measurement is described in the guide. See [Measuring whole tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#measuring-whole-tasks).

### Changed

- **Helpers get five lookup tools instead of 15.** The descriptions of all tools were sent with every request, while helpers used only a few of them. A helper now gets `hybrid_search`, `text_search`, `find_files`, `get_symbol_source` and `find_callers`, which adds about half as many tokens to each request. Your own chats keep every tool. To choose other tools, change the new `helperTools` setting in `agents.config.json`; `"all"` brings back all 15. If your config file has no such setting, the five tools apply.
- **Better ranking in `hybrid_search`.** Keyword and meaning matches now count how well they cover your question, not only how high they ranked. A keyword passage is weighed by the share of your question's words it contains, and a meaning match by its score against the best match in that list. Symbol names already worked this way, so two very good matches can now beat three middling ones.

### Fixed

- **Search source notes.** When a long declaration is cut to the lines around a hit, the output now says `[agent-hub: showing lines A-B of X-Y]` even if only the beginning is missing, and a Markdown hit no longer suggests `get_symbol_source`.
- **A config file at another path.** If `AGENT_HUB_CONFIG` points to your settings, helpers now read the same file. For Codex, run the installer once more so that its registration passes the path on.
- **Installing with a saved DeepSeek provider.** The DeepSeek (DSH) app can save its own settings, such as a provider, between the marker comments Agent Hub uses in the profile file. Installing, updating, repairing, uninstalling and `agent-hub doctor` then stopped with `Refusing to change unrelated YAML entries`. The installer now moves its closing marker above those settings and leaves them as they are.

## 0.4.2 (2026-12-17)

### New

- **Comments belong to the declaration below them.** A comment directly above a declaration is shown as `above <signature>` in search results. Its location opens the declaration in `get_symbol_source`, `symbol_context`, `find_callers`, `find_references` and `impact_analysis`, and `include_source` shows the comment with the declaration. This works for `//` and `/* */` comments in C-like files, `#` in Python, Ruby, shell and PowerShell, and `<# #>` in PowerShell. The comment that touches the declaration decides: blank lines between comments in a quoted range and blank lines inside a block comment are fine, but a blank line or an import between the last comment and the declaration breaks the link. A Python docstring stays inside its function.
- **Labels for hits without a declaration.** Search results for top-level code, constants, config, Markdown and header comments show a short quoted snippet instead of no label. Markdown uses a heading and other files use the first meaningful line, at most 80 characters.
- **PowerShell files are split by function.** `.ps1` and `.psm1` files now have declarations, calls and passages per function, so they work in all search tools and the call graph.
- **Familiar parameter aliases work.** Wrong guesses such as `query` for `text_search`'s `pattern` or `file` for `path` on every workspace tool that takes a path (not `project_index`) are renamed before validation. Published tool schemas do not change, and a value you supplied for the real parameter is never overwritten. A missing required name now names the parameter to use, for example `text_search needs "pattern"`.

### Changed

- **`find_dependencies` takes a file or a symbol.** Pass either `path` or `symbol`, and a printed location such as `src/app.js:10` means its file. Results stay grouped per file. `file_outline` also accepts a printed location in `path`.
- **Clearer caller headers.** When a call or reference name is not an indexed declaration, the header says it is a local variable, parameter or external name instead of `(no definition found)`. A search with no results still says `(no definition found)`.
- **Better ranking in `hybrid_search`.** When your question has three or more words, a function name that is neither exact nor strong counts for the share of the words it covers, so covering two of four words counts half as much as covering all four.
- **Faster first meaning search.** Texts are sorted by length before they are sent in batches, so short texts are not padded to the length of the longest one in the batch.
- **`symbol_context` for a location without a declaration.** It now answers `No declaration found at path:line. Try file_outline ...` instead of `symbol must be a non-empty string.`
- Updated the search documentation, skills, known gaps and fresh-install check for these changes.

### Upgrading from 0.4.1

- Restart your agent apps after installing.
- Each project is read again once, the first time you search it.
- Stored meaning-search data is reused for passages that did not change.

## 0.4.1 (2026-12-17)

### New

- Use `list_models` or `node bin/hub.js models <agent>` to see model IDs, aliases, defaults and effort levels without sending a prompt. Claude Code, Codex and Antigravity report their CLI catalogs on demand. If a CLI is unavailable, the hub labels the fallback. Gemini keeps its configured allowlist.
- Use `ask_deepseek` with a saved `provider` and `model` from DeepSeek Harness (DSH). If the same pair appears twice, pass `profile` as `desktop` or `headless`. On the command line use `--provider`, `--model` and optional `--profile`. The hub rereads the profiles on each call. Unsupported entries may appear as discovery only.
- Use `ask_qwen` for `qwen4-max`, `ask_glm` for `glm-5.4`, or `ask_deepseek` with `alibaba: true` for `deepseek-v4.1-flash-1214`. These Alibaba routes accept low, medium, high and max effort. With no saved route selected, omitting `alibaba` or setting it to false keeps native DeepSeek.

### Changed

- **Antigravity now defaults to Turbo in both modes.** Edit commands run without a terminal sandbox and can use your account permissions. Read mode still denies file edits and shell commands. Turbo can approve third-party MCP tools in both modes, including tools that make changes. Review your connected tools before using untrusted projects.
- Saved DSH routes and Alibaba calls run in separate headless processes. Automatic conversations stay separate by endpoint. Qwen and GLM only join a panel when explicitly named.
- Claude's `opus` and `sonnet` aliases follow Claude Code. You can still pass a full model ID or configure custom aliases.
- Updated shared skills, client examples and the fresh-install checks for model discovery, routing options and permissions.

### Upgrading from 0.4.0

- Restart your MCP clients after installing. If you customized `agents.config.json`, compare it with `agents.config.json.new` and merge the new DeepSeek `dynamicRoutes` and `alibaba` settings, Qwen and GLM entries, and updated Antigravity and Claude settings. Review any `.new` files alongside customized skills.
- For the Alibaba shortcuts, use your saved DSH credential or set `ALIBABA_DEEPSEEK_API_KEY` in the environment that starts the hub. For other saved providers, configure credentials in DSH. Use `list_models` to check which routes are available.

## 0.4.0 (2026-12-16)

This version is about searching code. Agents find the right place with fewer calls and read much less text to get there, which saves tokens. The Gemini reader also no longer stops halfway through a long question.

### New

- **`text_search`** finds an exact piece of text or a regular expression in your files as they are right now. Results are grouped by file and by the function they are in, with code before tests and docs.
- **`file_outline`** lists the functions and classes in a file with their line numbers, so an agent can see what is in a long file without reading it.
- **`symbol_context`** shows one function together with what it calls, what calls it and how often tests call it. This used to take several calls.
- **`changed_symbols`** shows which functions changed since a git commit and who uses them. Functions that were removed but are still called come first. It needs Git 2.31 or newer, never writes to your repository, and does not run its hooks or filters.
- **Search tools work together.** Any location a tool prints, such as `src/app.js:10-24`, can be handed straight to the next tool.
- **Filters.** Searches can be limited to a folder or a kind of symbol, and can skip tests.
- **Read several functions at once.** `get_symbol_source` takes up to 10 names in one call, can return only the signatures, and can continue a long function from a given line.
- **Two more skills.** `agent-hub-use` teaches agents how to ask other agents and search code well. `agent-hub-development` is for working on Agent Hub itself. Like the other skills, their text is loaded only when a task needs it.

### Changed

- **The Gemini reader has no step limit.** It used to stop after 25 steps and answer from what it had read so far. It now reads until it has an answer. The call's timeout and your monthly spending cap still stop it, and it then returns an error instead of a partial answer, so give large reviews a longer `timeout_sec`.
- **Results say what they found.** Search results show the function next to the line numbers, and can include the source of the best match.
- **Shorter caller lists.** `find_callers`, `find_references` and `impact_analysis` group results by file and function. In one test on Agent Hub's own code, the same answer went from 1,731 to 419 characters.
- **Better ranking in `hybrid_search`.** It matches whole words in names instead of any run of letters, and lists code before tests and docs unless you ask about those. It returns 10 results by default instead of 20.
- **Meaning search is exact in most projects.** It compares your question with every stored passage, and only approximates from 50,000 passages. It used to approximate from 512.
- **Faster repeat searches on Windows.** The hub watches the project folder and skips checking every file when nothing changed. In a project of about 150 files, asking for callers again went from about 600 ms to about 12 ms.
- **Less work after an edit.** Meaning search reuses what it stored for code that only moved to other lines.

### Fixed

- **Wrong callers.** A call like `list.push()` was reported as a call to your own `Queue.push()`. Calls that match by name only are now marked with `?`, so you can tell them from certain ones.
- **Unclear Gemini errors.** A Gemini call that ran out of time now says so and after how many seconds, and is logged as timed out instead of failed.

### Upgrading from 0.3.0

- Choose **Apply update** in the manager or run `agent-hub update`, then restart your agent apps.
- You do not need to set anything up again. Each project is read again once, the first time you search it. With meaning search on, that first time takes longer because its data is rebuilt.
- If you edited `agents.config.json`, your file is kept and the new one is saved next to it as `agents.config.json.new`. Copy the four new tool names from it, or Claude helpers may not be able to use them. A `maxSteps` setting for Gemini is ignored now.
- The [update guide](https://github.com/when27/agent-hub/blob/main/docs/update-manager.md) covers repair and rollback. New to Agent Hub? Start with the [README](https://github.com/when27/agent-hub#install).

## 0.3.0 (2026-12-16)

### New

- **Clean up old files.** After an install or update, the manager offers to remove old private copies of Node.js, leftover staging folders, temporary update files and duplicate model backups. It shows the files and their sizes first, and keeping them is the default.
- Choose **Clean up old files** in the manager or run `agent-hub cleanup` at any time. `agent-hub cleanup --dry-run` only shows the list. Unattended commands never delete anything.
- Files still needed for running, recovery or rollback are never offered.

## 0.2.1 (2026-12-16)

The first published version with updates in place. Version 0.2.0 was not published, so its changes are listed here.

### New

- **Update without a new download.** Choose **Apply update** in the manager or run `agent-hub update`. The hub downloads the newest release, checks it against the checksum from GitHub and installs it over the old version.
- Your settings, keys, indexes, models and edited skills are kept. If a release changes a settings or skill file you edited, the new version is saved next to it with `.new` at the end.
- An interrupted update can be continued by running `agent-hub update` again. `agent-hub repair` finishes a setup that did not complete.
- Agent Hub now has a license: MIT.

### Changed

- The README is much shorter. The details moved to separate pages in `docs/`.

### Upgrading from 0.1.0

- Run the new launcher or the PowerShell command once, over your existing installation. Later updates work from the manager.

## 0.1.0 (2026-12-16)

The first release.

- **Ask another agent.** Claude Code, Codex, Antigravity and DeepSeek Harness can ask each other for help, each on its own subscription. A Gemini reader with a monthly spending cap can read code.
- **Ask several at once.** A panel puts the answers of several agents side by side.
- **Safe by default.** Questions and reviews can run read-only, only one helper can edit a folder at a time, and helpers cannot call more helpers through the hub.
- **Search your code** by file name, symbol, keyword, meaning or callers, using an index that stays on your computer.
- **Share skills.** One folder of short guides that every agent can load when a task needs them.
- **One-step installer** for Windows, macOS and Linux. You do not need Node.js, Git or npm.
