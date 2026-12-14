# agent-hub (prototype)

A local MCP server that lets coding agents ask each other for help. Each agent (Claude Code, Google Antigravity,
DeepSeek Harness, Codex) registers the same server and gets one tool per *other* agent:

| Tool | Runs |
| --- | --- |
| `list_agents` | shows who can be called from here, and why not |
| `ask_gemini` | Gemini Developer API for read-only source investigation |
| `ask_deepseek` | `dsh --profile headless --permission-mode workspace-write --json -` (prompt on stdin) |
| `ask_antigravity` | `agy --mode accept-edits --input-format stream-json --output-format stream-json` (prompt on stdin as one JSON line) |
| `ask_claude` | `claude -p --permission-mode acceptEdits --output-format json` (prompt on stdin) |
| `ask_codex` | `codex exec --approve-for-me --json --skip-git-repo-check -` (prompt on stdin) |

The four CLI agents use their own subscriptions or quotas. Only `ask_gemini` uses the Gemini API key. A call to
Antigravity counts against your Antigravity 5-hour and weekly limits exactly like using the app.

```
Claude Code ──┐                        ┌── dsh --profile headless   (DeepSeek)
Antigravity ──┼── MCP ── agent-hub ────┼── agy -p                   (Antigravity)
DeepSeek    ──┤                        ├── claude -p                (Claude Code)
Codex       ──┘                        └── codex exec -             (Codex)
```

## Status

- Server, tools, loop guards, call log and test CLI are written.
- **Antigravity works** end to end (`agy` 1.5.27, default model `gemini-4-neon-low`).
- **DeepSeek works** (`dsh --profile headless`, `deepseek-flash` on the DeepSeek API key). dsh's headless profile
  ships with its local credentials store off, so on its own it only sees `DEEPSEEK_API_KEY` from the environment.
  The hub passes [dsh/headless.patch.yml](dsh/headless.patch.yml), which turns the store on, so the key saved on the
  Models page (DeepSeek API) is used. The signed-in DeepSeek Account can't be used from headless; dsh refuses it.
