# How the agents work together

This is the reference for everything that happens when one agent asks another: the tools, their options, what each
helper may do, and what stops a call from going wrong. To install Agent Hub or try it out, start with the
[README](../README.md).

- [MCP modes](#mcp-modes)
- [Tools](#tools)
- [Model and effort values](#model-and-effort-values)
- [From a terminal](#from-a-terminal)
- [How a call works](#how-a-call-works)
- [Read-only calls](#read-only-calls)
- [One editor per folder](#one-editor-per-folder)
- [Panels](#panels)
- [Conversations and persistent workers](#conversations-and-persistent-workers)
- [Progress](#progress)
- [Timeouts and cancelling](#timeouts-and-cancelling)
- [Loop guards](#loop-guards)
- [Antigravity permissions](#antigravity-permissions)
- [Gemini API reader](#gemini-api-reader)

## MCP modes

One entry point, `node src/server.js`, serves both modes from the same `skills/` directory.
Restart existing clients after upgrading. No second hub registration is needed.

| Mode | When used | Tools |
| --- | --- | --- |
| `full` | Default for interactive sessions at depth zero | `get_skills`, [workspace tools](project-search.md), `project_index`, `list_agents`, eligible `ask_<agent>` tools and `ask_panel` |
| `skills-only` | Hub helpers, or any registration with `AGENT_HUB_MODE=skills-only` | `get_skills`; a hub helper with an assigned workspace root also gets the [workspace lookup tools](project-search.md) |

To give a standalone client just skill access, add `"AGENT_HUB_MODE": "skills-only"` to
its MCP server environment. Unknown modes stop startup. A positive `AGENT_HUB_DEPTH` always
selects skills-only, even if the client explicitly sets `full`. Skills-only skips agent
configuration, worker pools and the Gemini reader. It cannot call a helper or panel.
Only a hub-started helper (depth above zero) with `AGENT_HUB_WORKSPACE_ROOT` assigned by the
hub gets the [workspace lookup tools](project-search.md) alongside `get_skills`, and those tools are
restricted to the assigned folder. Helpers never get `project_index` management tools. A deliberate
skills-only registration at depth zero never gets workspace lookup tools, even if a root variable
happens to be present.
This restriction applies to the MCP connection. It does not restrict separate shell
commands or other servers. Clients must preserve the supplied mode or depth.

## Tools

Each app gets these tools (DeepSeek shows them as `mcp__agent-hub__<name>`):

| Tool | Does |
| --- | --- |
| `get_skills` | `{}`: core rules and the skill index. `names`: those skills' full text |
| `find_files` | `{"query":"..."}`: compact ranked relative source paths. Optional `limit` (default 20, max 50) and `refresh` (force a full rescan). No file contents, and no `cwd` argument. |
| `find_symbol` | `{"name":"..."}`: compact symbol locations (`path:line:column kind name`). Optional `kind`, `limit` (default 20, max 50) and `refresh`. No file contents. |
| `semantic_search` | `{"query":"..."}`: ranked paths with line ranges and cosine scores from opt-in local embeddings. Optional `limit` (default 10, max 50) and `refresh`. No file contents. |
| `keyword_search`, `hybrid_search` | BM25 keyword lookup and multi-method ranking by `query`. |
| `find_callers`, `find_references`, `find_dependencies`, `impact_analysis` | Inspect references, imports and the possible effects of a change. |
| `get_symbol_source`, `file_outline`, `symbol_context` | Read bounded live AST declarations (`symbol`, `symbols` <= 10, `signature_only`), file declaration outlines, or combined source + callees + callers (all 15 lookup tools work in read-only mode and for workers). |
| `text_search`, `changed_symbols` | Live line-by-line exact/regex search and changed/removed declarations vs a git base. |
| `lsp_lookup` | Find JS/TS definitions or references by file and position with `features.lsp` enabled. |
| `project_index` | Full connections support `status`, `list`, `activate`, `refresh` and `deactivate`. Use a relative `path` for subfolders. Both `activate` and `refresh` accept `features`, `embeddings` and, after explicit user approval, `allow_large`. |
| `list_agents` | Shows who can be called from here, and why not |
| `ask_<agent>` | Asks that agent and returns its final answer |
| `ask_panel` | Asks several agents at once, read-only, answers side by side |

`ask_<agent>` options:

| Option | Meaning |
| --- | --- |
| `prompt` | The full question or task. The helper cannot see your chat or ask you anything, so include the context. |
| `skills` | Optional array of [skill names](skills.md#skills-for-delegated-helpers) for CLI helpers. Omit for `ask_gemini`. |
| `cwd` | The folder the helper works in. Pass it, or it defaults to the hub's folder. |
| `read_only` | Run in the agent's no-edit mode. Use it for questions and reviews. |
| `fresh` | Start a new conversation instead of resuming the recent one. |
| `session_id` | Continue a specific earlier session. |
| `model` | Use another model (Claude, Codex, Antigravity, Gemini). DeepSeek has no model choice: it always runs `deepseek-flash`. |
| `effort` | Reasoning effort for this call (Claude, Codex, Antigravity, DeepSeek). Only the values in the agent's `efforts` are offered. Without one, the agent's `effort` default from agents.config.json applies, and without that the CLI's own default (Codex's comes from `~/.codex/config.toml`). |
| `timeout_sec` | Give up after this many seconds (default 600). |

`ask_panel` takes `prompt`, `agents` (who to ask), `skills`, `cwd`, `fresh` and `timeout_sec`.

## Model and effort values

Use these strings for `model` and `effort` in a single-agent call, or for `--model` and `--effort` on the CLI.

| Tool | `model` | `effort` |
| --- | --- | --- |
| `ask_codex` | `gpt-6.3-astra` | `low`, `medium`, `high`, `xhigh`, `max` |
| `ask_claude` | `sonnet` or `opus` (latest versions) | `low`, `medium`, `high`, `xhigh`, `max` |
| `ask_deepseek` | Omit the field. dsh runs `deepseek-flash`. | `low`, `high`, `max` |

For `ask_antigravity`, copy the full `model` ID from the table and use the column heading as `effort`.
The default model is `gemini-4-neon-low`. The CLI also accepts `none` and `max` as effort flags,
but `agy models` lists no matching variants for these three families.

| Family | `low` | `medium` | `high` | `xhigh` |
| --- | --- | --- | --- | --- |
| Neon | `gemini-4-neon-low` | `gemini-4-neon-medium` | `gemini-4-neon-high` | `gemini-4-neon-xhigh` |
| Hydrogen | `gemini-4-hydrogen-low` | `gemini-4-hydrogen-medium` | `gemini-4-hydrogen-high` | `gemini-4-hydrogen-xhigh` |
| Carbon | `gemini-4-carbon-low` | `gemini-4-carbon-medium` | `gemini-4-carbon-high` | Unavailable |

Examples of what an agent sends:

```json
ask_codex {
  "prompt": "npm test fails in src/sessions.test.js with ENOENT on Windows. Find the cause, fix it, run npm test, and report what changed.",
  "cwd": "C:/path/to/repo",
  "model": "gpt-6.3-astra",
  "effort": "medium",
  "skills": ["programming-principles"]
}

ask_claude { "prompt": "Review src/locks.js for races.", "read_only": true, "model": "opus", "effort": "xhigh" }

ask_antigravity { "prompt": "Review src/protocols.js for error-handling gaps, with line numbers.", "cwd": "C:/path/to/repo",
                  "read_only": true, "model": "gemini-4-neon-high", "effort": "high" }

ask_deepseek { "prompt": "What does src/locks.js do? Short answer.", "cwd": "C:/path/to/repo", "read_only": true, "effort": "low" }

ask_panel { "prompt": "Is this retry logic safe? ...", "agents": ["codex", "claude", "deepseek"], "cwd": "C:/path/to/repo" }
```

Each call is checked first: the effort must be one the agent offers, nesting depth is capped, a read-only helper
can only start read-only helpers, and an editing call takes the folder's edit lock. The hub then continues the
recent conversation for that caller, agent, folder, mode, model and effort (unless `fresh`), puts the core rules,
skill index, preloaded skills and the agent's mode note before the prompt, and runs the helper: a warm worker
for calls from the MCP server, a one-shot process from the terminal CLI. The answer comes back to the caller, and
the call is logged to `logs/calls.jsonl` (`npm run dashboard` renders it). Routing stays manual: you choose the
helper and the effort.

## From a terminal

These commands are for a checkout. On an installed copy, use `~/.agent-hub/bin/agent-hub ask` and `agent-hub panel` with
the same options.

```powershell
node bin/hub.js ask deepseek "Say hello in one sentence."
node bin/hub.js ask codex "Review src/locks.js" --read-only --cwd C:/path/to/project
echo "a long prompt" | node bin/hub.js ask antigravity -
node bin/hub.js ask codex --model gpt-6.3-astra --effort medium --skills programming-principles --cwd C:/path/to/project "Fix the failing test and run npm test"
node bin/hub.js ask antigravity --read-only --model gemini-4-neon-high --effort high "Audit src/protocols.js"
node bin/hub.js panel --agents codex,claude,deepseek "Is this retry logic safe?"
node bin/hub.js panel "What does src/locks.js protect against?" --agents codex,claude
```

For either command, add `--skills testing,code-review` if those folders exist.
Direct Gemini calls and Gemini-only panels reject a nonempty skill selection.

`ask` options: `--cwd <dir>`, `--skills a,b`, `--read-only`, `--fresh`, `--session <id>`, `--model <name>`, `--timeout <sec>`,
`--effort <level>`, `--as <caller>`. `panel` options: `--agents a,b`, `--skills a,b`, `--cwd`, `--fresh`, `--timeout`, `--as`. Use `-` as the prompt
to read it from stdin. On a terminal, the CLI prints progress to stderr every 15 seconds, and Ctrl+C stops the
helper.

## How a call works

1. **Checks.** The hub refuses the call when it is too many hops deep, when too many calls are already running
   on the machine, or, for an editing call, when another helper is editing that folder. Refusals come back at
   once, before anything runs.
2. **Run.** It starts the helper's CLI, or sends the prompt to a worker that is already running for this
   conversation. A short preamble tells the helper who is asking and that nobody can answer follow-up questions.
3. **Progress.** Every 15 seconds the MCP client gets a progress note saying what the helper is doing.
4. **Answer.** The hub reads the helper's final answer from its output, records the conversation, logs the call
   and returns the answer. If the call times out or is cancelled, the helper and everything it started are
   stopped first.

The tools run these commands (one-shot path; persistent workers use the same flags):

| Tool | Runs (edit mode) |
| --- | --- |
| `ask_claude` | `claude -p --permission-mode acceptEdits --output-format stream-json --verbose` (prompt on stdin) |
| `ask_codex` | `codex exec --approve-for-me --json --skip-git-repo-check -` (prompt on stdin) |
| `ask_antigravity` | `agy --mode accept-edits --sandbox --settings <expanded agy/edit.settings.json> --input-format stream-json --output-format stream-json` (prompt on stdin as one JSON line) |
| `ask_deepseek` | `dsh --profile headless --permission-mode workspace-write --json -` (prompt on stdin) |
| `ask_gemini` | Gemini Developer API, read-only source investigation |

## Read-only calls

Pass `read_only: true` (CLI `--read-only`). The helper starts in its own no-edit mode:

| Agent | Edit mode | Read-only mode |
| --- | --- | --- |
| Claude | `--permission-mode acceptEdits` | `--permission-mode plan --permission-prompts none --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config` |
| Antigravity | `--mode accept-edits --sandbox --settings agy/edit.settings.json` | `--mode plan --settings agy/read-only.settings.json` |
| Codex | `--approve-for-me` (app-server: workspace-write sandbox) | `--sandbox read-only` (app-server: read-only sandbox, approvals `never`) |
| DeepSeek | `--permission-mode workspace-write` | `--permission-mode read-only` (always one-shot, see below) |

- **Antigravity's plan mode alone does not stop writes** (tested). The deny rules in
  [agy/read-only.settings.json](../agy/read-only.settings.json) do: writes, edits and shell commands fail with
  "Matches user-configured deny rule". See [Antigravity permissions](#antigravity-permissions) for what each
  mode can read and run.
- **Claude** loses its edit and shell tools and loads only the skills-only MCP registration in read-only mode.
- **Codex** can still run commands that only read, which makes it the helper to ask for test runs.
- **DeepSeek's** persistent worker (ACP) has no permission modes, so read-only DeepSeek calls always run the
  one-shot CLI, where the read-only preset is enforced.
- **Read-only is inherited.** A read-only helper gets `AGENT_HUB_READ_ONLY=1`. The hub inside it makes every
  further call read-only and hides agents that have no read-only mode, so a read-only helper cannot get edits
  made by asking someone else.
- **Read-only calls keep their own conversation**, so a question never resumes, or by failing clears, the
  conversation an editing call is using.
- The prompt also gets `readOnlyNote`, which asks for a direct answer instead of a plan waiting for approval.

`npm run smoke` checks that every agent refuses to write in read-only mode, both one-shot and as a worker.
MCP servers you configured *inside* Codex or DeepSeek run outside their sandboxes, so a read-only helper could
still write through one of those.

## One editor per folder

Two agents editing the same files overwrite each other's work, so only one editing call may work in a folder
tree at a time, machine-wide. Before an editing call starts, the hub takes a lock in `locks/` for the folder's
real path (so 8.3 short names and junctions don't hide a match). A second editing call on the same folder, a
parent or a child is refused with the name of the agent that is editing and since when: wait, pass
`read_only`, or use another `cwd`. Read-only calls never take the lock.

A helper started by the lock holder may edit inside the held folder, because its parent is waiting on it.
Helpers have no `ask_<agent>` tools, so this only comes up when a helper runs `node bin/hub.js ask` from its own
shell. `AGENT_HUB_EDIT_TOKEN` carries the tokens of every editing call above it, so this works at any depth, and a
persistent worker keeps one token across turns. Siblings started in parallel still exclude each other.
Locks left by a hub that died, or older than two hours, are cleared on the next call; a lock file that
exists but cannot be read counts as held. Set `editLocks` to `false` to turn locking off.

The lock only covers calls made through the hub. It cannot see your own agent editing the same folder while it
waits for a helper, a junction inside the folder that leads into another locked folder, or a helper writing
outside its `cwd` by absolute path.

## Panels

`ask_panel` (CLI `panel`) sends one question to several agents at once and returns one section per agent:
answers first, then anyone who could not answer and why. Members always run read-only, so a panel never
edits files. Without `agents`, the panel is every other agent with a read-only mode; the Gemini reader joins
only when named, because it bills per call. A panel costs one call per member.
One [skill selection](skills.md#skills-for-delegated-helpers) applies to every non-Gemini member.

Up to `maxInFlight` members run at once (set `panel.concurrency` to lower it). A member refused only because
the machine is busy waits and retries within its own timeout. Panels are offered only to the agent you talk
to: a helper the hub started cannot start one, so panels never fan out into more panels.

## Conversations and persistent workers

Calls resume the last successful conversation for the same caller, helper, folder and model within one MCP
server. Separate apps start independently, and CLI calls share one CLI conversation. The helper cannot see your
original chat. Conversations rotate after 20 idle minutes, 90 minutes in total or 12 calls (`sessions`
settings). Use `fresh` to start over sooner, or `session_id` to pick a specific one. A failed call clears the
saved pointer, and the hub never retries a prompt on its own, because a half-finished edit may already exist.

Inside an MCP server, helpers run as persistent workers: a second call in the same conversation goes to the
running process. Claude and Antigravity workers use streaming JSON over stdin, Codex uses its app-server, and
DeepSeek uses ACP. A server keeps up to four workers, closes one after 10 idle minutes, and stops them all when
the app closes (`workers` settings). The terminal CLI, explicit session ids and overlapping calls on the same
conversation use one-shot processes.

## Progress

MCP clients that send a `progressToken` get a progress note every 15 seconds: elapsed time, what the helper is
doing and how long ago it last printed anything. The hub reads the step from each agent's own event stream:
reading, editing or writing a file, running a command, searching. Obvious credentials in commands and URLs
(bearer tokens, `--token` values, `*_KEY=` assignments, query strings) are masked. Panels report each member,
e.g. `Panel: 2 of 4 done (1 failed). Waiting on deepseek (reading src/x.js, last output 2s ago).` Clients that
reset their timeout on progress keep long tasks alive. Whether you see the notes depends on the app.

## Timeouts and cancelling

When a call times out or fails, the hub stops the helper and every process it started (`taskkill /T /F` on
Windows, the process group elsewhere) before reporting and releasing the folder lock. This matters on Windows,
where `claude` and `codex` run through npm `.cmd` shims and stopping only the shim would leave the agent
running. If a stray process keeps the output open, the hub stops waiting after three seconds.

Cancelling a tool call in the app stops its helper the same way, logs the call as `cancelled`, and stops a
panel from starting further members. Helpers also stop when the app disconnects or when you press Ctrl+C on
`bin/hub.js`. Killing the hub process itself (Task Manager) can still leave a helper running.

## Loop guards

Agents calling agents could loop (A asks B, B asks A, ...) and burn quota. The main guard is structural: a helper's
own hub connection is [skills-only](#mcp-modes), so through MCP only the agent you run yourself can start helpers,
and a helper cannot start another. A helper can still run `node bin/hub.js ask` or `panel` from its shell if its
permissions allow commands, so two more guards cover that path:

1. **Depth.** Every helper gets `AGENT_HUB_DEPTH` one higher than its caller. A hub at `maxDepth` (2) refuses.
2. **In-flight cap.** Each running call leaves a file in `run/`. When `maxInFlight` (3) calls are running on the
   machine, new ones are refused. A loop is a chain of calls running at once, so this stops it even if the depth
   variable gets lost. Counting happens under one machine-wide lock (`locks/hub.mutex`), so hubs starting calls
   at the same moment cannot overshoot, and a lock left by a dead hub is broken after three seconds.

The hub passes the mode and depth to helper processes. A client that drops them (see the `env_vars` line in
[codex.md](../examples/codex.md)) would give its helper a full hub at depth zero, so keep those registrations as the examples show.

## Antigravity permissions

In print mode `agy` cannot ask anyone for approval, so anything not allowed up front is refused. The hub gives it
what the other helpers already have, through settings it expands from [agy/](../agy/) (`{home}` and `{hubRoot}`
become real paths in `local/agy/`). Every row below was checked with live `agy` runs:

| | Edit mode | Read-only mode |
| --- | --- | --- |
| Read files | Anywhere in your home folder | Same |
| Credential stores | Denied to agy's file tools: `.ssh`, `.aws`, `.azure`, `.config`, `.docker`, `.kube`, `.gnupg`, `.git-credentials`, `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.vault-token`, `.terraform.d`, Cargo, Maven and Gradle credentials, `.claude.json`, `.claude/.credentials.json`, `.codex/auth.json`, `.dsh/.credentials.yaml`, `.gemini/oauth_creds.json`, `.gemini/google_accounts.json`, all of `AppData/Roaming` and `AppData/LocalLow`, the Google, Microsoft, Brave, Mozilla and Store-app folders under `AppData/Local`, and the hub's `local/` (Gemini key). A deny beats the home-folder allow. **Shell commands are not covered** (see below). | Same, and there is no shell |
| Edit files | The workspace | Denied |
| Shell commands | Run without approval inside agy's terminal sandbox (`--sandbox` with `toolPermission: proceed-in-sandbox`), which can write only to the workspace and temp folders: a write to `Documents` fails with `EPERM` | Denied |
| MCP tools | `agent-hub` `get_skills` and the [workspace lookup tools](project-search.md) only (assigned workspace for lookup) | Same |

Notes from testing: `command(...)` allow rules match only the exact command line (`command(node)` does not allow
`node --version`), which is why edit mode uses the sandbox instead of a command list. Sandboxed commands can still
*read* anything your account can, like Codex's workspace-write sandbox, so the credential denies cover agy's
file tools, not its shell. agy's sandbox does block network access (tested: `curl` inside it could not resolve a
host the machine itself reached), which limits what a misled command could send out. Still prefer read-only
calls for untrusted repositories. Other files under your home folder that hold secrets, such as a repository's
`.env`, are readable unless you add a deny rule for them to the templates in [agy/](../agy/). All 11
read-only [workspace lookup tools](project-search.md) (`find_files`, `find_symbol`, `keyword_search`,
`hybrid_search`, `semantic_search`, `get_symbol_source`, code graph and `lsp_lookup`) are allowed in
read-only Antigravity without using a shell.

When `agy` still refuses something, it sometimes cancels the turn and sometimes reports success with only the
sentence it wrote before the tool ran. The hub treats both as failures and says what was refused and why: the
actions agy lists in `denied_actions`, or the refused tool with the first line of its error (for example
`read_file (permission check failed for read_file "…": Permission denied …)`). A turn that recovers from a
refused tool and then answers is fine. The agent's `promptNote` (one per mode) tells Antigravity what it can use.

## Gemini API reader

Run `npm run setup:gemini` once on each device. It creates `local/.env` from the tracked example without
replacing an existing file. Replace the value of `GEMINI_API_KEY` there, using a key for the Google project
connected to the billing account with your credits. The reader loads the key on demand and never passes it to
CLI helpers.

Use `ask_gemini` for reading code, with the project folder as `cwd`:

```powershell
node bin/hub.js ask gemini "Where are sessions rotated? Cite source paths." --cwd .
```

The default model is `gemini-3.5-flash-lite`; `gemini-3.1-flash-lite` is the other choice (`model` option or
`--model`). The reader can list source files, search text and read line ranges. It cannot run commands or edit
files. Queries and the excerpts it reads go to Google. File filters skip hidden files, known credential files,
links and generated folders, but cannot catch every secret inside source, so only point it at code you can
share. The workspace path/symbol/embedding indexes reuse these source filters and also respect
`.gitignore`; the reader keeps its own tools, live checks and permissions unchanged. An MCP connection keeps recent
chats in memory; CLI calls start fresh. The reader never switches to a subscription agent on its own.

A call has no step limit: the reader takes as many model turns as it needs, and one turn can make up to six file
reads or searches. Every turn resends the conversation so far, so later turns cost more. Two things end a call that
never answers: its timeout (`timeout_sec`, or `defaultTimeoutSec`) and the monthly spending cap below. Either one
ends in an error without a partial answer; a timeout names the number of seconds and is recorded as timed out, while
a caller cancel stays a cancel. Give large reviews a longer timeout. Skills are never sent to the reader; only the
core rules are.

### Monthly spending

`agents.gemini.monthlyUsd` (default 10) caps spending per UTC calendar month; 0 blocks requests. All processes
using this checkout share a ledger in `local/usage/gemini-budget.json`. The reader reserves an estimated upper
bound before each request and reconciles it with the reported usage. Failed requests and missing usage keep
their reservation, and cached input is charged at the full input price. Prices are the
[standard Gemini text rates](https://ai.google.dev/gemini-api/docs/pricing) in `src/gemini-budget.js`; update
them if Google changes its rates.

The ledger cannot see your credit balance, other checkouts, other devices or other API clients. Split the budget
across devices, and set a [project spend cap](https://ai.google.dev/gemini-api/docs/billing#project-spend-caps)
in AI Studio as a second safeguard. Deleting the ledger resets local accounting. Keep `local/` private.
