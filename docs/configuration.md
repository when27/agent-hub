# Configuration

Everything about how an agent is called lives in [agents.config.json](../agents.config.json). Restart the apps
after changing it.

Per agent:

| Key | Meaning |
| --- | --- |
| `enabled` | Whether the hub offers the tool |
| `title`, `description` | Shown in the tool list |
| `command`, `args` | The CLI and its arguments. Placeholders: `{mode}` (from `modeArgs`), `{session}` (from `sessionArgs` when resuming), `{model}` (from `modelArgs` when a model is set), `{effort}` (from `effortArgs` when an effort is set), `{prompt}`, `{hubRoot}`, and in `modeArgs` `{agySettings:edit}` / `{agySettings:read-only}` (expanded Antigravity settings files) |
| `modeArgs` | `edit` and `read` flags. An agent without a non-empty `read` cannot be called read-only |
| `sessionArgs`, `modelArgs`, `model` | How to resume a session, how to pick a model, and the default model. DeepSeek workers select `deepseek-flash` through ACP before setting effort. One-shot calls use the headless profile default. Keep both defaults and the [effort patches](../dsh/effort/) in sync. Since dsh has no one-shot model flag, DeepSeek has no `modelArgs`, `ask_deepseek` omits `model`, and the CLI rejects `--model` |
| `effortArgs`, `efforts`, `effort` | How to pass reasoning effort (`{effort}` is replaced; `args` must contain `{effort}`), the values callers may choose, and an optional default. Persistent workers use the same flags, except Codex's app-server, which gets effort on each turn, and DeepSeek's ACP worker, which sets the session's `reasoning_effort` option. DeepSeek offers `low`, `high` and `max`. One-shot calls add a patch from [dsh/effort/](../dsh/effort/) that sets both model and effort because a patch replaces the whole model config. Each effort level keeps its own conversation, as each model does: Codex stores effort in the thread, so resuming a high-effort thread without an effort would stay at high. Codex leaves out `ultra` (automatic delegation) and `persistent` (24-hour budget) on purpose; add them to `efforts` if you want them |
| `promptVia` | `stdin`, `stdin-json` (one JSON message from the `stdinJson` template) or `arg` (refused on Windows past the command-line limit) |
| `responseFormat` | How to read the reply and which worker protocol to use: `claude`, `agy`, `codex` or `dsh` |
| `promptNote` | Extra text put before every prompt to this agent: a string, or `{ "edit": …, "read": … }` per mode |
| `notes` | For people reading the config |
| `provider`, `monthlyUsd`, `maxSteps` | The Gemini reader only |

Top level:

| Key | Default | Meaning |
| --- | --- | --- |
| `includeSharedSkills` | true in this checkout | Include the core rules, the index and preloaded skill text in helper prompts. If false or absent, the hub rejects explicit skill selections, omits the shared block, ignores `helperSkills`, and keeps skill hooks quiet (compaction hooks still re-inject the workspace tools guide when an assigned workspace root is present). |
| `helperSkills` | `{"edit":["programming-principles"],"read":[]}` | Skills [preloaded](skills.md#skills-for-delegated-helpers) for every CLI helper in that mode, on top of the caller's picks. Not used for the Gemini reader. |
| `maxDepth` | 2 | Hops before calls are refused (nested MCP connections are skills-only; this limits CLI chains) |
| `maxInFlight` | 3 | Calls running at once on the machine |
| `defaultTimeoutSec` | 600 | Per-call timeout |
| `maxOutputChars` | 60000 | Longer answers are cut |
| `editLocks` | true | One editor per folder |
| `preamble` | | Put before every prompt: who is asking, and that nobody can answer follow-ups |
| `readOnlyNote` | | Added to read-only prompts |
| `sessions` | 20 idle min, 90 min, 12 calls | When conversations rotate (`maxCalls` 0 turns reuse off) |
| `workers` | on, 10 idle min, 4 workers | Persistent workers per MCP server |
| `panel.concurrency` | `maxInFlight` | Panel members running at once |

Environment variables:

| Variable | Set by | Meaning |
| --- | --- | --- |
| `AGENT_HUB_CALLER` | each app's registration | Which agent this hub belongs to, so it isn't offered itself |
| `AGENT_HUB_DEPTH` | the hub, for helpers | How many hops deep this hub is |
| `AGENT_HUB_SCOPE`, `AGENT_HUB_PARENT_CALL` | the hub, for helpers | Conversation scope and the call that started the helper |
| `AGENT_HUB_READ_ONLY` | the hub, for helpers | `1` when the helper was started read-only |
| `AGENT_HUB_EDIT_TOKEN` | the hub, for helpers | Edit-lock tokens of the editing calls above |
| `AGENT_HUB_WORKSPACE_ROOT` | the hub, for helpers | Canonical folder assigned to that helper call; scopes its [workspace lookup tools](project-search.md). Honored only at depth above zero, never as a tool argument |
| `AGENT_HUB_PROJECTS_DIR` | Antigravity and DeepSeek registrations, optional for Codex | Absolute path to use as the startup folder when the app starts the hub outside it. Also the default folder for helpers. Ignored at depth above zero |
| `AGENT_HUB_CONFIG` | you | Use another config file |
| `AGENT_HUB_STATE_DIR` | you, tests | Keep `logs/`, `run/`, `locks/` and `local/indexes/` somewhere else |
| `AGENT_HUB_LOCAL_EMBEDDINGS` | you | Set to `1` to opt into local neural embeddings on project index activate/refresh |
| `AGENT_HUB_PROGRESS_MS` | you, smoke test | Progress interval (at least 250) |
| `AGENT_HUB_TRACE` | you, debugging | Append every line helpers print to this file. It holds raw output, file contents included; keep it private. Not passed to helpers |
| `AGENT_HUB_NODE_ARCHIVE` | you, launchers | Path to a local copy of the official Node.js archive for offline installation. The same SHA-256 check applies |
| `AGENT_HUB_PAYLOAD_ARCHIVE` | you, `install.ps1` | Path to a local copy of `AgentHub-Windows.tar.gz` from the same release, for offline installation with PowerShell. The same SHA-256 check applies |
| `AGENT_HUB_NODE` | you, launchers, tests | Path or command for a Node.js 24+ executable to use instead of the private runtime. `install.ps1` itself always runs the private runtime. If it points outside `~/.agent-hub/runtime`, the terminal command runs that Node |
| `AGENT_HUB_ROOT` | you, launchers, tests | Path to a developer checkout. The launcher runs that checkout in checkout mode instead of installing the app |