- **Claude works** (`claude -p`, Claude Code CLI 2.1.346, signed in with a claude.ai account; uses that plan's usage).
  On Windows, `npm install -g @anthropic-ai/claude-code` needs `--allow-scripts=@anthropic-ai/claude-code`, or its
  `claude.exe` stays a placeholder that Windows refuses to run.
- **Codex** uses the [standalone CLI](examples/codex.md) and its default model. The helper runs with a
  workspace-write shell sandbox and accepts questions even when the working folder is outside a Git repository.
- On Windows the hub adds the PATH saved in the registry to its own, so a CLI installed after an agent started
  is still found.

## Setup

```powershell
git clone https://github.com/when27/agent-hub.git
cd agent-hub
npm install
node bin/hub.js list
node bin/hub.js ask deepseek "Say hello in one sentence."
```

In the files under `examples/`, replace `<path-to-agent-hub>` with the full path to your clone (forward slashes work on Windows).

## Gemini API reader

Run `npm run setup:gemini` once on each device. It creates `local/.env` from the
tracked example without replacing an existing file. Edit that file locally and
replace the value of `GEMINI_API_KEY`. Use a key for the Google project connected
to the billing account receiving your credits. Restart MCP clients after upgrading
the hub. The reader loads the key on demand without exporting it to CLI helpers.

Use `ask_gemini` for reading code. Pass the project folder as `cwd`. For example:

```powershell
node bin/hub.js ask gemini "Where are sessions rotated? Cite source paths." --cwd .
```

The default model is `gemini-3.5-flash-lite`. Select `gemini-3.1-flash-lite`
with the MCP model option or CLI `--model`. The reader can list source files,
search literal text and read line ranges. It cannot run commands or edit files.
Queries and selected excerpts go to Google. File filters exclude hidden files,
known credential names, links and generated directories. They cannot detect
every secret embedded in source. Only point it at code you can share.

An MCP connection keeps recent chats in memory under the normal project, caller,
model and time limits. Use `fresh` for an unrelated task. CLI invocations start
fresh. The reader never switches to a subscription agent on its own.

### Monthly spending

`agents.gemini.monthlyUsd` defaults to 10 in `agents.config.json`. A value of
0 blocks requests. All processes using this checkout share a local ledger at
`local/usage/gemini-budget.json`. The budget resets each UTC calendar month.
The reader reserves an estimated upper bound before each billable request and
reconciles it with reported usage. Failed requests and missing usage keep their
reservations. Cached input gets the full input price for conservative accounting.
Prices are the [standard Gemini text rates](https://ai.google.dev/gemini-api/docs/pricing)
in `src/gemini-budget.js`. Review these if Google changes its rates.

The local ledger cannot see your credit balance, other checkouts, other devices
or other API clients. Splitting the budget across devices helps keep their total
under your allowance. Set a [project spend cap](https://ai.google.dev/gemini-api/docs/billing#project-spend-caps)
in AI Studio as a second safeguard. Provider enforcement can lag. Deleting the
ledger resets local accounting. Keep the entire local folder private.

## Where it's registered (and how to undo it)

Each agent starts its own copy of the hub when it starts, so **restart an app after changing its registration**.

| Agent | Registration | Sees | Remove with |
| --- | --- | --- | --- |
| Antigravity app and `agy` CLI | `~/.gemini/config/mcp_config.json` (written by `agy mcp add`) | `list_agents`, `ask_deepseek`, `ask_claude`, `ask_codex` | `agy mcp remove agent-hub` |
| Claude Code (desktop app Code tab and `claude` CLI) | `mcpServers` in `~/.claude.json` (user scope, every project) | `list_agents`, `ask_deepseek`, `ask_antigravity`, `ask_codex` | delete the `agent-hub` entry, or restore `~/.claude.json.bak-agent-hub` |
| DeepSeek Harness desktop app | `mcp-agent-hub` block in `~/.dsh/profiles/desktop/cordis.patch.yml` | `mcp__agent-hub__list_agents`, `mcp__agent-hub__ask_antigravity`, `mcp__agent-hub__ask_claude`, `mcp__agent-hub__ask_codex` | delete that block |
| Codex app and `codex` CLI | [`mcp_servers.agent-hub`](examples/codex.md) in `~/.codex/config.toml` | `list_agents`, `ask_deepseek`, `ask_antigravity`, `ask_claude` | `codex mcp remove agent-hub` |

Helpers the hub *starts* (`dsh --profile headless`, `agy -p`) are not where you chat. The headless dsh profile has no
hub registration, so a DeepSeek helper can't delegate further. An `agy -p` helper does load the hub, and the loop
guards below stop it from going deep.

For another machine or setup, see [examples/](examples/).

## Adding or changing an agent

Everything about how an agent is called lives in [agents.config.json](agents.config.json):

- `command`, `args`: the CLI. `{prompt}` is replaced by the prompt, `{session}` by `sessionArgs` when a
  `session_id` is given, and `{model}` by `modelArgs` when a model is given or `model` sets a default
  (each dropped otherwise).
- `promptVia`: `stdin` (safer for long prompts and quoting) or `arg`.
- `enabled`: whether the hub offers the tool.

Top-level settings: `maxDepth`, `maxInFlight`, `defaultTimeoutSec`, `maxOutputChars`, and `preamble` (put before
every prompt, telling the callee who is asking and that it cannot ask follow-up questions).

## Persistent MCP workers

Each MCP server starts helpers on demand. A second call in the same conversation
uses the running process and sends only the next prompt. Claude and Antigravity
use streaming JSON over stdin, Codex uses app-server, and DeepSeek uses ACP.
The commands in the table above describe the one-shot CLI path.

The server keeps up to four workers. It closes a worker after 10 idle minutes
and evicts the least recently used idle worker when it needs a slot. A later
request can resume the saved chat in a new process until the conversation expires.
Closing the client stops its workers. The first request still pays startup costs,
and remote inference and provider caching remain separate.

Use `workers.enabled`, `workers.idleMinutes` and `workers.maxWorkers` in
`agents.config.json` to configure this per MCP server. Restart connected clients
after changing the hub. The standalone CLI, explicit session IDs and overlapping
calls on the same conversation use one-shot processes. The hub never retries
a failed prompt automatically because a partially completed edit may already exist.

## Workspace edits and conversations

The four CLI agents can edit files in the working folder across all projects. Pass an explicit
`cwd` for the intended project. Each CLI enforces its own permission rules. The hub does
not disable sandboxes or grant blanket shell approval.

### Read-only calls

Pass `read_only: true` (CLI `--read-only`) for questions, reviews and explanations. The helper then
starts in its own no-edit mode:

| Agent | Edit mode | Read-only mode |
| --- | --- | --- |
| Claude | `--permission-mode acceptEdits` | `--permission-mode plan --permission-prompts none --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config` |
| Antigravity | `--mode accept-edits` | `--mode plan --settings agy/read-only.settings.json` |
| Codex | `--approve-for-me` (app-server: workspace-write sandbox) | `--sandbox read-only` (app-server: read-only sandbox, approvals `never`) |
| DeepSeek | `--permission-mode workspace-write` | `--permission-mode read-only` (ACP: `read-only` mode, or the call is refused) |

These come from `modeArgs` in [agents.config.json](agents.config.json) and the `{mode}` placeholder in
`args`; persistent workers use the same flags. An agent without a non-empty `modeArgs.read` cannot be
called read-only.

- **Antigravity's plan mode is only a prompt.** On its own it still writes files (tested). The deny
  rules in [agy/read-only.settings.json](agy/read-only.settings.json) are what stop it: writes and edits
  fail with "Matches user-configured deny rule".
- **Claude** loses its edit and shell tools and loads no MCP servers, so project settings that
  pre-approve `Bash(...)` cannot write, and a read-only Claude cannot delegate.
- **Read-only is inherited.** A helper started read-only gets `AGENT_HUB_READ_ONLY=1`, and the hub
  inside it makes every further call read-only and hides tools that have no read-only mode, so a
  read-only helper cannot get edits made by asking another agent. Tested live for Claude and Codex.
  Codex only passes allowlisted variables to MCP servers, so its registration must list
  `AGENT_HUB_READ_ONLY` and `AGENT_HUB_EDIT_TOKEN` in `env_vars` ([examples/codex.md](examples/codex.md)).
  Antigravity cannot call MCP tools from print mode at all, and the headless DeepSeek profile has no
  hub registration.
- **Read-only calls have their own conversation**, so a question never resumes, or by failing clears,
  the conversation an editing call is using.
- The prompt also gets `readOnlyNote`, which asks for a direct answer instead of a plan waiting for
  approval.

Other MCP servers you have configured inside Codex or DeepSeek run outside their sandboxes, so a
read-only helper could still write through one of those.

### One editor per folder

Two agents editing the same files overwrite each other's work, so the hub allows only one editing
call per folder tree on the machine. Before an editing call starts, the hub takes a lock in `locks/`
for the canonical folder (real path, so 8.3 short names and junctions don't hide a match). A second
editing call on the same folder, a parent or a child is refused with the name of the agent that is
editing and since when. Wait for it, pass `read_only`, or use a different `cwd`. Read-only calls never
take the lock.

A helper the lock holder starts may edit inside the held folder, because its parent is waiting on it.
`AGENT_HUB_EDIT_TOKEN` carries the tokens of every editing call above it, so this works at any depth,
and a persistent worker keeps one token across turns. Siblings started in parallel still exclude each
other, and read-only helpers get no token. Locks belong to a hub process. Those left by a hub that
died, and any older than two hours (longer than any call can run, which covers Windows reusing a dead
hub's pid), are cleared on the next call. A lock file that exists but cannot be read counts as held.
Set `editLocks` to `false` in agents.config.json to turn this off.

The lock only covers calls made through the hub. It cannot see:

- the agent you are chatting with editing the same folder while it waits for a helper (or in a parallel tool call);
- a junction or symlink inside the folder that leads into another locked folder;
- a helper writing outside its `cwd` by absolute path.

### Timeouts

A call that times out or fails is stopped along with every process it started (`taskkill /T /F` on
Windows, the process group elsewhere) before the hub reports it and releases the folder lock. On
Windows, `claude` and `codex` run through npm `.cmd` shims, so stopping only the shim would leave the
agent running. If a process that escaped the tree keeps the output pipes open, the hub stops waiting
after three seconds. Helpers are also stopped when the MCP client disconnects, and when you press
Ctrl+C on `bin/hub.js`. A hard kill of the hub itself (Task Manager) can still leave a helper running.
Windows job objects would close that gap, but they need native code.

### Progress

MCP clients that send a `progressToken` get a progress notification every 15 seconds while a helper
works, with the elapsed time and how long ago the helper last printed anything. Clients that reset
their request timeout on progress then keep long tasks alive.

### Conversations

Calls automatically resume the last successful conversation for the same caller, helper,
working directory and model within an MCP server instance. Separate MCP clients start
independently. CLI calls share a CLI scope. Nested helpers inherit the conversation scope
when the client forwards `AGENT_HUB_SCOPE`. The helper cannot see your original chat.

The `sessions` settings rotate conversations after 20 idle minutes, 90 minutes total or
12 successful calls, whichever comes first. Use `fresh: true` (CLI `--fresh`) to start
over sooner. An explicit `session_id` (CLI `--session`) bypasses automatic selection
and does not replace the automatic chat. Set `maxCalls` to 0 to disable reuse.

Context-based rotation is disabled. Both `maxContextTokens` and
`fallbackTokenBudget` are set to 0. Model context windows and provider limits still
apply. A long implementation can run across the time limits above. The hub checks
rotation between requests. The separate per-call timeout still applies.

Concurrent requests for a busy conversation use independent chats. Failed automatic
calls clear the saved pointer without retrying work. The hub stores session metadata in
`logs/sessions/` and logs a `resumed` flag. Rotation does not delete provider histories.
The call log includes the worker process ID in `worker` and a `reused` flag for
pooled calls. A resumed conversation can have a new worker after idle eviction.

Run `node --test` to check worker lifecycle, protocols and session handling offline.

## Loop guards

Agents calling agents can loop (A asks B, B asks A, ...) and burn quota. Two guards:

1. **Depth.** Every child CLI gets `AGENT_HUB_DEPTH = depth + 1`. A hub started inside that agent refuses once the
   depth reaches `maxDepth`. This only works if the agent passes its environment on to the MCP servers it starts.
2. **In-flight cap.** Each running call leaves a file in `run/`. When `maxInFlight` calls are already running on
   this machine, new ones are refused. A loop is a chain of calls that all run at once, so this stops it even when
   the depth variable is lost. It also keeps you under per-minute rate limits. Counting and registering happen
   under one machine-wide lock (`locks/hub.mutex`), so hubs starting calls at the same moment cannot overshoot.
   The lock is waited for asynchronously, so a busy lock never freezes a hub. Each holder releases only its
   own lock, and a lock left by a dead or stalled hub is broken after three seconds.

An agent is never offered a tool for itself (`AGENT_HUB_CALLER`).

The call log in `logs/calls.jsonl` records caller, agent, depth, read-only and duration for every call that
starts, including edit-lock refusals (`refused`) and failures such as unparseable replies (`failed`, `error`).
CLI calls include the first 500 prompt characters. Gemini API calls omit prompt text.

## Antigravity in print mode

`agy` soft-denies any tool that needs approval (a shell command, say), and that cancels the whole
turn. The hub treats any `agy` result without a known success status and a non-empty reply as a
failure, and its `promptNote` tells Antigravity to use its file tools instead of the terminal.

## Known gaps / next steps

- **Terms.** Check that driving `agy` from another tool is allowed on your Google AI plan before relying on it.
- **Your own agent.** The edit lock covers hub calls only, not the agent you chat with editing the same folder.
- **Hard kills.** Killing the hub process itself can leave a helper running (no Windows job objects).
- **Foreign MCP servers.** Read-only cannot stop MCP servers configured inside Codex or DeepSeek from writing.
- **Progress detail.** Progress notifications report time and output activity, not what the helper is doing.
