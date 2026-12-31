# Known gaps

Here is what Agent Hub doesn't do, and what nobody has tried yet. If you try one of the untested things, tell us how it went.

## Not signed

- The launchers and the native files have no paid code-signing certificate, and the macOS bundles are not notarized. Windows
  SmartScreen and macOS Gatekeeper show warnings, so check `checksums.txt` and `gh attestation verify` before you run a
  download. Windows 11 Smart App Control blocks `AgentHub.exe` outright and may block the window and the search addon. The
  hub then uses the browser window and the JavaScript search. The PowerShell route avoids unsigned programs, but it has
  not been tested with Smart App Control switched on.

## Not tried on real computers

Automatic checks cover all of this, but no person has used it yet.

- **macOS and Linux.** The Harness Hub window and its terminal, the Harness Hub app, starting `serve` at login, automatic
  updates of the agent apps, and the browser window. There, that one may take the keyboard focus when it opens, and it
  can't stay on top. The same goes for the native files for Windows on Arm.
- **Installing.** Opening the launcher from Finder, the Gatekeeper prompts, Windows 10, and installing the agent CLIs from
  the setup page.
- **The window.** An update from GitHub with a restart, dragging it between monitors, the system clipboard, and closing it right
  after a change while the hub is slow. So far it was tested on one Windows 11 computer. On
  another one it flickered, most likely because it drew through Vulkan. It now draws through Direct3D 12 first, and that
  computer hasn't tried it yet. If yours flickers, set `WGPU_BACKEND` to `vulkan` or `gl`. The browser window ran with
  Microsoft Edge only.
- **Other computers and services.** The commands for `ssh`, WSL and containers were tested with stand-ins. Notifications
  were never sent to a real Slack or Discord, and no web hook came from GitHub itself. Their formats follow the public
  documentation.
- **Agent apps.** The review check in the apps of Codex and Antigravity, the search reminder in the Codex app, and which program
  runs a chat for anything but the Claude app. Automatic updates ran for real once, with winget, and with npm 11 and 12 and a made-up
  package. pnpm, Bun and Volta were tested with stand-ins only.
- **Limits.** The options behind the `delete`, `network` and `push` gates were checked against the agents' own help and settings,
  not with paid runs. Fallback for editing calls was tested with stand-ins, not with an agent that ran out of quota.
- **Runs of parts.** They ran on Windows only, with DeepSeek as worker and merger and Antigravity as auditor.
- **New Claude models.** One that only the Claude app knows is passed to your older `claude` command by its full name. Whether
  every new model works with every old command is not known. On macOS, the folder of the app's own Claude Code was
  not checked on a real computer, and on Linux the hub doesn't look for one. You then see the models of your `claude`
  command.

## Helpers and what they may do

- The gates are a guard rail, not a sandbox. They take tools away before a helper starts, so they can't ask about a single
  command while it works, and a program that is out to get around them can. A Codex call is refused when deleting is switched
  off, because Codex can't work without its shell. The `push` gate also stops fetch and clone. `confirm` works only in a
  terminal, so calls from a chat are refused. A mistake in the settings blocks editing calls only.
- A helper gets the environment of the program that started it, without the variables of your connections and web hooks. If
  other secrets are in there, name them in [`hideFromHelpers`](configuration.md). A variable that an agent needs
  itself, such as `OPENAI_API_KEY`, stays visible to it.
- Read-only Codex calls are refused when one of your MCP servers in Codex has a dot or an equals sign in its name, because
  Codex can't switch such a server off. Rename it in Codex, or switch it off there.
- Antigravity runs in Turbo mode, so what the hub's rules don't deny goes ahead without asking. Whether permissions in
  your global Antigravity settings add to those of the hub is not known.
- The edit lock covers calls of the hub only, not the agent you chat with when it edits the same folder.
- When the hub is killed, a small second process stops its helpers. If that one is killed too, a helper can go on until it is
  done.
- DeepSeek's Windows sandbox blocks child processes, so `node --test` and `npm test` fail with `EPERM` there. With Node.js 24
  or newer, `node --test --test-isolation=none <file>` works for tests that don't start other programs. A note in the prompt
  tells DeepSeek, Qwen and GLM helpers.
- Read-only DeepSeek calls, `ask_qwen`, `ask_glm`, `ask_deepseek` with `alibaba: true` and saved DSH routes start a new process for
  each call. The worker mode of DeepSeek Harness has no permission modes.
- A saved DSH route needs an `llm-pi-ai` entry of the documented shape; others may only show up in the list. The hub reads your
  profiles without checking whether the service answers. Your prompt goes to that service.
- A helper can hand a search to a cheaper one (`subHelper`) only in a narrow way: same agent, read-only, one at a time, five per
  connection, answers up to 6000 characters. Gemini and the DSH agents don't have it. Restart your apps after you change it.
- The job table only suggests a helper when you name none. You choose agent, model and effort.
- Fallback doesn't move a Codex call that has started a step, because a step can hide several tool calls.
- Text that an agent reads can still mislead it. [Prompt safety](prompt-safety.md) lists what the hub puts into prompts and
  what is left.

## Presets, reviews and runs of parts

- The preset and its roles are the same in every workspace, and `pipeline preflight` checks them with the hub's own settings. It
  doesn't start helpers or check whether you're signed in, and saved DSH routes are only checked when they are called.
- The High preset needs its reviewers to be installed and signed in. The notes stay sealed
  until all four are in, so when one can't answer, the judge has to wait for it.
- Sealed notes of a High run wait outside the project. A reviewer that may read other folders and knows where to look could
  still find them early. If your project is your whole home folder, the notes are inside it.
