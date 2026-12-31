# Installing Agent Hub

Agent Hub runs on your own computer. The [README](../README.md#install) has the short version. This page covers every
route, the warnings you may see, how to check a download and where the files go. If you would rather run from source,
see [Running Agent Hub from source](development.md).

Install Agent Hub on every computer that should run the hub. The call log, conversations and locks stay on each machine.

## What you need

Your computer needs one of these systems:

- Windows 10 or 11 on x64 or arm64.
- macOS 13.5 or later.
- Linux with glibc on x64 or arm64. Alpine and other musl systems are not supported.

Git is optional. The `changed_symbols` search tool and the review steps of the presets need Git 2.31 or newer, and
[runs of parts](pipeline.md#runs-of-parts) need Git 2.38. Everything else works without it.

## Windows

On Windows, the installer gets Node.js for you. Follow these steps:

1. Download `AgentHub.exe` and run it.
2. Windows SmartScreen may say "Windows protected your PC" because Agent Hub is not signed with a paid certificate.
   Click **More info**, then **Run anyway**.
3. A small progress window downloads Node.js and installs Agent Hub. Then the browser manager opens.
4. Choose the agents you use, the projects folder and whether to include meaning search, then click **Set up Agent Hub**.
5. Sign in to each agent, restart the apps and approve their hook prompts.

If Windows says **Smart App Control** blocked the app, you won't see a **Run anyway** button:
[Windows has no exception for a single app](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003).
Use the PowerShell route below instead of turning Smart App Control off.

### PowerShell instead of the exe

You can install Agent Hub with PowerShell instead of the exe. Open PowerShell from the Start menu, but not as
administrator, and run:

```powershell
irm https://github.com/when27/agent-hub/releases/latest/download/install.ps1 | iex
```

It installs the same files as `AgentHub.exe` and opens the same browser manager. When it finishes, continue at step 4
above. It uses only programs signed by Microsoft or the OpenJS Foundation (Node.js) and checks both downloads against
SHA-256 values in the script. It has not been tested on a computer with Smart App Control switched on. Agent Hub's own
native window and search programs are not signed either. If Smart App Control blocks them, Agent Hub uses the browser
window and JavaScript search instead.

## macOS

On macOS, the terminal route below is the shortest because macOS shows no warning for it. If you would rather use
Finder, follow these steps:

1. Download `AgentHub-macOS.tar.gz`, double-click it to expand it, then double-click `AgentHub.app`.
2. macOS blocks the first start because Agent Hub is not signed with a paid certificate. Close the message, open
   System Settings > Privacy & Security, scroll down, click **Open Anyway** and confirm. On macOS 13 and 14 you can
   Control-click the app and choose **Open** instead. [macOS 15 removed that shortcut](https://developer.apple.com/news/?id=saqachfa).
3. The browser manager opens. Progress shows up as notifications, and errors appear in a dialog.
4. Choose the agents and projects folder, click **Set up Agent Hub**, then sign in, restart the apps and approve hook prompts.

### From the terminal

You can also install from a terminal. Files fetched with `curl` are not quarantined by macOS, so Gatekeeper does not
block them. Run these commands:

```sh
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/AgentHub-macOS.tar.gz
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/checksums.txt
shasum -a 256 AgentHub-macOS.tar.gz
tar -xzf AgentHub-macOS.tar.gz -C "$HOME/Downloads"
cd "$HOME/Downloads"
./agent-hub
```

## Linux

On Linux, run these commands to download, unpack and start Agent Hub:

```sh
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/AgentHub-Linux.tar.gz
curl -fLO https://github.com/when27/agent-hub/releases/latest/download/checksums.txt
sha256sum AgentHub-Linux.tar.gz
tar -xzf AgentHub-Linux.tar.gz
./agent-hub
```

## Check the download

Before you run a download, check that it matches the release. Compare the printed SHA-256 with the line for that file
in `checksums.txt`. On Windows PowerShell, run `Get-FileHash .\AgentHub.exe -Algorithm SHA256`. To read `install.ps1`
before running it, download it from Releases. If [GitHub CLI](https://cli.github.com/) is installed, you can also check
where the build came from:

```sh
gh attestation verify AgentHub-macOS.tar.gz --repo when27/agent-hub
```

Use the file name for your system in place of `AgentHub-macOS.tar.gz`. You don't need to check the native files
(`agent-hub-native-<system>.tar.gz`) yourself. The installer compares them with the size and SHA-256 that the update
package lists for that release.

## What gets installed where

Everything goes under your home folder, never AppData. That's because packaged desktop apps see a private copy of
AppData.

| Path | Contents |
| --- | --- |
| `~/.agent-hub/runtime/node-v24.24.0-<platform>-<arch>/` | Private Node.js, taken from the official archive and checked against its SHA-256 |
| `~/.agent-hub/app/` | Agent Hub's source, plus `node_modules`, `local/`, `logs/`, `locks/` and `run/` |
| `~/.agent-hub/app/native/<version>/` | The native search addon and Harness Hub window program for your system. They are downloaded from the same release (about 9 MB on Windows x64) and checked against their SHA-256. Without them, Agent Hub uses JavaScript search and the browser window |
| `~/.agent-hub/bin/agent-hub` or `agent-hub.cmd` | The terminal command. Run `~/.agent-hub/bin/agent-hub doctor` |
| `~/.agent-hub/bin/Harness Hub.exe`, `Agent Hub Manager.exe`; `~/Applications/Harness Hub.app`, `Agent Hub Manager.app`; `$XDG_DATA_HOME/agent-hub/app` | The [Harness Hub app](update-manager.md#harness-hub-app) and the manager it opens, if you add it (Windows, macOS or Linux) |
| `~/.agent-hub/manager/<id>/` | State and snapshots for the update manager |

## Offline or custom Node.js

If you need to install offline, or you want to use your own Node.js, use the variables below.

Set `AGENT_HUB_NODE_ARCHIVE` to a local copy of the official Node.js archive to install without downloading it. Agent Hub
checks its SHA-256 the same way. Set `AGENT_HUB_NODE` to the full path of a Node.js 24+ executable to use that Node instead of
the private runtime. The terminal command and your agent apps then start the hub with it, too. On macOS and Linux, a command
name such as `node` also works.

Set `AGENT_HUB_NATIVE_ARCHIVE` to a local copy of `agent-hub-native-<system>.tar.gz` from the same release to install
the native files without downloading them. The installer checks it against the same size and SHA-256. Set
`AGENT_HUB_NATIVE=0` to leave the native files out. `agent-hub repair` installs them later.

## After installing

Once the installer finishes, there are a few more things to do:

- Sign in to each agent you use. Run `claude auth login`, `codex login`, run `agy` once, or save your key on the
  DeepSeek Harness Models page.
- Restart the agent apps and approve their hook prompts. In Codex, open `/hooks` and trust the
  SessionStart, UserPromptSubmit, PostToolUse and Stop hooks.
- You can also add a Gemini API key. Run `~/.agent-hub/bin/agent-hub install --component gemini`, then replace
  `GEMINI_API_KEY` in `~/.agent-hub/app/local/.env`. Keys never go in Git.
- If you want meaning search, choose **Include meaning search** in the manager, or run
  `~/.agent-hub/bin/agent-hub install --component embeddings`.

## Use the same setup on another machine

When you set up Agent Hub on another machine, most of the setup comes with the release: the agents, the
[helper job table](configuration.md#helper-jobs), read-only rules and prompt notes. Only a few things are yours, and you
set those up again by hand. You never need to push them to Git.

1. Install Agent Hub on the new machine as described above. Pick the same agents and the folder that holds your projects
   there. The version should be the same or newer.
2. Sign in and enter your keys again. They are not part of the release, so never put them in a file you share.

   | For | What to do on the new machine |
   | --- | --- |
   | Claude, Codex, Antigravity | Sign in as described in [After installing](#after-installing) |
   | DeepSeek | Save the key on the DeepSeek Harness Models page |
   | Alibaba (`ask_qwen`, `ask_glm`, `alibaba: true`) | Save the key for the `alibaba-deepseek` provider in DeepSeek Harness, or set `ALIBABA_DEEPSEEK_API_KEY` in the environment that starts the hub. The shipped jobs `implement` and `small-edit` need it |
   | Other models saved in DeepSeek Harness | Add the provider and its models there again |
   | Gemini reader | Run the `gemini` component and fill in `local/.env` as described in [After installing](#after-installing) |

3. Repeat your own settings. On the old machine, compare your `agents.config.json` with the one of the same release.
   In a checkout, `git diff agents.config.json` shows your changes and nothing else. Type those lines into the file on
   the new machine: `~/.agent-hub/app/agents.config.json`, or the one in your checkout. Don't copy the whole file
   between different versions, because you would lose newer settings. For example, 0.5.2 and later let Antigravity
   helpers hand [broad searches](configuration.md#sub-helper-searches) to a cheaper model. To have that in 0.5.1, add
   one line:

   ```json
   "antigravity": {
     "subHelper": { "model": "gemini-helium-low", "effort": "low" },
   ```

   Do the same with skills you added or changed in `skills/`, rules you added to `agy/*.settings.json`, and your own text
   in the [global instruction files](development.md#4-install-shared-skill-instructions) of your agents.
4. Turn on any optional parts you use, such as meaning search, as in [After installing](#after-installing).
5. Restart the agent apps, then check that everything works. `agent-hub doctor` and `agent-hub list` cost nothing. The
   second shows which agents can be called. Ask your main agent to run `list_agents`: it shows the job table, agents
   that can hand over searches, and any setting that was left out because of a mistake.

Don't copy `local/`, `logs/`, `run/` or `locks/`. They hold keys, generated files and state from the old machine.
Project indexes belong to a folder path, so let the new machine build its own.

An installed copy keeps your edited `agents.config.json` when it updates. In a source checkout, `agent-hub update`
leaves a changed tree alone. There it's better to keep your settings in a file of your own and point
[`AGENT_HUB_CONFIG`](configuration.md) at it.

## What is tested

[GitHub Actions](https://github.com/when27/agent-hub/actions/workflows/manager.yml) tests Agent Hub on every push. It
runs the offline tests and a full install without Node.js, npm or Git, including a call to every search tool. It does
this on Windows, macOS and Linux, each on x64 and arm64, plus Debian and Fedora containers. The same run builds the
native files for all six systems, starts both programs, installs them in each full install, and runs the tests with
them on Windows x64, macOS arm64 and Linux x64. [Known gaps](known-gaps.md) lists what has not been tested.
