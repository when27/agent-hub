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

## What it does

- **Find available models.** Use `list_models` with an agent name. For [DeepSeek Harness](docs/agents.md#finding-models-saved-in-deepseek-harness), the listing includes saved providers and model IDs, and `ask_deepseek` can call a saved pair with `provider` and `model`.
- **Ask another agent.** Tell the agent you're chatting with "ask Codex to run the tests" and it does. Follow-up
  questions continue the same conversation.
- **Ask several at once.** "Get a panel's opinion on this design" sends one question to several agents and puts their
  answers side by side.
- **Hand off focused follow-up.** Give a helper a role such as `auditor`, `test-writer` or `debloater`; specialists
  return a compact JSON handoff with evidence, so an orchestrator can dispatch the next step without prose walls.
- **Keep edits safe.** Reviews and questions can run read-only, and only one helper can edit a folder at a time. An
  optional `approvalGates` policy in `agents.config.json` can `allow`, `confirm` (interactive local terminal only) or
  `deny` editing calls by role, and switch off deleting files, network access or Git pushes for a helper.
- **Stop runaway calls.** Helpers can't call other agents through the hub, and a timeout or cancel stops everything a
  helper started.
- **Share skills.** Put your instructions in [one folder](skills/) and every agent can load them when a task needs them.
- **Search your code.** Agents look up files, symbols, callers and meanings in a local index instead of reading whole
  files. One call shows a function with everything that calls it, or what your last edit changed and who still uses it.
- **Watch your agents work.** The Harness Hub window opens when you prompt an agent and draws your chats and their
  helpers as a tree you can move around, with each helper's role, steps and answer. Every detected AI process on
  your computer is its own read-only card in a wrapping **AI Processes** lane below the session trees (marked `MCP
  native`, `Foreign AI` or `Unknown`, with PID or session and a truthful description); the sidebar keeps a compact
  count, a provenance legend and **Show on canvas**. See [Harness Hub](docs/agents.md#harness-hub).
- **Preview a call first.** `agent-hub ask codex "Fix the failing test" --dry-run` shows the resolved route, model,
  effort, role, access, skills, folder, timeout and approval decision without running anything or using quota.
- **Start from a preset template**, or share your own: `agent-hub presets export`, `validate` and
  `import --dry-run|--apply` carry the selected preset and all 12 role routes as versioned JSON without labels, scripts
  or local paths, from a file or a link.
- **Use your agents from other programs.** `agent-hub serve` offers them, read-only, to programs that speak the OpenAI
  format, on this computer only. See [OpenAI-compatible endpoint](docs/openai-endpoint.md).
- **Let work start by itself.** Other programs can hand jobs to your agents, and jobs can start at set times, after file
  changes, after a branch moved or by web hook. The hub can tell Slack, Discord or your own program when one is done. See
  [Work from other programs](docs/automation.md).
- **Several projects and computers.** Give each project its own models and limits, ask in several at once, or ask the
  agents on another computer. See [Several projects](docs/projects-and-remotes.md).
- **Look back and undo.** Keep a history of helper calls, compare and repeat them, and put changed files back. It is off
  until you turn it on. See [History](docs/history.md).
- **Look inside other files.** Agents can read what is in archives, databases, Office documents and game files. See
  [formats](docs/file-parsers.md).
- **Add your own.** A [plugin](docs/plugins.md) is a folder with skills, roles, file formats and presets, without code.
- **Work in one window.** The Harness Hub window on Windows has a **Terminal** page of its own.
- **Check what is running and what happened.** `agent-hub status` and `agent-hub gui status` report runtime, MCP
  servers, window, manager and in-flight state without changing anything. `agent-hub stats` summarizes observed
  helper tool calls and call outcomes from this hub's log; `--computer` counts the tool names in the chat logs of Claude
  Code, Codex, Antigravity and DeepSeek Harness instead. A dashboard still
  shows who asked whom and how long it took.

## Install

You don't need Node.js, Git or npm. The installer brings its own Node.js and puts everything in `~/.agent-hub`. It runs on
Windows 10 and 11, macOS 13.5 or newer, and glibc Linux such as Ubuntu, Debian or Fedora.

**Windows:** download `AgentHub.exe` from [Releases](https://github.com/when27/agent-hub/releases/latest) and run it. Or
open PowerShell (not as administrator) and paste this:

```powershell
irm https://github.com/when27/agent-hub/releases/latest/download/install.ps1 | iex
```

**macOS:** paste this in Terminal:

```sh
cd ~/Downloads
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/AgentHub-macOS.tar.gz
tar -xzf AgentHub-macOS.tar.gz
./agent-hub
```

**Linux:**

```sh
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/AgentHub-Linux.tar.gz
tar -xzf AgentHub-Linux.tar.gz
./agent-hub
```

A setup page opens in your browser. Pick your agents and your projects folder and click **Set up Agent Hub**. Then:

1. Sign in to each agent.
2. Restart the agent apps.
3. Approve their hook prompts. In Codex, open `/hooks` and trust the SessionStart hook.

The app isn't signed, so you may get a security warning. On Windows, click **More info**, then **Run anyway**. If Smart App
Control blocks it, use the PowerShell command instead. The [install guide](docs/install.md) covers the other warnings,
how to check your download, where the files go and how to
[use the same setup on another machine](docs/install.md#use-the-same-setup-on-another-machine).

To run it from source, see [Running Agent Hub from source](docs/development.md).

## Using it

Chat with your main agent as usual and say who should help:

- "Ask Codex to run the tests and fix what fails."
- "Have Claude review `src/locks.js`, read-only."
- "Get a panel's opinion on this design."

The helper you name is the one that runs. If you ask for a helper without naming one, your agent can pick from the
[helper job table](docs/configuration.md#helper-jobs). You can also name a model or effort level, see
[model and effort values](docs/agents.md#model-and-effort-values).

The first time you work in a project, your agent asks whether to index it for search. The index stays on your computer.

### From a terminal

The command is `~/.agent-hub/bin/agent-hub`. In PowerShell, write `& "$HOME\.agent-hub\bin\agent-hub.cmd"` instead.

| Command | What it does |
| --- | --- |
| `agent-hub gui` | Open the setup page again |
| `agent-hub app install` | Add **Harness Hub** to the Windows Start menu, ready to pin to the taskbar |
| `agent-hub clients update` | Update the installed agent command-line tools |
| `agent-hub autolaunch on\|off` | Open the manager when an agent app starts (off by default) |
| `agent-hub doctor` | Check that everything is set up correctly |
| `agent-hub list` | Show which agents can be called |
| `agent-hub ask codex "Review src/locks.js" --read-only` | Ask one agent; uses your quota (`--dry-run [--json]` previews without running) |
| `agent-hub panel "Is this retry logic safe?"` | Ask several agents; uses quota for each one |
| `agent-hub presets export\|validate FILE\|import FILE --dry-run\|--apply` | Export, check, preview or explicitly apply the selected preset and 12 role overrides |
| `agent-hub stats [--since 7d] [--json]` | Observed helper tool-call and execution statistics from this hub's call log |
| `agent-hub status [--json]` | Show hub runtime, agents, active MCP servers, Harness Hub window, Manager GUI presence and in-flight slots |
| `agent-hub gui status [--json]` | Show whether the Manager GUI is running, from its heartbeat |
| `agent-hub serve` | Offer your agents to other programs on this computer, and run the work queue and triggers |
| `agent-hub work\|triggers\|connections` | [Jobs, events and notifications](docs/automation.md) |
| `agent-hub workspaces\|remotes` | [Settings per project, other computers](docs/projects-and-remotes.md) |
| `agent-hub history` | [Look back, repeat and undo](docs/history.md) |
| `agent-hub plugins` | [Add skills, roles, formats and presets](docs/plugins.md) |
| `agent-hub inspect FILE` | [See what is inside a file](docs/file-parsers.md) |
| `agent-hub check` | See whether a newer release is out |
| `agent-hub variant auto\|js\|rust` | Choose the Harness Hub window and search runtime variant |
| `agent-hub terminal [--projects DIR]` | Open an external terminal in a project folder or the app folder |

## Upgrading

Click **Apply update** in the manager or run `agent-hub update`. Agent Hub checks for a newer stable release,
downloads and verifies it, then upgrades the existing installation. Restart any clients listed in the results.
Use `agent-hub check` to check without installing. If old files can be removed, the manager asks first.
Choose **Clean up old files** or run `agent-hub cleanup` to review them later.

If your copy predates self-updates and only tells you to download a launcher, install the first release with
self-updates once using [Releases](https://github.com/when27/agent-hub/releases/latest) or the PowerShell command above.
Your settings, skills, keys and indexes are kept. If a release changes a settings or skill file
that you edited, yours stays and the new one is saved next to it as `<name>.new`. The
[update manager guide](docs/update-manager.md) covers repair and rollback.

## Removing it

Run `agent-hub uninstall` to take Agent Hub out of your agent apps, then delete the `~/.agent-hub` folder. That folder also
holds your logs, indexes and Gemini key. Your projects and the agent apps themselves are not touched.

For a source checkout, see [Removing a checkout](docs/development.md#removing-a-checkout).

## More documentation

| Page | What's in it |
| --- | --- |
| [How the agents work together](docs/agents.md) | Tools and options, models, read-only mode, panels, permissions, the Gemini reader and its spending cap |
| [Install guide](docs/install.md) | Every install route, security warnings, checking downloads, file locations |
| [Change log](CHANGELOG.md) | What is new, changed and fixed in each version |
| [Update manager](docs/update-manager.md) | Updates, repair, rollback and publishing a release |
| [OpenAI-compatible endpoint](docs/openai-endpoint.md) | Using your agents from other programs |
| [Work from other programs](docs/automation.md) | Work queue, triggers, web hooks, connections and notifications |
| [Several projects and other computers](docs/projects-and-remotes.md) | Settings per project, and hubs on other computers |
| [History, replay and undo](docs/history.md) | Keeping helper calls and putting files back |
| [Plugins](docs/plugins.md) | Your own skills, roles, file formats and presets |
| [Looking inside other files](docs/file-parsers.md) | Which files can be read, and how to add a format |
| [Prompt safety](docs/prompt-safety.md) | What the hub puts into prompts and how it keeps text from posing as orders |
| [Shared skills](docs/skills.md) | Writing skills and how each agent loads them |
| [Project search](docs/project-search.md) | Search tools, indexing, privacy and troubleshooting |
| [AST and graph indexing](docs/ast-graph.md) | How code is parsed and linked |
| [Configuration](docs/configuration.md) | Every setting and environment variable |
| [Running from source](docs/development.md) | Checkout setup, commands, tests and project layout |
| [Known gaps](docs/known-gaps.md) | What doesn't work or hasn't been tested |

Setup notes for each app: [Claude Code](examples/claude-code.md), [Codex](examples/codex.md),
[DeepSeek Harness](examples/deepseek-harness.md) and [Antigravity](examples/antigravity.mcp_config.json).

## License

[MIT](LICENSE). Use it, change it and share it however you like, as long as you keep the copyright notice.
