# agent-hub

Your coding agents can't talk to each other. Agent Hub changes that.

It connects Claude Code, Google Antigravity, DeepSeek Harness and Codex on your computer, so that the one you're chatting
with can ask the others for help. When Claude wants a second opinion from Codex, the hub starts the real Codex program,
hands it the question and brings back the answer. It's what you'd do by copying and pasting between apps, without the
copying and pasting, and with a few safety rails.

![Harness Hub: one Claude Code chat with a reader, two implementors and an auditor working for it, and the programs that run them](docs/images/harness-hub.png)

*Harness Hub shows it live. Here Claude Code is building a checkout page: a reader has found the right code, two helpers
write their parts at the same time, and an auditor checks the result. (The project is made up.)*

```
Claude Code ──┐                        ┌── claude -p                (Claude Code)
Antigravity ──┼── MCP ── agent-hub ────┼── agy (stream-json)        (Antigravity)
DeepSeek    ──┤                        ├── dsh --profile headless   (DeepSeek)
Codex       ──┘                        └── codex exec / app-server  (Codex)
                                       └── Gemini API               (read-only reader)
```

Every agent runs on its own subscription. Asking Codex uses your Codex plan, not your Claude plan. The one exception is the
Gemini reader (`ask_gemini`), which uses a Gemini API key and has a monthly spending cap.

## What it does

**Let agents help each other**

- Say "ask Codex to run the tests", and your agent does. Follow-up questions continue the same conversation.
- Say "get a panel's opinion on this design", and several agents answer the same question side by side.
- Give a helper a job, such as `auditor`, `test-writer` or `debloater`. It comes back with a short list of findings that your
  main agent can act on.
