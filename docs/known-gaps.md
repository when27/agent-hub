# Known gaps

This page collects the things Agent Hub does not do, or that nobody has tested yet.

- The launchers are not signed with a paid code-signing certificate, and macOS bundles are not notarized. Windows
  SmartScreen and macOS Gatekeeper show warnings, so check `checksums.txt` and `gh attestation verify` before you run a
  download. Windows 11 Smart App Control blocks `AgentHub.exe` outright. The PowerShell route avoids unsigned
  programs, but it has not been tested with Smart App Control switched on.
- Automated installs run the launchers from a terminal. Nobody has tested opening the launcher from Finder, the
  Gatekeeper prompts, Windows 10, or installing the agent CLIs themselves from the setup page.
- On Windows, the skill hooks of Codex and Antigravity can fail when the path to your home folder contains `&`, `^` or a
  curly double quote, and Windows short (8.3) file names are turned off on that drive. The same goes for `;`, `,`, `=` or `(` in
  the path to Node.js when that path has no space. The manager warns you when it writes such a hook. Spaces and apostrophes,
  as in `C:\Users\O'Brien`, are fine.
- The commands for `ssh`, WSL and containers are tested with stand-ins, not with a real server, distribution or
  container. Notifications were not sent to a real Slack or Discord, and no web hook came from GitHub itself. Their
  formats follow the public documentation. GitHub signs no time, so the hub remembers its last 10,000 requests. A copy of
  an even older one could start a trigger again.
- A helper gets the environment of the program that started it, without the variables that your connections and web hooks
  name. Other secrets in that environment are visible to it, and so is a variable whose name belongs to an agent, such as
  `OPENAI_API_KEY`.
- Triggers and jobs that name an agent run only while `agent-hub serve` is open. It does not start with the computer.
  Cron times that pass while it is closed are made up for only with `--catch-up`, with one job for all of them.