- The review check needs Git. It doesn't see edits made through a shell in a project that the chat's folder and calls don't
  name, and it can't judge how thorough a review was. Chats in DeepSeek Harness get the preset but are not checked.
- The search reminder works in Claude Code and Codex, while a preset is selected. The hooks of Antigravity and DeepSeek Harness
  can't add text after a tool call.
- [Runs of parts](pipeline.md#runs-of-parts) need a Git project with a commit. They stop when the chat closes, and go on when you
  or a chat continue them. A test command gets your proxy settings, but not a proxy address that holds a login. Set that
  one in the tool itself, for example with `npm config set proxy`. On Windows, stopping what a test command left running
  needs the native search addon, and a program that leaves its group on purpose gets away.
- Shared presets are JSON only, up to 64 KiB. Your own labels are left out.
- Undo covers the files that history copied before an editing call. It can't tell a helper's changes from yours made at the
  same time. See [History](history.md#what-undo-can-and-cannot-do).

## Search and files

- The call graph reads syntax, not types. A call through a variable whose type is unknown is listed with a `?`, so
  `find_callers`, `impact_analysis` and `changed_symbols` can show a call that goes elsewhere.
- In shell and PowerShell scripts, the hub follows loaded files only when their path is written out. Code that is put
  together as text stays text.
- A comment counts for the declaration that it touches. One with a blank line or code in between isn't linked.
- Files with syntax errors can give slightly different symbols with and without the native addon. Without it, a first index
  takes about four times as long.
- The text of a PDF page comes in the order in which the file draws it, and the hub guesses the spaces between words. Scanned
  pages without a text layer have none, encrypted files aren't opened, and some fonts don't say which letters their
  pictures stand for. The answer tells you when text is missing.
- The optional [REA integration](rea.md) needs Node.js 24.22.1 or newer when you run on Node 24. External analysis
  providers such as Ghidra are installed separately, and read-only Codex helpers don't load user MCP servers.
- 7-Zip archives with encryption, PPMd or BCJ2 can be listed but not unpacked, and not even listed when their list of files is
  encrypted too. 7-Zip uses BCJ2 for programs, so an
  `.exe` in an archive is often among them. Of RAR archives, only files stored without compression can be read. Unreal, Unity and other game formats show headers, tables and names, not the objects in
  them, and were tested mostly with small files built for the tests.

## Testing a change

- The [testing tools](testing-tools.md) know Node's own test runner with `.js`, `.mjs` and `.cjs` files, and Cargo. Vitest, Jest,
  TypeScript tests, pytest and others aren't supported yet.
- A script that loads files by listing a folder is linked to them only when it names that folder itself. When the folder comes from
  another file or from settings, or holds more than 100 files, a change in it can miss a test.
- A replay repeats the whole test file or Cargo package, not a single test.
- A Cargo package that is used by path but isn't listed as a member of the workspace counts as a workspace of its own.
- On macOS and Linux only the automatic checks ran.

## Harness Hub and the manager

- Apps that still run an older hub don't show their chats and calls until you restart them. Calls from Antigravity, and from any
  app whose chat the hub can't identify, go to the most fitting chat of that app. That can be the wrong one when several work
  at once. On Windows the browser window opens without taking the focus, but it can still become the active window when a
  program in front of it closes.
- The hub recognises other AI programs by their names and folders only. It never reads command lines or window titles, so
  they show "Running externally · activity unavailable". The list holds 64 programs. A chat is known from its first
  prompt after the window opened.
- After a restart of the window you get your chats and programs back, but not what was said or done in them, and nothing older
  than 30 minutes.
- The terminal has up to eight tabs. They end when the window closes or restarts. It isn't part of the browser page. **Open
  terminal** in the manager opens a program of its own, and on Linux one of a fixed list.
- You pin the app to the taskbar yourself, because Windows doesn't let a program do that. On Linux it can't be added when your
  home folder has an equals sign in its path.
- Opening the manager together with an agent app depends on that app starting the hub. One that starts its servers later opens
  the manager later or not at all.
- An agent app that you start in the few seconds in which it is being updated may fail to open. Start it again.
- The status commands make a good guess. After a crash, or when a process number is used again, the answer can be wrong. A
  `--dry-run` can't promise that a folder is still free when you start the real call.
- `doctor --provider ollama --add` writes only into a profile with a plain layout. Otherwise it changes nothing and prints the
  entry. API keys in the environment are not looked for.
- Git ignores `local/`, but OneDrive, Dropbox and similar don't. In a synced folder your Gemini key and indexes are uploaded with
  the rest. `doctor` warns you, but moving the folder is up to you.

## Jobs and numbers

- Triggers and jobs that name an agent run only while `agent-hub serve` is open. It can
  [start with your computer](automation.md#start-with-the-computer). Times that pass while it is closed are made up for only
  with `--catch-up`, with one job for all of them.
- GitHub signs no time in its web hooks, so the hub remembers its last 10,000 requests. A copy of an even older one could start a
  trigger again.
- `agent-hub stats` counts this hub's calls, not everything on your computer, and reads the newest 8 MiB of its log. In a very
  long call it can count some tool calls twice. A tool that it can't place stays `unknown`.
- Token numbers are only as complete as what each agent reports. DeepSeek reports none when it runs as a worker. When a helper is
  stopped halfway, the request it was working on is missing, and for Claude the whole turn. A Claude conversation that is
  continued in a new process counts without the subagents it starts. Tokens are not a price: new input, cached input and
  output cost different amounts.
