# agent-hub

A local MCP server that lets your coding agents ask each other for help. Claude Code, Google Antigravity,
DeepSeek Harness and Codex each register the same server, and each gets a tool for every *other* agent. When
one agent calls a tool, the hub runs the other agent's official CLI on your machine, hands it the question,
and returns its answer. It works like you copy-pasting between apps, done automatically and with safety rails.

```
Claude Code ──┐                        ┌── claude -p                (Claude Code)
Antigravity ──┼── MCP ── agent-hub ────┼── agy (stream-json)        (Antigravity)
DeepSeek    ──┤                        ├── dsh --profile headless   (DeepSeek)
Codex       ──┘                        └── codex exec / app-server  (Codex)
                                       └── Gemini API               (read-only reader)
```

Each CLI agent runs on its own subscription or quota, so a call to Codex uses your Codex plan, not your Claude
plan. Only `ask_gemini` uses the Gemini API key, and it has a monthly spending cap.

## Features

- **Agent-to-agent tools.** `ask_claude`, `ask_codex`, `ask_antigravity`, `ask_deepseek` and `ask_gemini`, plus
  `list_agents`. An agent is never offered a tool for itself.
- **Panels.** `ask_panel` asks several agents the same question at once and returns their answers side by side.
- **Read-only mode.** Pass `read_only` for questions and reviews: each agent starts in its own no-edit mode, and
  a read-only helper cannot get edits made by asking another agent.
- **One editor per folder.** Two agents never edit the same folder tree at the same time.
- **Conversations.** Follow-up calls to the same agent resume the same conversation, in a persistent worker
  process when possible, so the second call is faster and remembers the first.
- **Progress.** While a helper works, the hub reports what it is doing: `codex is working: 45s so far, running:
  npm test, last output 3s ago.`
- **Clean stops.** A timeout, a cancelled tool call or a closed app stops the helper and every process it started.
- **Loop guards.** A depth limit and a machine-wide cap on running calls stop agents from calling each other in
  circles.
- **Call log and dashboard.** Every call is logged; `npm run dashboard` turns the log into a page.
- **Tests.** `npm test` runs the offline tests (free); `npm run smoke` checks the real agents end to end.

## Commands

| Command | What it does | Uses quota? |
| --- | --- | --- |
| `node bin/hub.js list` | Shows each agent and whether it can be called | No |
| `node bin/hub.js ask <agent> "<prompt>"` | Asks one agent and prints its answer | Yes, one call |
| `node bin/hub.js panel "<question>"` | Asks several agents at once, read-only | Yes, one call per agent |
| `npm test` | Offline tests with fake agents | No |
| `npm run smoke` | About 20 real calls checking everything end to end | **Yes** |
| `npm run dashboard` | Builds `logs/dashboard.html` from the call log | No |
| `npm run setup:gemini` | Creates `local/.env` for the Gemini API key | No |

Day to day you don't need any of these: you chat with your main agent and tell it which helper to use, for
example "ask Codex to run the tests" or "get a panel's opinion on this design."

## Install

Tested on Windows 11 with Node 24. Do this on every computer that should run the hub; the call log,
conversations and locks stay on each machine.

### 1. Get the hub

