# How the agents work together

This is the reference for what happens when one agent asks another. It covers the tools, their options, what each
helper may do, and what stops a call from going wrong. To install Agent Hub or try it out, start with the
[README](../README.md).

- [MCP modes](#mcp-modes)
- [Tools](#tools)
- [Model and effort values](#model-and-effort-values)
- [From a terminal](#from-a-terminal)
- [How a call works](#how-a-call-works)
- [Read-only calls](#read-only-calls)
- [Approval gates](#approval-gates)
- [Roles and handoffs](#roles-and-handoffs)
- [Sub-helper searches](#sub-helper-searches)
- [One editor per folder](#one-editor-per-folder)
- [Panels](#panels)
- [Pipeline and operation presets](pipeline.md)
- [Conversations and persistent workers](#conversations-and-persistent-workers)
- [Progress](#progress)
- [Harness Hub](#harness-hub)
- [Timeouts and cancelling](#timeouts-and-cancelling)
- [Loop guards](#loop-guards)
- [Antigravity permissions](#antigravity-permissions)
- [Gemini API reader](#gemini-api-reader)

## MCP modes

One entry point, `node src/server.js`, serves both modes from the same `skills/` directory. Restart existing clients
after you upgrade. You don't need a second hub registration.

| Mode | When used | Tools |
| --- | --- | --- |
| `full` | The default for interactive sessions at depth zero | `get_skills`, [workspace tools](project-search.md), [testing tools](testing-tools.md), `project_index`, `pipeline`, `list_agents`, `list_models`, eligible `ask_<agent>` tools, `ask_panel`, and `wait_jobs` |
| `skills-only` | Hub helpers, or any registration with `AGENT_HUB_MODE=skills-only` | `get_skills`; a hub helper with an assigned workspace root also gets the [workspace lookup tools](project-search.md) its `helperTools` setting lists (five by default). With [sub-helper searches](#sub-helper-searches) turned on for its agent, it also gets `delegate_search` |

To give a standalone client only skill access, add `"AGENT_HUB_MODE": "skills-only"` to its MCP server environment.
Unknown modes stop startup. A positive `AGENT_HUB_DEPTH` always selects skills-only, even if the client explicitly
sets `full`. Skills-only skips agent configuration, worker pools and the Gemini reader. It only looks up two settings:
`helperTools` for a helper with an assigned workspace root, and `subHelper` when the hub started the helper with
sub-helper searches. Skills-only cannot call a helper or panel, except for the
narrow read-only `delegate_search` tool described in [Sub-helper searches](#sub-helper-searches).

Only a hub-started helper at depth above zero, with `AGENT_HUB_WORKSPACE_ROOT` assigned by the hub, gets the
[workspace lookup tools](project-search.md) listed in `helperTools` alongside `get_skills`. Those tools are
restricted to the assigned folder. Helpers never get `project_index` management tools. A deliberate skills-only
registration at depth zero never gets workspace lookup tools, even if a root variable happens to be present.

These rules cover the MCP connection. They don't restrict separate shell commands or other servers. Clients must
preserve the supplied mode or depth.

## Tools

Each app gets the tools below. DeepSeek shows them as `mcp__agent-hub__<name>`:

| Tool | Does |
| --- | --- |
| `get_skills` | `{}` returns the core rules and the skill index. Pass `names` to get the full text of those skills. |
| `find_files` | Give it `{"query":"..."}` and it returns short, ranked relative source paths. `limit` is optional (default 20, max 50), and `refresh` forces a full rescan. It returns no file contents and takes no `cwd` argument. |
| `find_symbol` | Give it `{"name":"..."}` and it returns short symbol locations (`path:line:column kind name`). You can pass `kind`, `limit` (default 20, max 50) and `refresh`. It returns no file contents. |
| `semantic_search` | Give it `{"query":"..."}` and it returns ranked paths with line ranges and cosine scores from opt-in local embeddings. You can pass `limit` (default 10, max 50) and `refresh`. It returns no file contents. |
| `keyword_search`, `hybrid_search` | These run a BM25 keyword lookup and a multi-method ranking, both from `query`. |
| `find_callers`, `find_references`, `find_dependencies`, `impact_analysis` | These show references and imports, for the file at a path, a symbol or a printed location. They also show the possible effects of a change. |
| `get_symbol_source`, `file_outline`, `symbol_context` | These read live AST declarations with a size cap (`symbol`, `symbols` <= 10, `signature_only`), file declaration outlines, or combined source, callees and callers. All 16 lookup tools also work in read-only mode. Helpers get only the ones listed in `helperTools`. |
| `inspect_file` | Give it `{"path":"..."}` and it shows what is inside an archive, database, document, program, media or game file. You can pass `entry`, `offset` and `limit`. It needs no index. See [Looking inside other files](file-parsers.md). |
| `text_search`, `changed_symbols` | These run a live line-by-line search, exact or regex, and list declarations that changed or were removed against a git base. |
| `affected_tests`, `run_tests`, `replay_failure` | Full connections only, never for helpers. They find the tests that belong to a change, run them and repeat a failure. See [Testing a change](testing-tools.md). |
| `lsp_lookup` | This finds JS/TS definitions or references by file and position when `features.lsp` is enabled. |
| `project_index` | Full connections support `status`, `list`, `activate`, `refresh` and `deactivate`. Pass a relative `path` for subfolders. Both `activate` and `refresh` accept `features`, `embeddings` and, after explicit user approval, `allow_large`. |
| `pipeline` | Full-mode operation presets and the High-preset pipeline. It covers preset info, route preflight, run init/status/list, folder locks, worker reports, compile, blind billboard notes/verdict and patch cycles. Worker counts are capacity (up to N as needed). See [Pipeline and operation presets](pipeline.md). |
| `list_agents` | This shows who can be called from here, why not, and the helper job guide. It leaves out jobs for disabled or uninstalled programs and for your own agent. It also reports an invalid job table. |
| `list_models` | This lists the models, defaults, aliases and effort levels for an agent, with on-demand CLI discovery when supported. It includes saved DSH providers that `ask_deepseek` can call. |
| `ask_<agent>` | Asks that agent and returns its final answer. |
| `ask_panel` | Asks several agents at once, read-only, with the answers side by side. |
| `wait_jobs` | Use it to long-poll, check status or cancel backgrounded or auto-yielded `ask_<agent>`, `ask_panel`, `run_tests` and `replay_failure` jobs in this connection. |
| `work` | Only with `workQueue.enabled`, and never for helpers: these are jobs that other programs, triggers or you handed in. See [Work queue](automation.md#work-queue). |
| `app_request` | Only when you added a connection with an address, and never for helpers. It asks a program of yours, within the paths you allowed. See [Connections](automation.md#connections). |
| `delegate_search` | Helper connections only, when enabled. `{"question":"..."}` hands one broad search to a cheaper read-only helper of the same agent. It answers with `file:line` places in at most 300 words. One call at a time, and at most five per helper connection. |

Options for `ask_<agent>`:

| Option | Meaning |
| --- | --- |
| `prompt` | The full question or task. The helper can't see your chat or ask you anything, so include the context. |
| `skills` | An optional array of [skill names](skills.md#skills-for-delegated-helpers) for CLI helpers. Omit it for `ask_gemini`. |
| `cwd` | The folder the helper works in. Pass it, or it uses the hub's folder. |
| `read_only` | Runs the helper in the agent's no-edit mode. Use it for questions and reviews. |
| `fresh` | Starts a new conversation instead of resuming the recent one. |
| `session_id` | Continues a specific earlier session. |
| `model` | Picks another model (Claude, Codex, Antigravity, Gemini). For `ask_deepseek`, pass it with `provider` to call a saved DSH provider/model pair; omit both for native `deepseek-flash`. Qwen and GLM have no model choice: each always runs its own model (`qwen4-max`, `glm-5.4`). |
| `provider` | `ask_deepseek` only. This is the saved DSH provider ID from `list_models`, and you must pass it with `model`. CLI: `--provider`. |
| `profile` | `ask_deepseek` only, together with `provider` and `model`. The saved DSH profile is `desktop` or `headless`, needed when both profiles define the pair. CLI: `--profile`. |
| `alibaba` | `ask_deepseek` only. `true` runs `deepseek-v4.1-flash-1214` on Alibaba, one-shot. `false` or omitting it keeps native `deepseek-flash`. Anything but a real boolean is refused. It cannot be combined with `provider`, `model` or `profile`. CLI: `--alibaba`. |
| `effort` | Sets the reasoning effort for this call (Claude, Codex, Antigravity, DeepSeek, Qwen, GLM). Configured agents offer the values in `efforts`. A saved DSH route accepts only the efforts its model declares in `list_models`. Without one, the agent's `effort` default from agents.config.json applies. Without that, the CLI's own default applies; Codex's comes from `~/.codex/config.toml`. |
| `timeout_sec` | Gives up after this many seconds. The default is 600, and the most is 5400 on `ask_*` and `ask_panel`. Long DeepSeek runs may go past one hour. |
| `background` | If `true`, starts the helper in the background and returns a `job_id` right away for `wait_jobs`. |
| `yield_after_sec` | Optional, at most 3600. If the helper is still running after this many seconds, the call returns a background `job_id` instead of blocking. That way hosts with short MCP RPC timeouts don't cancel the job, for example Antigravity's 3-minute cap, which defaults to 150 s via `AGENT_HUB_YIELD_AFTER_SEC`. Continue with `wait_jobs`. |
| `role` | What the helper does: `reader`, `planner`, `implementor`, `auditor`, `test-writer`, `merger` or `debloater`, or a role of an enabled [plugin](plugins.md) such as `my-game:map-reviewer`. See [Roles and handoffs](#roles-and-handoffs). CLI: `--role`. |

`ask_panel` takes `prompt`, `agents` (who to ask), `skills`, `cwd`, `fresh`, `timeout_sec` (up to 5400), `background`,
`yield_after_sec` (up to 3600) and `role` (the same values). Members always run read-only. For the High preset
pipeline it also accepts the optional `blind_billboard` and `run_id` parameters. With them, the panel can run
read-isolated billboard slots inside an existing run; see
[Pipeline and operation presets](pipeline.md#blind-billboard-panels).

## Model and effort values

Call `list_models` with `{"agent": "<name>"}`, or run `node bin/hub.js models <agent>` from a terminal, to see an
agent's current models, default, aliases and effort levels. Codex, Claude Code and Antigravity are asked directly, each
time you look. If one of them can't answer, you get the defaults from the settings. `gemini` lists its configured
`ALLOWED_MODELS`. No prompt is sent to a model for this.

For Claude, the hub asks twice when it can: your `claude` command, and the copy of Claude Code that the Claude app brings
along. The app updates itself, so it often knows new models first. Models that only the app knows are added by their
full name, and a note tells you that your command is behind. Calls always use your `claude` command, so short names
such as `opus` mean the newest model that this command knows. Harness Hub [keeps the command up to
date](update-manager.md#update-the-agent-apps-by-themselves), unless you turned that off.

### Finding models saved in DeepSeek Harness

Call `list_models` with `{"agent":"deepseek"}`, or run `node bin/hub.js models deepseek`. The first section shows the
routes the command can use. The next section groups the saved models and their declared reasoning levels by DSH
profile and provider ID. The same list appears under `qwen` and `glm`.

To change what you see, save a provider or change its model list in DSH, then repeat the lookup. Agent Hub rereads the
desktop and headless profile patches on every `list_models` and ask request. You don't need a restart or a code
change. Entries marked discovery only can't receive prompts through the hub. To call a saved pair, use `ask_deepseek`
and pass both `provider` and `model`, plus `profile` (`desktop` or `headless`) when both profiles define the same
pair. The hub refuses a missing, invalid, ambiguous or unsafe pair, conflicting selectors, and an effort the model
doesn't declare. It never falls back silently to native DeepSeek.

A saved route works when its `llm-pi-ai` settings are plain values, as in
[`dsh/alibaba.patch.yml`](../dsh/alibaba.patch.yml): the name of the variable with the key (`apiKeyEnv`), `api`, an
HTTPS or local HTTP `baseURL`, and explicit model IDs. Model names, reasoning levels, input types and token limits are optional. The hub
refuses routes that depend on YAML tags, aliases, custom headers or inline credentials. A request can't supply a URL,
path or secret. A saved route runs one-shot with generated, hash-named patch layers under `local/dsh/`. It respects
read-only mode, skills and the folder edit lock, and keeps its conversation separate by endpoint identity. Native
DeepSeek stays pooled. The Alibaba, Qwen and GLM routes below are unchanged. See
[configuration](configuration.md#deepseek-harness-model-discovery) for file locations and limits.

| Tool | `model` | `effort` |
| --- | --- | --- |
| `ask_codex` | Any ID from `list_models` (or omit for the CLI default) | `low`, `medium`, `high`, `xhigh`, `max` |
| `ask_claude` | `opus`, `sonnet`, or any ID from `list_models` (omit for the CLI default) | `low`, `medium`, `high`, `xhigh`, `max` |
| `ask_antigravity` | Any ID from `list_models` (default `gemini-4-neon-low`) | `none`, `low`, `medium`, `high`, `xhigh`, `max` |
| `ask_deepseek` | Omit for native `deepseek-flash`; pass `provider` + `model` for a saved DSH pair; `alibaba: true` runs `deepseek-v4.1-flash-1214`. | native `low`, `high`, `max`; with `alibaba: true` `low`, `medium`, `high`, `max`; saved routes: declared by that model |
| `ask_qwen` | Omit the field. dsh runs `qwen4-max` on Alibaba. | `low`, `medium`, `high`, `max` |
| `ask_glm` | Omit the field. dsh runs `glm-5.4` on Alibaba. | `low`, `medium`, `high`, `max` |

The Alibaba routes are `ask_qwen`, `ask_glm` and `ask_deepseek` with `alibaba: true`. They use the Alibaba key saved
in DSH. You can also set `ALIBABA_DEEPSEEK_API_KEY` in the environment that starts the hub. Restart the app to load
the new tools. [`dsh/alibaba.patch.yml`](../dsh/alibaba.patch.yml) adds the `alibaba-deepseek` provider to the
headless profile. A small generated patch layer under `local/dsh/` selects the model and effort. These routes always
run one-shot with no ACP worker, so each call starts a new `dsh` process. Each route keeps its own conversation,
separate from native DeepSeek. `ask_qwen` and `ask_glm` are not in the default `ask_panel`; name them in `agents` to
include them.

Here is what an agent sends in practice:

```json
ask_codex {
  "prompt": "npm test fails in src/sessions.test.js with ENOENT on Windows. Find the cause, fix it, run npm test, and report what changed.",
  "cwd": "C:/path/to/repo",
  "effort": "medium",
  "skills": ["programming-principles"]
}

ask_claude { "prompt": "Review src/locks.js for races.", "read_only": true, "model": "opus", "effort": "xhigh" }

ask_antigravity { "prompt": "Review src/protocols.js for error-handling gaps, with line numbers.", "cwd": "C:/path/to/repo",
                  "read_only": true, "model": "gemini-4-neon-high", "effort": "high" }

ask_deepseek { "prompt": "What does src/locks.js do? Short answer.", "cwd": "C:/path/to/repo", "read_only": true, "effort": "low" }

ask_deepseek { "prompt": "Compare these two designs.", "cwd": "C:/path/to/repo", "provider": "lab",
               "model": "model-a", "profile": "desktop", "effort": "high" }

ask_panel { "prompt": "Is this retry logic safe? ...", "agents": ["codex", "claude", "deepseek"], "cwd": "C:/path/to/repo" }
```

First, the hub checks the call. The effort must be one the agent offers. Nesting depth is capped. A read-only helper
can only start read-only helpers. An editing call takes the folder's edit lock.

Then the hub continues the recent conversation for that caller, agent, folder, mode, model and effort, unless you
pass `fresh`. For a saved route it also uses the DSH endpoint identity. It puts the core rules, skill index,
preloaded skills and the agent's mode note before the prompt. Then it runs the helper: a warm worker for calls from
the MCP server, or a one-shot process from the terminal CLI.

The answer comes back to the caller, and the call is logged to `logs/calls.jsonl`, with the tokens it used when the agent
reports them. `npm run dashboard` renders that
log. Routing stays manual: you choose the helper, route and effort. The optional `jobs` table in `agents.config.json`
only suggests a helper when the user names none. A named helper always wins. The table is advice, not permission to
call one.

## From a terminal

These commands are for a checkout. On an installed copy, use `~/.agent-hub/bin/agent-hub` (or `agent-hub`) with the
same subcommands and options.

```powershell
node bin/hub.js models codex
node bin/hub.js ask deepseek "Say hello in one sentence."
node bin/hub.js ask deepseek --provider lab --model model-a --effort high "Compare these two designs."
node bin/hub.js ask codex "Review src/locks.js" --read-only --cwd C:/path/to/project
echo "a long prompt" | node bin/hub.js ask antigravity -
node bin/hub.js ask codex --effort medium --skills programming-principles --cwd C:/path/to/project "Fix the failing test and run npm test"
node bin/hub.js ask antigravity --read-only --model gemini-4-neon-high --effort high "Audit src/protocols.js"
node bin/hub.js panel --agents codex,claude,deepseek "Is this retry logic safe?"
node bin/hub.js panel "What does src/locks.js protect against?" --agents codex,claude
node bin/hub.js ask codex "Fix the failing test" --cwd C:/path/to/project --dry-run --json
node bin/hub.js stats --since 7d --json
node bin/hub.js presets export
node bin/hub.js presets validate my-presets.json
node bin/hub.js presets import my-presets.json --dry-run
node bin/hub.js presets preview medium
node bin/hub.js stats --computer --since 7d
node bin/hub.js parts
node bin/hub.js parts run 1226-a1b2c3
node bin/hub.js parts land 1226-a1b2c3
node bin/hub.js parts end 1226-a1b2c3
node bin/hub.js serve --cwd C:/path/to/project
node bin/hub.js inspect notes.docx
```

`work`, `connections` and `triggers` are described in [Work from other programs](automation.md). `workspaces` and
`remotes` are in [Several projects and other computers](projects-and-remotes.md), `history` in
[History, replay and undo](history.md), `parts` in [Runs of parts](pipeline.md#runs-of-parts), and `plugins` in [Plugins](plugins.md). Call a command without any options
and it prints what it accepts. Apart from `list`, `models`, `stats`, `inspect`, `ask` and `panel`, helpers can't use
these commands.

For either command, add `--skills testing,code-review` if those folders exist. Direct Gemini calls and Gemini-only
panels refuse a nonempty skill selection.

`ask` options: `--cwd <dir>` or `--workspace <name>`, `--skills a,b`, `--read-only`, `--fresh`, `--session <id>`,
`--model <name>`, `--provider <id>`, `--profile <desktop|headless>`, `--timeout <sec>`, `--effort <level>`,
`--alibaba`, `--as <caller>`, `--role <role>`, `--dry-run`, `--json`. Pass `--model` with `--provider` to select a
saved DSH route on `deepseek`. `--profile` is optional when both profiles define the pair. `panel` options:
`--agents a,b`, `--skills a,b`, `--role <role>`, `--cwd`, `--fresh`, `--timeout`, `--as`. Use `-` as the prompt to read it from stdin.
On a terminal, the CLI prints progress to stderr every 15 seconds, and Ctrl+C stops the helper.

To see what would run without running it, add `--dry-run` to `ask` (with `--json` for scripts). The preview shows the
resolved agent and route kind (`api`, `alibaba`, `saved-dsh` or `native`), provider/profile when safe to show, model,
effort, role, access (`read-only` or `can edit`), selected skills, folder and timeout. It also shows the policy
decision, the switched-off actions, an estimate of the tokens the call starts with, and the files your task names.
It also says `ready`, `requiresApproval` and `willExecute: false`, and reminds you that locks and free slots can change
before you start the real call.

The preview never contains the prompt, environment, command arguments, endpoint, credentials or role contract text.
It creates no lock, session, slot, log line, live feed or child process, and no generated patch for a saved route or
Alibaba model. The real `ask` makes the same checks first and tells you in plain words why it can't start. The preview exits 1 when the call is not ready, for example with policy `deny` or an invalid policy. A policy
`confirm` shows `requiresApproval: true` and stays `ready: true`, because an interactive terminal can approve it at
run time. See [Approval gates](#approval-gates). MCP tools have no dry-run mode.

`stats` and `presets` are described in [development](development.md#call-log-and-dashboard) and
[pipeline](pipeline.md#portable-presets). `serve` is in [OpenAI-compatible endpoint](openai-endpoint.md). `status`
and `gui status` are described with the [update manager](update-manager.md#status-commands).

## How a call works

1. The hub checks the call first. It refuses when the call is too many hops deep, when too many calls are already
   running on the machine, or when the [approval gate](#approval-gates) denies an editing call or needs confirmation
   the caller cannot give. For an editing call, it also refuses when another helper is editing that folder. Refusals
   come back at once, before anything runs. The approval gate is checked before route resolution and locks.
2. The hub starts the helper's CLI, or sends the prompt to a worker that is already running for this conversation. A
   short preamble tells the helper who is asking and that nobody can answer follow-up questions.
3. Every 15 seconds the MCP client gets a progress note saying what the helper is doing.
4. The hub reads the helper's final answer from its output, records the conversation, logs the call and returns the
   answer. If the call times out or is cancelled, the hub stops the helper and everything it started first.

The tools run these commands on the one-shot path; persistent workers use the same flags:

| Tool | Runs (edit mode) |
| --- | --- |
| `ask_claude` | `claude -p --permission-mode acceptEdits --output-format stream-json --verbose` (prompt on stdin) |
| `ask_codex` | `codex exec --approve-for-me --json --skip-git-repo-check -` (prompt on stdin) |
| `ask_antigravity` | `agy --mode accept-edits --settings <expanded agy/edit.settings.json> --input-format stream-json --output-format stream-json` (prompt on stdin as one JSON line) |
| `ask_deepseek` | `dsh --profile headless --patch dsh/headless.patch.yml --patch dsh/lean.patch.yml --permission-mode workspace-write --json -` (prompt on stdin) |
| `ask_deepseek` saved route | `dsh --profile headless --patch dsh/headless.patch.yml --patch dsh/lean.patch.yml --patch <generated provider layer> --patch <generated model/effort layer> --permission-mode workspace-write --json -` (prompt on stdin) |
| `ask_qwen`, `ask_glm` | `dsh --profile headless --patch dsh/headless.patch.yml --patch dsh/lean.patch.yml --patch dsh/alibaba.patch.yml --patch <generated model layer> --permission-mode workspace-write --json -` (prompt on stdin). `ask_deepseek` with `alibaba: true` runs the same with `deepseek-v4.1-flash-1214` |
| `ask_gemini` | Gemini Developer API, read-only source investigation |

Hub helpers get `dsh/lean.patch.yml` on top of the headless patch. It turns off 12 DSH tools that helpers never used:
workflows, subagents and messages to them, goals, and MCP resources. `todo_write` stays on. To get those tools back,
remove the lean `--patch` pair from the agent's `args` in `agents.config.json` and restart.

DeepSeek, Qwen and GLM helpers also get a short prompt note. It asks them to read only the lines they need, send
independent lookups together, and, when editing on Windows, run `node --test --test-isolation=none <file>`, because
the sandbox blocks child processes. The shared guide does not change.

## Read-only calls

Pass `read_only: true` (CLI `--read-only`). The helper starts in its own no-edit mode:

| Agent | Edit mode | Read-only mode |
| --- | --- | --- |
| Claude | `--permission-mode acceptEdits` | `--permission-mode plan --permission-prompts none --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config` |
| Antigravity | `--mode accept-edits --settings agy/edit.settings.json` | `--mode plan --settings agy/read-only.settings.json` |
| Codex | `--approve-for-me` (app-server: workspace-write sandbox) | `--sandbox read-only` (app-server: read-only sandbox, approvals `never`), without your own MCP servers, plugins and apps |
| DeepSeek, Qwen, GLM | `--permission-mode workspace-write` | `--permission-mode read-only` with a fixed list of tools: reading, the web, and a shell that can't write (always one-shot, see below) |

- Antigravity's plan mode alone does not stop writes (tested). The deny rules in
  [agy/read-only.settings.json](../agy/read-only.settings.json) do. Writes, edits and shell commands fail with
  "Matches user-configured deny rule". See [Antigravity permissions](#antigravity-permissions) for what each mode
  can read and run.
- MCP servers that you added yourself stay out of read-only calls, because nobody can know whether their tools write. They
  also stay out of editing calls while the `delete` or `network` gate is closed.
  Codex, Claude, Antigravity and DeepSeek Harness helpers get only the hub's own. When Codex can't say which servers
  it has, or one that is switched on has a dot or an equals sign in its name, the call is refused and the message says what
  to do.
- Claude loses its edit and shell tools. In read-only mode it loads only the skills-only MCP registration.
- Codex can still run commands that only read, which makes it the helper to ask for test runs.
- DeepSeek's persistent worker (ACP) has no permission modes. Read-only DeepSeek calls therefore always run the
  one-shot CLI, where the read-only preset is enforced. Saved DSH routes are one-shot too and use the same
  permission modes, skills and edit lock.
- Read-only is inherited. A read-only helper gets `AGENT_HUB_READ_ONLY=1`. The hub inside it makes every further
  call read-only and hides agents that have no read-only mode. That way a read-only helper can't get edits made by
  asking someone else.
- Read-only calls keep their own conversation. A question never resumes the conversation an editing call is using,
  and it never clears it by failing either.
- The prompt also gets `readOnlyNote`, which asks for a direct answer instead of a plan waiting for approval.

`npm run smoke` checks for file writes in read-only mode.

## Approval gates

By default, a permitted editing call runs without asking. The optional `approvalGates` setting can allow, confirm or
deny editing calls at the hub boundary; see [configuration](configuration.md#approval-gates) for its shape.

- Only editing calls are gated. A call with `read_only: true`, one that inherited read-only, every Gemini API call and
  every panel member are never gated, even when the setting is malformed. Any call that is not read-only counts as
  editing, including one that omits `read_only`.
- `allow` runs the call. `deny` refuses it (`policy_denied`) before route resolution or locks. `confirm` runs only
  after you answer `y` or `yes` at an interactive local terminal running `agent-hub ask` (or
  `node bin/hub.js ask`). Any other answer refuses the call.
- An unrecognized role value from a caller is ignored, and the hub infers the role as usual, so it can't loosen the
  policy either.
- If the policy is invalid, the hub refuses editing calls rather than allowing them. Editing calls are denied with
  `invalid_policy` until you fix it. Read-only calls still work.
- Only the trusted local CLI host asks you. MCP calls (`ask_*`, including background jobs), helpers, and
  non-interactive CLI sessions (pipes or redirected stdin/stdout/stderr) never confirm. There, a `confirm` decision
  is refused immediately with `approval_required`, nothing waits, and no slot or lock is taken. Prompts, MCP
  arguments, imported presets and handoffs can never approve a call.
- MCP refusal text and CLI diagnostics begin with the safe code (`approval_required`, `policy_denied` or
  `invalid_policy`), so callers can tell policy outcomes apart. Diagnostics for a malformed policy name the invalid
  field and the allowed values, without echoing what you configured.
- `approvalGates.delete`, `network` and `push` let an editing helper run without the means to delete files, use the
  network or contact Git servers. They are a guard rail, not a sandbox. The helper still runs. Before it starts, the
  hub takes the means away and tells it so:

  | Gate | What the helper loses | Agents |
  | --- | --- | --- |
  | `delete` | The shell and every tool that can delete files | Claude, DeepSeek, Qwen, GLM and Antigravity. A Codex call is refused, because Codex cannot work without its shell |
  | `network` | Web tools and the shell. Codex keeps its shell, in a sandbox without network | All |
  | `push` | Git contact with any server: push, and also fetch, pull and clone | All |

  With `delete` or `network` on `deny`, most helpers cannot run your tests, so run them yourself. `confirm` asks you in
  the terminal. Calls from a chat cannot ask, so there it works like `deny`. An invalid setting blocks editing calls
  altogether. A call is also refused when your own `args` or `modeArgs` for that agent set the same things, such as
  Codex's `-c sandbox_workspace_write.network_access=true`.
  The gates stop a helper that follows its tools, not a program that is out to get around them. With `delete` or
  `network` it also loses the MCP servers that you added yourself, because the hub can't know what their tools do.
  With only `push` it keeps those and its shell, and a script can still reach the network in another way.

`agent-hub ask <agent> "<task>" --dry-run --json` reports `policy.decision`, `requiresApproval` and `ready` without
running anything. It exits 1 when the call is not ready. See [configuration](configuration.md#approval-gates) for the
setting shape.

## Roles and handoffs

`role` names the helper's job: `reader`, `planner`, `implementor`, `auditor`, `test-writer`, `merger` or
`debloater`. Without it, the hub infers reader, planner, implementor or auditor as described under
[Harness Hub](#harness-hub). Test Writer, Merger and Debloater are assigned only explicitly.

- Auditor works read-only. Its contract scopes the review to the diff against `HEAD` (or the named base), changed
  symbols, callers and affected tests. It asks for findings backed by evidence only. Pass `read_only: true`.
- Test Writer (`test-writer`) adds or updates focused regression tests for the changed behavior. It starts from the
  diff rather than scanning the whole repository, and it never weakens checks to get green. It edits test files only
  when the call is not read-only; with `read_only: true` it returns a concrete test plan.
- Merger (`merger`) puts the finished work of several workers together. It solves conflicts, runs the tests and fixes what
  only breaks because the parts came together. It adds no features and never drops work or weakens a test to get a pass.
  When a part itself is wrong, it says so instead of repairing it. It is an editing call.
  In a [run of parts](pipeline.md#runs-of-parts) the hub calls it by itself.
- Debloater (`debloater`) finds dead code, duplication and unnecessary complexity while preserving behavior. It
  defaults to read-only, so pass `read_only: true` unless you explicitly want an editing call. In the
  [presets](pipeline.md#operation-presets) it runs after the auditor.

When a call names `role: "auditor"` or `"debloater"`, the hub adds the
[changes of the folder](pipeline.md#what-the-agent-is-told) to the prompt, because a read-only helper often can't run
Git. A role the hub only inferred gets no changes.

For CLI helpers, the hub puts the chosen role contract into the prompt before the task. The Gemini API reader gets no
role contract. A role never grants permission: `read_only`, folder locks and the normal guards still decide what
the helper may do.

Auditor, Test Writer and Debloater answers end with a compact JSON handoff (version 1):

```json
{"version":1,"requestedRole":"test-writer","findings":[{"location":"src/parse.js:42","severity":"major","issue":"...","action":"...","evidence":"..."}]}
```

A handoff has only `version`, `requestedRole` (`none`, `test-writer` or `debloater`) and `findings`. Each finding has
only `location` (a relative `file:line`, at most 400 characters), `severity` (`blocking`, `major`, `minor`, `nit`),
`issue`, `action` and `evidence`. `issue`, `action` and `evidence` are single-line text of up to 1000, 1000 and 2000
characters without control characters. The parser reads the last fenced JSON block, or the whole answer. It allows only
these keys, at most 100 findings and 32 KiB in total ([src/handoff.js](../src/handoff.js)). Handoff text never grants
permission.

A read-only helper has no `ask_*` tools. It asks for follow-up with `requestedRole`. The orchestrator, or a main
harness with full tools, then dispatches `ask_<agent>` with `role: "test-writer"` or `role: "debloater"`. It passes
the finding's location, issue, action and evidence in a standalone prompt. See
[Specialist roles and skill selection](skills.md#specialist-roles-and-skill-selection) for the matching skills.

## Sub-helper searches

Helpers normally have no `ask_` tools, so they can't delegate. The optional per-agent
[`subHelper`](configuration.md#sub-helper-searches) setting adds one narrow, read-only exception: a helper may hand one
broad search to a cheaper, fixed call of its own agent. The shipped configuration turns it on for Antigravity only.
Whether it saves anything has not been measured. A similar idea did not pay off for DeepSeek; see
[Scout and manager on long tasks](project-search.md#scout-and-manager-on-long-tasks). A valid setting adds a short
note to that agent's `list_agents` line, such as `can hand searches to gemini-helium-low`.

How it works:

- For a depth-zero call to an agent with a valid `subHelper`, the runner sets `AGENT_HUB_SUB_HELPER` to that agent's
  name for the helper process. Every other call sets it to an empty value, so a nested process never inherits it. It
  is an internal signal, never a tool input.
- A helper gets `delegate_search` only when the hub started it directly (depth exactly 1), with that signal and an assigned
  folder (`AGENT_HUB_WORKSPACE_ROOT`), and when `AGENT_HUB_CALLER` names the same agent. The agent must also be enabled, and
  its `subHelper` setting must still be valid when it is read again from the config file. The model and effort come from that file too, never from the
  environment.
- `delegate_search` takes one `question` string of 1 to 4000 characters. A whitespace-only question is refused
  without using one of the five calls. It calls the same agent through the hub with the assigned workspace root as
  `cwd`, read-only mode, `fresh`, one-shot execution (no persistent worker), no assigned skills (the normal core
  rules and skill index still arrive), the configured fixed model and effort, and a timeout of at most 300 seconds.
  A short fixed instruction asks for only `file:line` places with one sentence each, at most 300 words, no plan and
  no edits before the question. The answer is cut at 6000 characters.
- The nested call runs at depth 2. Its child gets neither `delegate_search` nor any `ask_` tool, and its
  `AGENT_HUB_SUB_HELPER` is emptied.
- One `delegate_search` may run at a time, and each helper connection may use it at most five times. If another
  search is already running, the hub's in-flight cap has no free slot, or the five-call limit is reached, the tool
  returns an error telling the helper to do the search itself. Nothing waits or queues, so it can't deadlock.
- Cancelling the tool call, closing the connection, or shutting down the hub stops the nested helper's whole process
  tree, like any other hub call.

The nested call uses an internal option in `askAgent` that allows a read-only self-call at depth 1 for the same agent
only. It is not exposed through any MCP tool input, the CLI or the environment. A normal self-call or a
self-delegation to another agent is still refused. Every other guard still applies to the nested call: `maxDepth`,
read-only inheritance, the in-flight cap, folder locks (not taken for read-only calls) and the call log. Persistent
workers fix their environment at start. The worker identity includes `AGENT_HUB_SUB_HELPER`, so a worker started with
the feature on is not reused without it, or the other way round. The nested delegate call itself is always one-shot.

When the feature is on for a call, the helper's prompt gets one extra sentence: "If you expect to open more than five
files before you can start, give that search to delegate_search once and check the places it returns. Do small
lookups yourself." Both Antigravity settings templates and Claude's `allowedTools` lists allow `delegate_search`. The
rule is harmless where the tool is not registered. Codex forwards `AGENT_HUB_SUB_HELPER` through its `env_vars` list.

## One editor per folder

Two agents editing the same files overwrite each other's work. So only one editing call may work in a folder tree at
a time, machine-wide. Before an editing call starts, the hub takes a lock in `locks/` for the folder's real path, so
8.3 short names and junctions don't hide a match. A second editing call on the same folder, a parent or a child is
refused with the name of the agent that is editing and since when. Wait, pass `read_only`, or use another `cwd`.
Read-only calls never take the lock.

A helper started by the lock holder may edit inside the held folder, because its parent is waiting on it. Helpers have
no `ask_<agent>` tools, so this only comes up when a helper runs `node bin/hub.js ask` from its own shell.
`AGENT_HUB_EDIT_TOKEN` carries the tokens of every editing call above it, so this works at any depth. A persistent
worker keeps one token across turns. Siblings started in parallel still exclude each other.

Locks left by a hub that died, or older than two hours, are cleared on the next call. A lock file that exists but
can't be read counts as held. Set `editLocks` to `false` to turn locking off.

The lock only covers calls made through the hub. It can't see your own agent editing the same folder while it waits
for a helper, a junction inside the folder that leads into another locked folder, or a helper writing outside its
`cwd` by absolute path.

## Panels

`ask_panel` (CLI `panel`) sends one question to several agents at once. It returns one section per agent: the answers
first, then anyone who could not answer and why. The section headings carry a random mark, so one answer cannot
[pass for another](prompt-safety.md). Members always run read-only, so a panel never edits files.

Without `agents`, the panel is every other agent with a read-only mode. The Gemini reader joins only when named,
because it bills per call. The same goes for agents with `"defaultPanel": false` (`qwen`, `glm`). A panel costs one
call per member. One [skill selection](skills.md#skills-for-delegated-helpers) applies to every non-Gemini member.

Up to `maxInFlight` members run at once. Set `panel.concurrency` to lower that. A member refused only because the
machine is busy waits and retries within its own timeout. Panels are offered only to the agent you talk to. A helper
the hub started can't start one, so panels never fan out into more panels.

A `blind_billboard` panel belongs to a pipeline run. Its four read-isolated slots each submit one note, and the hub
blocks reading any `billboard/note_*.md` until all four slots lock in. See
[Blind billboard panels](pipeline.md#blind-billboard-panels).

## Conversations and persistent workers

Calls resume the last successful conversation for the same caller, helper, folder and model within one MCP server.
Separate apps start independently, and CLI calls share one CLI conversation. The helper can't see your original chat.
Conversations rotate after 20 idle minutes, 90 minutes in total or 12 calls (`sessions` settings). Use `fresh` to
start over sooner, or `session_id` to pick a specific one. A failed call clears the saved pointer. The hub never
retries a prompt on its own, because a half-finished edit may already exist.

Saved DSH route calls are always one-shot. They include the endpoint identity (profile, provider, API and base URL)
in their conversation key, so the same model ID on different providers or profiles never shares history.

Inside an MCP server, helpers run as persistent workers: a second call in the same conversation goes to the running
process. Claude and Antigravity workers use streaming JSON over stdin, Codex uses its app-server, and DeepSeek uses
ACP. A server keeps up to four workers and closes one after 10 idle minutes. It stops them all when the app closes
(`workers` settings). The terminal CLI, explicit session ids and overlapping calls on the same conversation use
one-shot processes.

A persistent worker keeps the environment it was started with. The pool compares `AGENT_HUB_SUB_HELPER` as part of
the worker identity. So a worker started with the sub-helper feature on is never reused for a call with it off, or
the reverse. The nested [`delegate_search`](#sub-helper-searches) call is always one-shot.

## Progress

MCP clients that send a `progressToken` get a progress note every 15 seconds. The note gives the elapsed time, what
the helper is doing, the remaining budget when the call has a timeout, and how long ago it last printed anything.
The hub reads the step from each agent's own event stream: reading, editing or writing a file, running a command,
searching. Obvious credentials in commands and URLs (bearer tokens, `--token` values, `*_KEY=` assignments, query
strings) are masked.

Panels report each member, for example
`Panel: 2 of 4 done (1 failed). Waiting on deepseek (reading src/x.js, 120s remaining, last output 2s ago).` Clients
that reset their timeout on progress keep long tasks alive. Whether you see the notes depends on the app.

## Harness Hub

Harness Hub is a window that shows your agents at work. It opens when you prompt Claude Code, Codex, Antigravity or DeepSeek
Harness, or when one of them calls a helper. All chats on the computer share one window.

The picture is a tree. At the top of each one is a chat with the agent you talk to, called the architect. The helpers it
asked hang below it, and a helper's own searches hang below that helper.

### What the cards tell you

- The badge in the corner shows the role. Each role has its own colour and picture: a crown for the architect, a book for a
  reader, a hammer for an implementor, a magnifier for an auditor. Next to it you see how the work is going, such as
  "Working", "Done", "Failed" or "Idle". A dashed blue line leads to every helper that is working.
- A chat's card is named after your last prompt there, so you can tell five chats apart. Without a prompt it's named after
  its folder, or after its app when there is no folder. It also shows the model and effort, the folder, and the chat's crew:
  one small badge per helper, with a mark for how it's doing. Click a badge to open that helper. The chats in the sidebar
  show the same crew.
- A helper's card shows its role, job, model, effort, what it may do, its latest step, how many steps it has taken and how
  long it has been at it. It names a folder only when the helper works in another one than its chat.
- The last line says which program runs it, with a number such as `5204`. That is its process ID (PID), the one you see in
  Task Manager. If the same app holds more of your chats, the line also says `+1 chat` or `+2 chats`. A helper has this
  line only while it runs, and it says `+1 helper` when that program works on another one too.
- When a chat goes quiet, its app may end the part that ran it. The card then says "Chat closed · app still open". When the
  app is closed too, it says "Chat closed".
- When you zoom out, the cards leave out what you couldn't read anyway: first everything but the badge, the status and the
  title, then everything but the badge. Point at a small card to see its name.
- Helpers have a role: `reader`, `planner`, `implementor`, `auditor`, `test-writer`, `merger` or `debloater`. Pass `role` (CLI `--role`)
  to choose one. Otherwise a helper that can edit is an implementor. A read-only one whose prompt asks for a review or
  audit is an auditor, one that asks for a plan or design is a planner, and any other is a reader. Auditor, Test Writer,
  Merger and Debloater also receive [role contracts and a handoff format](#roles-and-handoffs). A role never changes what a
  helper may do.
- Under the Low and Medium preset, a chat's card also shows the [review](pipeline.md#review-check) of its code changes, for
  example "Audit done · debloat missing".

### Finding your way around

| To | Do this |
| --- | --- |
| Read a helper's prompt, steps and answer | Click its card, or select it and press Enter. The details open on the right. |
| See which AI programs are open | Look at the last line of the cards and at **Other AI programs** in the sidebar. |
| Choose which helpers you see | **Current task**, **Running** or **All** in the top bar. |
| Remove finished helpers | **Clear finished** in the top bar, which is only an eraser in a narrow window. Pinned helpers stay. |
| Pin, highlight, update or close a card | Right-click it, or select it and press Shift+F10. See [the right-click menu](#the-right-click-menu). |
| Find or filter cards | Press `/` and type, or click a role above the canvas. You only see the roles that are there, each with its number, and **Failed** when something failed. Search also finds the cards that a program runs, by its name or PID. |
| Move a card | Drag it, or select it and use the arrow keys. The lines follow and lead around other cards. **Arrange** or `A` puts everything back, except pinned cards. |
| Move the canvas | Drag the background or scroll. When some cards are out of view, a small map appears in the corner. Click it to go there. |
| Zoom | Ctrl and the mouse wheel, the buttons, or `+` and `-`. **Fit** or `F` shows the whole tree and keeps it in view (**Auto-fit on**) until you move or zoom yourself. |
| Give the canvas another shape | Resize the window. Chats and helpers go into the rows that show them largest. They stay where they are until another arrangement is clearly better. |
| See how many cards are working, done or failed | Look at the bar below the canvas. |
| Work inside a helper | Drag the edge of the details to make them wider, choose which steps you see, or search them. `[` and `]` go to the previous or next helper. |
| See every shortcut | Press `?`, or click **Shortcuts** at the bottom. |
| Fold or hide the sidebar | The button at its top, or Ctrl+B: full, icons only, hidden. |
| Choose an operation preset | **None**, **Low**, **Medium** or **High** in the top bar. See [Operation presets](pipeline.md#operation-presets). |
| See who does what in a preset, and the active pipeline run | **Presets & Pipeline** in the sidebar. |
| See every plugin you have, of Agent Hub and of your agent apps | **Plugins** in the sidebar. See [Plugins, skills and tools](#plugins-skills-and-tools). |
| Read, change or add skills, and see which ones are used | **Skills** in the sidebar |
| Look up what the hub's tools do, and see which ones are used | **Tools** in the sidebar |
| See which projects are indexed, and explore one as a map in 3D | **Indexes** in the sidebar. See [Indexes](#indexes). |
| Manage Reverse Engineer Anything (REA) and run read-only file identification | **REA** in the sidebar. See [Reverse Engineer Anything](rea.md). |

Zooming by hand stops at 25%, but **Fit** may go further out when you have very many chats.

### Other AI programs

The sidebar lists the AI programs that are open on your computer but run no chat or helper the hub knows of, such as Cursor
or Ollama. So the canvas only shows work, and every program is in one place: on the cards it runs, or in this list.

- Click a program to see its details. Right-click it, or press Shift+F10, to copy its process ID or update it.
- Its details say how the hub knows the program. **MCP native** is connected to the hub or was started by it. **Foreign AI** is
  a known AI app without a connection. With **Unknown**, only the name looks like one. For the last two, the hub can't see
  what they do.
- "Open, no active chat" means that the app ran a chat of yours earlier. It may also have one that you haven't written in
  since the window opened, because the hub only hears of a chat when you send a prompt.
- An app with several windows gets a line per window. If it has none, it gets one line.
- Command lines and window titles are never read, and you can't stop a program from here.

### The right-click menu

Right-click a card, and you can:

- **Pin here**: the card stays in this place when you arrange, stays visible when you only show the current task or running
  helpers, and stays when you clear finished helpers. A small pin marks it.
- **Highlight** it in yellow, green, blue or pink. Choose the same colour again to remove it.
- **Update** the app behind it: Claude Code, Codex, Antigravity or DeepSeek Harness. This is the same update as in the
  [manager](update-manager.md#update-the-agent-apps-by-themselves), but right away. If the app is in use, the update
  waits until you close it, and a note tells you so.
- **Close card**: takes it off the canvas, together with the helpers below it. Nothing is stopped: the chat goes on, helpers
  keep running and programs stay open. A closed chat comes back with your next prompt there, or when you click it in the
  sidebar.
- Open its details, hide its helpers, put a moved card back, or copy its summary, folder or process ID.

Right-click the empty canvas to tidy up everything at once:

- **Close all cards** empties the canvas. Pinned cards stay, and so do the cards above them. Like **Close card**, it stops
  nothing.
- **Clear finished helpers** removes the helpers that are done, failed or stopped. Below it is a row for each role that has
  some, such as **Clear finished readers**, to remove just those, together with the finished helpers they called. Pinned
  helpers stay, and so does a helper with a pinned or running one below it. Cleared helpers are gone for good.
- **Clear closed chats** takes the chats off the canvas whose card says "Chat closed". One comes back with its next prompt.
- **Show the closed card**, or **Show 3 closed cards**, brings back everything you closed. A chat and its helpers count as one.
  You can also arrange the cards or fit them to the window here.

Pins, colours and closed cards last until you close the window.

### Plugins, skills and tools

**Plugins** lists the [plugins](plugins.md) of Agent Hub and the ones you installed in Claude Code, Codex, Antigravity and
DeepSeek Harness. Each says what it adds and whether it's on. When one of these apps isn't open, its plugins are
marked **Offline**. The page only shows plugins. To switch one of Agent Hub on or off, use `agent-hub plugins enable ID` or
`disable ID`, and for the others their own app.

**Skills** has a folder for each place that skills come from: your own, the ones that come with Agent Hub, and one for each
plugin with skills. Click one to read or change it, then choose **Save** or press Ctrl+S.

- To add skills, drop Markdown files anywhere on the page, or click **New skill**. A dropped file opens with its name and text
  filled in and isn't saved yet, so you can read it first. That matters when it's from someone else, because your agents
  follow what a skill says.
- **When to use it** is the one sentence that agents see before they load a skill. Without it, you can't save.
- Your own skills go into `local/plugins/my/` and stay on this computer. Agents know them as `my-` and their name, such as
  `my-release-notes`. A name like `release-notes/german` adds a topic to a skill of yours.
- What you change in a skill of Agent Hub stays when Agent Hub updates. The new version of the skill is then beside yours,
  with `.new` at the end of its name. In a Git checkout, commit your change first: updates wait while something is uncommitted.
- To remove a skill that has topics, remove the topics first.
- A plugin that is off, or whose files were changed outside of the window, can only be read. The page says which command turns
  it on.
- Agents get a changed text the next time they load the skill. If you have changes that aren't saved, the window asks before it
  closes or restarts.

**Tools** explains every tool that the hub gives to your agents, and what they can pass to it. Tools are part of the program,
so you can't add one here.

In both lists, click the title of a folder to fold it away, and again to bring it back. The arrow beside a skill does the same
with its topics. A search looks into folded lists, too, and they are all open again the next time you open the window.

Skills and Tools open with a **leader board**: how often each one was used in the last 7 days, the last 30 days or since the
counting began, by your chats and by helpers together. A skill counts when an agent loads it, or when the hub hands it to a
helper. At the end of the list you see which ones nobody used. The numbers are in `local/use-counts.json`. That file holds
names, counts and dates, and nothing about what was asked or answered. Delete it to start at zero again.

### Indexes

**Indexes** lists every project on this computer that has a [search index](project-search.md) of Agent Hub, with its files,
symbols and vectors, its size on disk and when it was last read. When the folder of a project is gone, the page says so.

Click an index to see it as a map in 3D. The hub cuts every file into pieces and turns each one into a vector: 384 numbers that
say what it is about. The search for meaning compares those numbers. The map gives each piece a point, so that pieces about
similar things lie close together, even when they are in different folders.

The white or black dot is the middle of the project, and a line leads from there to every piece. Lines that go the same way run
together like the strands of a cable, so thousands of them don't cover the map. A long bundle to a group of points far out
usually means that this part of the project is about something else than the rest.

You can move the map with whatever you have at hand:

| With | Turn | Zoom | Move |
|---|---|---|---|
| A trackpad | Two fingers | Pinch, or two fingers with `Ctrl` (`Cmd` on a Mac) | Two fingers with `Shift` |
| A mouse | Drag | The wheel | Drag with `Shift` |
| A touchscreen | One finger | Two fingers apart or together | Two fingers |
| The keyboard | The arrow keys | `+` and `-` | The arrow keys with `Shift` |
| The buttons in the corner | The arrows | Plus and minus | |

Zooming goes to where your pointer or your fingers are. Hold a button down and it goes on. The button in the middle, or `0`,
shows the whole map again. A trackpad and the wheel of a mouse look nearly the same to a program, so the map goes by how you
begin: a whole notch straight up or down is a mouse.

- Click a point to see its file, its lines and the five pieces that are closest in meaning. Click one of those to go there.
  With the keyboard, Enter takes the point in the middle, and Tab leads on to the list.
- The colours are the largest folders of the project. Click a folder below the map to see where it lies, and again to see all.

384 numbers don't fit into three, so the map can only be a good sketch: some neighbours end up further apart than they are. The
list of the closest pieces is more exact. It takes the likeliest 48 and compares their whole vectors, so it rarely misses one.

The first map of a large project takes a few seconds, and after that it's there at once until the index changes. A project with
more than 15,000 pieces shows an even choice of them. The page only reads: nothing here changes, refreshes or deletes an index,
and nothing leaves your computer. An index without vectors has no map. Your agents add them when they index a project with
meaning search on.

### The terminal

The native window has a **Terminal** page with tabs, each running your own shell: PowerShell on Windows, your login shell
elsewhere. It starts in your home folder. To start somewhere else, type another folder under **Folder** and choose **New
terminal**. There can be up to eight tabs, and each keeps its own shell, screen and scrollback. A tab is named after the
shell and a number, or by a title that a program sets. Close one with its **x** or a middle click; a running shell asks
first, while an ended one closes at once.

Ctrl+C copies a selection, and otherwise stops the running command. On a Mac, Cmd+C copies and Ctrl+C always stops.
Ctrl+Shift+C and Ctrl+Shift+V copy and paste. A paste of several lines asks first, unless the program in the terminal
takes care of that itself. Ctrl+Tab and Ctrl+Shift+Tab move between tabs, Ctrl+Shift+T opens one, and
Ctrl+Shift+W closes the current one. Programs keep running while you look at another page or tab, and a background tab
shows a dot when it has new output. Programs end when the window closes. **Update** and **Restart** ask first while a
terminal is open.

**Scrollback** chooses 1,000, 5,000 or 20,000 lines for new terminals; it lasts until the window closes. Programs get
mouse events in the usual X10, UTF-8, SGR and urxvt notations, including motion while a button is held or all motion.
Hold Shift to select text instead.

The shell belongs to the window alone. Agents, the browser page and other programs can't reach or read anything in it.

### When it opens and closes

The window stays open until you close it, or until all four harnesses have been closed for ten seconds and no helper
runs. After you close it, it stays closed for that chat. A prompt in a new chat opens it again. Closing it never stops a
helper. `npm run window` opens it by hand or brings it to the front. Helpers that are already running appear within
about ten seconds.

Under **Settings** in the sidebar, you can let it open only when helpers run or only by hand. You can also have it open
again at every prompt, stay open without harnesses, or stay on top (Windows). The same place lets you change the theme,
the small map and which helpers are shown. These choices are kept in `local/harness-hub.json`. To turn the window off
completely, set `"enabled": false` in the [`harnessHub`](configuration.md) setting and restart your apps.

On Windows, the native Harness Hub and Agent Hub Manager windows hide the system title bar and place Minimize,
Maximize/Restore and Close on the right of the top bar. Drag any empty header space, page title or brand area to move
the window, double-click it to maximize or restore, and drag any edge or corner to resize. Closing a maximized or
fullscreen window remembers your last normal window size for the next launch.

### How it works

- The [lifecycle hooks](skills.md) tell the window when you send a prompt and when a turn ends. They give up after less than a
  second, never change what your agent sees, and stay quiet inside helpers. Claude Code doesn't name its model in a
  hook, so the window reads it from the end of that chat's transcript. Under the Low and Medium preset, the end of a
  turn also says whether the [audit and debloat steps](pipeline.md#review-check) are done.
- The first prompt or call starts `bin/harness-hub.js`, which serves the window on `127.0.0.1`. It starts the
  [native window](development.md#native-window) when that is installed and selected by the
  [runtime variant](configuration.md#runtime-variant) (`auto` by default). The native window receives its one-time code
  over stdin.
- If the native window is missing or can't connect, the hub opens the page as an app window in Microsoft Edge, Chrome, Brave
  or Chromium. It uses a temporary profile of its own, not your normal one, and removes it at the end. If there is no
  such browser, if it can't show the page, or on Linux without a display, there is no window, and the hub doesn't try
  again for ten minutes.
- The window never holds up a call. The hub sends updates in the background with short timeouts. If the window fails, calls
  go on without it.
- The hub looks for AI programs as soon as the window starts. While it looks again, the ones it already knows stay.

What it keeps, and who can see it:

- Prompts, steps and answers are kept only in memory, never in a file, and are gone when the window closes. Common API key
  formats and logins in URLs are masked, and commands are masked as in the progress notes.
- So that a restart doesn't empty the window, the hub writes a small note of your chats and programs to
  `run/harness-hub/snapshot.json` under the state directory. It holds no prompts, transcripts, command lines or full
  paths. It's at most 30 sessions, 64 processes and 256 KiB, expires after 30 minutes, and is removed when the window
  closes normally.
- Only the hub and its hooks can write to the window, with a random token from `run/harness-hub/window.json`. Only the window
  the hub opened can read it.
- It shows your latest prompt in each chat and the calls made through the hub. It doesn't show your agent's own replies or its
  built-in subagents. Antigravity reports its steps as they happen but its text only at the end. Very long texts are
  cut. A call keeps its newest 400 entries, and the window keeps up to 30 chats and 80 calls.

## Timeouts and cancelling

`ask_*` and `ask_panel` accept `timeout_sec` up to 5400 seconds (90 minutes), and `wait_jobs` accepts `wait_sec` up
to 5400. `yield_after_sec` stays at most 3600. On Antigravity, `wait_jobs` still clamps its wait to 165 seconds, to
stay inside the host's MCP RPC limit. Polling again never stops the underlying job. A wait that returns running
status is not a failure. The call keeps running until it finishes, its own timeout expires, or it is cancelled, or
the app disconnects. The stale-lock guarantee stays at two hours, which is longer than the 5400-second call cap.

When a call times out or fails, the hub stops the helper and every process it started. On Windows it uses
`taskkill /T /F`; elsewhere it stops the process group. It does this before reporting and releasing the folder lock.
This matters on Windows, where `claude` and `codex` run through npm `.cmd` shims, and stopping only the shim would
leave the agent running. If a stray process keeps the output open, the hub stops waiting after three seconds.

Cancelling a tool call in the app stops its helper the same way, logs the call as `cancelled`, and stops a panel from
starting further members. Helpers also stop when the app disconnects or when you press Ctrl+C on `bin/hub.js`.
If the hub itself is killed, for example in Task Manager, a small second process notices and stops its helpers within a few
seconds. It runs only while helpers do, and only stops programs that this hub started.

## Loop guards

Agents calling agents could loop, with A asking B and B asking A, and burn quota. The main guard is structural. A
helper's own hub connection is [skills-only](#mcp-modes), so through MCP only the agent you run yourself can start
helpers. A helper cannot start another except for the narrow read-only [`delegate_search`](#sub-helper-searches)
exception. A helper can still run `node bin/hub.js ask` or `panel` from its shell if its permissions allow commands.
Two more guards cover that path:

1. Depth. Every helper gets `AGENT_HUB_DEPTH` one higher than its caller. A hub at `maxDepth` (2) refuses.
2. In-flight cap. Each running call leaves a file in `run/`. When `maxInFlight` calls are running on the machine, new
   ones are refused. The shipped `agents.config.json` sets `maxInFlight` to `6` to support 6 parallel workers. When
   the setting is omitted, the fallback default is `3`. A loop is a chain of calls running at once, so this stops it
   even if the depth variable gets lost. Counting happens under one machine-wide lock (`locks/hub.mutex`), so hubs
   starting calls at the same moment cannot overshoot. A lock left by a dead hub is broken after three seconds.

The hub passes the mode and depth to helper processes. A client that drops them would give its helper a full hub at
depth zero. See the `env_vars` line in [codex.md](../examples/codex.md). Keep those registrations as the examples
show.

## Antigravity permissions

In print mode, `agy` cannot ask anyone for approval. The hub starts it in agy's Turbo permission mode
(`toolPermission: "always-proceed"`), with `enableTerminalSandbox: false` for each session. Explicit ask and deny
rules still apply. The hub supplies the settings through files it expands from [agy/](../agy/): `{home}` and
`{hubRoot}` become real paths in `local/agy/`.

| | Edit mode | Read-only mode |
| --- | --- | --- |
| Read files | Home folder access, with explicit credential exclusions | Same |
| Credential stores | agy's file tools are denied these: `.ssh`, `.aws`, `.azure`, `.config`, `.docker`, `.kube`, `.gnupg`, `.git-credentials`, `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.vault-token`, `.terraform.d`, Cargo, Maven and Gradle credentials, `.claude.json`, `.claude/.credentials.json`, `.codex/auth.json`, `.dsh/.credentials.yaml`, `.gemini/oauth_creds.json`, `.gemini/google_accounts.json`, all of `AppData/Roaming` and `AppData/LocalLow`, the Google, Microsoft, Brave, Mozilla and Store-app folders under `AppData/Local`, and the hub's `local/` (Gemini key). A deny beats the allow rules. **Shell commands are not covered** (see below). | Same, and there is no shell |
| Edit files | Workspace edits auto-approved | Denied by explicit write and edit deny rules |
| Shell commands | Run without approval (Turbo, no terminal sandbox) | Denied by explicit command deny rules |
| MCP tools | Run without approval. The hub supplies `get_skills` and the [workspace lookup tools](project-search.md) its `helperTools` setting lists (assigned workspace for lookup). | The hub lookup tools are allowed. Your other MCP servers are denied, also those of plugins and of the project. |

Notes from testing: `command(...)` allow rules match only the exact command line (`command(node)` does not allow
`node --version`), so edit mode does not try to list allowed commands. Without a terminal sandbox, shell commands
run with your full account permissions. They can *read* anything your account can and reach the network. That means
the credential denies cover agy's file tools, not its shell. Even so, prefer read-only calls for untrusted
repositories. Other files under your home folder that hold secrets, such as a repository's `.env`, are readable
unless you add a deny rule for them to the templates in [agy/](../agy/). All 16 read-only
[workspace lookup tools](project-search.md) are allowed in read-only Antigravity without using a shell. A helper
connection still registers only its `helperTools` list. Both templates also allow `delegate_search`, which is
harmless when the tool is not registered.

When `agy` still refuses something, it sometimes cancels the turn. Other times it reports success with only the
sentence it wrote before the tool ran. The hub treats both as failures and says what was refused and why. It shows
the actions agy lists in `denied_actions`, or the refused tool with the first line of its error. One example is
`read_file (permission check failed for read_file "…": Permission denied …)`. A turn that recovers from a refused
tool and then answers is fine. The agent's `promptNote` (one per mode) tells Antigravity what it can use.

## Gemini API reader

Run `npm run setup:gemini` once on each device. It creates `local/.env` from the tracked example without replacing
an existing file. Replace the value of `GEMINI_API_KEY` there. Use a key for the Google project connected to the
billing account with your credits. The reader loads the key on demand and never passes it to CLI helpers.

Use `ask_gemini` for reading code, with the project folder as `cwd`:

```powershell
node bin/hub.js ask gemini "Where are sessions rotated? Cite source paths." --cwd .
```

The default model is `gemini-3.5-flash-lite`; `gemini-3.1-flash-lite` is the other choice, through the `model` option
or `--model`. The reader can list source files, search text and read line ranges. It cannot run commands or edit
files. Queries and the excerpts it reads go to Google. File filters skip hidden files, known credential files, links
and generated folders. They cannot catch every secret inside source, so only point the reader at code you can share.
The workspace path/symbol/embedding indexes reuse these source filters and also respect `.gitignore`. The reader keeps
its own tools, live checks and permissions unchanged. An MCP connection keeps recent chats in memory; CLI calls start
fresh. The reader never switches to a subscription agent on its own.

A call has no step limit. The reader takes as many model turns as it needs, and one turn can make up to six file
reads or searches. Every turn resends the conversation so far, so later turns cost more. Two things end a call that
never answers: its timeout (`timeout_sec`, or `defaultTimeoutSec`) and the monthly spending cap below. Either one
ends in an error without a partial answer. A timeout names the number of seconds and is recorded as timed out, while
a caller cancel stays a cancel. Give large reviews a longer timeout. Skills are never sent to the reader; only the
core rules are.

### Monthly spending

`agents.gemini.monthlyUsd` (default 10) caps spending per UTC calendar month. A value of 0 blocks requests. All
processes using this checkout share a ledger in `local/usage/gemini-budget.json`. Before each request, the reader
reserves an estimated upper bound and later reconciles it with the reported usage. Failed requests and missing usage
keep their reservation. Cached input is charged at the full input price. Prices are the
[standard Gemini text rates](https://ai.google.dev/gemini-api/docs/pricing) in `src/gemini-budget.js`. Update them if
Google changes its rates.

The ledger can't see your credit balance, other checkouts, other devices or other API clients. Split the budget
across devices. As a second safeguard, set a
[project spend cap](https://ai.google.dev/gemini-api/docs/billing#project-spend-caps) in AI Studio. Deleting the
ledger resets local accounting. Keep `local/` private.
