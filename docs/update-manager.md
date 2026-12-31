# Agent Hub update manager

The update manager installs Agent Hub, keeps it up to date and checks that everything is in place. You can use it from
an installed copy or from a developer checkout.

## Quick start

If you use an installed copy, download `AgentHub.exe` or a launcher archive from
[Releases](https://github.com/when27/agent-hub/releases), run it and follow the browser manager.

On Windows, [one PowerShell command](../README.md#install) does the same without the unsigned program. The launcher
installs a private Node.js and Agent Hub under `~/.agent-hub`, then opens the browser manager. The terminal command is
`~/.agent-hub/bin/agent-hub` (Windows: `%USERPROFILE%\.agent-hub\bin\agent-hub.cmd`). Run
`~/.agent-hub/bin/agent-hub doctor` to check the installation.

The launchers are not signed with a paid certificate, so Windows SmartScreen and macOS Gatekeeper show warnings. Check
`checksums.txt` and `gh attestation verify` before running a download.

If you work from a developer checkout, use a trusted checkout on Windows, macOS or Linux. Install Node.js 24 or later
with npm and Git. Open each harness once so its profile exists. Run these commands from the checkout:

```sh
node bin/updater.js install --dry-run
node bin/updater.js install
node bin/updater.js doctor
```

For a window, run `npm run manager -- gui` or `~/.agent-hub/bin/agent-hub gui`. For a developer checkout command
available outside the checkout, run `npm link` once and use `agent-hub doctor`, `agent-hub update` and the other
commands below. The manager uses the same engine for the browser, the executable and the terminal. The browser page
runs on a random loopback port and expires after 15 idle minutes. Its address holds a code that works once, so opening a copy
of the address shows no manager. Run the command again for a new page.

Use `--projects "/absolute/path/to/projects"` to set the projects directory, especially for DeepSeek and Antigravity.
Omit this option to keep existing settings. For a GUI client with its own PATH, pass `--node "/absolute/path/to/node"`.
Review hook trust prompts after setup. In Codex, check `/hooks`.

## Commands

The manager can install, update, check and clean up Agent Hub. Here is what each command does:

| Command | Effect |
| --- | --- |
| `install` | Finds your agent profiles, installs missing dependencies, merges registrations and checks context providers. |
| `check` | On an installed copy, checks GitHub Releases for a newer version. On a developer checkout, compares with the official origin's main branch. This makes a network request. |
| `update` | On an installed copy, downloads, verifies and applies a newer stable release. On a developer checkout, fast-forwards a clean main branch when possible. Both paths reconcile dependencies and run the release's components. |
| `update --local` | Keeps the current source. Useful for development, forks or after a manual pull. Repairs to dependencies and to enabled models can still need network access. |
| `cleanup` | Lets you review old files and decide whether to remove them. Use `cleanup --dry-run` for a preview. |
| `doctor` | Previews the current installation, reports drift and lists restart recommendations. Exit 2 means that there are pending changes or warnings, exit 1 that `doctor` itself could not run. With `--provider ollama` or `--provider lmstudio` it prints an [entry for DeepSeek Harness](configuration.md#deepseek-harness-model-discovery) with the models of that program. Add `--add` to write it into the headless profile, or pass `--profile desktop` for the desktop profile. Use `--dry-run` to preview the write; `agent-hub rollback` undoes it. |
| `repair` | Takes back a run that was cut off, then sets everything up again from the current source. |
| `rollback` | Restores the latest saved transaction. Run with `--dry-run` first. |
| `uninstall` | Removes managed configuration and hooks. Leaves programs, source, indexes, models, history and credentials in place. On an installed copy, delete `~/.agent-hub` afterward to remove private Node.js, app files, models, indexes and the local Gemini key. If you linked the CLI, run `npm unlink -g agent-hub` separately. |
| `clients` / `clients install <ids>` | Lists agent CLIs and whether their command was found. Installs the clients you choose with winget or the vendor script. These changes are not recorded in the update journal. |
| `clients update [ids]` | Updates the installed agent CLIs, or only the ones you name, the way each was installed. Use `--dry-run` to see the commands first. With `--due`, one that is in use waits until you close it. |
| `autoupdate on` / `autoupdate off` | [Updates the agent apps when Harness Hub opens](#update-the-agent-apps-by-themselves), or stops doing it. On by default. |
| `notifications on` / `notifications off` | Opts you in or out of daily checks when a full MCP server starts. Delivery depends on your OS and desktop session. Nothing is installed automatically. |
| `variant auto\|js\|rust` | Saves the [runtime variant](#runtime-variant) for new hub processes. Use `--dry-run` to preview or `--json` for the event list. |
| `terminal [--projects DIR]` | Opens an external terminal window in an existing folder, or in the Agent Hub app folder when you leave out `--projects`. See [Open terminal](#open-terminal). |
| `app install` / `app remove` | Adds or removes the [Harness Hub app](#harness-hub-app): in the Start menu on Windows, the Applications folder on macOS or the app menu on Linux. |
| `autolaunch on` / `autolaunch off` | [Opens the manager when an agent app starts](#open-with-your-agent-apps). Off by default. |
| `status [--json]` | Reports hub runtime, agent availability, active MCP servers, Harness Hub window, Manager GUI presence, in-flight helper slots and whether `serve` starts with the computer, without changing anything. See [Status commands](#status-commands). |
| `gui` | Opens the local manager: in its own window when the [Harness Hub app](#harness-hub-app) is installed, or in a browser page otherwise. `gui --browser` always uses the browser. |
| `gui status [--json]` | Reports only Manager GUI presence, from its heartbeat records. See [Status commands](#status-commands). |
| `rea [status\|check\|install\|update\|rollback\|remove\|settings\|identify FILE]` | Manages the optional [Reverse Engineer Anything (REA)](rea.md) integration and runs read-only file identification. You can also manage REA from the **Manage Agent Hub** window. |

Use `--dry-run` for a preview and `--json` for machine-readable reports. A source update preview reports the remote
revision and plans against the manifests that are currently installed. It does not execute remote code.

Use `install --harness codex` for a first installation limited to Codex. Later updates remember that selection. An
explicit `uninstall --harness codex` also keeps Codex out of future updates. Run `install` without a filter to return to
all detected clients. Use `--component skills` for instructions and lifecycle hooks alone. The existing
`npm run setup:skills`, `setup:gemini` and `setup:embeddings` scripts call the same components.

The manager checks versions against the lockfile. `--force-deps` rebuilds packages in a staging directory with
`npm ci --ignore-scripts`. When npm stumbles over the network or a file in use, the manager tries once more. Close clients that hold native libraries open before swapping packages on Windows. The
optional `--embeddings` flag installs the pinned MiniLM files and checks their SHA-256 digests. Existing models are
checked on later runs. Gemini setup creates the local template only when you ask for it. The manager never asks for an
API key.

## Runtime variant

The **Runtime variant** section in the manager decides how new hub processes open the Harness Hub window and search
project files. Pick one of these options:

- **Auto** uses the native Rust components when they are available. Otherwise it falls back to JavaScript and the
  browser.
- **JavaScript** uses the browser window and JavaScript search.
- **Rust** asks for the native window and native search. Each one falls back separately: if the window or the search
  is missing, unusable or unsupported, that part uses the browser or JavaScript instead.

The section shows the variant you requested, the window and search state that is actually in effect, and which native
component is unavailable or why an environment override or fallback applied. Use **Save runtime variant** or run
`agent-hub variant auto|js|rust` (it also works with `--dry-run` and `--json`). Invalid values are refused before
anything is written. The choice is saved in `local/runtime-mode.json` under the state directory (`AGENT_HUB_STATE_DIR`
when set). Restart open agent apps and the Harness Hub window after you change it. `AGENT_HUB_NATIVE=0` always forces
JavaScript and the browser. Explicit `AGENT_HUB_NATIVE_SEARCH` or `AGENT_HUB_NATIVE_UI` paths override that component.
See [Runtime variant](configuration.md#runtime-variant) for the full precedence.

## Open terminal

The **Open terminal** section opens a separate terminal window in a folder that already exists. Leave the folder field
empty to use the Agent Hub app folder, or enter another directory. The command-line form is
`agent-hub terminal [--projects DIR]`. `--dry-run` validates and plans without starting a window. `--json` returns the
events.

Agent Hub only starts a terminal program on its allowlist. It starts the program detached, with the validated folder as
its working directory. The program is the trusted system Windows PowerShell
(`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoExit`) on Windows, Terminal.app through
`open -a Terminal` on macOS, and the first available of `x-terminal-emulator`, `gnome-terminal`, `konsole`,
`xfce4-terminal` or `xterm` on Linux (looked up only on absolute `PATH` entries). The folder must exist and be a
directory, and its path can be at most 1000 characters. There is no command input, shell, PTY or history. Agent Hub
opens the terminal and does not run commands in it. A missing folder or unsupported system gives a friendly error.

## Harness Hub app

Harness Hub can be an app of its own. Choose **Add to Start menu** on Windows, **Add to Applications folder** on
macOS or **Add to app menu** on Linux, or run `agent-hub app install`. Then open **Harness Hub** from that place.
On Windows, right-click its taskbar button and choose **Pin to taskbar**. Starting it again brings the open window to
the front. **Manage Agent Hub** in its sidebar opens the manager in a window of its own. When Harness Hub cannot start,
for example because its settings need a repair, the same entry opens the manager instead.

The app is two copies of the native window program with a settings file, `Agent Hub Manager.json`, that names the
Node.js executable and the Agent Hub folder they use. On Windows the copies are `Harness Hub.exe` and
`Agent Hub Manager.exe` in `~/.agent-hub/bin`. On macOS they are the bundles `~/Applications/Harness Hub.app` and
`~/Applications/Agent Hub Manager.app`, each with `Contents/Info.plist`, `Contents/MacOS/<program>` and the settings
file beside the program. On Linux the copies and their settings file live in `$XDG_DATA_HOME/agent-hub/app` (usually
`~/.local/share/agent-hub/app`), and the app writes two desktop entries, `agent-hub-harness-hub.desktop` and
`agent-hub-manager.desktop`, into `$XDG_DATA_HOME/applications` (usually `~/.local/share/applications`). The paths
never change, so a pin or shortcut keeps working. Updates and repairs renew the copies. On macOS and Linux the copies
stay executable and byte-identical, and a running program is replaced by writing a new file and renaming it. The
window that opens with your first chat uses the same program, so it shares the app's taskbar or dock icon. With
several Agent Hub folders on one computer, the app belongs to the one that added it last, and the others open the
manager in the browser. The app needs the installed [native bundle](#native-bundles). With the
[runtime variant](#runtime-variant) **JavaScript**, the app entry opens the browser window.

The manager window starts `updater.js gui --app` in the background and closes it again when you close the window. An
action that is already running finishes first. A program started by hand from a pin has the same rights as you do and
nothing more.

A file, bundle or desktop entry that belongs to another program is never replaced or removed, and linked folders are
refused. On Windows, version 0.8.0 added an **Agent Hub Manager** entry instead. The first update or repair replaces it
with **Harness Hub**. If you pinned the old one, it keeps opening the manager. Pin **Harness Hub** yourself. An entry
that you deleted from the Start menu does not come back. A shortcut named **Harness Hub** that belongs to another
program is never replaced or removed; `app install` then says that it could not add the entry.

`agent-hub app remove` and a full `uninstall` delete the programs, their settings file and the entries or bundles the
app added. On Windows you need to unpin the app from the taskbar yourself.

## Open with your agent apps

You can let the manager open when you start an agent app. Turn on **Open this manager when an agent app starts** in the
manager, or run `agent-hub autolaunch on`. Every registered agent app starts the hub's MCP server, and that server
opens the manager. Nothing runs in the background to watch for apps.

The manager opens once per start of Claude, Codex, DeepSeek or Antigravity. Further chats of a running app do not open
it again, even after you closed it. It stays closed when a manager is already open and for helpers the hub starts. An
app that starts its MCP server only with the first chat opens the manager at that moment. Restart apps that were open
when you installed this version.

## Update the agent apps by themselves

You don't have to keep your agents' programs up to date yourself. Each time Harness Hub opens, it looks for new versions
of the agents you connected and installs them in the background. If you open it several times in a row, it looks at most
once an hour.

An agent that you're using right now isn't touched, and nothing is updated while a helper runs. The agent gets its turn
when you close it or the helper is done, as long as Harness Hub is open, or else the next time it opens. Only the
program that would be replaced counts: your Claude or Codex desktop app can stay open while the `claude` or `codex`
command is updated. The desktop apps update themselves.

Each program is updated the way it was installed:

- From npm: with npm. The hub then starts the new version once. If it doesn't work, the version before it is put back,
  and the hub waits a day before it tries again. A program that is broken already is installed again. npm 12 skips
  install scripts unless someone allows them. When a program needs its own, as Claude Code does, the hub allows that one
  script and no others. If you turned scripts off in npm yourself (`ignore-scripts`), such a program is left alone.
- From pnpm, Bun or Volta: with that same manager. The hub finds the manager from where the command really lives and
  runs its own update command. pnpm 10 and later and Bun skip install scripts unless a package is allowed to run its
  own, so the hub allows that one package's script and no others. pnpm 10.0 to 10.3 can't do that, so a program that
  needs its script is left alone there. If npm isn't there to look up the newest version, pnpm and Bun are asked
  directly; without npm, a Volta program is left alone with a note. If the manager's own program can't be found, the
  copy is left alone too, and so is one from pnpm 10 or older when you use a newer pnpm now, because that one keeps its
  packages in another folder. A copy from one of these managers is never updated with winget or the vendor's script, so
  you don't end up with a second copy.
- On Windows otherwise: with winget.
- On macOS and Linux otherwise: with the vendor's install script, at most once a day, because it downloads the whole
  program each time. A program from Homebrew is left alone, so that you don't end up with a second copy.

To see what happened, open **Settings** in Harness Hub, or run `agent-hub doctor`. To turn it off, clear
**Update the agent apps when Harness Hub opens** in the manager, or run `agent-hub autoupdate off`. When the hub can't
tell which programs are running, it stops without updating anything more. These updates use their own lock so they don't
block an Agent Hub update, stay out while Agent Hub itself is updating, and check your auto-update switch and connected
apps again before each app. They aren't recorded for `rollback`.

## Status commands

These commands show what the hub is doing without changing anything. `agent-hub status [--json]` collects a read-only
snapshot of the hub on this machine. The JSON report has `schema` (`agent-hub.status`), `version` (1), `generatedAt`
and these sections:

- `runtime`: the installed version, whether Agent Hub is an installed package, the [runtime variant](#runtime-variant)
  status (requested and effective window/search, native availability, environment overrides) and agent availability
  (`configured`, `enabled`, `available`, `unavailable`, `api`, `disabled`).
- `servers`: active full-mode MCP servers from live heartbeat records (`state`, `count`, `byCaller`, `instances`
  with caller and optional pid and start time).
- `window`: Harness Hub window state: `running`, `starting`, `stale`, `stopped` or `unavailable`, with a reason
  and pid/start time/age when known. A `ready` record whose process is gone is `stale`. A `starting` record older
  than 20 seconds is `stale`.
- `manager`: Manager GUI presence (`state`, `running`, `stale`, `invalid`, `instances`).
- `inFlight`: helper slot use from `run/*.json` (`state`, `count`, `active`, `stale`, `max`, `remaining`).
  Active means the recorded pid is alive and the file is within the two-hour stale-lock window. Reading it only looks
  at state and never creates or deletes slot files or directories.
- `autostart`: whether [`serve` starts with the computer](automation.md#start-with-the-computer) (`state`,
  `entryPresent`, `pointsToThisHub`, `nodeExists`).
- `warnings`: problems found while reading the above, in human-readable form.

`agent-hub gui status [--json]` reports only the Manager GUI: `schema` (`agent-hub.gui-status`), `version` (1),
`generatedAt`, `state`, `running`, `stale`, `invalid`, `instances` and `warnings`.

A running Manager GUI writes one heartbeat file per process. Private details are removed from the file, and it sits at
`gui/<pid>-<random>.json` under its manager state directory (for example
`~/.agent-hub/manager/<id>/gui/<pid>-<random>.json`). The file holds only `schema` (1), `pid`, `startedAt`,
`heartbeatAt` and `version`. It never holds the one-time auth key, page URL, token or port.

It is rewritten every 30 seconds and removed when the manager closes or its process exits, so a crash can leave a file
behind. A record is `stale` when its pid is not running or its heartbeat is older than 90 seconds. An unreadable or
malformed record counts as `invalid` (state `stale`) and adds a warning. `status` never prunes stale or invalid presence
files. Liveness is a guess based on the pid and heartbeat, so a reused pid or a delayed heartbeat can be misreported.
`running` means a live-looking record with a recent heartbeat. It does not mean the process identity was verified.

Both status commands only look. They never open a window or a browser, never hold up the manager or a call, and never
create or delete a file. In a checkout, run them
as `node bin/updater.js status [--json]` and `node bin/updater.js gui status [--json]`.

## What gets checked

The manager checks these parts of your setup:

- Client setup uses the existing global instruction markers and the registered MCP name. The manager reads Codex TOML,
  Claude and Antigravity JSON, and DeepSeek YAML. It checks syntax and verifies planned configuration changes before
  writing. Close the harness if it edits the same file.
- Context checks the hooks with sample events and calls the DeepSeek provider. The full diagnostic starts a fresh MCP
  process using the chosen Node command, initializes a connection and verifies the tool list without making model
  calls. Use [the conversation check](skills.md#verify-startup-and-compaction) to verify that a specific client accepts
  the output.
- Restarts use per-process heartbeats and a fingerprint of the installed code and configuration. Servers launched
  before this feature cannot report themselves. Restart those clients once. No client is forcibly terminated.
- Your search indexes stay when the hub is updated. The manager only adds what a newer version wants to know about them. At
  the moment that is one thing: a large project without a recorded approval counts as not approved. If files have to be
  read again, that happens the next time you open the project. The manager never supplies [large-project consent](project-search.md#large-projects).
- For local model programs, `doctor` looks for Ollama and LM Studio on this computer (`127.0.0.1`, their usual ports),
  names the models they offer and says how to save them in DeepSeek Harness, so that `ask_deepseek` can use them.
  `doctor --provider ollama` (or `lmstudio`) prints the entry to paste. Add `--add` to write it into the headless
  profile, or `--profile desktop` to choose the desktop profile instead. Without `--add` it changes no files. With
  `--add` it keeps the existing file's lines, comments and entries, refuses files it cannot edit safely and prints the
  snippet with a reason, and records the write in the rollback journal. It also checks whether the port of
  [`agent-hub serve`](openai-endpoint.md) is free.
- A folder synced by OneDrive, Dropbox, Google Drive, iCloud Drive or Nextcloud uploads the Gemini key, project indexes
  and logs. `doctor` warns when the hub folder or the state folder is inside one of those folders, from the path and the
  `OneDrive`, `OneDriveConsumer` and `OneDriveCommercial` variables. It does not print the path. Move the clone out of
  the synced folder.
- Source updates require a clean `main` and an official GitHub origin. A modified tree or another branch stays in
  place. Keep local settings out of tracked files by pointing `AGENT_HUB_CONFIG` at your own config file. An update
  runs newly fetched code from the configured upstream, so use only a trusted checkout.

## Cleaning up old files

Cleanup removes old files, but only when you say so. After a successful install or update, the manager lists files you
can remove and shows their sizes. Choose **Yes, remove old files** to delete them. **No, keep files** is the default.
Either choice leaves the completed update in place.

To review the list later, select **Clean up old files** or run `agent-hub cleanup` in a terminal. Press Enter to keep
the files, or type `yes` to remove them. Dry runs, JSON reports and unattended commands only show a preview. If the list
changes before you confirm, preview it again.

Cleanup covers older private Node runtimes, leftover staging folders, temporary update files, duplicate model backups,
and what DSH, the hub's own tools or a closed Harness Hub window left behind in temporary folders, when nothing has
touched it for three days. It also covers copies of a project that several workers used, once nothing in them has changed for two
weeks. The list then says which project they are from and which work never got into it, so look at that before you say
yes. The manager finds temporary folders by their exact name with its random ending. One that looks like a word or a number
is kept. The manager keeps runtimes that are still referenced, rollback and recovery data, edited files saved in
`local/replaced` and pending `.new` files. Cleanup itself cannot be undone.

## Recovery

If an apply fails or is interrupted, the manager can help you recover. It stores state and a transaction journal under
`~/.agent-hub/manager/<checkout-id>/`. Treat this directory as private. The encrypted snapshot and its key are stored in
the same user profile. Anyone who can read both can recover the backed-up configuration. The manager stores only the
Agent Hub registration from an existing Claude user file. It does not copy the local Gemini credential file into the
journal.

When a run fails, the manager takes its changes to your agent apps and their settings back. In an installed copy, new
files of Agent Hub that were already in place stay, together with their packages. In a checkout, a fast-forward is taken back,
too. When a run was cut off, for example by a restart, just start it again:
`install`, `update`, `repair` and `uninstall` first take back what was left half done and then do their work. A file that you
changed in the meantime stays as it is, and the manager names it. Only when a new release was cut off while its files were being
copied, do the other commands stop and send you to `agent-hub update`. Running the launcher again works then, too.

`rollback` is stricter, because you ask for it by hand: it stops before the first step when a file has newer edits. Keep
your edits and resolve that conflict first. In Claude's `.claude.json` it only looks at the Agent Hub entry. Only the last run can be rolled back. The packages from before live under
`.agent-hub-stage/` beside the checkout. Keep them in place until the recovery is done.

`agent-hub doctor` tells you why the last install, update, repair, uninstall or rollback failed, until one of them succeeds. A
lock keeps two managers from working at the same time, also in two hub folders, because both write the settings of the same agent apps. The lock of a manager
that was cut off doesn't count, unless another program got its process number. Then it's freed after two hours.

## Platform launchers

The build creates a launcher for each system. `npm run build:manager` builds the payload, the macOS and Linux archives,
and `install.ps1` with its archive on any system. On Windows, it also builds `dist/AgentHub.exe` with the .NET Framework
4 C# compiler. `dist/checksums.txt` covers the release files, and stale files from older builds are removed. Add
`--out DIR` to build into another empty folder. The build checks the launcher's `--help` command in checkout mode.

| System | Release file | Build requirement |
| --- | --- | --- |
| Windows | `AgentHub.exe` | .NET Framework 4.x C# compiler on 64-bit Windows |
| Windows | `install.ps1` and `AgentHub-Windows.tar.gz` (`payload/`) | None |
| macOS | `AgentHub-macOS.tar.gz` (`AgentHub.app` and `agent-hub`) | POSIX shell |
| Linux | `AgentHub-Linux.tar.gz` (`agent-hub` and `payload/`) | POSIX shell |

The launchers are unsigned. None has a paid code-signing certificate, and macOS bundles are not notarized. Do not add
ad-hoc `codesign` to the macOS bundle. The main executable is a shell script, so its signature lives in extended
attributes that the tar archive does not carry, and macOS reports a broken signature as damaged. Windows SmartScreen and
macOS Gatekeeper show warnings. Check `checksums.txt` and `gh attestation verify` before running a download.

`install.ps1` exists for Windows 11 computers where Smart App Control blocks every unknown unsigned program and
[allows no exception for a single app](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003).
It runs only PowerShell, `tar.exe`, `certutil.exe` and the official `node.exe`, which are signed, and works in
PowerShell's Constrained Language Mode. The build writes the SHA-256 of `AgentHub-Windows.tar.gz` into the script, so
publish both files from the same build. Keep the script free of .NET calls, and never call `exit` when `iex` runs it,
because that closes the user's window. With `-File` it accepts the manager commands, for example
`powershell -ExecutionPolicy Bypass -File install.ps1 doctor --json`. Nobody has run it on a computer with Smart App
Control switched on.

The executable and the script share `~/.agent-hub/runtime` and its `.install.lock` file. If you start several at once,
they download Node.js once and the others wait up to five minutes. They wait for each other again while the app files are
copied, with `~/.agent-hub/install.lock`. When the time is up, they name the lock file, so that you can delete it when no other
launcher is open. A slow download may take its time. One that stands still for a while, or on macOS and Linux gets less than
1 KB a second for a minute, is started again (not with `wget`) or given up.

`AgentHub.exe` is a windowed program, so PowerShell shows its next prompt before the launcher's output appears. Use
`~/.agent-hub/bin/agent-hub.cmd` in terminals and scripts. Keep the launcher in a normal folder such as Downloads. Some
agent sandboxes label project folders as low integrity. Windows then starts any program stored there with reduced
rights: it prints nothing in a terminal and cannot write to your home folder. Copy the launcher elsewhere if that
happens, including `dist/AgentHub.exe` in a checkout that agents have worked in.

In installed mode, the launcher downloads the official Node.js archive into `~/.agent-hub/runtime` (SHA-256 checked),
runs `packaging/bootstrap.mjs` to install `~/.agent-hub/app` and `~/.agent-hub/bin/agent-hub` or `agent-hub.cmd`, then
starts the manager. Use `AGENT_HUB_NODE_ARCHIVE` for a local copy of the Node.js archive. With `install.ps1`, use
`AGENT_HUB_PAYLOAD_ARCHIVE` for a local `AgentHub-Windows.tar.gz` (with the same checksum checks). Use
`AGENT_HUB_NATIVE_ARCHIVE` for a local native bundle, `AGENT_HUB_NODE` for a Node.js 24+ executable, and
`AGENT_HUB_ROOT` to run a developer checkout in checkout mode (not with `install.ps1`, which always installs).

`bin/check-fresh-install.js` copies the launcher out of `dist/`. It creates a temporary home whose name has a space and
limits PATH to system folders without Node.js, npm or Git. It also creates empty Codex and Claude profiles. Then it
checks the private runtime, app files, registrations, the MCP server's tool list, a call to every search tool on a
small new project, the written hook command through every available shell, `doctor`, a second launcher run that
changes nothing, and `uninstall`.

Linux containers without Node.js use `bin/check-fresh-install.sh`. That script runs `./agent-hub` with a fresh home,
finds the private Node it installed and runs the remaining checks. `npm run check:fresh` runs
`bin/check-fresh-install.js`; it is not part of `npm test` because it downloads Node.js and npm packages.
`npm run check:launcher` runs `bin/check-launcher.js`, which checks the launcher in a disposable home after a build.
Add `-- --powershell` to test `install.ps1` instead of `AgentHub.exe`. Add `-- --home-name "José García"` to test
another user name.

The [CI matrix](../.github/workflows/manager.yml) runs on every push and pull request: the offline tests on Windows,
macOS and Linux, and these fresh checks on all three systems on x64 and arm64 and in Debian and Fedora containers. See
the [results](https://github.com/when27/agent-hub/actions/workflows/manager.yml), or start a run by hand with
**Run workflow** on that page.

The offline tests run `launch.sh` for real with a stand-in Node.js archive. They cover first start, several starts at
once, recovery after a kill and a wrong checksum. They use `/bin/sh` on macOS and Linux and the `dash` from Git on
Windows. On Windows this checks the script only, not a Mac or Linux computer.

### Native bundles

The [native files](development.md#native-files) are separate release files, so each computer downloads only its own:
`agent-hub-native-<system>.tar.gz` for `win32-x64`, `win32-arm64`, `darwin-arm64`, `darwin-x64`, `linux-x64` and
`linux-arm64`. Each one holds the search addon, the window program and `LICENSES.txt` with the licences of the Rust
libraries inside.

1. [native.yml](../.github/workflows/native.yml) builds them on a computer of each system. The Linux ones are built in
   a manylinux 2.28 container, so they run wherever the official Node.js does. `rust/dev/check-bundle.mjs` starts both
   programs and checks the libraries they need. Release builds use no cache.
2. `node bin/build-manager.js --native DIR` writes the size and SHA-256 of every bundle in `DIR` into
   `packaging/native-bundles.json` inside the package and copies the bundles to `dist/`. Without `--native`, the
   package has no such file, and the installer only says that there are no native files.
3. The installer component `native` downloads the bundle of its system from the release with the same version,
   compares size and SHA-256, starts both programs once and moves them into `native/<version>/`. If one program cannot
   run, the other one is still installed. Any problem is a warning, and `agent-hub repair` tries again, also for a
   program that could not run before. Older version folders that the installer made are removed once nothing uses
   them. Other folders are left alone.

### Publish a release

A release takes five steps:

1. Push the code and wait until every job in the [CI matrix](../.github/workflows/manager.yml) passes.
2. Set `version` in `package.json` and the same version under `[workspace.package]` in `rust/Cargo.toml`. Then run
   `npm install --package-lock-only` and `cargo metadata --offline --format-version 1 --manifest-path rust/Cargo.toml`,
   which updates `rust/Cargo.lock`. Write a section for that version at the top of [CHANGELOG.md](../CHANGELOG.md),
   starting with `## <version> (<date>)`. Say in plain words what is new, changed and fixed for someone who uses Agent
   Hub, and what they have to do to upgrade. Do not point at the commit history instead. Commit all five files.
   `npm test` fails when the section is missing, and the native build fails when the versions differ.
3. Push a tag with the same version, such as `v0.1.0`. The [release workflow](../.github/workflows/release.yml) stops if
   they differ.
4. The workflow builds the native bundles and the launchers. It installs each one in a clean environment on Windows
   x64, macOS arm64 and Linux x64, and creates a **draft** release with that change log section as its notes. The
   release includes `AgentHub.exe`, `install.ps1`, the three archives, the six native bundles, the shared update
   package `agent-hub.json.gz`, `checksums.txt` and a signed record of where the build came from (build provenance).
5. Review the draft on GitHub and publish it. Download links, the PowerShell command and update checks work from then
   on. They skip drafts and prereleases.

## Installed copies

An installed copy keeps all its files under your home folder, never AppData:

| Path | Contents |
| --- | --- |
| `~/.agent-hub/runtime/node-v24.24.0-<platform>-<arch>/` | Private Node.js from the official archive |
| `~/.agent-hub/app/` | Agent Hub source, `node_modules`, `local/`, `logs/`, `locks/`, `run/` |
| `~/.agent-hub/app/native/<version>/` | Native search addon and window program of that version |
| `~/.agent-hub/bin/agent-hub` or `agent-hub.cmd` | Terminal command |
| `~/.agent-hub/bin/Harness Hub.exe`, `Agent Hub Manager.exe` and `.json`; `~/Applications/Harness Hub.app` and `Agent Hub Manager.app`; `$XDG_DATA_HOME/agent-hub/app` and `$XDG_DATA_HOME/applications/agent-hub-*.desktop` | The [Harness Hub app](#harness-hub-app), its manager and their settings, when added (Windows, macOS or Linux) |
| `~/.agent-hub/manager/<id>/` | Manager state, rollback snapshots and why the last run failed |
| `~/.agent-hub/manager/<id>/gui/<pid>-<random>.json` | Manager GUI presence heartbeat. Private details are removed. The file is removed on clean exit |

Choose **Apply update** or run `agent-hub update`. Leave **Keep current source code** unchecked to receive a new
release. The manager lists clients to restart after the upgrade. **Check for updates**, **Preview update** and daily
notifications never install a release.

Older copies that only report an available release need a one-time upgrade using a new launcher or the PowerShell
install command. You can keep the existing installation in place.

All platforms use the same `agent-hub.json.gz` package. The manager uses the official `when27/agent-hub` GitHub release
over HTTPS as its source of trust. It compares the download with the SHA-256 digest from the release API and checks the
package version against the tag. This depends on the security of the GitHub repository and release process. The
manager does not independently verify a publisher signature. The existing Node runtime runs the update, so a future
release requiring a newer runtime may need a new launcher.

If copying the release is interrupted, run `agent-hub update` again to resume. If a release installs but integration
setup fails, close any clients holding dependencies open and run `agent-hub repair`. For packaged updates, `rollback`
restores journaled integration changes and keeps the new app files and their dependencies.

The installer updates `~/.agent-hub/app` file by file and keeps settings, models and indexes. If its record of the installed
files is damaged, it writes a new one. Your `agents.config.json` and skills then stay, with the new version beside them as
`.new`, and every other file that differs is saved under `local/replaced/unknown/` first.

Settings are merged. When you changed `agents.config.json`, an update joins your file with the new one: your values
stay, and new settings and changed defaults that you had not touched are taken over. The manager says how many changes
it took and which settings both of you changed. Your file from before the update is `local/settings/before-update.json`,
and `rollback` puts it back. To do this, the hub remembers the file it shipped, so the first update from a version
before this one still saves the new file as `agents.config.json.new` for you to compare. Checkouts from Git are left
alone.

Files under `skills/` that you changed stay as they are. The new version is saved beside them as `<name>.new` when its
content changed.

Other files that were changed are repaired after your copy is saved under
`~/.agent-hub/app/local/replaced/<old version>/`.

Optional meaning search can be installed from the browser manager checkbox,
`~/.agent-hub/bin/agent-hub install --embeddings`, or `install --component embeddings`. To add the optional Gemini API
key, run `~/.agent-hub/bin/agent-hub install --component gemini` and replace `GEMINI_API_KEY` in
`~/.agent-hub/app/local/.env`. To remove an installed copy, run `~/.agent-hub/bin/agent-hub uninstall`, then delete
`~/.agent-hub`.

## Add a harness

If you want to support another harness, create a uniquely named `*.manifest.json` in `src/updater/harnesses/`. For a
client with the same JSON conventions as Claude, start with this shape.

```json
{
  "id": "sample",
  "version": "1",
  "base": { "dir": ".sample", "env": "SAMPLE_HOME" },
  "instructions": "AGENTS.md",
  "lifecycle": { "adapter": "json-hooks", "path": "settings.json" },
  "mcp": { "adapter": "json-mcp", "base": "config", "path": "mcp.json", "caller": "sample" }
}
```

Use the client's actual paths and lifecycle format. If a client has a compatible format, reuse an existing adapter.
For a new format, put `sample.adapter.js` next to the manifest and select `"adapter": "sample"`. Export a factory called
`createLifecycleTransform` or `createMcpTransform` for the relevant section. It receives the integration options and
returns a function that maps existing file text to the intended file text.

Leave unrelated data intact and refuse ambiguous inputs. Add fixtures for first installation, repeat runs, root
relocation, conflicts and uninstall. Registering a tool for calling a new helper also requires an entry in
`agents.config.json` and a suitable CLI protocol.

## Add a feature

To add a new component, create `src/updater/components/sample/manifest.json` containing
`{"id":"sample","version":1,"order":50}` and a sibling `index.js`. Components load in order, then by ID. The loader
only scans the trusted checkout. Use a unique path per component.

```js
import { join } from "node:path";

export function plan(ctx) {
  ctx.edit(join(ctx.dir, "sample.txt"), "sample", "Write sample setting", () => "enabled\n");
}

export function uninstall(ctx) {
  ctx.edit(join(ctx.dir, "sample.txt"), "sample", "Clear sample setting",
    text => text === "enabled\n" ? "" : text);
}
```

Export an optional `migrations` object keyed by destination version. Each entry receives the same planning context.
Increment the manifest version when adding a migration. Keep planning read-only, use `ctx.edit` for recoverable text
changes and `ctx.report` for non-sensitive diagnostics. Custom tasks must journal their inverse before writing. Test
preview, repeat installation, failure recovery and uninstall in a temporary home directory.