- [Runs of parts](pipeline.md#runs-of-parts) need a Git project with a commit. They don't work with submodules, with another
  repository inside the project, or with a sparse checkout. They stop when the chat closes and don't go on without it. A test command gets your
  proxy settings, but not a proxy address that holds a login. Set that one in the tool itself, for example with
  `npm config set proxy`. On Windows, a program that a test command leaves running on purpose can't be found and stopped; the
  run tells you that something was left. So far they were tried on Windows only, in eight runs with real agents: DeepSeek as worker and merger, Antigravity as auditor.
- Undo covers the files that history copied before an editing call. It cannot tell a helper's changes from yours made
  at the same time. See [History](history.md#what-undo-can-and-cannot-do).
- Unreal, Unity and other proprietary files show headers, tables and names, not the objects in them. Encrypted
  content, RAR and 7z archives, and the text of PDF pages cannot be read. The game formats were tested mostly with
  small files built for the tests.
- The preset and its roles are the same in every workspace, and `pipeline preflight` checks them with the hub's own
  settings. Settings go by the folder a call starts in. An editing call that starts above a workspace is not held by
  the gates of that workspace.
- The review check was tried with the documented hook formats of Codex and Antigravity, not in their apps. It needs
  Git. It does not see edits made through a shell in a project that the chat's folder and calls do not name, and it
  cannot judge how thorough a review was. Chats in DeepSeek Harness get the preset but are not checked.
- The reminder to use the hub's search tools works in Claude Code and Codex, while a preset is selected. Antigravity's hooks can't add text after a tool
  call, and DeepSeek Harness has no such hook, so those two only get the preset with each prompt. In the Codex app the
  reminder was not tried by hand.
- The edit lock covers hub calls only. It does not cover the agent you chat with editing the same folder.
- Sealed notes of a High run wait outside the project. A reviewer that may read other folders and knows where to look could
  still find them early. If your project is your whole home folder, there is no place outside it, and the notes are inside.
- When the hub is killed, a small second process stops the helpers that are still running. If that one is killed too, or the
  hub dies within the first two seconds of a call, a helper can go on until it is done.
- The browser renderer has been tested with a real window on Windows 11 and Microsoft Edge only. On macOS and Linux
  the window may take the keyboard focus when it opens and cannot stay on top. On Windows it opens above your other
  windows without taking the focus. But when a program in front of it closes, Windows may make it the active window.
  Apps that still run an older hub do not show their
  chats and calls until you restart them. Calls from Antigravity, and from any app whose chat the hub cannot identify,
  go to the most fitting chat of that app. That can be the wrong chat when several work at once. If the window's
  process is killed, its temporary browser profile in `run/harness-hub` stays until the next window opens.
- The native files are the window program and the search addon. The window program has been used on one Windows 11 x64
  computer only. The macOS, Linux and Windows arm64 programs are built and started by automatic checks, but nobody has
  used them by hand yet. None of the native files are signed with a paid certificate, and Windows 11 Smart App Control
  may block them. When it does, the hub uses the browser window and the JavaScript search. They need glibc 2.28 or
  newer on Linux and macOS 13.5 or newer. Startup speed and memory use of the window vary with the graphics driver. On
  Windows it tries Vulkan first, which was measured on one computer only. If it starts slowly on yours, set
  `WGPU_BACKEND=dx12`. Nobody has tried by hand: an update from GitHub with a restart of the window, dragging it
  between monitors, the system clipboard, and closing it right after a change while the hub is slow.
- Which program runs a chat was tried by hand with the Claude app on one Windows computer. For Codex, Antigravity and
  DeepSeek Harness it is covered by tests only.
- The hub finds the Claude app's own copy of Claude Code in the folders that the app uses today. On macOS that folder
  has not been checked on a real computer, and on Linux the hub does not look for one. If the copy is not found, you
  see the models of your `claude` command, as before.
- A Claude model that only the app knows is passed to your older `claude` command by its full name. The command sends the
  name on unchanged, but whether every new model then works with every old command has not been tested.
- With the native search addon, a first index of this repository is about four times as fast as with JavaScript: about
  1.5 seconds against 6.1 seconds on a loaded development computer. Parsing runs on a background thread, and the word
  index and symbols of non-AST languages are made in the same native pass. Most of the remaining time goes to
  scanning, reading and writing SQLite on the main thread. A refresh after an edit reads only the changed files, about
  0.3 seconds here. Files with syntax errors can give slightly different symbols with and without the addon.
- Read-only cannot stop MCP servers configured inside Codex or DeepSeek from writing. Antigravity runs in Turbo mode
  (`toolPermission: "always-proceed"`), so tools not denied by the hub's settings proceed without approval. That
  includes other MCP servers. Its read-only deny rules cover file writes and shell commands, not those servers. It is
  not verified whether grants in your global agy settings add to the hub's settings file.
- dsh's ACP profile has no permission modes, so read-only DeepSeek calls start a fresh process each time.
- DeepSeek's Windows sandbox blocks child processes, so `node --test` and `npm test` fail with `EPERM`. With Node 24
  or newer, `node --test --test-isolation=none <file>` works for tests that do not start other programs. Tests that
  start other programs still cannot run there. A prompt note tells DeepSeek, Qwen and GLM helpers about this.
- `ask_qwen`, `ask_glm` and `ask_deepseek` with `alibaba: true` are one-shot only, so they start a new `dsh` process
  per call and have no persistent worker. A helper started this way reports itself to nested hub calls as `deepseek`.
- `ask_deepseek` with `provider` and `model` is one-shot only and has no persistent worker. It supports literal
  `llm-pi-ai` entries matching the documented shape. Other entries may appear as discovery only. Discovery reads local
  profiles without verifying remote access. Calling a saved route sends the prompt to that endpoint through DSH. The
  generated layers leave saved profiles unchanged. Native `ask_deepseek` and `alibaba: true` keep their existing
  paths. See [DSH limits](configuration.md#deepseek-harness-model-discovery).
- If a parent folder's `.gitignore` applies to a project, a helper cannot tell new files from ignored ones. Its
  changed-files note then leaves new files out until a full connection refreshes.
- The call graph reads syntax, not types. A call through a variable whose type is unknown is listed with a `?`, so
  `find_callers`, `impact_analysis` and `changed_symbols` can show a call that goes elsewhere.
- A comment-only passage links to the declaration directly below it only in C-like, Python, Ruby, shell and PowerShell
  files. Other languages do not link comment passages. Neither do comments separated from the declaration by a blank
  line or code: the comment that touches the declaration decides. Blank lines inside a block comment or between
  comments in the range are fine.
- The PowerShell scanner does not follow modules or dot-sourcing, and code that is put together as text stays text. In shell
  scripts, only calls to functions of the same file are listed. A script with a syntax error, or in a dialect that Bash can't
  read, is still cut into fixed 48-line windows instead of its functions.
- Git ignores `local/`, but OneDrive, Dropbox and similar do not. In a synced folder, the Gemini key and project
  indexes are uploaded with the rest. Keep the clone outside synced folders to avoid that.
- The job table only suggests a helper when the user names none. Tool descriptions still don't pick an agent, model or
  effort for you. You choose them, and a helper the user names always wins.
- The optional `subHelper` feature, shipped on for Antigravity only, is deliberately narrow. It goes one level deep,
  uses the same agent only, is read-only, uses one fixed model/effort from config, runs one search at a time and
  five per helper connection, and cuts answers at 6000 characters. It is not available to the Gemini API reader or
  DSH agents, because DeepSeek Harness has its own subagent tool. A busy search or a reached limit returns an error
  that tells the helper to do the search itself. Nothing waits or queues. Allow and forwarding rules must match the
  installed client config: Antigravity and Claude templates allow `delegate_search`, and Codex must forward
  `AGENT_HUB_SUB_HELPER` in `env_vars`. Restart apps after you change `subHelper` or the config, since running
  servers and workers keep the value they started with.
- Operation presets are opt-in: `preset` stays `null` in `local/harness-hub.json` until the user chooses `low`,
  `medium` or `high`. The High preset's blind billboard relies on the configured CLI agents (GLM-5.4, Qwen4-Max,
  Neon and Opus) being installed and signed in. A slot that cannot answer fails that note. Worker counts are
  capacity: a run does not start workers for unassigned slots. `pipeline preflight` checks configured routes,
  commands and option compatibility without starting helpers or validating credentials. Saved DSH routes are only
  checked when called. Run artifacts under `temporary/` stay local until they are cleaned up.
- Discovery matches known harnesses, a fixed list of common external AI apps and AI-like process names. Only process
  ids, names, executable paths and a window flag are read. Command lines and window titles are never read, so foreign
  and unknown processes show `Running externally · activity unavailable`, and activity descriptions are only as
  accurate as hub reports. External GUI apps collapse their helper processes into windowed instances, or one
  representative when none has a window. The inventory is capped at 64 records, connected records first. Polling
  runs every few seconds, and the sidebar says so when the programs can't be read.
  Detection depends on process names or executable paths matching these known or AI-like patterns.
  A program is named on the cards of the chats and helpers it runs, and otherwise listed in the sidebar. The hub knows
  about a chat only from its first prompt after the window opened, so an app with an older chat is listed as well.
- `agent-hub stats` summarizes this hub's `logs/calls.jsonl`, the newest 8 MiB by default, and the tool events
  observed on helper output streams. It is not machine-wide tool usage. Gemini API calls produce no helper tool
  events, old log lines have no `toolCounts`, and damaged counts are shown as missing, not as zero. To avoid counting a tool
  call twice, the hub remembers up to 2048 ids and 64 kinds of unfinished calls, and reads at most 256 calls per event. In a very
  long call it can still count some twice. A tool counts as the hub's or as another one by its prefix or a list of known
  names. If neither helps, it stays `unknown`.
- Token numbers in `agent-hub stats` are only as complete as what each agent reports. DeepSeek reports none when it
  runs as a worker, and Claude leaves out the subagents it starts itself. When a helper is stopped halfway, the request it
  was working on is missing, and for Claude the whole turn. A single run of Claude whose answer is longer than about
  260,000 characters has no numbers either. Calls from before this feature have none, and the report says how many calls
  reported theirs. Tokens are not a price: new input, cached input and output cost different amounts.
- Portable presets have limits. They are version 1 only and JSON only (no YAML), with a 64 KiB maximum. Labels are
  local: stripped on export and rejected on import. `testWriter` stays `null` to keep inheriting the worker. Preflight
  checks configured routes, commands and option compatibility, but it does not validate credentials. Saved DSH routes
  only warn.
- Approval gates are a guard rail, not a sandbox. `edit` decides by resolved role who may edit. `delete`, `network`
  and `push` take tools away from an editing helper before it starts. They cannot ask about a single command while it
  works, and a program that is out to get around them can. A Codex call is refused when deleting is switched off.
  Codex and Antigravity keep the MCP servers you added to them. The `push` gate also stops fetch and clone. The
  options were checked against the agents' own help and settings, not with paid runs. `confirm` works only at an
  interactive local CLI terminal. MCP calls, background jobs and non-TTY CLI sessions are refused immediately. A
  malformed setting denies editing calls only, while read-only and API calls continue. Role entries only tighten the
  default, and caller-supplied role values are ignored unless canonical.
- Fallback for editing calls was tested with stand-ins for the agents, not with a real one that ran out of quota. A
  Codex step can hide several tool calls, so such a call counts as started and does not move.
- The terminal in the window has been tried on Windows 11 only. Nobody has used it on macOS or Linux yet. It is not
  part of the browser page, keeps 5000 lines, has one terminal at a time and does not survive a restart of the
  window. Programs in it get mouse events only in the common (SGR) notation.
- Automatic updates of agent apps ran for real once, on Windows with winget. One app was updated, one was current,
  one had not come from winget and an open one was left alone. macOS and Linux were tested with stand-ins only. An
  app that starts while its own update is running can fail to start until the update is done.
- Text that an agent reads can still mislead it. [Prompt safety](prompt-safety.md) lists what the hub puts into
  prompts and what is left.
- The status commands make a good guess, not more. The manager's window counts as open while its process runs and its
  file under `gui/` was renewed in the last 90 seconds; it does that every 30. If an old process ID now belongs to another
  program, or the renewal comes late, the answer can be wrong. Running calls are counted from the files in `run/`, and
  Harness Hub from its own record, which counts as stale when it says `starting` for more than 20 seconds. The status
  commands never change anything, so files left by a crash stay until you remove them. A `--dry-run` preview can't promise
  that a slot or a folder is still free when you start the real call.
- The Harness Hub app is Windows only, and it has been used on one Windows 11 computer. It needs the native bundle.
  Elsewhere the window opens with your first chat and the manager stays a browser page. The program is not signed, so
  Smart App Control may block it. Windows offers no supported way for a program to pin itself, so you pin it by hand.
- The manager's browser page gets a code in its address that works once, and fetches its key with it. On a computer shared
  with other accounts, macOS and Linux may show them that address in the process list. Somebody who is quicker than your
  browser could use the code first; your page then says that it can't connect. The manager's own window has no such address.
- Opening the manager with an agent app depends on the app starting the hub's MCP server. An app that is not
  registered, or that starts its servers later, opens the manager later or not at all.
- Automatic updates of agent apps from npm were tested with the real npm 11 and 12 and a small made-up package, not with
  every version of Claude Code and Codex. A program that you start in the few seconds in which it is being replaced may
  fail to open; start it again. pnpm, Bun and Volta installs are left alone.
- The Harness Hub restart snapshot is short-lived and limited: 30-minute TTL, at most 30 sessions, 64 processes and
  256 KiB. It is cleaned both when it's written and when it's read. It stores which chats and programs there were, never
  prompts, transcripts, steps, command lines or full paths. It is removed on a clean close. So after a restart you get your
  chats and programs back, but not what was said or done in them. Anything too old or no longer running is left out.
- **Open terminal** starts an external terminal window in a folder that has been checked and exists. It is not an
  embedded terminal or PTY. It has no arbitrary command input, shell control, history or output capture. Linux needs
  one of the allowlisted terminal programs on an absolute `PATH` entry. Unsupported systems return an error.
- The native window and the browser page show the same cards, texts and list of other programs. Generated examples and the
  Rust tests check that. The `rust` variant still falls back per component when native files are unavailable. A live
  screenshot comparison across every OS and theme was not done.
- `doctor` finds Ollama and LM Studio with their models, and `doctor --provider ollama` prints the entry for DeepSeek
  Harness. You paste it yourself: the hub doesn't write into your DSH settings. API keys in the environment are not looked for.