Install [Node.js](https://nodejs.org) 20.3 or newer and Git, then:

```powershell
git clone https://github.com/when27/agent-hub.git
cd agent-hub
npm install
```

### 2. Install and sign in to the agents

You only need the agents you use. The hub skips any CLI that is not on PATH.

| Agent | Install | Sign in | Tested with |
| --- | --- | --- | --- |
| Antigravity | `winget install Google.AntigravityCLI` | your Google account in `agy` | `agy` 1.5.27 |
| Claude Code | `npm install -g @anthropic-ai/claude-code --allow-scripts=@anthropic-ai/claude-code` | `claude auth login` | 2.1.346 |
| Codex | `npm install -g @openai/codex` | `codex login` | 0.177.4 |
| DeepSeek Harness | the DeepSeek Harness desktop app; add its `bin` folder to your user PATH | save your key on the app's Models page (DeepSeek API) | |

- **Claude on Windows:** without `--allow-scripts`, `claude.exe` stays a placeholder that Windows refuses to run.
- **DeepSeek:** the hub runs `dsh --profile headless`, which ships with dsh's credentials store turned off. The
  hub passes [dsh/headless.patch.yml](dsh/headless.patch.yml), which turns it on, so the key saved on the Models
  page is used. The signed-in DeepSeek Account can't be used from headless; dsh refuses it.
- **PATH on Windows:** the hub adds the PATH saved in the registry to its own, so a CLI installed after an app
  started is still found.

### 3. Register the hub in each app

Use the matching file in [examples/](examples/) and replace `<path-to-agent-hub>` with the full path to your
clone (forward slashes work on Windows). Each registration sets `AGENT_HUB_CALLER` to that agent's name.

| App | How | Example |
| --- | --- | --- |
| Claude Code (desktop Code tab and `claude` CLI) | `claude mcp add ... --scope user` | [claude-code.md](examples/claude-code.md) |
| Antigravity (app and `agy` CLI) | `agy mcp add`, or edit `~/.gemini/config/mcp_config.json` | [antigravity.mcp_config.json](examples/antigravity.mcp_config.json) |
| Codex (app and `codex` CLI) | `[mcp_servers.agent-hub]` in `~/.codex/config.toml` | [codex.md](examples/codex.md) |
| DeepSeek Harness desktop app | `insert:` block in `~/.dsh/profiles/desktop/cordis.patch.yml` | [deepseek-harness.md](examples/deepseek-harness.md) |

Codex passes only listed variables to MCP servers, so keep the `env_vars` line from
[codex.md](examples/codex.md). Without it, depth, read-only and the edit lock stop working through Codex.

### 4. Add the Gemini key (optional)

Run `npm run setup:gemini` and replace `GEMINI_API_KEY` in the new `local/.env`. Keys never go in Git.
See [Gemini API reader](#gemini-api-reader).

### 5. Restart and check

Restart every app you registered: each one starts its own copy of the hub when it starts, and loads new
hub code only then. Then:

```powershell
node bin/hub.js list
npm test
npm run smoke -- --quick
```

`list` should show every installed agent as callable. `npm test` is free. The quick smoke test makes about 13
short real calls with all four agents.

## Using it

### From your agent

Each app gets these tools (DeepSeek shows them as `mcp__agent-hub__<name>`):

| Tool | Does |
| --- | --- |
| `list_agents` | Shows who can be called from here, and why not |
| `ask_<agent>` | Asks that agent and returns its final answer |
| `ask_panel` | Asks several agents at once, read-only, answers side by side |

`ask_<agent>` options:

| Option | Meaning |
| --- | --- |
| `prompt` | The full question or task. The helper cannot see your chat or ask you anything, so include the context. |
| `cwd` | The folder the helper works in. Pass it, or it defaults to the hub's folder. |
| `read_only` | Run in the agent's no-edit mode. Use it for questions and reviews. |
| `fresh` | Start a new conversation instead of resuming the recent one. |
| `session_id` | Continue a specific earlier session. |
| `model` | Use another model (Claude, Codex, Antigravity, Gemini). |
| `timeout_sec` | Give up after this many seconds (default 600). |

`ask_panel` takes `prompt`, `agents` (who to ask), `cwd`, `fresh` and `timeout_sec`.

### From a terminal

```powershell
node bin/hub.js ask deepseek "Say hello in one sentence."
node bin/hub.js ask codex "Review src/locks.js" --read-only --cwd C:/path/to/project
echo "a long prompt" | node bin/hub.js ask antigravity -
node bin/hub.js panel "What does src/locks.js protect against?" --agents codex,claude
```

`ask` options: `--cwd <dir>`, `--read-only`, `--fresh`, `--session <id>`, `--model <name>`, `--timeout <sec>`,
`--as <caller>`. `panel` options: `--agents a,b`, `--cwd`, `--fresh`, `--timeout`, `--as`. Use `-` as the prompt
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
| `ask_antigravity` | `agy --mode accept-edits --input-format stream-json --output-format stream-json` (prompt on stdin as one JSON line) |
| `ask_deepseek` | `dsh --profile headless --permission-mode workspace-write --json -` (prompt on stdin) |
| `ask_gemini` | Gemini Developer API, read-only source investigation |

### Read-only calls

Pass `read_only: true` (CLI `--read-only`). The helper starts in its own no-edit mode:

| Agent | Edit mode | Read-only mode |
| --- | --- | --- |
| Claude | `--permission-mode acceptEdits` | `--permission-mode plan --permission-prompts none --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config` |
| Antigravity | `--mode accept-edits` | `--mode plan --settings agy/read-only.settings.json` |
| Codex | `--approve-for-me` (app-server: workspace-write sandbox) | `--sandbox read-only` (app-server: read-only sandbox, approvals `never`) |
| DeepSeek | `--permission-mode workspace-write` | `--permission-mode read-only` (always one-shot, see below) |

- **Antigravity's plan mode alone does not stop writes** (tested). The deny rules in
  [agy/read-only.settings.json](agy/read-only.settings.json) do: writes, edits and shell commands fail with
  "Matches user-configured deny rule".
- **Claude** loses its edit and shell tools and loads no MCP servers, so project settings that pre-approve
  `Bash(...)` cannot write, and a read-only Claude cannot delegate.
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

### One editor per folder

Two agents editing the same files overwrite each other's work, so only one editing call may work in a folder
tree at a time, machine-wide. Before an editing call starts, the hub takes a lock in `locks/` for the folder's
real path (so 8.3 short names and junctions don't hide a match). A second editing call on the same folder, a
parent or a child is refused with the name of the agent that is editing and since when: wait, pass
`read_only`, or use another `cwd`. Read-only calls never take the lock.

A helper started by the lock holder may edit inside the held folder, because its parent is waiting on it.
`AGENT_HUB_EDIT_TOKEN` carries the tokens of every editing call above it, so this works at any depth, and a
persistent worker keeps one token across turns. Siblings started in parallel still exclude each other.
Locks left by a hub that died, or older than two hours, are cleared on the next call; a lock file that
exists but cannot be read counts as held. Set `editLocks` to `false` to turn locking off.

The lock only covers calls made through the hub. It cannot see your own agent editing the same folder while it
waits for a helper, a junction inside the folder that leads into another locked folder, or a helper writing
outside its `cwd` by absolute path.

### Panels

`ask_panel` (CLI `panel`) sends one question to several agents at once and returns one section per agent:
answers first, then anyone who could not answer and why. Members always run read-only, so a panel never
edits files. Without `agents`, the panel is every other agent with a read-only mode; the Gemini reader joins
only when named, because it bills per call. A panel costs one call per member.

Up to `maxInFlight` members run at once (set `panel.concurrency` to lower it). A member refused only because
the machine is busy waits and retries within its own timeout. Panels are offered only to the agent you talk
to: a helper the hub started cannot start one, so panels never fan out into more panels.

### Conversations and persistent workers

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

### Progress

MCP clients that send a `progressToken` get a progress note every 15 seconds: elapsed time, what the helper is
doing and how long ago it last printed anything. The hub reads the step from each agent's own event stream:
reading, editing or writing a file, running a command, searching. Obvious credentials in commands and URLs
(bearer tokens, `--token` values, `*_KEY=` assignments, query strings) are masked. Panels report each member,
e.g. `Panel: 2 of 4 done (1 failed). Waiting on deepseek (reading src/x.js, last output 2s ago).` Clients that
reset their timeout on progress keep long tasks alive. Whether you see the notes depends on the app.

### Timeouts and cancelling

When a call times out or fails, the hub stops the helper and every process it started (`taskkill /T /F` on
Windows, the process group elsewhere) before reporting and releasing the folder lock. This matters on Windows,
where `claude` and `codex` run through npm `.cmd` shims and stopping only the shim would leave the agent
running. If a stray process keeps the output open, the hub stops waiting after three seconds.

Cancelling a tool call in the app stops its helper the same way, logs the call as `cancelled`, and stops a
panel from starting further members. Helpers also stop when the app disconnects or when you press Ctrl+C on
`bin/hub.js`. Killing the hub process itself (Task Manager) can still leave a helper running.

### Loop guards

Agents calling agents could loop (A asks B, B asks A, ...) and burn quota. Two guards stop it:

1. **Depth.** Every helper gets `AGENT_HUB_DEPTH` one higher than its caller. A hub at `maxDepth` (2) refuses.
2. **In-flight cap.** Each running call leaves a file in `run/`. When `maxInFlight` (3) calls are running on the
   machine, new ones are refused. A loop is a chain of calls running at once, so this stops it even if the depth
   variable gets lost. Counting happens under one machine-wide lock (`locks/hub.mutex`), so hubs starting calls
   at the same moment cannot overshoot, and a lock left by a dead hub is broken after three seconds.

Which helpers can delegate further: Codex and edit-mode Claude helpers load the hub. A read-only Claude loads no
MCP servers. The headless DeepSeek profile has no hub registration. Antigravity in print mode denies MCP tools
unless a settings file pre-approves them, so by default it doesn't delegate.

### Antigravity in print mode

`agy` soft-denies any tool that needs approval, such as a shell command. Sometimes that cancels the turn;
sometimes `agy` reports success with only the sentence it wrote before the tool ran. The hub treats both as
failures: a result without a known success status or a non-empty reply, and a turn that ended on tool steps
with no reply after them (the error names the refused tool). A turn that recovers from a refused tool and then
answers is fine. The agent's `promptNote` tells Antigravity to use its file tools instead of the terminal.

## Call log and dashboard

`logs/calls.jsonl` records every call that starts: caller, agent, depth, folder, read-only, duration, worker
pid, and whether it was refused, cancelled, timed out or failed (with the error). CLI agent calls include the
first 500 prompt characters; Gemini calls don't.

`npm run dashboard` writes `logs/dashboard.html` (`npm run dashboard -- --open` opens it). It shows calls over
time by agent, the outcome per agent, who asks whom, the time each call took, a per-agent table (median and p90
time, read-only share, worker reuse) and the latest calls with their errors, with filters for time, agent,
caller and mode. It is one file that loads nothing from the network. Prompts are left out unless you pass
`-- --prompts`, and folders show only their last two parts. It makes no agent calls.

## Smoke test

`npm run smoke` runs the real agents through the hub and checks what the offline tests can't. With all four
agents it makes about 20 short calls. For each agent on PATH:

- a read-only question is answered;
- a read-only request to create a file leaves no file, one-shot and as a worker;
- an editing request creates the file and leaves no folder lock behind.

Then, once: a second editor on a locked folder is refused before anything runs; a timed-out call stops every
process in the agent's tree; Codex's own hub, started read-only, reports depth 1 and read-only and offers no
panel; and over MCP (a real client starting `src/server.js`) the tools are listed with their options, a
read-only call sends progress, a two-agent panel answers, and a cancelled call stops its worker.

Options: `--agents codex,claude`, `--quick` (one answer and one write check per agent), `--only
agents,lock,timeout,nested,mcp`, `--keep` (keep the temporary folders), `--timeout <sec>`. The exit code is 1
when a check fails.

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
share. An MCP connection keeps recent chats in memory; CLI calls start fresh. The reader never switches to a
subscription agent on its own.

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

## Configuration

Everything about how an agent is called lives in [agents.config.json](agents.config.json). Restart the apps
after changing it.

Per agent:

| Key | Meaning |
| --- | --- |
| `enabled` | Whether the hub offers the tool |
| `title`, `description` | Shown in the tool list |
| `command`, `args` | The CLI and its arguments. Placeholders: `{mode}` (from `modeArgs`), `{session}` (from `sessionArgs` when resuming), `{model}` (from `modelArgs` when a model is set), `{prompt}`, `{hubRoot}` |
| `modeArgs` | `edit` and `read` flags. An agent without a non-empty `read` cannot be called read-only |
| `sessionArgs`, `modelArgs`, `model` | How to resume a session, how to pick a model, and the default model |
| `promptVia` | `stdin`, `stdin-json` (one JSON message from the `stdinJson` template) or `arg` (refused on Windows past the command-line limit) |
| `responseFormat` | How to read the reply and which worker protocol to use: `claude`, `agy`, `codex` or `dsh` |
| `promptNote` | Extra text put before every prompt to this agent |
| `notes` | For people reading the config |
| `provider`, `monthlyUsd` | The Gemini reader only |

Top level:

| Key | Default | Meaning |
| --- | --- | --- |
| `maxDepth` | 2 | Hops before calls are refused |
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
| `AGENT_HUB_CONFIG` | you | Use another config file |
| `AGENT_HUB_STATE_DIR` | you, tests | Keep `logs/`, `run/` and `locks/` somewhere else |
| `AGENT_HUB_PROGRESS_MS` | you, smoke test | Progress interval (at least 250) |
| `AGENT_HUB_TRACE` | you, debugging | Append every line helpers print to this file. It holds raw output, file contents included; keep it private. Not passed to helpers |

## Removing it

| App | Remove with |
| --- | --- |
| Claude Code | `claude mcp remove agent-hub --scope user`, or delete the `agent-hub` entry in `~/.claude.json` |
| Antigravity | `agy mcp remove agent-hub` |
| Codex | `codex mcp remove agent-hub` |
| DeepSeek Harness | delete the `mcp-agent-hub` block in `~/.dsh/profiles/desktop/cordis.patch.yml` |

Restart the app afterwards.

## Project layout

| Path | Contents |
| --- | --- |
| `src/server.js` | The MCP server and its tools |
| `src/runner.js` | One call: checks, locks, running the helper, logging |
| `src/workers.js` | Persistent workers, process-tree kill, output line splitting |
| `src/protocols.js` | Each agent's worker protocol |
| `src/sessions.js` | Conversations and reading each agent's reply |
| `src/locks.js` | In-flight cap, folder edit locks, the machine-wide mutex |
| `src/panel.js`, `src/progress.js` | Panels; progress descriptions |
| `src/config.js` | Config, PATH and environment |
| `src/gemini*.js` | The Gemini reader and its budget |
| `bin/hub.js` | Terminal CLI (`list`, `ask`, `panel`) |
| `bin/smoke.js`, `bin/dashboard.js`, `bin/setup-gemini.js` | Smoke test, dashboard, Gemini setup |
| `agy/read-only.settings.json` | Antigravity's read-only deny rules |
| `dsh/headless.patch.yml` | Turns on dsh's credentials store for headless calls |
| `examples/` | Registration for each app |
| `logs/`, `run/`, `locks/`, `local/` | Per-machine state, not in Git |

## Known gaps

- **Your own agent.** The edit lock covers hub calls only, not the agent you chat with editing the same folder.
- **Hard kills.** Killing the hub process itself can leave a helper running (Windows job objects would need
  native code).
- **Foreign MCP servers.** Read-only cannot stop MCP servers configured inside Codex or DeepSeek from writing.
- **DeepSeek read-only workers.** dsh's ACP profile has no permission modes, so read-only DeepSeek calls start a
  fresh process each time.
- **Routing is manual.** Tool descriptions don't say which agent suits which task; you choose the helper.
