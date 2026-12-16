# agent-hub

A local MCP server that lets your coding agents ask each other for help. Claude Code, Google Antigravity,
DeepSeek Harness and Codex each register the same server, and each gets a tool for every *other* agent. When
one agent calls another CLI agent, the hub runs the other agent's official CLI on your machine, hands it the question,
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

- **One-step installer.** Run a launcher from [Releases](https://github.com/when27/agent-hub/releases), or one PowerShell command on Windows, and it installs a private Node.js and Agent Hub under `~/.agent-hub`. No Node.js, Git or npm is needed. The launchers are unsigned; see [Install](#install) for the Windows and macOS prompts and how to check a download.
- **Shared skills.** [One folder](skills/) gives every client short core rules and an index of skills; agents load a skill's text through [get_skills](#shared-skills) only when the task calls for it.
- **[Project search](docs/project-search.md).** Tree-sitter, BM25, HNSW, hybrid ranking, dependency graphs and a local TypeScript language service share one project database. `find_files` searches safe relative source paths, `find_symbol` finds
  JS/TS, Python and common-language symbols with locations, and opt-in local embeddings power
  `semantic_search`. Full clients manage persisted per-project indexes with `project_index`; helpers
  can query the existing index for their assigned workspace. A project's index opens by itself in later sessions
  started in its folder, and indexed results name files that changed since the last refresh. Explicit skills-only connections stay skills-only.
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
- **Loop guards.** Helpers get a skills-only hub, so they cannot call other agents through MCP. A depth limit and a
  machine-wide cap on running calls also stop chains started from the command line.
- **Call log and dashboard.** Every call is logged; `npm run dashboard` turns the log into a page.
- **Tests.** `npm test` runs the offline tests (free); `npm run smoke` checks the real agents end to end.

## Commands

On an installed copy, the terminal command is `~/.agent-hub/bin/agent-hub` (Windows:
`%USERPROFILE%\.agent-hub\bin\agent-hub.cmd`). In PowerShell run
`& "$HOME\.agent-hub\bin\agent-hub.cmd" doctor`. It runs the same manager commands as
`node bin/updater.js` in a developer checkout.

Use the [update manager](docs/update-manager.md) on Node 24+. Run `npm run manager -- gui` for the
local browser interface, or `npm run build:manager` to build launchers under `dist/`.

| Command | What it does | Uses quota? |
| --- | --- | --- |
| `node bin/updater.js doctor` | Check dependencies, integrations, context, indexes and restarts without applying changes | No |
| `node bin/updater.js install` | Configure detected clients, including MCP registrations and lifecycle hooks | No |
| `node bin/updater.js clients` / `clients install claude codex` | List agent CLIs or install chosen ones with winget or the vendor script | No |
| `node bin/updater.js update --dry-run` | Preview a source update and local changes | No |
| `node bin/updater.js repair` | Recover an interrupted update or reconcile the current checkout | No |
| `node bin/hub.js list` | Shows each agent and whether it can be called | No |
| `node bin/hub.js ask <agent> "<prompt>"` | Asks one agent and prints its answer | Yes, one call |
| `node bin/hub.js panel "<question>"` | Asks several agents at once, read-only | Yes, one call per agent |
| `npm test` | Offline tests with fake agents | No |
| `npm run smoke` | About 20 real calls checking everything end to end | **Yes** |
| `npm run setup:skills` | Installs or refreshes the lifecycle hooks and global instructions for each client | No |
| `npm run setup:embeddings` | Downloads/caches local MiniLM model for `semantic_search` | No |
| `node bin/benchmark-search.js .` | Measures HNSW recall@5 and latency on an indexed project | No |
| `npm run dashboard` | Builds `logs/dashboard.html` from the call log | No |
| `npm run setup:gemini` | Creates `local/.env` for the Gemini API key | No |

Day to day you don't need any of these: you chat with your main agent and tell it which helper to use, for
example "ask Codex to run the tests" or "get a panel's opinion on this design."

## Install

[GitHub Actions](https://github.com/when27/agent-hub/actions/workflows/manager.yml) runs the offline tests and a full install
without Node.js, npm or Git on every push: Windows, macOS and Linux, each on x64 and arm64, plus Debian and Fedora containers.
Do this on every computer that should run the hub; the call log, conversations and locks stay on each machine.

### Download and run (no Node.js or Git)

Download a launcher from [Releases](https://github.com/when27/agent-hub/releases). No release has been published yet, so
the download links work once the first release is published.

| Your computer | Download |
| --- | --- |
| Windows 10 or 11, x64 or arm64 | `AgentHub.exe`, or the PowerShell command below |
| macOS 13.5 or later | `AgentHub-macOS.tar.gz` |
| glibc Linux, x64 or arm64 | `AgentHub-Linux.tar.gz` |

System requirements:

- Windows 10 or 11 on x64 or arm64.
- macOS 13.5 or later.
- Linux with glibc on x64 or arm64. Alpine and other musl systems are not supported.

**Windows**

1. Download `AgentHub.exe` and run it.
2. Windows SmartScreen may say "Windows protected your PC" because Agent Hub is not signed with a paid certificate.
   Click **More info**, then **Run anyway**.
3. A small progress window downloads Node.js and installs Agent Hub. Then the browser manager opens.
4. Choose the agents you use, the projects folder and whether to include meaning search, then click **Set up Agent Hub**.
5. Sign in to each agent, restart the apps and approve their hook prompts.

If Windows says **Smart App Control** blocked the app, there is no **Run anyway** button:
[Windows has no exception for a single app](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003).
Use the PowerShell route instead of turning Smart App Control off.

**Windows PowerShell route**

Open PowerShell from the Start menu, not as administrator, and run:

```powershell
irm https://github.com/when27/agent-hub/releases/latest/download/install.ps1 | iex
```

It installs the same files as `AgentHub.exe` and opens the same browser manager, then you continue at step 4 above. It
uses only programs signed by Microsoft or the OpenJS Foundation (Node.js) and checks both downloads against SHA-256 values
in the script. It has not been tested on a computer with Smart App Control switched on.

**macOS**

The terminal route below is the shortest, because macOS shows no warning for it. To use Finder instead:

1. Download `AgentHub-macOS.tar.gz`, double-click it to expand it, then double-click `AgentHub.app`.
2. macOS blocks the first start because Agent Hub is not signed with a paid certificate. Close the message, open
   System Settings > Privacy & Security, scroll down, click **Open Anyway** and confirm. On macOS 13 and 14 you can
   Control-click the app and choose **Open** instead; [macOS 15 removed that shortcut](https://developer.apple.com/news/?id=saqachfa).
3. The browser manager opens. Progress appears as notifications and errors appear in a dialog.
4. Choose the agents and projects folder, click **Set up Agent Hub**, then sign in, restart the apps and approve hook prompts.

**macOS terminal route**

Files fetched with `curl` are not quarantined by macOS, so Gatekeeper does not block them.

```sh
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/AgentHub-macOS.tar.gz
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/checksums.txt
shasum -a 256 AgentHub-macOS.tar.gz
tar -xzf AgentHub-macOS.tar.gz -C "$HOME/Downloads"
cd "$HOME/Downloads"
./agent-hub
```

**Linux**

```sh
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/AgentHub-Linux.tar.gz
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/checksums.txt
sha256sum AgentHub-Linux.tar.gz
tar -xzf AgentHub-Linux.tar.gz
./agent-hub
```

**Check the download**

Compare the printed SHA-256 with the line for that file in `checksums.txt`. On Windows PowerShell, run
`Get-FileHash .\AgentHub.exe -Algorithm SHA256`. To read `install.ps1` before running it, download it from Releases. If [GitHub CLI](https://cli.github.com/) is installed, check the
build provenance too:

```sh
gh attestation verify AgentHub-macOS.tar.gz --repo when27/agent-hub
```

Use the file name for your system in place of `AgentHub-macOS.tar.gz`.

**What gets installed where**

Everything is under your home folder, never AppData, because packaged desktop apps see a private copy of AppData.

| Path | Contents |
| --- | --- |
| `~/.agent-hub/runtime/node-v24.24.0-<platform>-<arch>/` | Private Node.js from the official archive, SHA-256 checked |
| `~/.agent-hub/app/` | Agent Hub source, `node_modules`, `local/`, `logs/`, `locks/` and `run/` |
| `~/.agent-hub/bin/agent-hub` or `agent-hub.cmd` | Terminal command; run `~/.agent-hub/bin/agent-hub doctor` |
| `~/.agent-hub/manager/<id>/` | Update manager state and snapshots |

**Offline or custom Node.js**

Set `AGENT_HUB_NODE_ARCHIVE` to a local copy of the official Node.js archive to install without downloading it. Agent Hub
checks its SHA-256 the same way. Set `AGENT_HUB_NODE` to a Node.js 24+ executable to use that Node instead of the private
runtime; the terminal command then runs that Node.

**What still needs you**

- Sign in to each agent: run `claude auth login`, `codex login`, run `agy` once, or save your key on the DeepSeek
  Harness Models page.
- Restart the agent apps and approve their hook prompts. In Codex, open `/hooks` and trust the SessionStart hook.
- Optionally add a Gemini API key: run `~/.agent-hub/bin/agent-hub install --component gemini`, then replace
  `GEMINI_API_KEY` in `~/.agent-hub/app/local/.env`. Keys never go in Git.
- Optionally add meaning search: choose **Include meaning search** in the manager, or run
  `~/.agent-hub/bin/agent-hub install --component embeddings`.

### Developer checkout (needs Node.js 24 and Git)

Use this route to develop Agent Hub or manage a checkout yourself. The launcher route above already installs the
registrations and shared skill instructions for you.

#### 1. Get the hub

Install [Node.js](https://nodejs.org) 24+ (20.3+ works for baseline `find_files`, `find_symbol` and skills; persisted `project_index` databases with Tree-sitter AST, FTS5, code graph, HNSW and local TypeScript LSP require Node 24+) and Git, then:

```powershell
git clone https://github.com/when27/agent-hub.git
cd agent-hub
npm ci
```

`npm ci` installs the pinned Tree-sitter parser, WASM grammars, TypeScript language service, JSON-RPC runtime and ONNX/tokenizer dependencies.
Recent npm versions may report that `onnxruntime-node`'s install script was blocked. On Windows x64 that is fine: the CPU runtime the hub uses ships in the package.

#### 2. Install and sign in to the agents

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
  For parallel calls, the hub answers each MCP request separately, including errors. In both headless and
  ACP mode, dsh owns the model transcript. Its DeepSeek Messages adapter uses `tool_use_id` (the equivalent
  of Chat Completions' `tool_call_id`). dsh recovers unanswered calls with error results after interruptions
  and rejects incomplete or duplicate results before sending the next request.
- **PATH on Windows:** the hub adds the PATH saved in the registry to its own, so a CLI installed after an app
  started is still found.

#### 3. Register the hub in each app

For automatic setup, start each desired app once so its profile exists. Run
`node bin/updater.js install --dry-run`, then `node bin/updater.js install`. Supply
`--projects "<absolute path to projects>"` for clients that start outside your projects.
The manager handles steps 3 and 4. Restart clients and review any hook trust prompts.
The manual instructions below cover individual clients.

Use the matching file in [examples/](examples/) and replace `<path-to-agent-hub>` with the full path to your
clone (forward slashes work on Windows). Each registration sets `AGENT_HUB_CALLER` to that agent's name.

| App | How | Example |
| --- | --- | --- |
| Claude Code (desktop Code tab and `claude` CLI) | `claude mcp add ... --scope user` | [claude-code.md](examples/claude-code.md) |
| Antigravity (app and `agy` CLI) | `agy mcp add`, or edit `~/.gemini/config/mcp_config.json` | [antigravity.mcp_config.json](examples/antigravity.mcp_config.json) |
| Codex (app and `codex` CLI) | `[mcp_servers.agent-hub]` in `~/.codex/config.toml` | [codex.md](examples/codex.md) |
| DeepSeek Harness desktop app | `insert:` block in `~/.dsh/profiles/desktop/cordis.patch.yml` | [deepseek-harness.md](examples/deepseek-harness.md) |

The Antigravity and DeepSeek desktop apps start the hub in their own app folder, where it cannot reach your
projects. Their examples set `AGENT_HUB_PROJECTS_DIR` to the folder that holds your projects; replace
`<path-to-your-projects>` with its full path. The hub uses that folder only when it was started outside it, so
`agy` run inside a project still uses that project. In these apps the agent activates a project by name each session, for
example `project_index {"action":"activate","path":"my-project"}`, so mention the project in your request. To check any app, ask it to run `project_index`
with `{"action":"status"}` and read "Trusted startup folder".

Codex passes only listed variables to MCP servers, so keep the `env_vars` line from
[codex.md](examples/codex.md). Without it, depth, read-only, the edit lock and the helper
workspace lookup root stop working through Codex.

#### 4. Install shared skill instructions

Run `npm run setup:skills` from a trusted checkout. It installs lifecycle handlers and updates
the marked fallback instructions for installed clients. The handlers run code from this checkout
across projects. Keep the checkout at this path. Run setup again after installing another client.
Restart the clients. In Codex, open `/hooks`, inspect the SessionStart command and trust it.
Codex skips untrusted hooks. Review any hook prompts in the other clients too.

| Client | Global instructions (default location) |
| --- | --- |
| [Codex](https://developers.openai.com/codex/guides/agents-md/) | `~/.codex/AGENTS.md` |
| [Claude Code](https://code.claude.com/docs/en/memory) | `~/.claude/CLAUDE.md` |
| [Antigravity](https://antigravity.google/docs/rules/) | `~/.gemini/GEMINI.md` |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/agent-instructions/README.md) | `~/.dsh/AGENTS.md` |

#### 5. Add the Gemini key (optional)

Run `npm run setup:gemini` and replace `GEMINI_API_KEY` in the new `local/.env`. Keys never go in Git.
See [Gemini API reader](#gemini-api-reader).

#### 6. Set up local embeddings (optional)

Run `npm run setup:embeddings` once to download and verify the local MiniLM model (`Xenova/all-MiniLM-L6-v2`)
for `semantic_search` and semantic hybrid ranking. See [local model setup](examples/local-embeddings.md) for
checksums and offline installation. Without it, baseline lookup, Tree-sitter AST, BM25 keyword search,
code graph and TypeScript LSP still work offline.

#### 7. Restart and check

Restart every app you registered: each one starts its own copy of the hub when it starts, and loads new
hub code only then. Then:

```powershell
node bin/hub.js list
npm test
npm run smoke -- --quick
```

`list` should show every installed agent as callable. `npm test` is free. The quick smoke test makes about 13
short real calls with all four agents.

#### 8. Index your projects (optional)

The indexed search tools need one index per project. With the hooks from step 4 installed, each agent checks this at the
start of a conversation about a project. If the project has no index, the agent asks before your first request
whether to index it with meaning search (needs step 6), without it, or not at all. It asks once per project in a
conversation, not after a resume or compaction, and helpers never ask. A "no" lasts for that conversation. This is
an instruction to the agent, so a model can occasionally miss it.

If a scan finds more than 10,000 eligible files, the hub pauses before saving changes. The agent asks
whether to proceed. Approval applies to that project's saved index and future refreshes. Declining
leaves any existing index intact. Large projects can take more time, memory and disk space, especially
with embeddings enabled. See [large projects](docs/project-search.md#large-projects) for the approval
and retry steps.

To index without waiting for the question, ask the agent to run this in a session started in the project's folder:

```text
project_index {"action":"activate","path":".","embeddings":true}
```

Leave out `embeddings` if you skipped step 6. Later sessions started in that folder open the index on their first
indexed search. See [Project search](docs/project-search.md).

## Upgrading

**Installed copy:** download the new launcher from [Releases](https://github.com/when27/agent-hub/releases) and run it,
or run the Windows PowerShell command from [Install](#install) again. It updates `~/.agent-hub/app` file by file and keeps your settings, local files, models and indexes. Modified
`agents.config.json` and files under `skills/` are kept. When their shipped content changed, the new version is saved
beside them as `<name>.new`. Other modified shipped files are repaired after your copy is saved under
`~/.agent-hub/app/local/replaced/<old version>/`. To check for a release, run `~/.agent-hub/bin/agent-hub check`;
updating an installed copy does not change it without a new launcher. No release has been published yet, so the check
reports "No published release yet".

**Developer checkout:** run `node bin/updater.js update` from a trusted checkout. The manager can fast-forward a clean
`main` branch from the official origin. For local changes or a checkout you pulled yourself, use
`node bin/updater.js update --local`. Run `node bin/updater.js doctor` afterward. Restart clients listed in the report,
including any running in the system tray. Older servers without heartbeat support need a one-time restart. See
[recovery and rollback](docs/update-manager.md#recovery).

## Using it

### MCP modes

One entry point, `node src/server.js`, serves both modes from the same `skills/` directory.
Restart existing clients after upgrading. No second hub registration is needed.

| Mode | When used | Tools |
| --- | --- | --- |
| `full` | Default for interactive sessions at depth zero | `get_skills`, [workspace tools](docs/project-search.md), `project_index`, `list_agents`, eligible `ask_<agent>` tools and `ask_panel` |
| `skills-only` | Hub helpers, or any registration with `AGENT_HUB_MODE=skills-only` | `get_skills`; a hub helper with an assigned workspace root also gets the [workspace lookup tools](docs/project-search.md) |

To give a standalone client just skill access, add `"AGENT_HUB_MODE": "skills-only"` to
its MCP server environment. Unknown modes stop startup. A positive `AGENT_HUB_DEPTH` always
selects skills-only, even if the client explicitly sets `full`. Skills-only skips agent
configuration, worker pools and the Gemini reader. It cannot call a helper or panel.
Only a hub-started helper (depth above zero) with `AGENT_HUB_WORKSPACE_ROOT` assigned by the
hub gets the [workspace lookup tools](docs/project-search.md) alongside `get_skills`, and those tools are
restricted to the assigned folder. Helpers never get `project_index` management tools. A deliberate
skills-only registration at depth zero never gets workspace lookup tools, even if a root variable
happens to be present.
This restriction applies to the MCP connection. It does not restrict separate shell
commands or other servers. Clients must preserve the supplied mode or depth.

### Shared skills

Skills work as **an index in context, text on demand**. Every session gets two small things
automatically: the **core rules** ([skills/core](skills/core/), always on, at most 2 KiB) and the
**skill index** (one line per other skill: its name and its `description.txt`). The full text of a
skill is loaded only when the agent calls `get_skills` with its name, so a non-coding task does
not pay for coding guidance.

| Call | Returns |
| --- | --- |
| `get_skills` with `{}` | Core rules and the skill index |
| `get_skills` with `{"names":["programming-principles"]}` | That skill's full text, nothing else |

`optional_only` is still accepted and ignored, so older callers keep working. `core` is never
loaded by name: it is already in every context. This local tool makes no model calls and grants
no permission to delegate.

The injected instructions keep loading reliable without forcing it:

- Check the index at the start of each task **and** whenever the task changes kind (a question
  becomes a code change).
- A description like "use before editing code" means before the *first* such edit.
- When unsure whether a skill applies, load it: it is local and cheap. Skip skills that clearly
  do not match.
- If loading fails, say which skill is missing and carry on under the core rules.
- Keep a line naming the loaded skills in every summary, and reload them after compaction.

Use one folder per skill under `skills/`. Use lowercase letters, digits and hyphens, starting
with a letter or digit. Only regular Markdown files directly inside each folder are read, in
filename order. Changes appear on the next call. Missing or empty Markdown produces an error, and
so does a `core` over 2 KiB (move the rest into an indexed skill).

**Write `description.txt` as a trigger**, because it is all an agent sees before deciding: say
*when* to load the skill ("Use before writing, editing, debugging … code"), not what it is about.
The index shows up to 180 characters and ignores files over 1 KiB; a skill without a usable
description is still listed, with a note to load it to find out. `npm run setup:skills` checks
every indexed skill and warns about missing or cut descriptions. Descriptions and core rules go to
every recipient, including the paid Gemini reader, so keep them suitable for sharing.

| Client | Lifecycle registration | When it reads |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/hooks/) | `~/.codex/hooks.json` | SessionStart: startup, resume and `compact` each get their own header |
| [Claude Code](https://code.claude.com/docs/en/hooks) | `~/.claude/settings.json` | SessionStart: startup, resume and `compact` each get their own header |
| [Antigravity](https://antigravity.google/docs/hooks/) | `~/.gemini/config/hooks.json` | SessionStart, and PreInvocation after a detected checkpoint (treated as compaction) |
| DeepSeek Desktop | `~/.dsh/profiles/desktop/cordis.patch.yml` | Required runtime context refreshed at prompt assembly and request admission |
| DeepSeek headless and ACP | `~/.dsh/profiles/{headless,acp}/cordis.patch.yml` | Runtime reminders during hub helper calls only |

After compaction, Codex, Claude Code and Antigravity receive the header
`[agent-hub skills] Context was compacted.` and a reminder to reload skills listed in the summary.
DeepSeek Desktop refreshes its context on each request and keeps its own header.

Inside a helper the hub started (`AGENT_HUB_DEPTH` above zero), the helper's own startup and resume
hooks stay quiet, because its prompt already carries the index; after compaction, it still gets the
compaction notice (when `includeSharedSkills` is off via `AGENT_HUB_SHARED_SKILLS=0`, it still gets
the workspace tools compaction guide if an assigned workspace root is present).

Antigravity exposes no dedicated compaction event. The hook scans the last 256 KiB of the local
transcript for a completed CHECKPOINT and writes an empty deduplication marker under
`local/skill-checkpoints/`. Missing transcripts or format changes can prevent detection.
No transcript text is saved or returned. The global instructions provide a fallback for missed
events. Automatic reads do not appear as MCP calls. To check the hook locally without a model
call, run this in PowerShell:

```powershell
'{"hook_event_name":"SessionStart","source":"compact"}' | node bin/skill-hook.js
```

#### Verify startup and compaction

1. Start a new conversation. Ask the client to quote its lifecycle marker, list the skill index
   and explain when a large index needs approval without using tools or reading files.
   Expect the core rules and skill index, plus a separate approval step above 10,000 eligible files.
   DeepSeek Desktop's header includes `refreshed on every request`.
2. Change a skill's `description.txt` by adding a unique, harmless word outside the chat. Keep the
   word private from the conversation. Trigger compaction in the same session.
3. Ask for that skill's index line verbatim without tools or file reads. Expect the new word and the
   `Context was compacted` header on event-based clients. On DeepSeek Desktop, expect the new word
   on the next request. Remove the test word afterward.
4. Ask a non-coding question and check that the agent does not load `programming-principles`; then
   ask for a small code edit and check that it loads it before the first edit.

A fresh line demonstrates refreshed context. DeepSeek can refresh on ordinary requests too,
so the line alone cannot confirm a compaction event. Check the client's compaction indicator.

#### Skills for delegated helpers

With `includeSharedSkills` enabled in `agents.config.json`, every CLI helper prompt (including
resumed turns) carries the core rules, the skill index and the full text of the skills
**preloaded** for that call. The helper can load more itself through its skills-only hub.

Preloaded skills are the mode's floor from `helperSkills` plus the caller's `skills` picks:

```json
"helperSkills": { "edit": ["programming-principles"], "read": [] }
```

The floor exists for reliability: an editing helper almost always writes code, so it gets
`programming-principles` without the caller having to remember. Read-only helpers (reviews,
questions, panels) start from the index and load what they need. `helperSkills` must be an object
whose only keys are `edit` and `read`, each an array of skill names; anything else, or an unknown
name, is refused before the helper starts.

For each authorized helper or panel call, pass the names that match the assignment in `skills`.
Repeat the selection on resumed calls. Loading a skill in the caller does not select it for a
helper. For example, a caller can send this to `ask_deepseek` or `ask_panel`:

```json
{
  "prompt": "Review the error handling tests and identify missing cases.",
  "skills": ["programming-principles"]
}
```

Use exact names from the index. Duplicates are read once. The hub builds every member's skills note
before launching a panel, so a missing skill or bad floor cannot trigger a paid call. For mixed
panels, only CLI helpers receive skill text. `ask_gemini` has no `skills` parameter: the paid Gemini
API reader cannot call `get_skills`, so it gets the **core rules only** (no index, no skill text,
no floor). Avoid pasting skill content into the prompt if it should stay out of the reader's context.

| Helper | Can it use the hub's skills and path lookup through MCP? |
| --- | --- |
| Codex | Uses its installed registration with forwarded `AGENT_HUB_DEPTH` and `AGENT_HUB_WORKSPACE_ROOT`. |
| Claude Code | Both modes receive a skills-only registration and allow `get_skills` and the [workspace lookup tools](docs/project-search.md). Read-only also uses strict MCP configuration. |
| Antigravity | Uses the installed hub registration. Both print-mode settings allow `get_skills` and the [workspace lookup tools](docs/project-search.md). |
| DeepSeek | The hub adds a skills-only MCP client to the headless and ACP profiles for the duration of the call; workspace lookup tools are scoped to the call's workspace. |
| Gemini API reader | Its tool set only supports file listing, reading, and search. |

### Workspace lookup and persisted project indexes

See [Project search](docs/project-search.md) for the complete tool reference, examples, feature switches, privacy boundaries and troubleshooting. See [AST and graph indexing](docs/ast-graph.md) for syntax and dependency analysis.

Use Node 24 for persisted indexes. Run `npm run setup:embeddings` once on machines that need semantic
search. See [local model setup](examples/local-embeddings.md) for checksums and offline installation.

For example, start the hub in the parent of `agent-hub` and make these MCP calls in order. Use
`"path":"."` when the hub already starts in the repository.

```text
project_index   {"action":"list"}
project_index   {"action":"activate","path":"agent-hub","embeddings":true}
find_symbol     {"name":"embedTexts"}
semantic_search {"query":"create a vector using a local tokenizer and neural model"}
project_index   {"action":"status"}
project_index   {"action":"refresh"}
project_index   {"action":"deactivate"}
```

Activation is per connection. An index that already exists for the startup folder opens by itself on the
first indexed search, unless you have already called `activate` or `deactivate` on that connection. Activate a
different project to switch, or a subfolder's index after a restart. Other connections retain their own
selections. A read-only worker can query existing vectors for its assigned project. Changed files need a writer refresh
before new semantic matches appear; until then, a worker's indexed results end with a note naming them.
Where a parent folder supplies ignore rules, workers only see paths admitted by the last full refresh. Run `project_index` with `{"action":"refresh"}` after
changing those rules or adding files there.

`find_files` searches an in-memory index of safe **relative source file paths**. `find_symbol`
extracts bounded symbol metadata with 1-based `line:column` locations for JS/TS, Python, Go, Rust,
Java/Kotlin/Scala, C#, C/C++, Ruby, PHP, Swift, Dart and other common languages. Both return compact
text and never source contents. Baseline searches run without creating a persistent index.
Output, directory depth and per-file analysis remain bounded.

On a full MCP connection, `project_index` manages a central persisted SQLite cache per canonical
project root under `local/indexes/<hash>/index.sqlite` (or under `AGENT_HUB_STATE_DIR` when set). Only
file metadata, symbols, AST relationships (`analysis`), contentless FTS5 token digests (`passages`/`terms`),
chunk line ranges, embedding vectors and optional HNSW topology (`vector_graph`) are stored; raw source text is never
persisted. `activate` selects a relative subfolder inside the trusted startup folder (for example
`{"action":"activate","path":"agent-hub"}`) and switches `find_files`, `find_symbol` and
`semantic_search` for this connection to that project. Paths outside the startup folder, traversal
segments, links/junctions and blocked private/cache folders are refused. `deactivate` closes the
database, releases cached vectors and the embedding model, and keeps the disk cache; switching between
projects uses the same lifecycle. Inactive `find_files` keeps its original startup-folder behavior.

Refreshes are incremental across restarts: validated safe files whose size and timestamps did not
change reuse their persisted symbols and vectors, while changed, removed and newly ignored paths are
detected and updated in one atomic transaction. Queries revalidate paths and scope even against a
stale or tampered database, and a mismatched root identity fails closed until refreshed.

Local neural embeddings are **opt-in** via `project_index` `activate` or `refresh` with `"embeddings": true` (or
`AGENT_HUB_LOCAL_EMBEDDINGS=1`). The supplied local module returns normalized vectors with no external
API; file-level and line-range chunk vectors are normalized again, stored in SQLite and ranked by
cosine similarity. Helpers can query an already built index for their exact assigned root but cannot
activate, refresh or manage projects. The `node:sqlite` module is loaded lazily only when a persisted
project index is used, so baseline lookup tools still work on Node 20. The index has no default
project-wide vector cap. Semantic search compares the query against stored vectors in memory. It is best
suited to focused projects. Activated projects use Tree-sitter for supported languages. Baseline and unsupported languages use pattern-based extraction and may miss complex declarations.

The following parameters apply to `find_files`.

| Argument | Meaning |
| --- | --- |
| `query` | Required partial or fuzzy relative path, up to 200 characters. Use spaces for multiple terms, e.g. `src runner`. |
| `limit` | Optional result cap, 1 to 50 (default 20). |
| `refresh` | Optional boolean. `true` forces a full rescan now. |

Results are compact text: ranked relative paths, one per line (narrower matches, basename/segment
prefixes and contiguous partials rank above fuzzy subsequences). A short footer appears only when
results or the index were bounded; no-match text repeats the query. Matching is read-only and
accepts no `cwd`, root or path argument: primary full-mode servers index their process working
folder; hub helpers index only the canonical folder the hub assigned to that call via
`AGENT_HUB_WORKSPACE_ROOT`. Explicit skills-only connections keep only `get_skills`, and the
Gemini API reader keeps its own tools and permissions unchanged.

The index reuses the Gemini reader's safe source-path filters, except that it also includes code files whose names
contain `password` (such as `PasswordInput.tsx`), and additionally respects
`.gitignore` files (including nested files, `**`, directory patterns and `!` negation). It skips
links/junctions, hidden entries, sensitive/credential names, blocked private/generated/vendor
directories and non-source extensions. Safe source paths are rechecked so links and aliases never
escape the trusted root.

Invalidation is automatic: each call checks the root folder's identity and metadata (refreshing
immediately if the root folder changed), and after the short freshness window validates cached
folders and `.gitignore` files, reusing unchanged folders and rescanning changed ones (incremental
refresh). `refresh: true` clears that cache and rescans from scratch. If the root disappears,
changes identity, or becomes unreadable, `find_files` fails closed with an error instead of
returning stale paths.

The [workspace guide](docs/project-search.md#context-injection) reaches clients through lifecycle hooks
and DeepSeek's runtime context. Full connections receive the indexing and approval instructions.
Delegated CLI helpers get the lookup guide for their assigned folder, even with shared skills disabled.
Standalone `skills-only` MCP connections and the paid `ask_gemini` reader expose no workspace tools.

### From your agent

Each app gets these tools (DeepSeek shows them as `mcp__agent-hub__<name>`):

| Tool | Does |
| --- | --- |
| `get_skills` | `{}`: core rules and the skill index. `names`: those skills' full text |
| `find_files` | `{"query":"..."}`: compact ranked relative source paths. Optional `limit` (default 20, max 50) and `refresh` (force a full rescan). No file contents, and no `cwd` argument. |
| `find_symbol` | `{"name":"..."}`: compact symbol locations (`path:line:column kind name`). Optional `kind`, `limit` (default 20, max 50) and `refresh`. No file contents. |
| `semantic_search` | `{"query":"..."}`: ranked paths with line ranges and cosine scores from opt-in local embeddings. Optional `limit` (default 10, max 50) and `refresh`. No file contents. |
| `keyword_search`, `hybrid_search` | BM25 keyword lookup and multi-method ranking by `query`. |
| `find_callers`, `find_references`, `find_dependencies`, `impact_analysis` | Inspect references, imports and the possible effects of a change. |
| `get_symbol_source` | Return bounded source for a live declaration by `symbol` and optional `path` (all 11 lookup tools work in read-only mode and for workers). |
| `lsp_lookup` | Find JS/TS definitions or references by file and position with `features.lsp` enabled. |
| `project_index` | Full connections support `status`, `list`, `activate`, `refresh` and `deactivate`. Use a relative `path` for subfolders. Both `activate` and `refresh` accept `features`, `embeddings` and, after explicit user approval, `allow_large`. |
| `list_agents` | Shows who can be called from here, and why not |
| `ask_<agent>` | Asks that agent and returns its final answer |
| `ask_panel` | Asks several agents at once, read-only, answers side by side |

`ask_<agent>` options:

| Option | Meaning |
| --- | --- |
| `prompt` | The full question or task. The helper cannot see your chat or ask you anything, so include the context. |
| `skills` | Optional array of [skill names](#skills-for-delegated-helpers) for CLI helpers. Omit for `ask_gemini`. |
| `cwd` | The folder the helper works in. Pass it, or it defaults to the hub's folder. |
| `read_only` | Run in the agent's no-edit mode. Use it for questions and reviews. |
| `fresh` | Start a new conversation instead of resuming the recent one. |
| `session_id` | Continue a specific earlier session. |
| `model` | Use another model (Claude, Codex, Antigravity, Gemini). DeepSeek has no model choice: it always runs `deepseek-flash`. |
| `effort` | Reasoning effort for this call (Claude, Codex, Antigravity, DeepSeek). Only the values in the agent's `efforts` are offered. Without one, the agent's `effort` default from agents.config.json applies, and without that the CLI's own default (Codex's comes from `~/.codex/config.toml`). |
| `timeout_sec` | Give up after this many seconds (default 600). |

`ask_panel` takes `prompt`, `agents` (who to ask), `skills`, `cwd`, `fresh` and `timeout_sec`.

### Model and effort values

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

### From a terminal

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

### Read-only calls

Pass `read_only: true` (CLI `--read-only`). The helper starts in its own no-edit mode:

| Agent | Edit mode | Read-only mode |
| --- | --- | --- |
| Claude | `--permission-mode acceptEdits` | `--permission-mode plan --permission-prompts none --disallowedTools Edit,Write,NotebookEdit,Bash --strict-mcp-config` |
| Antigravity | `--mode accept-edits --sandbox --settings agy/edit.settings.json` | `--mode plan --settings agy/read-only.settings.json` |
| Codex | `--approve-for-me` (app-server: workspace-write sandbox) | `--sandbox read-only` (app-server: read-only sandbox, approvals `never`) |
| DeepSeek | `--permission-mode workspace-write` | `--permission-mode read-only` (always one-shot, see below) |

- **Antigravity's plan mode alone does not stop writes** (tested). The deny rules in
  [agy/read-only.settings.json](agy/read-only.settings.json) do: writes, edits and shell commands fail with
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

### One editor per folder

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

### Panels

`ask_panel` (CLI `panel`) sends one question to several agents at once and returns one section per agent:
answers first, then anyone who could not answer and why. Members always run read-only, so a panel never
edits files. Without `agents`, the panel is every other agent with a read-only mode; the Gemini reader joins
only when named, because it bills per call. A panel costs one call per member.
One [skill selection](#skills-for-delegated-helpers) applies to every non-Gemini member.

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

Agents calling agents could loop (A asks B, B asks A, ...) and burn quota. The main guard is structural: a helper's
own hub connection is [skills-only](#mcp-modes), so through MCP only the agent you run yourself can start helpers,
and a helper cannot start another. A helper can still run `node bin/hub.js ask` or `panel` from its shell if its
permissions allow commands, so two more guards cover that path:

1. **Depth.** Every helper gets `AGENT_HUB_DEPTH` one higher than its caller. A hub at `maxDepth` (2) refuses.
2. **In-flight cap.** Each running call leaves a file in `run/`. When `maxInFlight` (3) calls are running on the
   machine, new ones are refused. A loop is a chain of calls running at once, so this stops it even if the depth
   variable gets lost. Counting happens under one machine-wide lock (`locks/hub.mutex`), so hubs starting calls
   at the same moment cannot overshoot, and a lock left by a dead hub is broken after three seconds.

The hub passes the mode and depth to helper processes. A client that drops them (see the Codex `env_vars` note
above) would give its helper a full hub at depth zero, so keep those registrations as the examples show.

### Antigravity permissions

In print mode `agy` cannot ask anyone for approval, so anything not allowed up front is refused. The hub gives it
what the other helpers already have, through settings it expands from [agy/](agy/) (`{home}` and `{hubRoot}`
become real paths in `local/agy/`). Every row below was checked with live `agy` runs:

| | Edit mode | Read-only mode |
| --- | --- | --- |
| Read files | Anywhere in your home folder | Same |
| Credential stores | Denied to agy's file tools: `.ssh`, `.aws`, `.azure`, `.config`, `.docker`, `.kube`, `.gnupg`, `.git-credentials`, `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.vault-token`, `.terraform.d`, Cargo, Maven and Gradle credentials, `.claude.json`, `.claude/.credentials.json`, `.codex/auth.json`, `.dsh/.credentials.yaml`, `.gemini/oauth_creds.json`, `.gemini/google_accounts.json`, all of `AppData/Roaming` and `AppData/LocalLow`, the Google, Microsoft, Brave, Mozilla and Store-app folders under `AppData/Local`, and the hub's `local/` (Gemini key). A deny beats the home-folder allow. **Shell commands are not covered** (see below). | Same, and there is no shell |
| Edit files | The workspace | Denied |
| Shell commands | Run without approval inside agy's terminal sandbox (`--sandbox` with `toolPermission: proceed-in-sandbox`), which can write only to the workspace and temp folders: a write to `Documents` fails with `EPERM` | Denied |
| MCP tools | `agent-hub` `get_skills` and the [workspace lookup tools](docs/project-search.md) only (assigned workspace for lookup) | Same |

Notes from testing: `command(...)` allow rules match only the exact command line (`command(node)` does not allow
`node --version`), which is why edit mode uses the sandbox instead of a command list. Sandboxed commands can still
*read* anything your account can, like Codex's workspace-write sandbox, so the credential denies cover agy's
file tools, not its shell. agy's sandbox does block network access (tested: `curl` inside it could not resolve a
host the machine itself reached), which limits what a misled command could send out. Still prefer read-only
calls for untrusted repositories. Other files under your home folder that hold secrets, such as a repository's
`.env`, are readable unless you add a deny rule for them to the templates in [agy/](agy/). All 11
read-only [workspace lookup tools](docs/project-search.md) (`find_files`, `find_symbol`, `keyword_search`,
`hybrid_search`, `semantic_search`, `get_symbol_source`, code graph and `lsp_lookup`) are allowed in
read-only Antigravity without using a shell.

When `agy` still refuses something, it sometimes cancels the turn and sometimes reports success with only the
sentence it wrote before the tool ran. The hub treats both as failures and says what was refused and why: the
actions agy lists in `denied_actions`, or the refused tool with the first line of its error (for example
`read_file (permission check failed for read_file "…": Permission denied …)`). A turn that recovers from a
refused tool and then answers is fine. The agent's `promptNote` (one per mode) tells Antigravity what it can use.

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
process in the agent's tree; a read-only Codex helper sees only `get_skills` and the assigned-workspace
[workspace lookup tools](docs/project-search.md) on its hub; and over MCP (a real client starting
`src/server.js`) the tools are listed with their options, `project_index` activates/refreshes/deactivates
a project, a read-only call sends progress, a two-agent panel answers, and a cancelled call stops its worker.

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
share. The workspace path/symbol/embedding indexes reuse these source filters and also respect
`.gitignore`; the reader keeps its own tools, live checks and permissions unchanged. An MCP connection keeps recent
chats in memory; CLI calls start fresh. The reader never switches to a subscription agent on its own.

Each call may take up to `agents.gemini.maxSteps` model turns (default 25, at most 50), where one turn can make
up to six file reads or searches. Every turn resends the conversation so far, so later turns cost more. The last
turn has tools switched off and asks for an answer from what was read, noting what it could not check, so a large
review ends in a partial answer instead of an error after the spend. Skills are never sent to the reader;
only the core rules are.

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
| `command`, `args` | The CLI and its arguments. Placeholders: `{mode}` (from `modeArgs`), `{session}` (from `sessionArgs` when resuming), `{model}` (from `modelArgs` when a model is set), `{effort}` (from `effortArgs` when an effort is set), `{prompt}`, `{hubRoot}`, and in `modeArgs` `{agySettings:edit}` / `{agySettings:read-only}` (expanded Antigravity settings files) |
| `modeArgs` | `edit` and `read` flags. An agent without a non-empty `read` cannot be called read-only |
| `sessionArgs`, `modelArgs`, `model` | How to resume a session, how to pick a model, and the default model. DeepSeek workers select `deepseek-flash` through ACP before setting effort. One-shot calls use the headless profile default. Keep both defaults and the [effort patches](dsh/effort/) in sync. Since dsh has no one-shot model flag, DeepSeek has no `modelArgs`, `ask_deepseek` omits `model`, and the CLI rejects `--model` |
| `effortArgs`, `efforts`, `effort` | How to pass reasoning effort (`{effort}` is replaced; `args` must contain `{effort}`), the values callers may choose, and an optional default. Persistent workers use the same flags, except Codex's app-server, which gets effort on each turn, and DeepSeek's ACP worker, which sets the session's `reasoning_effort` option. DeepSeek offers `low`, `high` and `max`. One-shot calls add a patch from [dsh/effort/](dsh/effort/) that sets both model and effort because a patch replaces the whole model config. Each effort level keeps its own conversation, as each model does: Codex stores effort in the thread, so resuming a high-effort thread without an effort would stay at high. Codex leaves out `ultra` (automatic delegation) and `persistent` (24-hour budget) on purpose; add them to `efforts` if you want them |
| `promptVia` | `stdin`, `stdin-json` (one JSON message from the `stdinJson` template) or `arg` (refused on Windows past the command-line limit) |
| `responseFormat` | How to read the reply and which worker protocol to use: `claude`, `agy`, `codex` or `dsh` |
| `promptNote` | Extra text put before every prompt to this agent: a string, or `{ "edit": …, "read": … }` per mode |
| `notes` | For people reading the config |
| `provider`, `monthlyUsd`, `maxSteps` | The Gemini reader only |

Top level:

| Key | Default | Meaning |
| --- | --- | --- |
| `includeSharedSkills` | true in this checkout | Include the core rules, the index and preloaded skill text in helper prompts. If false or absent, the hub rejects explicit skill selections, omits the shared block, ignores `helperSkills`, and keeps skill hooks quiet (compaction hooks still re-inject the workspace tools guide when an assigned workspace root is present). |
| `helperSkills` | `{"edit":["programming-principles"],"read":[]}` | Skills [preloaded](#skills-for-delegated-helpers) for every CLI helper in that mode, on top of the caller's picks. Not used for the Gemini reader. |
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
| `AGENT_HUB_WORKSPACE_ROOT` | the hub, for helpers | Canonical folder assigned to that helper call; scopes its [workspace lookup tools](docs/project-search.md). Honored only at depth above zero, never as a tool argument |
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

## Removing it

**Installed copy:** run `~/.agent-hub/bin/agent-hub uninstall` (on Windows,
`%USERPROFILE%\.agent-hub\bin\agent-hub.cmd uninstall`) to remove managed integrations. Then delete
`~/.agent-hub` to remove the private Node.js, app files, logs, manager state, models, indexes and the local Gemini
key in `~/.agent-hub/app/local/`. Remove any PATH entry you added yourself. Your projects are not touched. Agent apps
stay installed; remove them with their own uninstallers.

**Developer checkout:** preview with `node bin/updater.js uninstall --dry-run`, then use
`node bin/updater.js uninstall` to remove managed integrations while keeping the checkout, models, local
configuration and indexes. For manual cleanup follow the steps below.

Remove the block between `<!-- agent-hub:skills -->` and `<!-- /agent-hub:skills -->`
from each [global instruction file](#4-install-shared-skill-instructions).
In the [lifecycle files](#shared-skills), remove only the SessionStart handlers pointing at
`bin/skill-hook.js` for Codex and Claude, the `agent-hub-skills` group for Antigravity,
and the marked `# agent-hub:skills` through `# /agent-hub:skills` block in each DeepSeek profile.
Restore `[]` if a profile has no other patches.

| App | Remove with |
| --- | --- |
| Claude Code | `claude mcp remove agent-hub --scope user`, or delete the `agent-hub` entry in `~/.claude.json` |
| Antigravity | `agy mcp remove agent-hub` |
| Codex | `codex mcp remove agent-hub` |
| DeepSeek Harness | delete the `mcp-agent-hub` block in `~/.dsh/profiles/desktop/cordis.patch.yml` |

Restart the app afterwards. Project indexes and the embedding model stay in the hub's `local/indexes/` and
`local/models/` (or `~/.agent-hub/app/local/indexes/` and `~/.agent-hub/app/local/models/` on an installed copy);
delete those folders to remove them.

## Project layout

| Path | Contents |
| --- | --- |
| `src/server.js`, `src/hub-server.js`, `src/skill-server.js`, `src/agent-tools.js` | Mode selection, shared skill tool and full-mode delegation tools |
| `src/file-index.js`, `src/symbols.js`, `src/project-index.js`, `src/workspace-tools.js` | Path and symbol lookup, per-project SQLite storage and MCP workspace tools |
| `src/ast-index.js`, `src/code-graph.js` | Tree-sitter parsing, and the import, call and reference graph |
| `src/search-store.js`, `src/advanced-search.js`, `src/hnsw.js`, `src/local-lsp.js` | BM25 store, indexed search tools, approximate vector search and the local TypeScript service |
| `src/local-embeddings.js`, `src/embedding-model.js`, `bin/setup-embeddings.js` | Offline inference and model verification |
| `skills/core/` | Core rules inlined everywhere (2 KiB cap) |
| `skills/<name>/` | Indexed skills: `description.txt` trigger plus Markdown loaded on demand |
| `src/skills.js`, `bin/setup-skills.js` | Skill reader and client instruction installer |
| `bin/skill-hook.js`, `src/skill-hooks.js`, `src/skill-context.js`, `dsh/skills.js`, `dsh/helper-skills.js` | Lifecycle handlers and shared context |
| `src/runner.js` | One call: checks, locks, running the helper, logging |
| `src/workers.js` | Persistent workers, process-tree kill, output line splitting |
| `src/protocols.js` | Each agent's worker protocol |
| `src/sessions.js` | Conversations and reading each agent's reply |
| `src/locks.js` | In-flight cap, folder edit locks, the machine-wide mutex |
| `src/panel.js`, `src/progress.js` | Panels; progress descriptions |
| `src/config.js` | Config, PATH and environment |
| `src/gemini*.js` | The Gemini reader and its budget |
| `bin/hub.js` | Terminal CLI (`list`, `ask`, `panel`) |
| `bin/smoke.js`, `bin/dashboard.js`, `bin/setup-gemini.js`, `bin/benchmark-search.js` | Smoke test, dashboard, Gemini setup, vector search benchmark |
| `src/updater/` | Update manager engine, harness adapters, client installers, bootstrap installer and GUI |
| `packaging/` | Launcher sources: `bootstrap.mjs`, `AgentHub.cs`, `install.ps1`, `launch.sh`, `Info.plist` and `node-runtime.json` (private Node.js version and SHA-256) |
| `bin/build-manager.js`, `bin/check-launcher.js` | Build the launchers and check them in a disposable home |
| `bin/check-fresh-install.js`, `bin/check-fresh-install.sh` | Clean-environment end-to-end check and its Linux container helper |
| `.github/workflows/` | Manager CI checks and the [draft release workflow](docs/update-manager.md#publish-a-release) |
| `dist/` | Built launchers and `checksums.txt` (not in Git) |
| `agy/*.settings.json`, `src/agy-settings.js` | Antigravity permission templates (home-folder reads, credential denies, edit-mode sandbox, read-only denies) and their expansion |
| `dsh/headless.patch.yml` | Enables the credentials store and skills-only connection for hub calls |
| `dsh/effort/*.patch.yml` | One-shot DeepSeek effort levels (`low`, `high`, `max`), pinned to `deepseek-flash` |
| `docs/` | Project search and AST/graph reference |
| `examples/` | Registration for each app |
| `logs/`, `run/`, `locks/`, `local/` (including `local/indexes/`) | Per-machine state, not in Git |

## Known gaps

- **Unsigned launchers.** The launchers are not signed with a paid code-signing certificate and macOS bundles are not
  notarized. Windows SmartScreen and macOS Gatekeeper show warnings; check `checksums.txt` and `gh attestation verify`
  before running a download. Windows 11 Smart App Control blocks `AgentHub.exe` outright; the PowerShell route avoids
  unsigned programs but has not been tested with Smart App Control switched on.
- **Fresh-install coverage.** Automated installs run the launchers from a terminal. Not tested: opening the launcher from
  Finder, the Gatekeeper prompts, Windows 10, and installing the agent CLIs themselves from the setup page.
- **Apostrophes in Windows home folders.** If the path to your home folder contains an apostrophe, such as
  `C:\Users\O'Brien`, the skill hooks fail in cmd and PowerShell; everything else works. The same applies to a path with
  spaces on a drive where Windows short (8.3) file names are turned off. `doctor` warns about it. To fix it,
  install Node.js 24+ and run `agent-hub install --node "C:\Program Files\nodejs\node.exe"` once; the choice is saved.
- **Your own agent.** The edit lock covers hub calls only, not the agent you chat with editing the same folder.
- **Hard kills.** Killing the hub process itself can leave a helper running (Windows job objects would need
  native code).
- **Foreign MCP servers.** Read-only cannot stop MCP servers configured inside Codex or DeepSeek from writing.
  Antigravity refuses every MCP tool except `get_skills` and the [workspace lookup tools](docs/project-search.md)
  in print mode (not verified: whether grants in your global agy settings add to the hub's settings file).
- **DeepSeek read-only workers.** dsh's ACP profile has no permission modes, so read-only DeepSeek calls start a
  fresh process each time.
- **New files under parent ignore rules.** If a parent folder's `.gitignore` applies to a project, a helper cannot
  tell new files from ignored ones, so its changed-files note leaves new files out until a full connection refreshes.
- **Synced folders.** Git ignores `local/`, but OneDrive, Dropbox and similar do not. In a synced folder, the Gemini
  key and project indexes are uploaded with the rest. Keep the clone outside synced folders to avoid that.
- **Routing is manual.** Tool descriptions don't say which agent suits which task; you choose the helper.
