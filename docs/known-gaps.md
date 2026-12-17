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
- **Foreign MCP servers.** Read-only cannot stop MCP servers configured inside Codex or DeepSeek from writing.
  Antigravity refuses every MCP tool except `get_skills` and the [workspace lookup tools](project-search.md)
  in print mode (not verified: whether grants in your global agy settings add to the hub's settings file).
- **DeepSeek read-only workers.** dsh's ACP profile has no permission modes, so read-only DeepSeek calls start a
  fresh process each time.
- **New files under parent ignore rules.** If a parent folder's `.gitignore` applies to a project, a helper cannot
  tell new files from ignored ones, so its changed-files note leaves new files out until a full connection refreshes.
- **Calls matched by name.** The call graph reads syntax, not types. A call through a variable whose type is unknown is
  listed with a `?`, so `find_callers`, `impact_analysis` and `changed_symbols` can show a call that goes elsewhere.
- **Synced folders.** Git ignores `local/`, but OneDrive, Dropbox and similar do not. In a synced folder, the Gemini
  key and project indexes are uploaded with the rest. Keep the clone outside synced folders to avoid that.
- **Routing is manual.** Tool descriptions don't say which agent suits which task; you choose the helper.
