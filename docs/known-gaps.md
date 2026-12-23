# Known gaps

Things Agent Hub does not do, or that nobody has tested yet.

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
- **Remotes, connections and web hooks.** The commands for `ssh`, WSL and containers are tested with stand-ins, not with a
  real server, distribution or container. Notifications were not sent to a real Slack or Discord, and no web hook came
  from GitHub itself; their formats follow the public documentation. GitHub signs no time, so a copied request of its
  could start a trigger again after an hour or a restart of `serve`.
- **Secrets in the environment.** A helper gets the environment of the program that started it. One that `serve` starts
  could therefore read the variables that connections and web hooks name.
- **Events need an open `serve`.** Triggers and jobs that name an agent run only while `agent-hub serve` is open. It does
  not start with the computer. Cron times that pass while it is closed are not made up for.
- **Undo.** It covers the files that history copied before an editing call, and cannot tell a helper's changes from yours
  made at the same time. See [History](history.md#what-undo-can-and-cannot-do).
- **File formats.** Unreal, Unity and other proprietary files show headers, tables and names, not the objects in them.
  Encrypted content, RAR and 7z archives, and the text of PDF pages cannot be read. The game formats were tested mostly
  with small files built for the tests.
- **Workspaces.** The preset and its roles are the same in every workspace, and `pipeline preflight` checks them with the
  hub's own settings. Settings go by the folder a call starts in: an editing call that starts above a workspace is not
  held by the gates of that workspace.
- **Review check.** It was tried with the documented hook formats of Codex and Antigravity, not in their apps. It needs Git,
  does not see edits made through a shell in a project that the chat's folder and calls do not name, and cannot judge how
  thorough a review was. Chats in DeepSeek Harness get the preset but are not checked.
- **Your own agent.** The edit lock covers hub calls only, not the agent you chat with editing the same folder.
- **Folders the hub may not read.** Search leaves out a folder that the system does not let it open, without a note.
- **Blind review of Agent Hub itself.** Sealed notes of a High run wait in `run/pipeline-vault` of the hub's folder. When
  the project is that same folder, a reviewer that looks there could read them early.
- **Hard kills.** Killing the hub process itself can leave a helper running (Windows job objects would need
  native code).
- **Harness Hub browser renderer.** Tested with a real window on Windows 11 and Microsoft Edge only. On macOS and Linux the window may take
  the keyboard focus when it opens and cannot stay on top. On Windows it opens above your other windows without taking
  the focus, but when a program in front of it closes, Windows may make it the active window. A key that a helper's
  stream splits over two pieces is not masked. Apps that still run an older hub do not show their chats and calls until
  you restart them. Calls from Antigravity, and from any app whose chat the hub cannot identify, go to the most fitting
  chat of that app, which can be the wrong one when several work at once. If the window's process is killed, its
  temporary browser profile in `run/harness-hub` stays until the next window opens.
- **Native files.** The window program has been used on one Windows 11 x64 computer only. The macOS, Linux and Windows
  arm64 programs are built and started by automatic checks, but nobody has used them by hand yet. They are not signed
  with a paid certificate. Windows 11 Smart App Control may block them; the hub then uses the browser window and the
  JavaScript search. They need glibc 2.28 or newer on Linux and macOS 13.5 or newer. Startup speed and memory use of the
  window vary with the graphics driver. On Windows it tries Vulkan first, which was measured on one computer only; if it
  starts slowly on yours, set `WGPU_BACKEND=dx12`. Not tried by hand: an update from GitHub with a restart of the window,
  dragging it between monitors, the system clipboard, and closing it right after a change while the hub is slow.
- **Native search speed.** A first index of this repository is about four times as fast as with JavaScript (about
  1.5 seconds against 6.1 seconds on a loaded development computer). Parsing runs on a background thread, and the word
  index and symbols of non-AST languages are made in the same native pass; the remaining time is mostly scanning,
  reading and writing SQLite on the main thread. A refresh after an edit reads only the changed files, about 0.3 seconds
  here. Files with syntax errors can give slightly different symbols with and without the addon.
- **Foreign MCP servers.** Read-only cannot stop MCP servers configured inside Codex or DeepSeek from writing.
  Antigravity runs in Turbo mode (`toolPermission: "always-proceed"`), so tools not denied by the hub's settings
  proceed without approval, including other MCP servers; its read-only deny rules cover file writes and shell
  commands, not those servers (not verified: whether grants in your global agy settings add to the hub's settings file).
- **DeepSeek read-only workers.** dsh's ACP profile has no permission modes, so read-only DeepSeek calls start a
  fresh process each time.
- **Tests in the DSH sandbox on Windows.** DeepSeek's Windows sandbox blocks child processes, so `node --test` and
  `npm test` fail with `EPERM`. With Node 24 or newer, `node --test --test-isolation=none <file>` works for tests that
  do not start other programs. Tests that start other programs still cannot run there. A prompt note tells DeepSeek,
  Qwen and GLM helpers about this.
- **Alibaba routes.** `ask_qwen`, `ask_glm` and `ask_deepseek` with `alibaba: true` are one-shot only, so they start a
  new `dsh` process per call and have no persistent worker. A helper started this way reports itself to nested hub calls as `deepseek`.
- **Saved DSH providers.** `ask_deepseek` with `provider` and `model` is one-shot only and has no persistent worker.
  It supports literal `llm-pi-ai` entries matching the documented shape. Other entries may appear as discovery only.
  Discovery reads local profiles without verifying remote access. Calling a saved route sends the prompt to that
  endpoint through DSH. The generated layers leave saved profiles unchanged. Native `ask_deepseek` and `alibaba: true` keep their existing paths.
  See [DSH limits](configuration.md#deepseek-harness-model-discovery).
- **New files under parent ignore rules.** If a parent folder's `.gitignore` applies to a project, a helper cannot
  tell new files from ignored ones, so its changed-files note leaves new files out until a full connection refreshes.
- **Calls matched by name.** The call graph reads syntax, not types. A call through a variable whose type is unknown is
  listed with a `?`, so `find_callers`, `impact_analysis` and `changed_symbols` can show a call that goes elsewhere.
- **Comment links.** A comment-only passage links to the declaration directly below it only in C-like, Python, Ruby,
  shell and PowerShell files. Other languages do not link comment passages, and neither do comments separated from
  the declaration by a blank line or code: the comment that touches the declaration decides, and blank lines inside
  a block comment or between comments in the range are fine.
- **PowerShell and shell scripts.** The PowerShell scanner does not follow modules or dot-sourcing, and it does not
  see calls inside strings or `$( ... )`. Shell scripts (`.sh`) are still cut into fixed 48-line windows instead of
  declarations.
- **Synced folders.** Git ignores `local/`, but OneDrive, Dropbox and similar do not. In a synced folder, the Gemini
  key and project indexes are uploaded with the rest. Keep the clone outside synced folders to avoid that.
- **Routing is manual.** The job table only suggests a helper when the user names none. Tool descriptions still
  don't pick an agent, model or effort for you; you choose them, and a helper the user names always wins.
- **Sub-helper searches.** The optional `subHelper` feature, shipped on for Antigravity only, is deliberately narrow: one level deep, the same
  agent only, read-only, one fixed model/effort from config, one search at a time and five per helper connection,
  with answers cut at 6000 characters. It is not available to the Gemini API reader or DSH agents (DeepSeek
  Harness has its own subagent tool). A busy search or reached limit returns an error telling the helper to do
  the search itself; nothing waits or queues. Allow and forwarding rules must match the installed client config
  (Antigravity and Claude templates allow `delegate_search`; Codex must forward `AGENT_HUB_SUB_HELPER` in
  `env_vars`). Restart apps after changing `subHelper` or the config, since running servers and workers keep
  the value they started with.
- **Pipeline presets.** Operation presets are opt-in: `preset` stays `null` in `local/harness-hub.json` until the
  user chooses `low`, `medium` or `high`. The High preset's blind billboard relies on the configured CLI agents
  (GLM-5.4, Qwen4-Max, Neon and Opus 5.5) being installed and signed in, so a slot that cannot answer fails that
  note. Worker counts are capacity: a run does not start workers for unassigned slots. `pipeline preflight` checks
  configured routes, commands and option compatibility without starting helpers or validating credentials; saved DSH
  routes are only checked when called. Run artifacts under `temporary/` stay local until they are cleaned up.
- **AI processes on the canvas.** Discovery matches known harnesses, a fixed list of common external AI apps and
  AI-like process names. Only process ids, names, executable paths and a window flag are read; command lines and
  window titles are never read, so foreign and unknown processes show `Running externally · activity unavailable`
  and activity descriptions are only as accurate as hub reports. External GUI apps collapse their helper processes
  into windowed instances (or one representative when none has a window). The inventory is capped at 64 records
  (connected records first), polling runs every few seconds, and the lane reports an explicit unavailable state when
  process enumeration fails. Detection depends on process names or executable paths matching these known or
  AI-like patterns. Each instance is a flat, read-only card in the canvas process lane (no parent-child edges, no
  termination controls); the sidebar keeps only a count, a provenance legend and a **Show on canvas** button. The
  browser page and the native window both do this; see **Native window parity** below.
- **Statistics cover observed helper streams only.** `agent-hub stats` summarizes this hub's `logs/calls.jsonl`
  (newest 8 MiB by default) and the tool events observed on helper output streams. It is not machine-wide tool
  usage. Gemini API calls produce no helper tool events, legacy log lines have no `toolCounts`, and malformed counts
  are treated as missing coverage rather than zero. Dedupe is bounded per call (2048 seen ids, 64 pending keys, 256
  calls per event), so a very long call can overcount after the window rolls. Counts classify names by explicit
  namespace or a known-tool list; bare ambiguous names stay `unknown`.
- **Portable preset limits.** Version 1 only; JSON only (no YAML); 64 KiB maximum. Labels are
  local: stripped on export and rejected on import. `testWriter` stays `null` to keep inheriting the worker.
  Preflight checks configured routes, commands and option compatibility but does not validate credentials, and
  saved DSH routes only warn. The `--apply` stale-settings check is compare-before-save, not a lock or a
  compare-and-swap: a concurrent settings writer that slips in after the check can still be overwritten.
- **Approval gates are a guard rail, not a sandbox.** `edit` decides by resolved role who may edit. `delete`, `network`
  and `push` take tools away from an editing helper before it starts; they cannot ask about a single command while it
  works, and a program that is out to get around them can. A Codex call is refused when deleting is switched off.
  Codex and Antigravity keep the MCP servers you added to them. The `push` gate also stops fetch and clone. The options were checked
  against the agents' own help and settings, not with paid runs. `confirm` works only at an interactive local CLI terminal; MCP calls, background jobs
  and non-TTY CLI sessions are refused immediately. A malformed setting denies editing calls only (read-only and
  API calls continue). Role entries only tighten the default, and caller-supplied role values are ignored unless
  canonical.
- **Fallback for editing calls.** Tested with stand-ins for the agents, not with a real one that ran out of quota. A
  Codex step can hide several tool calls, so such a call counts as started and does not move.
- **Terminal in the window.** Tried on Windows 11 only; nobody has used it on macOS or Linux yet. It is not part of the
  browser page, keeps 5000 lines, has one terminal at a time and does not survive a restart of the window. Programs in it
  get mouse events only in the common (SGR) notation.
- **Automatic updates of agent apps.** Run for real once, on Windows with winget: one app was updated, one was current,
  one had not come from winget and an open one was left alone. macOS and Linux were tested with stand-ins only. An app
  that starts while its own update is running can fail to start until the update is done.
- **Prompt safety.** Text that an agent reads can still mislead it. [Prompt safety](prompt-safety.md) lists what the hub
  puts into prompts and what is left.
- **Status commands use heuristics.** Manager GUI liveness is a pid plus heartbeat check (30-second rewrite, 90
  seconds stale). Stale or invalid presence files are never pruned by status, so crash leftovers remain until
  removed manually; a reused pid or a delayed heartbeat can be misreported. In-flight slot counts are derived from
  `run/*.json` pid and mtime. Harness Hub window state comes from its record and pid, and a `starting` record older
  than 20 seconds is stale. Neither status command launches the GUI, takes the manager lock or mutates state.
  Dry-run previews are advisory for checks that depend on live runtime state such as slots and locks.
- **Harness Hub app.** Windows only, and used on one Windows 11 computer. It needs the native bundle; elsewhere the
  window opens with your first chat and the manager stays a browser page. The program is not signed, so Smart App Control may block it. Windows offers no supported way for
  a program to pin itself, so you pin it by hand.
- **Browser manager key.** The browser page gets its key in the address that is handed to the browser. On a computer
  shared with other accounts, macOS and Linux may show that address to them in the process list while the manager is
  open. The manager's own window passes the key through a private pipe instead.
- **Opening the manager with an agent app** depends on the app starting the hub's MCP server. An app that is not
  registered, or that starts its servers later, opens the manager later or not at all.
- **Restart snapshot.** The Harness Hub restart snapshot is short-lived and bounded: 30-minute TTL, at most 30
  sessions, 64 processes and 256 KiB, sanitized on write and read. It stores session metadata and process records
  only — never prompts, transcripts, steps, command lines or full paths — and is removed on a clean close. It restores
  the outline after a restart or replacement; it is not full session replay, and stale or dead records are dropped.
- **Terminal.** **Open terminal** starts an external terminal window in a validated existing folder; it is not an
  embedded terminal or PTY and there is no arbitrary command input, shell control, history or output capture. Linux
  needs one of the allowlisted terminal programs on an absolute `PATH` entry. Unsupported systems return an error.
- **Native window parity.** Browser and native windows both place AI process instances as flat cards in a dedicated
  wrapping canvas lane under session trees, with the compact count/provenance legend and **Show on canvas** button
  in the sidebar (icons-only keeps the count). Both expose the Processes filter, read-only process inspector,
  loading/refreshing/unavailable/empty states and automatic fit down to 4% for large lanes while manual zoom stays
  at 25%. Native parity was verified by regenerated fixtures and the Rust suite; the `rust`
  variant still falls back per component when native files are unavailable. A live screenshot comparison across
  every OS/theme was not done.
- **Models and keys on this computer.** `doctor` finds Ollama and LM Studio with their models, but saving one as a DSH
  provider is done by hand, and API keys in the environment are not looked for.