- Pick any model your agents offer. `list_models` shows what is there, including the
  [providers you saved in DeepSeek Harness](docs/agents.md#finding-models-saved-in-deepseek-harness).
- Share your instructions. Put them in [one folder](skills/), and every agent loads them when a task needs them.

**Stay in control**

- Questions and reviews can run read-only, and only one helper at a time can edit a folder. If you want more say, an
  `approvalGates` setting in `agents.config.json` can allow an edit, ask you first (in a terminal on this computer) or
  refuse it, per role. It can also keep helpers from deleting files, using the network or
  contacting Git servers.
- Helpers can't call other agents through the hub. When a call times out or you cancel it, everything it started stops too.
- Try a call first: `agent-hub ask codex "Fix the failing test" --dry-run` shows who would run, with which model and which
  rights. Nothing starts, and no quota is used.
- Keep a [history](docs/history.md) of helper calls, compare and repeat them, and put changed files back. It's off until you
  turn it on.

**See what is going on**

- The [Harness Hub](docs/agents.md#harness-hub) window opens when you prompt an agent. It draws your chats and their helpers
  as a tree, with what each one is doing and what it answered. The cards name the program that runs each one, and
  the sidebar lists the other AI programs on your computer.
- Its pages for [plugins, skills and tools](docs/agents.md#plugins-skills-and-tools) show what your agents can use and how often
  they do. Drop a Markdown file on the Skills page and it becomes a skill of your own.
- Its [Indexes](docs/agents.md#indexes) page draws every project your agents have indexed as a map in 3D that you can turn and
  zoom. Code and notes about similar things lie close together.
- Its **REA** page integrates [Reverse Engineer Anything (REA)](docs/rea.md) by **morluto and contributors** as an optional
  tool for inspecting binaries and files, with versioned installs, daily updates, rollback and read-only file identification.
- Presets let you search or type any specific model ID directly, every model shows its provider's logo (DeepSeek, Claude,
  Gemini, OpenAI, Qwen, GLM and local providers), and the top bar has a **Refresh** button (`R`) for the active page.
- Its native window also has a **Terminal** page with tabs, so you can keep your shell next to your agents.
- `agent-hub status` tells you what is running, and `agent-hub stats` what your helpers have been doing
  and how many tokens they used.
- Your agents' command-line programs [stay up to date](docs/update-manager.md#update-the-agent-apps-by-themselves). The hub
  looks for new versions when Harness Hub opens and leaves the ones you're using alone. You can turn that off.

**Find things faster**

- Agents look up files, functions, callers and meanings in an index on your computer instead of reading whole files. One call
  shows a function with everything that calls it, or what your last edit changed and who still uses it.
- After an edit, they can find and run [just the tests that belong to it](docs/testing-tools.md), for Node.js and Rust projects.
- They can also look [inside other files](docs/file-parsers.md): PDFs, Office documents, archives, databases and game files.

**Make it your own**

- [Presets](docs/pipeline.md#operation-presets) decide which helpers your agent uses for bigger work. Start from a ready-made
  one, or share yours as a small file with `agent-hub presets`.
- For big tasks, try [runs of parts](docs/pipeline.md#runs-of-parts): several workers build at the same time, each in its own
  copy of your project, and the hub has every part checked, merged and tested. It's off until you turn it on.
- Let work [start by itself](docs/automation.md): at set times, after files change, after a branch moves or by web hook. The
  hub can tell Slack, Discord or your own program when a job is done.
- Use your agents [from other programs](docs/openai-endpoint.md) that speak the OpenAI format. `agent-hub serve` offers them
  read-only, on this computer only. `agent-hub serve autostart on` starts it with the computer.
- Give [each project](docs/projects-and-remotes.md) its own models and limits, or ask the agents on another computer.
- Add skills, roles, file formats and presets with a [plugin](docs/plugins.md). It's a folder without any code.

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
3. Approve their hook prompts. In Codex, open `/hooks` and trust the SessionStart, UserPromptSubmit, PostToolUse and Stop
   hooks.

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

The helper you name is the one that runs. If you don't name one, your agent can pick from the
[helper job table](docs/configuration.md#helper-jobs). You can also ask for a certain
[model or effort level](docs/agents.md#model-and-effort-values).

The first time you work in a project, your agent asks whether to index it for search. The index stays on your computer.

### From a terminal

The command is `~/.agent-hub/bin/agent-hub`. In PowerShell, write `& "$HOME\.agent-hub\bin\agent-hub.cmd"` instead.

| Command | What it does |
| --- | --- |
| `agent-hub gui` | Open the manager again, where you set up agents and settings (`--browser` for the page in your browser) |
| `agent-hub app install` | Add **Harness Hub** as its own app: to the Windows Start menu (ready to pin to the taskbar), the macOS Applications folder or the Linux app menu |
| `agent-hub clients update` | Update the installed agent command-line tools |
| `agent-hub autoupdate on\|off` | Update them by themselves when Harness Hub opens (on by default) |
| `agent-hub autolaunch on\|off` | Open the manager when an agent app starts (off by default) |
| `agent-hub doctor` | Check that everything is set up correctly |
| `agent-hub list` | Show which agents you can ask |
| `agent-hub ask codex "Review src/locks.js" --read-only` | Ask one agent; uses your quota (`--dry-run [--json]` previews without running) |
| `agent-hub panel "Is this retry logic safe?"` | Ask several agents; uses quota for each one |
| `agent-hub presets export\|validate FILE\|import FILE --dry-run\|--apply` | Save your preset as a file, check one, see what it would change, or load it |
| `agent-hub stats [--since 7d] [--json]` | What your helpers have been doing and the tokens they used, from this hub's own call log |
| `agent-hub status [--json]` | What is running right now: the hub, your agents, the windows and the helpers at work |
| `agent-hub gui status [--json]` | Whether the manager is open |
| `agent-hub serve` | Offer your agents to other programs on this computer, and run the work queue and triggers |
| `agent-hub serve autostart on\|off\|status` | Start serve, the work queue and triggers with the computer, remove that entry, or show it |
| `agent-hub work\|triggers\|connections` | [Jobs, events and notifications](docs/automation.md) |
| `agent-hub workspaces\|remotes` | [Settings per project, other computers](docs/projects-and-remotes.md) |
| `agent-hub parts` | [List, run, land and end runs of parts](docs/pipeline.md#runs-of-parts) |
| `agent-hub history` | [Look back, repeat and undo](docs/history.md) |
| `agent-hub plugins` | [Add skills, roles, formats and presets](docs/plugins.md) |
| `agent-hub inspect FILE` | [See what is inside a file](docs/file-parsers.md) |
| `agent-hub rea status\|check\|install\|update\|rollback\|remove\|settings\|identify` | [Manage and run Reverse Engineer Anything (REA)](docs/rea.md) |
| `agent-hub check` | See whether a newer release is out |
| `agent-hub variant auto\|js\|rust` | Choose between the browser page and the native window, and between JavaScript and native search |
| `agent-hub terminal [--projects DIR]` | Open a terminal window in a project folder or the app folder |

## Upgrading

Click **Apply update** in the manager or run `agent-hub update`. Agent Hub looks for a newer stable release, downloads it,
checks it and installs it over the old one. Afterwards, restart the apps it names. `agent-hub check` only looks and
installs nothing. If there are old files to remove, the manager asks first. You can also do that later with
**Clean up old files** or `agent-hub cleanup`.

Some very old copies can't update themselves and only tell you to download a launcher. In that case, install the newest
version once from [Releases](https://github.com/when27/agent-hub/releases/latest) or with the PowerShell command above.

Your settings, skills, keys and indexes are kept. When a release changes the settings file, your own values stay and
the new settings are added. A skill that you edited stays as it is, and the new one is saved next to it as
`<name>.new`. The [update manager guide](docs/update-manager.md) covers repair and rollback.

## Removing it

Run `agent-hub uninstall` to take Agent Hub out of your agent apps, then delete the `~/.agent-hub` folder. That folder also
holds your logs, indexes and Gemini key. Your projects and the agent apps themselves are not touched.

For a source checkout, see [Removing a checkout](docs/development.md#removing-a-checkout).

## More documentation

| Page | What's in it |
| --- | --- |
| [How the agents work together](docs/agents.md) | Everything about asking agents: tools, models, read-only mode, panels, permissions, Harness Hub and the Gemini reader |
| [Install guide](docs/install.md) | Every install route, security warnings, checking downloads, file locations |
| [Change log](CHANGELOG.md) | What is new, changed and fixed in each version |
| [Update manager](docs/update-manager.md) | Updates, repair, rollback and publishing a release |
| [OpenAI-compatible endpoint](docs/openai-endpoint.md) | Using your agents from other programs |
| [Work from other programs](docs/automation.md) | Work queue, triggers, web hooks, connections and notifications |
| [Several projects and other computers](docs/projects-and-remotes.md) | Settings per project, and hubs on other computers |
| [History, replay and undo](docs/history.md) | Keeping helper calls and putting files back |
| [Plugins](docs/plugins.md) | Your own skills, roles, file formats and presets |
| [Testing a change](docs/testing-tools.md) | Finding, running and repeating the tests that belong to a change |
| [Looking inside other files](docs/file-parsers.md) | Which files can be read, and how to add a format |
| [Reverse Engineer Anything (REA)](docs/rea.md) | Optional binary and file inspection in Harness Hub, the manager and the terminal, with credits |
| [Prompt safety](docs/prompt-safety.md) | What the hub puts into prompts and how it keeps text from posing as orders |
| [Shared skills](docs/skills.md) | Writing skills and how each agent loads them |
| [Project search](docs/project-search.md) | Search tools, indexing, privacy and troubleshooting |
| [AST and graph indexing](docs/ast-graph.md) | How code is parsed and linked |
| [Configuration](docs/configuration.md) | Every setting and environment variable |
| [Running from source](docs/development.md) | Checkout setup, commands, tests and project layout |
| [Known gaps](docs/known-gaps.md) | What doesn't work or hasn't been tested |

Setup notes for each app: [Claude Code](examples/claude-code.md), [Codex](examples/codex.md),
[DeepSeek Harness](examples/deepseek-harness.md) and [Antigravity](examples/antigravity.mcp_config.json).

## Credits

- **[Reverse Engineer Anything (REA)](https://github.com/morluto/rea)** by **morluto and contributors**.
  Copyright (c) 2026 morluto. [MIT License](https://github.com/morluto/rea/blob/main/LICENSE).
  Published on npm as [`rea-agents`](https://www.npmjs.com/package/rea-agents). Agent Hub integrates REA as an optional,
  separately installed tool and keeps its attribution in Harness Hub and Manage Agent Hub.
- **[Lobe Icons](https://github.com/lobehub/lobe-icons)** by **LobeHub**, for the logos of the model providers. Copyright (c) 2023
  LobeHub. [MIT License](https://github.com/lobehub/lobe-icons/blob/master/LICENSE). The logos are trademarks of their owners and
  only show which provider a model comes from.

## License

[MIT](LICENSE). Use it, change it and share it however you like, as long as you keep the copyright notice.
