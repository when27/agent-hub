# agent-hub (prototype)

A local MCP server that lets coding agents ask each other for help. Each agent (Claude Code, Google Antigravity,
DeepSeek Harness, Codex) registers the same server and gets one tool per *other* agent:

| Tool | Runs |
| --- | --- |
| `list_agents` | shows who can be called from here, and why not |
| `ask_gemini` | Gemini Developer API for read-only source investigation |
| `ask_deepseek` | `dsh --profile headless --permission-mode workspace-write --json -` (prompt on stdin) |
| `ask_antigravity` | `agy --mode accept-edits --output-format stream-json -p "<prompt>"` |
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
   the depth variable is lost. It also keeps you under per-minute rate limits.

An agent is never offered a tool for itself (`AGENT_HUB_CALLER`).

The call log in `logs/calls.jsonl` records caller, agent, depth and duration. CLI calls include the first 500 prompt characters. Gemini API calls omit prompt text.

## Known gaps / next steps

- **Terms.** Check that driving `agy` from another tool is allowed on your Google AI plan before relying on it.
- **Streaming/progress.** Calls block until the agent finishes; MCP progress notifications would help with long tasks.
