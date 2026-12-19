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
- **Keep edits safe.** Reviews and questions can run read-only, and only one helper can edit a folder at a time.
- **Stop runaway calls.** Helpers can't call other agents through the hub, and a timeout or cancel stops everything a
  helper started.
- **Share skills.** Put your instructions in [one folder](skills/) and every agent can load them when a task needs them.
- **Search your code.** Agents look up files, symbols, callers and meanings in a local index instead of reading whole
  files. One call shows a function with everything that calls it, or what your last edit changed and who still uses it.
- **Watch your agents work.** The Harness Hub window opens when you prompt an agent and draws your chats and their
  helpers as a tree you can move around, with each helper's role, steps and answer. See
  [Harness Hub](docs/agents.md#harness-hub).
- **See what happened.** Every call is logged, and a dashboard shows who asked whom and how long it took.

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
| `agent-hub doctor` | Check that everything is set up correctly |
| `agent-hub list` | Show which agents can be called |
| `agent-hub ask codex "Review src/locks.js" --read-only` | Ask one agent; uses your quota |
| `agent-hub panel "Is this retry logic safe?"` | Ask several agents; uses quota for each one |
| `agent-hub check` | See whether a newer release is out |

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
