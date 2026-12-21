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
- **Your own agent.** The edit lock covers hub calls only, not the agent you chat with editing the same folder.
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
  window vary with the graphics driver.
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
  note. Run artifacts under `temporary/` stay local until they are cleaned up.
