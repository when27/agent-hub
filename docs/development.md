# Running Agent Hub from source

Read this when you work on Agent Hub itself, or when you manage a checkout instead of the installed copy. The
[installer](../README.md#install) does all of this for you.

- [Set up a checkout](#set-up-a-checkout)
- [Commands](#commands)
- [Updating a checkout](#updating-a-checkout)
- [Call log and dashboard](#call-log-and-dashboard)
- [Smoke test](#smoke-test)
- [Project layout](#project-layout)
- [Removing a checkout](#removing-a-checkout)

## Set up a checkout

Here is how to get a checkout ready: get the hub and the agents you need, register the hub in each app, and run the
checks. The steps marked as optional can wait.

### 1. Get the hub

Install [Node.js](https://nodejs.org) 24+ and Git, then run these commands. Node 20.3+ is enough for baseline
`find_files`, `find_symbol` and skills. Persisted `project_index` databases with Tree-sitter AST, FTS5, code graph,
HNSW and local TypeScript LSP require Node 24+.

```powershell
git clone https://github.com/when27/agent-hub.git
cd agent-hub
npm ci
```

`npm ci` installs the pinned Tree-sitter parser, WASM grammars, TypeScript language service, JSON-RPC runtime and
ONNX/tokenizer dependencies. Recent npm versions may report that the install script of `onnxruntime-node` was blocked.
On Windows x64 that is fine: the CPU runtime the hub uses ships in the package.

### 2. Install and sign in to the agents

You only need the agents you use. The hub skips any CLI that is not on PATH.

| Agent | Install | Sign in | Tested with |
| --- | --- | --- | --- |
| Antigravity | `winget install Google.AntigravityCLI` | your Google account in `agy` | `agy` 1.6.4 |
| Claude Code | `npm install -g @anthropic-ai/claude-code --allow-scripts=@anthropic-ai/claude-code` | `claude auth login` | 2.1.346 |
| Codex | `npm install -g @openai/codex` | `codex login` | 0.177.4 |
| DeepSeek Harness | the DeepSeek Harness desktop app; add its `bin` folder to your user PATH | save your key on the app's Models page (DeepSeek API) | |

- On Windows, without `--allow-scripts`, `claude.exe` stays a placeholder that Windows refuses to run.
- The hub runs `dsh --profile headless`, which ships with dsh's credentials store turned off. The hub passes
  [dsh/headless.patch.yml](../dsh/headless.patch.yml), which turns it on, so the key saved on the Models page is used.
  The signed-in DeepSeek Account can't be used from headless; dsh refuses it. For parallel calls, the hub answers each
  MCP request separately, including errors. In both headless and ACP mode, dsh owns the model transcript. Its
  DeepSeek Messages adapter uses `tool_use_id`, which is the equivalent of Chat Completions' `tool_call_id`. dsh
  recovers unanswered calls with error results after interruptions. It also rejects incomplete or duplicate results
  before sending the next request.
- On Windows, the hub adds the PATH saved in the registry to its own. That way a CLI installed after an app started
  is still found.

### 3. Register the hub in each app

For automatic setup, start each app you want once so its profile exists. Run `node bin/updater.js install --dry-run`,
then `node bin/updater.js install`. Supply `--projects "<absolute path to projects>"` for clients that start outside
your projects. The manager handles steps 3 and 4. Restart clients and review any hook trust prompts. The manual
instructions below cover individual clients.

Use the matching file in [examples/](../examples/) and replace `<path-to-agent-hub>` with the full path to your clone.
Forward slashes work on Windows. Each registration sets `AGENT_HUB_CALLER` to that agent's name.

| App | How | Example |
| --- | --- | --- |
| Claude Code (desktop Code tab and `claude` CLI) | `claude mcp add ... --scope user` | [claude-code.md](../examples/claude-code.md) |
| Antigravity (app and `agy` CLI) | `agy mcp add`, or edit `~/.gemini/config/mcp_config.json` | [antigravity.mcp_config.json](../examples/antigravity.mcp_config.json) |
| Codex (app and `codex` CLI) | `[mcp_servers.agent-hub]` in `~/.codex/config.toml` | [codex.md](../examples/codex.md) |
| DeepSeek Harness desktop app | `insert:` block in `~/.dsh/profiles/desktop/cordis.patch.yml` | [deepseek-harness.md](../examples/deepseek-harness.md) |

The Antigravity and DeepSeek desktop apps start the hub in their own app folder, where it cannot reach your projects.
Their examples set `AGENT_HUB_PROJECTS_DIR` to the folder that holds your projects. Replace `<path-to-your-projects>`
with its full path. The hub uses that folder only when it was started outside it, so `agy` run inside a project still
uses that project. In these apps the agent activates a project by name each session, for example
`project_index {"action":"activate","path":"my-project"}`. Mention the project in your request. To check any app, ask
it to run `project_index` with `{"action":"status"}` and read "Trusted startup folder".

Codex passes only listed variables to MCP servers. Keep the `env_vars` line from
[codex.md](../examples/codex.md), including `AGENT_HUB_SUB_HELPER` for sub-helper searches. Without it, depth,
read-only, the edit lock and the helper workspace lookup root stop working through Codex.

### 4. Install shared skill instructions

Run `npm run setup:skills` from a trusted checkout. It installs lifecycle handlers and updates the marked fallback
instructions for installed clients. The handlers run code from this checkout across projects, so keep the checkout at
this path. Restart the clients afterwards. If you install another client later, run setup again. In Codex, open
`/hooks`, inspect the SessionStart command and trust it, because Codex skips untrusted hooks. Review any hook prompts
in the other clients too.

| Client | Global instructions (default location) |
| --- | --- |
| [Codex](https://developers.openai.com/codex/guides/agents-md/) | `~/.codex/AGENTS.md` |
| [Claude Code](https://code.claude.com/docs/en/memory) | `~/.claude/CLAUDE.md` |
| [Antigravity](https://antigravity.google/docs/rules/) | `~/.gemini/GEMINI.md` |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/agent-instructions/README.md) | `~/.dsh/AGENTS.md` |

### 5. Add the Gemini key (optional)

Run `npm run setup:gemini` and replace `GEMINI_API_KEY` in the new `local/.env`. Keys never go in Git. See
[Gemini API reader](agents.md#gemini-api-reader) for more.

### 6. Set up local embeddings (optional)

Run `npm run setup:embeddings` once to download and verify the local MiniLM model (`Xenova/all-MiniLM-L6-v2`), which
backs `semantic_search` and semantic hybrid ranking. See [local model setup](../examples/local-embeddings.md) for
checksums and offline installation. Without it, baseline lookup, Tree-sitter AST, BM25 keyword search, code graph and
TypeScript LSP still work offline.

### 7. Restart and check

Restart every app you registered. Each one starts its own copy of the hub when it starts, and loads new hub code only
then. Then run:

```powershell
node bin/hub.js list
npm test
npm run smoke -- --quick
```

`list` should show every installed agent as callable. `npm test` is free. The quick smoke test uses real quota. By
default it includes Qwen and GLM when `dsh` is installed. To ask only Codex and Claude, use `npm run smoke -- --quick
--agents codex,claude`.

### 8. Index your projects (optional)

The indexed search tools need one index per project. With the hooks from step 4 installed, each agent checks for one
at the start of a conversation about a project. If the project has no index, the agent asks before your first request
whether to index it with meaning search (needs step 6), without it, or not at all. It asks once per project in a
conversation, not after a resume or compaction, and helpers never ask. A "no" lasts for that conversation. This is an
instruction to the agent, so a model can occasionally miss it.

If a scan finds more than 10,000 eligible files, the hub pauses before saving changes, and the agent asks whether to
proceed. If you approve, that covers the project's saved index and future refreshes. Declining leaves any existing
index intact. Large projects can take more time, memory and disk space, especially with embeddings enabled. See
[large projects](project-search.md#large-projects) for the approval and retry steps.

To index without waiting for the question, ask the agent to run this in a session started in the project's folder:

```text
project_index {"action":"activate","path":".","embeddings":true}
```

Leave out `embeddings` if you skipped step 6. Later sessions started in that folder open the index on their first
indexed search. See [Project search](project-search.md).

## Commands

This table lists the commands for setup, checks and everyday work. The last column shows whether a command uses
quota.

| Command | What it does | Uses quota? |
| --- | --- | --- |
| `node bin/updater.js doctor` | Checks dependencies, integrations, context, indexes and restarts without applying changes | No |
| `node bin/updater.js install` | Sets up the clients it finds, including MCP registrations and lifecycle hooks | No |
| `node bin/updater.js clients` / `clients install claude codex` | Lists agent CLIs, or installs the ones you choose with winget or the vendor script | No |
| `node bin/updater.js update --dry-run` | Previews a source update and local changes | No |
| `node bin/updater.js repair` | Recovers an interrupted update or reconciles the current checkout | No |
| `node bin/updater.js variant auto\|js\|rust` | Saves the runtime variant (`--dry-run` previews it) | No |
| `node bin/updater.js terminal [--projects DIR]` | Opens an allowlisted external terminal in a folder that exists (`--dry-run` only plans) | No |
| `node bin/updater.js status [--json]` | Read-only hub status: runtime, agents, MCP servers, window, Manager GUI presence, in-flight slots | No |
| `node bin/updater.js gui status [--json]` | Read-only report of Manager GUI presence | No |
| `node bin/hub.js list` | Shows each agent and whether you can call it | No |
| `node bin/hub.js ask <agent> "<prompt>"` | Asks one agent and prints its answer (`--dry-run [--json]` shows a preview without running) | Yes, one call |
| `node bin/hub.js panel "<question>"` | Asks several agents at once, read-only | Yes, one call per agent |
| `node bin/hub.js stats [--since 1h\|24h\|7d\|30d\|all] [--computer] [--json]` | Tool-call and execution statistics the hub observed from helpers, taken from the call log (any positive `<n>h`/`<n>d` range works) | No |
| `node bin/hub.js work\|triggers\|connections\|workspaces\|remotes\|history\|plugins` | [Jobs and events](automation.md), [projects and other computers](projects-and-remotes.md), [history](history.md) and [plugins](plugins.md) | Only `workspaces run`, `remotes ask` and `history replay` |
| `node bin/hub.js inspect FILE [ENTRY]` | Shows what is [inside a file](file-parsers.md) | No |
| `node bin/hub.js presets export\|validate FILE\|import FILE --dry-run\|--apply` | Exports, checks, previews or explicitly applies a [portable preset](pipeline.md#portable-presets) | No |
| `npm test` | Runs offline tests with fake agents | No |
| `npm run smoke` | About 20 real calls that check everything end to end | **Yes** |
| `npm run setup:skills` | Installs or refreshes the lifecycle hooks and global instructions for each client | No |
| `npm run setup:embeddings` | Downloads and caches the local MiniLM model for `semantic_search` | No |
| `node bin/benchmark-search.js .` | Measures HNSW recall@5 and latency on an indexed project | No |
| `node bin/benchmark-relevance.js` | Scores hybrid, keyword and semantic search against labelled queries with its own `local/bench` index. A comment directly above a target counts as a hit | No |
| `node bin/benchmark-tasks.js` | Checks task answers, planted bugs and removed features (`--long`). With `--run` it also compares DeepSeek across `--ways` (`plain`, `all`, `few`, `lean`, `tips`, `scout`, `manager`) in a Git repository with packages | Only with `--run` |
| `npm run dashboard` | Builds `logs/dashboard.html` from the call log | No |
| `npm run setup:gemini` | Creates `local/.env` for the Gemini API key | No |

The [update manager](update-manager.md) needs Node 24+. `npm run manager -- gui` opens its window when the Harness Hub
app is installed and its browser page otherwise, and `npm run build:manager` builds the launchers under `dist/`.

## Updating a checkout

This section shows how to update the checkout and get the clients to use the new code.

Run `node bin/updater.js update` from a trusted checkout. The manager can fast-forward a clean `main` branch from the
official origin. If you have local changes, or you pulled the checkout yourself, use
`node bin/updater.js update --local`. Run `node bin/updater.js doctor` afterward. Restart clients listed in the
report, including any running in the system tray. Older servers without heartbeat support need a one-time restart. See
[recovery and rollback](update-manager.md#recovery).

## Call log and dashboard

The call log keeps a record of every call that starts, and the dashboard turns it into a page you can look through.

`logs/calls.jsonl` records every call that starts. It stores the caller, agent, depth, folder, read-only flag,
duration and worker pid. It also notes whether the call was refused, cancelled, timed out or failed, with the error if
there was one. CLI agent calls include the first 500 prompt characters. Gemini calls don't.

`npm run dashboard` writes `logs/dashboard.html`. `npm run dashboard -- --open` opens it. It shows calls over time by
agent, the outcome per agent, who asks whom, the time each call took, a per-agent table with median and p90 time,
read-only share and worker reuse, and the latest calls with their errors. Filters cover time, agent, caller and mode.
It is one file that loads nothing from the network. Prompts are left out unless you pass `-- --prompts`, and folders
show only their last two parts. It makes no agent calls.

`agent-hub stats` (`src/metrics/report.js`) reads only the newest 8 MiB of `logs/calls.jsonl` by default, and older
lines are reported as truncated. It skips unparseable lines and reports aggregates: calls, completed, failed,
cancelled, timedOut, refused, total and average duration, output characters, worker reuse, tokens, tool counts and
coverage, in total and per agent. Outcomes are exclusive, in the order cancelled, timedOut, refused, failed, completed.
`--since` accepts `all`, a positive `<n>h` or `<n>d` range (for example `1h`, `24h`, `7d`, `30d`), or an
epoch-millisecond cutoff from code. The report never returns prompts, commands, folders, errors or raw lines.

New calls also log an optional `toolCounts: { "v": 1, "hub": n, "other": n, "unknown": n }` field.
`src/metrics/tool-counter.js` counts it from the helper's event stream while the call runs, for Claude, Codex,
Antigravity, DeepSeek headless and ACP. It samples the stream through `noteEvent` in `src/progress.js`. Explicit
Agent Hub MCP namespaces count as `hub`. Other explicit MCP namespaces and well-known ordinary coding tools count as
`other`. Bare ambiguous or unrecognized names count as `unknown`. Duplicate ids within one call are counted once,
inside a limited window. The counter keeps only three integers. It stores no tool arguments, prompts, paths, commands
or output. Gemini API calls, legacy log lines and malformed `toolCounts` values have no counts and are reported as
missing coverage. These counts come from observed helper event streams and this execution log only, never
machine-wide tool usage.

The leader boards of Harness Hub have their own file, `local/use-counts.json`. `src/metrics/use-counter.js` counts each call of
a tool of the hub, each skill that `get_skills` returns, and each skill that a helper gets with its prompt. It keeps the
hub's own names of tools and skills, how often chats and helpers used them, the last time, and a number for each of the last
30 days: at most 300 names and 1 MiB. Counts are written about once a second under the hub's lock, so several hubs can count
at the same time. A file that isn't readable is moved to `use-counts.json.damaged` and counting starts again. Counting never
fails a call.

New calls also log `tokens: { "v": 1, "newInput": n, "cached": n, "generated": n }` when the agent says what it used, also
when the call failed, was cancelled or ran out of time. `src/metrics/token-counter.js` reads the same events. The three
numbers never overlap: `newInput` wasn't read from a cache (what was written to one is included), `cached` was, and
`generated` is the output with its reasoning. When the agent gave no usable number, the field is left out and never guessed.
`agent-hub stats` shows the totals and how many calls reported them. The names avoid `input` and `output`, because a
report may never have keys that could hold text.

| Agent | Where the numbers come from |
| --- | --- |
| Claude | The `modelUsage` of the final result, which includes Claude's own subagents. It is a running total, so a worker takes off what it was before the turn. When a conversation was resumed in a new process, that is unknown and the turn's `usage` counts, without the subagents. |
| Codex, worker | `thread/tokenUsage/updated`: the `last` request of every update, for turns that started during the call. Its input includes the cached part, which is taken out. |
| Codex, single run | `token_count` events. Without them the total in `turn.completed`, but only for a new conversation, because a resumed one may bring older tokens with it. |
| Antigravity | The `usage` of every finished step. Its input never includes the cached part. The total in the result is used only without steps, and only for a new conversation. |
| DeepSeek, Qwen, GLM, single run | The `usage` of every `step_end`. |
| DeepSeek, worker | Nothing. It only tells how full the conversation is. |
| Gemini API | The `usageMetadata` of every request. |

## Smoke test

`npm run smoke` runs the real agents through the hub and checks what the offline tests can't. The number of calls
depends on which agents you enable. For each selected CLI helper on PATH, it checks that

- the helper answers a read-only question
- a read-only request to create a file leaves no file, including when a worker pool is available
- an editing request creates the file and leaves no folder lock behind

Then it runs these checks once:

- a second editor on a locked folder is refused before anything runs.
- a timed-out call stops every process in the agent's tree.
- a read-only Codex helper sees only `get_skills` and the assigned-workspace
  [workspace lookup tools](project-search.md) on its hub.
- over MCP, with a real client starting `src/server.js`:
  - the tools are listed with their options.
  - `project_index` activates, refreshes and deactivates a project.
  - a read-only call sends progress.
  - a two-agent panel answers.
  - a cancelled call stops its worker.

Options: `--agents codex,claude`, `--quick` (one answer and one write check per agent),
`--only agents,lock,timeout,nested,mcp`, `--keep` (keep the temporary folders), `--timeout <sec>`. The exit code is 1
when a check fails.

## Project layout

This table maps paths in the repository to what they hold.

| Path | Contents |
| --- | --- |
| `src/server.js`, `src/hub-server.js`, `src/skill-server.js`, `src/agent-tools.js`, `src/async-jobs.js` | Mode selection, shared skill tool, full-mode delegation tools and auto-yield background job registry (`wait_jobs`) |
| `src/file-index.js`, `src/symbols.js`, `src/project-index.js`, `src/workspace-tools.js` | Path and symbol lookup, per-project SQLite storage and MCP workspace tools |
| `src/ast-index.js`, `src/powershell.js`, `src/code-graph.js` | Tree-sitter parsing, the PowerShell scanner, and the import, call and reference graph. `src/shell-lines.js` finds the functions of shell scripts that the grammar misreads |
| `src/symbol-map.js` | What the lookup tools share: `path:line` addresses, declaration labels, and the `path`, `skip_tests` and `kind` filters |
| `src/text-search.js`, `src/file-outline.js`, `src/symbol-context.js` | The `text_search`, `file_outline` and `symbol_context` tools |
| `src/changed-symbols.js`, `src/safe-git.js` | The `changed_symbols` tool, and git reads that run nothing a repository configures |
| `src/testing/` | [`affected_tests`, `run_tests` and `replay_failure`](testing-tools.md): choosing tests (`select.js`), the rules (`service.js`), running (`run.js`), stored plans and runs (`store.js`), noticing changed files (`snapshot.js`), and one folder per test runner (`node/`, `cargo/`) |
| `src/supervised-process.js` | Running a project's own command with a time limit, without your keys, and stopping everything it started. Shared by the testing tools and runs of parts |
| `src/change-watcher.js` | Windows file watcher that lets searches skip rescans |
| `src/search-store.js`, `src/advanced-search.js`, `src/hnsw.js`, `src/local-lsp.js` | BM25 store, indexed search tools, approximate vector search and the local TypeScript service |
| `src/native-files.js`, `src/native-search.js` | Names and places of the native files; loading the search addon, or nothing when it is missing, broken or of another version. See [Native files](#native-files) |
| `src/local-embeddings.js`, `src/embedding-model.js`, `bin/setup-embeddings.js` | Offline inference and model verification |
| `skills/core/` | Core rules inlined everywhere (2 KiB cap) |
| `skills/<name>/` | Indexed skills: `description.txt` trigger plus Markdown loaded on demand, and optional single pages in `topics/` |
| `src/skills.js`, `bin/setup-skills.js` | Skill reader and client instruction installer |
| `bin/skill-hook.js`, `src/skill-hooks.js`, `src/skill-context.js`, `dsh/skills.js`, `dsh/helper-skills.js` | Lifecycle handlers and shared context |
| `src/lookup-reminder.js` | Counts a chat's searches and reads without the hub, for the reminder after six. Runs after every tool call, so it loads almost nothing |
| `src/runner.js` | One call: checks (including the approval gate), locks, running the helper, injecting role contracts, observing tool counts, logging |
| `src/helper-role.js`, `src/handoff.js` | Role inference, role prompt contracts (auditor, test-writer, merger, debloater) and the validated version 1 structured handoff parser |
| `src/delegation/` | `prepare.js`: side-effect-free delegation preparation, `publicPreview`, `formatDelegationPreview`, `DelegationRefusal` for dry runs and CLI pre-validation; `policy.js`: `approvalGates` validation, `evaluateDelegationPolicy` and `resolveApproval` for editing approval gates; `action-gates.js`: what each agent loses when deleting, network or Git servers are switched off; `rules.js`: the pure agent, model, effort and skill rules shared by the runner and the dry run; `estimate.js`: the token estimate of a dry run |
| `src/metrics/` | `tool-counter.js`: bounded `createToolCounter` and `classifyToolName` for observed helper tool events; `token-counter.js`: `createTokenCounter`, the tokens of one call from the same events; `report.js`: `parseSince`, `readCallMetrics`, `formatStatsReport` and coverage notes for `agent-hub stats`; `computer.js` and `chat-logs.js`: tool names counted in the chat logs of four agent apps for `stats --computer`; `use-counter.js`: how often each tool and skill of the hub is used, for the leader boards of Harness Hub |
| `src/workers.js` | Persistent workers, process-tree kill, output line splitting |
| `src/helper-guard.js`, `src/helper-guard-main.js`, `src/helper-remains.js`, `src/process-tree.js` | The second process that stops helpers when their hub is killed, what is left of them on Windows, and stopping a program with everything it started |
| `src/private-variables.js` | The variables with secrets of connections and web hooks, which helpers don't get |
| `src/protocols.js` | Each agent's worker protocol |
| `src/sessions.js` | Conversations and reading each agent's reply |
| `src/locks.js` | In-flight cap, folder edit locks, the machine-wide mutex |
| `src/safe-files.js` | Looking at and replacing files in a user's folder without following a link. Shared by undo and landing |
| `src/parts/` | [Runs of parts](pipeline.md#runs-of-parts): several workers in their own copies of a project, merged one at a time. The run's private repository (`repository.js`), its saved state and which step may follow which (`store.js`), the steps (`actions.js`), writing the result into the project (`land.js`), and which project a copy belongs to (`origin.js`). On top of that the chain: what comes next, without files or agents (`next-steps.js`), doing it (`run.js`), what each helper is told and how its answer is read (`prompts.js`), the project's own test command (`checks.js`), the `parts_*` actions (`tools.js`), and the `agent-hub parts` command (`cli.js`). `src/updater/cleanup.js` lists old runs |
| `src/executable-lookup.js`, `src/hub-path.js`, `src/program-path.js` | Finding an agent's program without starting anything, and the PATH that the hub gives to programs; `programFile` gives the full path to start, because Windows looks for a bare name in the project folder first |
| `src/panel.js`, `src/progress.js` | Panels; progress descriptions |
| `src/fallback.js` | Optional `readOnlyFallback` and `editFallback`: asking another agent when one is unavailable |
| `src/helper-prompt.js`, `src/marked-sections.js` | The hub's notes before a helper's task, shared with the dry run; headings that text from elsewhere cannot fake. See [Prompt safety](prompt-safety.md) |
| `src/openai-api/` | [`agent-hub serve`](openai-endpoint.md): the endpoint (`server.js`), the command (`cli.js`) and its key (`key.js`). `cli.js` also runs the work queue and the triggers |
| `src/updater/process-start.js` | When a process was started, on Windows, Linux and macOS, so that its id is not mistaken for that of a later program |
| `src/work-queue/` | [Work queue](automation.md#work-queue): jobs on disk (`store.js`), addresses (`routes.js`), running jobs with an agent (`runner.js`), the `work` tool (`mcp.js`) and command, notifications (`announce.js`) |
| `src/connections/` | [Connections](automation.md#connections): checks (`rules.js`), settings (`store.js`), requests (`client.js`), notifications (`notify.js`), the `app_request` tool (`mcp.js`) |
| `src/triggers/` | [Triggers](automation.md#triggers): `engine.js` runs them, `schedule.js`, `files.js`, `git.js` and `webhook.js` are the four kinds |
| `src/workspaces/` | [Workspaces](projects-and-remotes.md#workspaces): settings (`store.js`), joining them with the hub's (`overlay.js`), one question for several projects (`run.js`) |
| `src/remotes/` | [Remotes](projects-and-remotes.md#remotes): command lines for ssh, WSL and containers (`command.js`) and the call (`call.js`) |
| `src/history/` | [History](history.md): saving calls (`recorder.js`, `store.js`), copies of files and undo (`checkpoints.js`), `compare.js` |
| `src/plugins/` | [Plugins](plugins.md): checks (`manifest.js`), installed copies (`store.js`), what they add (`extensions.js`), file formats as data (`layout.js`) |
| `src/file-inspect/` | [`inspect_file`](file-parsers.md): bounded reading (`reader.js`), choosing a parser (`index.js`), parsers in `documents/` and `game/`. The bigger ones have files of their own: the text of a PDF (`pdf-text.js`, with the letters behind the names in its fonts in `glyph-names.js`), `seven-zip.js` with its unpacker `lzma.js`, and `rar.js` |
| `src/rea/` | Optional [Reverse Engineer Anything (REA)](rea.md) integration (by morluto and contributors, MIT): constants and attribution (`constants.js`), atomic state, per-install locking and Node compatibility (`state.js`), versioned staging, verification, daily updates, rollback and removal (`manager.js`), and bounded read-only file identification with hash-keyed cache (`adapter.js`) |
| `src/utf16.js` | Text from UTF-16 bytes. Use it instead of `toString("utf16le")`, which can end Node.js 24.18 on odd bytes |
| `src/codex-servers.js` | Takes the user's own MCP servers, plugins and apps away from read-only Codex helpers |
| `src/limited-body.js`, `src/stdin-text.js` | Read HTTP answers and requests, and text piped into a command, up to a size limit |
| `src/named-settings.js` | The settings files with named entries (`connections.json`, `remotes.json`, `triggers.json`): reading, checking, saving under the mutex |
| `src/pipeline/` | Operation presets and the High-preset pipeline: preset definitions, route preflight, portable preset export/validate/import (`portable.js`), folder locks, blind billboard, dynamic-capacity run state and the `pipeline` tool (`presets.js`, `preflight.js`, `portable.js`, `locks.js`, `billboard.js`, `run.js`, `index.js`), ready-made presets (`templates.js`), presets from a link (`remote-preset.js`), who would run (`run-preview.js`) and the `presets` command (`cli.js`) |
| `src/live-feed.js`, `src/live-transcript.js` | Harness Hub, hub side: sending calls to the window; turning each CLI's events into entries |
| `src/harness-report.js` | Turning hook events into chat reports |
| `src/review/` | [Review check](pipeline.md#review-check): since when a chat's work has not been reviewed (`work.js`), the diff for reviewers and what counts as a code change (`changes.js`), the decision when an agent stops (`check.js`), what a run of parts already reviewed (`landed.js`), the small files per chat (`chat-file.js`) |
| `bin/harness-hub.js` | Harness Hub process: claims the one window, starts the selected renderer, ends by the closing rules. `npm run window` runs it |
| `src/harness-hub/` | Its parts: state file and names (`protocol.js`), starting and finding the window (`launch.js`), server, chats and restored session metadata (`sessions.js`), settings, open harnesses and process polling (`harness-watch.js`, `watch.ps1`), the AI programs and which chats and helpers each one runs (`process-inventory.js`), bounded restart snapshot (`snapshot.js`), the plugins of the hub and of the agent apps (`plugin-list.js`), the skills that the window shows and changes (`skill-files.js`, with the routes in `skill-routes.js`), the hub's tools as their real registrations describe them (`tool-list.js`), the indexes on this computer and their maps (`index-files.js` reads them, `index-map.js` works out the places, `index-thread.js` does both away from the window, and `index-routes.js` has the routes), the optional REA HTTP routes (`rea-routes.js`), native discovery and stdin handshake (`native-ui.js`), what the native window printed (`window-log.js`), browser, focus on Windows (`window.ps1`), and the page in `page/` (the chats and helpers built by `getCanvasTrees`, each with the program that runs it; the other AI programs in the sidebar in `programs.js`; the right-click menu in `menu.js` and what it did to cards in `cards.js`; dragging, zooming and the lines in `canvas.js`). `page/new-look/` is what you see of it: its start and live connection (`app.js`), the bars (`bars.js`), the sidebar (`sidebar.js`), the cards and their menu (`team-canvas.js` and `team-menu.js`, on top of `canvas.js` and `menu.js`) and their rules (`frame-model.js`), short movements (`motion.js`), which provider a model comes from and its logo (`provider-icons.js`, with the pictures in `page/providers/`), Presets & Pipeline (`presets.js`), Plugins (`plugins.js`), Skills (`skills.js`) and Tools (`tools.js`) with the list and leader board that they share (`library.js`), Indexes (`indexes.js`, with the map in `index-map-view.js`), REA (`rea.js`), Settings (`settings.js`) and the details panel (`panel.js`), each with its rules in a `-model.js` next to it, the Changelog (`changelog.js`) and the list and on/off switch that they share (`controls.js`); `page/fonts/` has its fonts and icons, which the native window uses too |
| `rust/` | The native files: `crates/search-engine` (search addon), `crates/harness-hub-ui` (Harness Hub window: what you see in `src/new_look/`, the connection, keys and settings behind it in `src/shell/`, dragging, zooming and the lines in `src/canvas/`, the manager window and the app launcher in `src/manager/`; `--demo` opens it with made-up chats), `crates/hub-protocol` (messages, settings, presets), `crates/hub-terminal` (the terminal inside the window), `crates/search-engine/src/process_job.rs` (the Windows job that ends a test command together with everything it started), `fixtures/` (results of the page's own layout, model and card code that the Rust tests must match) and `dev/` (`demo-window.mjs`, `check-bundle.mjs`) |
| `src/config.js`, `src/models.js` | Config, PATH and environment; on-demand model discovery |
| `src/claude-app.js` | Finding the copy of Claude Code that the Claude app brings along, which often knows newer models than the `claude` command |
| `src/helper-jobs.js` | The optional helper job table: validation and the short guide for main agents |
| `src/sub-helper.js` | Optional `subHelper` setting validation and the helper-only `delegate_search` tool, loaded dynamically only when needed |
| `src/gemini*.js` | The Gemini reader and its budget |
| `bin/agent-hub.js`, `bin/check-update.js` | The `agent-hub` command, which passes on to the manager or to `bin/hub.js`; the daily look for a new release |
| `bin/hub.js` | Terminal CLI (`list`, `models`, `presets`, `stats`, `serve`, `ask` including `--dry-run`, `panel`, `inspect`, and the commands of the folders above) |
| `bin/smoke.js`, `bin/dashboard.js`, `bin/setup-gemini.js` | Smoke test, dashboard, Gemini setup |
| `bin/benchmark-search.js`, `bin/benchmark-relevance.js`, `bin/benchmark-relevance.json` | Vector search benchmark; search relevance benchmark and its labelled queries |
| `bin/benchmark-tasks.js`, `bin/benchmark-tasks.test.js`, `bin/benchmark-tasks.json` | Whole-task benchmark across lookup-tool ways (`plain`, `all`, `few`, `lean`, `tips`, `scout`, `manager`), short and feature tasks with a frozen commit fixture, separate judge folder, its tests and task list |
| `src/runtime-mode.js` | Saved `auto` / `js` / `rust` runtime variant and its state-file location |
| `src/updater/` | Update manager: the run and its steps (`manager.js`), the small actions and settings (`actions.js`), the journal that takes changes back (`transaction.js`), what a failed run tells the user (`failure.js`), harness adapters, client installers, bootstrap installer, GUI, allowlisted external terminal launcher (`terminal.js`), Harness Hub GitHub release check (`release-check.js`), Manager GUI presence heartbeats (`presence.js`), observational hub/GUI status (`status.js`), shared runtime-variant status (`runtime-status.js`), the Harness Hub app for Windows, macOS and Linux with its Start menu, Applications folder or app menu entries (`app.js`, `app-unix.js`, its icon `app-icon.js`), the startup entry for `agent-hub serve` (`autostart.js`), Windows shortcuts for both (`windows-shortcut.js`), the check that a program on the other end of a local connection runs under your account (`own-connection.js`), the Node side of the manager window (`app-server.js`), extra `doctor` checks (`checks.js`), opening the manager with an agent app (`autolaunch.js`), updating the agent apps when Harness Hub opens (`auto-update.js`) unless they are in use (`app-use.js`), finding Ollama and LM Studio (`local-models.js`) |
| `src/updater/components/settings/` | Joins a changed `agents.config.json` with the one of a new version (`merge.js`) |
| `src/updater/native-bundle.js`, `src/updater/tar.js`, `src/updater/components/native/` | Reading the pinned bundle, checking, trying out and installing the native files; a strict reader and writer for flat tar files; the installer component |
| `packaging/` | Launcher sources: `bootstrap.mjs`, `AgentHub.cs`, `install.ps1`, `launch.sh`, `Info.plist` and `node-runtime.json` (private Node.js version and SHA-256) |
| `bin/build-manager.js`, `bin/check-launcher.js` | Build the launchers and check them in a disposable home |
| `bin/build-native.js`, `bin/check-release.js` | Builds the native bundle of this computer with its licence texts; checks that a release has the six bundles its package names |
| `dev/` | Test tools that are not part of an installation: the Rust checks (`check-rust.js`), seeded input for fuzz and property tests (`generated-input.js`), packers and other parts for made-up archives (`lzma-encoder.js`, `bzip2-encoder.js`, `file-inspect-fixtures.js`), the mutation test runner (`mutation-testing.js`), the Harness Hub page with made-up data (`demo-page.js`, with the models and pipeline runs in `demo-teams.js`, the plugins in `demo-plugins.js`, the skills, tools and their numbers in `demo-library.js`, the indexes and a map in `demo-indexes.js`, `demo-browser.js` for pictures of it and `new-look/` for its sheet of colours and controls, its measurements, and `fake-page.js` and `skill-samples.js` for its tests), pictures of the native window (`native-pictures.js`), the tools that make the icon fonts (`cut-icons.js`) and the pictures of the provider logos (`cut-provider-icons.js`), runs of parts by hand (`parts.js`) or in tests (`parts-fixture.js`, `pretend-helpers.js`), what several tests share (`test-kit.js`, and `harness-hub-fixtures.js` for the window), and the comparison of whole teams with real agents (`team-benchmark/`) |
| `bin/check-fresh-install.js`, `bin/check-fresh-install.sh` | Clean-environment end-to-end check and its Linux container helper |
| `.github/workflows/` | Manager CI checks, the native build for six systems (`native.yml`) and the [draft release workflow](update-manager.md#publish-a-release) |
| `dist/` | Built launchers and `checksums.txt` (not in Git) |
| `native/`, `dist-native/` | Native files in use, in one folder per version; bundles built here (not in Git) |
| `agy/*.settings.json`, `src/agy-settings.js` | Antigravity permission templates (allow rules, Turbo `always-proceed`, credential denies, read-only write/shell denies) and their expansion |
| `src/dsh-models.js` | Local DSH profile reading, safe literal `llm-pi-ai` validation and formatting for `list_models` and saved routes |
| `dsh/headless.patch.yml` | Enables the credentials store and skills-only connection for hub calls |
| `dsh/lean.patch.yml` | Turns off DSH tools that hub helpers never used: workflows, subagents, goals and MCP resources |
| `dsh/manager.patch.yml` | Gives benchmark helpers a low-effort `subagent` tool for the `manager` way |
| `dsh/effort/*.patch.yml` | One-shot DeepSeek effort levels (`low`, `high`, `max`), pinned to `deepseek-flash` |
| `dsh/alibaba.patch.yml`, `src/dsh-route.js` | The `alibaba-deepseek` provider and Alibaba shortcuts, safe serialization and hash-named generated layers for Alibaba and saved DSH provider/model routes |
| `CHANGELOG.md` | What changed in each version; the release workflow uses a version's section as its release notes |
| `docs/` | Reference pages: agents, skills, configuration, search, pipeline, AST and graph, update manager, known gaps |
| `examples/` | Registration for each app |
| `logs/`, `run/`, `locks/`, `temporary/`, `local/` (including `local/indexes/`) | Per-machine state and pipeline run artifacts, not in Git |

## Roles, handoffs, skills and tests

This section covers roles and handoffs, the shared skills, the tests that go with them, and a few rules for modules
that are easy to break.

- The prompt contracts for `auditor`, `test-writer`, `merger` and `debloater`, and the shared handoff instruction, live in
  `src/helper-role.js`. `src/runner.js` injects the chosen contract for CLI helpers, but not for the Gemini API reader.
  `read_only`, folder locks and the regular runner guards remain the only permission authority. `src/handoff.js`
  validates the version 1 handoffs described under [Roles and handoffs](agents.md#roles-and-handoffs), and it never
  grants permissions or executes anything.
- `skills/testing/` and `skills/auditing/` are guides that focus on the change in a diff.
  `skills/agent-hub-use/` covers specialist roles and handoffs, dynamic presets and preflight, portable presets, long
  runs, dry-run previews, approval gates, status and statistics commands, the runtime variant, terminal and canvas AI
  processes. `skills/agent-hub-development/` lists maintenance rules. `src/skills.test.js` checks the catalog index,
  description limits, the core budget and MCP skill forwarding. When a feature or option changes, update the
  relevant guides (`docs/agents.md`, `docs/pipeline.md`, `docs/configuration.md`, `docs/skills.md`,
  `docs/update-manager.md`, `docs/development.md`, `docs/known-gaps.md`), both shared skills, examples and the
  `bin/check-fresh-install.js` tool checks together. Then verify with `get_skills` and the skills test.
- `src/helper-role.test.js` and `src/runner.test.js` cover role contracts and injection. `src/handoff.test.js` covers
  handoff validation. `src/pipeline/presets.test.js`, `src/pipeline/run.test.js` and `src/pipeline/mcp.test.js` cover
  presets, preflight, dynamic capacity and MCP schemas. `src/pipeline/portable.test.js` covers portable presets.
  `src/updater/status.test.js` covers status commands and presence. `src/delegation/prepare.test.js`,
  `src/delegation/policy.test.js` and `src/delegation/cli.test.js` cover delegation dry-run, policy and CLI.
  `src/metrics/tool-counter.test.js`, `src/metrics/token-counter.test.js` and `src/metrics/report.test.js` cover observed
  tool and token statistics.
  `src/updater/runtime-mode.test.js`, `src/updater/terminal.test.js` and `src/updater/gui-runtime.test.js` cover the
  runtime variant, terminal and manager GUI. `src/updater/app.test.js` covers the Harness Hub app and opening the
  manager with an agent app. `src/fallback.test.js` covers fallback agents. `src/prompt-safety.test.js` covers hostile
  text in prompts; add a case there when the hub puts a new kind of text into a prompt.
  `src/harness-hub/process-inventory.test.js`, `src/harness-hub/snapshot.test.js`,
  `src/harness-hub/restart-recovery.test.js`, `src/harness-hub/sessions.test.js`, `src/harness-hub/server.test.js` and
  `src/harness-hub/page/model.test.js` cover AI process inventory and restart recovery.
  `src/harness-hub/page/layout.test.js` and `src/harness-hub/page/model.test.js` cover the layout and
  the cards, filters and search. `src/progress.test.js` covers progress and tool counting. After changing
  `src/harness-hub/page/model.js`, `layout.js`, `cards.js` or `menu.js`, or a `-model.js` in its `new-look/`, regenerate fixtures with `node rust/fixtures/generate.mjs`.
- `*.fuzz.test.js` and similar files run with `npm test` for a few seconds, always with the same input.
  `FUZZ_ROUNDS=20000 node --test FILE` runs longer, and a failure prints the `FUZZ_SEED` and `FUZZ_ROUNDS=1` that
  repeat it. `npm run test:mutation -- src/FILE.js [TEST.js...]` breaks the file in small ways, one at a time and only
  in copies in the temporary folder, and lists each change that no test noticed. Without test files it uses
  `src/FILE.test.js`. `--lines 10-40` limits it to a part, `--max` (60) and `--jobs` (2) limit the work, and `--seed`
  picks other mutants. It refuses files that start programs or delete, move or copy files, because a mutant can lose
  the check that protects real ones. The `testing` skill says which technique fits which risk.
- `src/delegation/prepare.js` must stay side-effect-free and mirror `runner.js` guards. `runner.js` imports
  `policy.js`, not `prepare.js`, and enforces the gate before route resolution and locks. MCP callers never pass
  `approval`. Only the local interactive CLI host does. `src/metrics/tool-counter.js` keeps only limited integer
  counts and opaque dedupe keys. It must never store tool arguments or throw into a call. `src/pipeline/portable.js`
  depends on `presets.js` and `preflight.js`. Keep labels, scripts, URLs and paths out of portable documents.
  `src/updater/status.js` and `presence.js` only look at state: they take no lock and create or delete no directory.
  Presence files hold no auth key, URL, token or port.

## Native files

Two programs in `rust/` make Agent Hub faster. Both are optional. Without them, the JavaScript search and the
browser window do the same work.

| Program | Crate | Used by |
| --- | --- | --- |
| `agent-hub-search.<system>.node` | `rust/crates/search-engine` | `src/native-search.js`, for folder walks, `text_search`, symbols, the word index and vector search |
| `harness-hub-ui` or `harness-hub-ui.exe` | `rust/crates/harness-hub-ui` | `src/harness-hub/native-ui.js`, as the Harness Hub window |

The hub reads them from `native/<version>/` in its own folder, where `<version>` is the hub's own version. That way an
update never replaces a file that is in use, and files of another version are ignored. The saved
[runtime variant](configuration.md#runtime-variant) (`auto`, `js` or `rust`, in `local/runtime-mode.json`) and the
environment overrides decide when each component is used. `AGENT_HUB_NATIVE=0` always turns both off. See the
[environment variables](configuration.md) for the others.

To build them, you need [Rust](https://rustup.rs/) and, on Windows, the C++ workload of Visual Studio Build Tools.

| Command | What it does |
| --- | --- |
| `npm run build:native -- --install` | Builds both programs, packs them into `dist-native/` and installs them into `native/<version>/` of this checkout. `--no-build` packs what is already built, and `--out DIR` uses another folder |
| `node rust/dev/check-bundle.mjs dist-native` | Starts both programs of a bundle and checks which system libraries they need |
| `npm run check:rust` | Checks the format of the Rust code, runs clippy and the tests. Like the build, it first empties `rust/target` when old builds take more than 8 GB there, because Cargo never removes them |
| `npm test` with `AGENT_HUB_NATIVE=0`, then with `1` | Tests the JavaScript search, then the addon. With `1` a missing addon is a failure |

If a Rust test fails with "Access is denied" right after a build on Windows, wait a minute and run it again: Windows was
still checking the new program.

Rules for changes:

- The addon must return the same results as the JavaScript code. When it cannot, for example for a regular expression
  Rust does not support, it says so and JavaScript takes over.
- When you change an export, raise `NATIVE_API_VERSION` in both `src/native-files.js` and
  `rust/crates/search-engine/src/lib.rs`. The hub does not load an addon with another number.
- `[workspace.package] version` in `rust/Cargo.toml` must equal `version` in `package.json`.
- Every exported function and method has `#[napi(catch_unwind)]`, so a bug in Rust becomes an error instead of ending
  the hub.
- The AST index exports `analyzeBatchEncoded` and `analyzeBatchFull`. Both run asynchronously, as an `AsyncTask` on a
  libuv worker thread. `NativeAstIndex` shares its core behind a mutex and a closed flag, so `close()` and `stats()`
  never block the main thread. Keep that rule when you add exports. Also keep `analyzeBatchFull` identical to the
  JavaScript fallback (`analyzeBatchLocked`, `extractSymbols`, `passageTokensBatch`).

The [update manager page](update-manager.md#native-bundles) describes how releases ship them.

### Runs of parts

`node dev/parts.js` tries a run of parts by hand, without agents and with copies in the temp folder. Its first lines list
the steps. `PARTS_CRASH_POINTS=0 node --test src/parts/crash.test.js` lets the hub die at every single point instead of a
sample; run it after changing `src/parts`. `src/parts/run-stops.test.js` does the same for the chain and takes the same
variable. `FUZZ_ROUNDS=3000 node --test src/parts/next-steps.test.js` tries more random orders of events.

### Comparing two ways of working

`dev/team-benchmark/run.js` gives the same task to a real Claude Code chat twice, once with `workerChain` and once without,
and measures time, tokens and whether the result is right. Its first lines list the commands. `prepare`, `check`, `judge`
and `report` are free. `start` and `series` run real agents for hours and use your plans, so they need `--yes` and the
user's approval. A series waits when much of the Claude plan is used, but it doesn't watch the limits of the other agents: in
the first one, Antigravity's ran out halfway.

The tests that judge a task lie in `tasks/` and must stay out of the agents' reach. After changing a task or its tests, run
`check`: it builds the sample solutions part by part and shows that the tests fail for exactly the missing parts.

### Browser page

`node dev/demo-page.js` serves the page with a made-up project and prints a link, so you can try a change without real
agents. `node dev/demo-page.js --shot docs/images/harness-hub.png` takes the picture in the README again. It needs Edge or
Chrome. Look at the picture before you commit it. `--helpers 30`, `--select cart`, `--width`, `--height` and `--theme light`
change what it shows.
`--page presets` opens another page, there with made-up models and two pipeline runs, and `--preset high` chooses the preset.
`--empty` shows the page before your first chat.
`--run "SCRIPT"` runs a line of JavaScript in the page before the picture, for example to open a menu.
`--check` measures at many sizes whether a bar covers a card, and whether anything on a page or in the details overlaps. Run it
with `--helpers` 1, 5 and 30 after you change the page. `--samples` shows a sheet with every colour, text size, icon and
control. The native window has the same sheet: open it with `cargo run -p harness-hub-ui -- --demo` in `rust/` and press S.

To add an icon, add it to the list in `dev/cut-icons.js` and run it as its first lines say. It writes both fonts,
`page/new-look/icons.css` and `new_look/icon.rs`. The logos of the model providers are pictures. Add one to
`dev/cut-provider-icons.js` and to both `provider-icons.js` and `provider_icons.rs`, and run that tool.

### Native window

The window talks to the same `src/harness-hub/server.js` as the page. To try a build without installing it, set
`AGENT_HUB_NATIVE_UI` to the full path of the program, close the open window and run `npm run window`.

| Command | What it does |
| --- | --- |
| `node rust/dev/demo-window.mjs --release` | Opens it with made-up chats and helpers for a minute. `--reconnect` also drops the connection once, and `--binary FILE` opens another build. It fails when the window never connects |
| `node rust/dev/demo-window.mjs --release --bench --seconds 9` | Measures how long the window needs to start its graphics, draw for the first time and connect, and how often it can redraw in five seconds. `--uncapped` asks for no vsync. Neither number says how many frames the screen really showed |
| `node dev/native-pictures.js "help 900x700, click Shortcuts"` | Draws the window into `temporary/native-pictures/help.png` without opening it. It can click, right-click, drag, press keys and type. `900x700 light`, `empty` and `manager` draw it in the light theme, without chats, or draw the manager. You name a control the way a screen reader says it, and a wrong name prints all of them. The first lines of the file list the steps |
| `node dev/demo-library.js` | Writes the skills, tools and numbers for the native window's demo again, after a skill or a tool changed |
| `node dev/demo-indexes.js` | Writes the made-up indexes and their map for the native window's demo again, after `index-map.js` changed |
| `node rust/fixtures/generate.mjs` | Writes the expected results again after a change to `layout.js`, `model.js`, `cards.js` or `menu.js` in `page/`, or to a `-model.js` in `page/new-look/`. `npm test` fails while they are out of date |

The hub opens the browser window instead when the program cannot start, does not connect within 30 seconds, or ends
with exit code 3. The program uses exit code 3 when it could show nothing, for example without a usable graphics
device, even after it connected. Keep `CANNOT_START` in `main.rs` equal to `NATIVE_UI_CANNOT_START` in
`src/harness-hub/native-ui.js`.

When testing native restart or update, move the window and save a setting immediately before the action. The native
client sends pending bounds and waits for earlier writes to finish before requesting a restart or update. A failed
write does not block the action.

When the window closes it sends the writes it has left at once, so two can reach the server together. Each settings
and bounds write therefore carries `X-Hub-Write: <window>-<write>`, where `<window>` is the `X-Hub-Window` number of
the `/open` answer, and the server skips a write older than the newest one it applied for that route. The page sends
no number and is always applied.

The browser page serializes its settings saves through one queue and waits for that queue to drain before requesting
a restart or update, so saves arrive in the order the user made them and are not lost behind the restart.

On Windows the window tries Direct3D 12, then Vulkan, then OpenGL, each on a real graphics card, and at last Windows' own
software drawing through Direct3D 12 (`shell/graphics.rs`). Vulkan came first until 1.1.1, because it started a little faster
where it was measured. Several egui and wgpu programs flicker with black and white boxes through Vulkan, though, mostly on Intel graphics, and nothing
inside a program can notice that. `WGPU_BACKEND` (for example `vulkan`) picks one and turns the other attempts off.

The window prints the card and interface that it uses, and every attempt that failed. `native-ui.js` keeps that in
`run/harness-hub/window.log` (`window-log.js`), and `doctor` shows it, so you can ask someone whose window looks wrong for one line.

On Windows both Harness Hub and Agent Hub Manager run frameless (`with_decorations(false)`), with shared caption
buttons, header drag/double-click and 8-way edge resizing in `rust/crates/harness-hub-ui/src/new_look/window_chrome.rs`.
Saved window bounds (`observed_bounds` in `shell/app.rs`) keep the last normal rectangle while minimized, maximized or
fullscreen.

### How the window looks

The page and the native window look like the team screen of a game: warm, calm, and every helper has a badge you know at a glance.
A few rules keep it that way.

- **One meaning per colour.** Marigold is selected or the main button, sky blue is working, green is done, coral is failed. Role
  colours appear only on role badges.
- Every state also has a word and its own symbol, so nobody has to rely on colour.
- About nine tenths of the screen stays neutral. If two bright things compete, one of them is wrong.
- The badge with the cut corner belongs to roles and to the Harness Hub mark. Nothing else gets that shape.
- No glows, glass or gradients on controls, no points or health bars, no all-capitals labels, and no text below 12 px at 100% zoom.
- Plain words. "Settings" stays "Settings".

These things have cost us time before:

- A test can't see what lies on top of what. Look at a picture after each change, in dark and light and in a small window.
- A browser window that is hidden or covered gets no animation frames, so it looks as if a change did nothing. Taking a picture gives
  it one.
- In egui, a movement follows `input.time`, and egui adds one more frame to the last one you asked for. Tests have to set
  `RawInput.time` (`new_look/motion_tests.rs`).
- In egui, plain text reaches a screen reader as a value and a control as a name. Tests that look for a text need both (`spoken` in
  `new_look/pictures.rs`).
- egui drops the keyboard's place when a button disappears. Give it to the control that stays (`new_look/panel/mod.rs`).
- A text that hangs on the pointer counts as an area above everything. Code that asks what lies above a card has to leave it out, or
  the text flickers and swallows clicks (`covered_by_area_above` in `canvas/mod.rs`).
- Two controls with the same name in one part of the window need their own `push_id`.
- egui fills only convex shapes, which is why the icons are a font. That font doesn't cover every script: Cyrillic, Chinese, Greek and
  emoji come from the system, and in the native window they aren't bold in titles.
- The size of a card is in `layout.js`, `layout/mod.rs`, `new-look/canvas.css` and some tests. Change them together.

## Removing a checkout

This section shows how to remove the hub's integrations when you no longer want them.

Preview with `node bin/updater.js uninstall --dry-run`, then use `node bin/updater.js uninstall` to remove managed
integrations while keeping the checkout, models, local configuration and indexes. For manual cleanup follow the steps
below.

In each [global instruction file](#4-install-shared-skill-instructions), remove the block between `<!--
agent-hub:skills -->` and `<!-- /agent-hub:skills -->`. In the [lifecycle files](skills.md), remove only the
SessionStart, UserPromptSubmit, PostToolUse and Stop handlers pointing at `bin/skill-hook.js` for Codex and Claude, the
`agent-hub-skills` group for Antigravity, and the marked `# agent-hub:skills` through `# /agent-hub:skills` block in
each DeepSeek profile. Restore `[]` if a profile has no other patches.

| App | Remove with |
| --- | --- |
| Claude Code | Run `claude mcp remove agent-hub --scope user`, or delete the `agent-hub` entry in `~/.claude.json` |
| Antigravity | Run `agy mcp remove agent-hub` |
| Codex | Run `codex mcp remove agent-hub` |
| DeepSeek Harness | Delete the `mcp-agent-hub` block in `~/.dsh/profiles/desktop/cordis.patch.yml` |

Restart the app afterwards. Project indexes and the embedding model stay in the hub's `local/indexes/` and
`local/models/` (or `~/.agent-hub/app/local/indexes/` and `~/.agent-hub/app/local/models/` on an installed copy).
Delete those folders to remove them.
