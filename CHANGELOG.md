# Change log

What is new, changed and fixed in each version of Agent Hub, newest first.

## 0.7.1 (2026-12-20)

### Changed

- **The Harness Hub window opens faster and uses less memory on Windows.** It now tries Vulkan first, then Direct3D 12, then OpenGL. With 12 helpers on a test computer it finished its first UI pass after about 150 ms instead of 265 ms, with about 139 MB of memory instead of 166 MB. Set `WGPU_BACKEND` (for example `dx12` or `gl`) to use only one of them.
- **A first index with the native addon is faster.** The addon now hands relations to the index in the form they are stored in, instead of one object each. Files are parsed on a background thread while the next ones are read, and the search word index and the symbols of languages without a native parser are made in the same native pass. On a busy development computer a first index of this repository took about 1.5 seconds against 6.1 seconds without the addon (about 4×). The stored index is the same.
- **Files with emoji use the native word index too.** Before, any character outside the Basic Multilingual Plane sent the whole file to the JavaScript code. Now only the few characters where the two give different words do. New word indexes also use SQLite's simpler `ascii` tokenizer, which is enough because they store only hex digests. Existing indexes keep theirs, and results do not change.

### Fixed

- **Closing the window no longer loses a setting or the window position when Harness Hub is slow to answer.** The window sent its saves one at a time and gave up 5 seconds after you closed it, so later saves could be lost behind a slow one. Now it sends everything left at once when it closes, and Harness Hub ignores a save that arrives after a newer one.
- **On Windows the hub no longer loses track of the window when another program reads its state file at the wrong moment.** Windows refuses to replace a file that is open, and the hub gave up after a quarter of a second. Now it moves the open file aside and puts the new one in its place. Only the state file is moved this way, so your settings file is never missing, not even for a moment.
- Four rare characters (U+A7DD, U+A7E2, U+AB6C and U+AB6D) gave different words with and without the addon, so a search could miss them in one of the two modes.

### Upgrading from 0.7.0

- The search addon of 0.7.0 does not load with this version, because the addon's interface changed. The installer and `agent-hub repair` fetch the native files of the same release. In a developer checkout, run `npm run build:native -- --install`. Until then the JavaScript search is used.
- Restart your agent apps so they load the new hub code.

## 0.7.0 (2026-12-20)

### New

- **Harness Hub has its own window program.** It shows the same tree, inspector and settings as before without starting a browser. The title shows how many helpers are running, and the bracket keys in the inspector move between members of the same panel. If the program is missing, cannot start or cannot connect, the browser opens as before. To keep using the browser, set `"renderer": "browser"` under `harnessHub` in `agents.config.json`. See [Native files](https://github.com/when27/agent-hub/blob/main/docs/development.md#native-files).
- **Faster indexing and search.** Walking folders, searching text, reading the symbols of JavaScript, TypeScript, Python and PowerShell files, preparing the word index and comparing vectors now run in a native addon. On this repository a first index took 1.7 seconds instead of 4.8. Searches follow the same rules, limits and ignore files as before, and the JavaScript code still does the work wherever the addon is missing.
- **The installer adds these native files.** There is one package for each of Windows, macOS and Linux on x64 and arm64. The installer downloads the one for your system from the same release (about 9 MB on Windows x64), compares it with the SHA-256 in the release, starts both programs once as a test and puts them in `~/.agent-hub/app/native/<version>/`. If a step fails, the installer says so and Agent Hub works as before. `agent-hub repair` tries again, and `AGENT_HUB_NATIVE=0` turns the native files off.

### Upgrading from 0.6.0

- Restart your agent apps after installing. Settings need no changes.
- The first search in each project reads its files once more, because symbols are stored slightly differently. Stored vectors are kept.
- The native files need macOS 13.5 or newer, or glibc 2.28 or newer on Linux. Elsewhere the browser window and the JavaScript search are used as before.

## 0.6.0 (2026-12-19)

### New

- **Harness Hub: a window that shows your agents as a tree.** It opens when you prompt Claude Code, Codex, Antigravity or DeepSeek Harness. Each chat is a node called the architect, with its model, effort and folder. Every helper it asks through the hub becomes a node below it, marked as reader, planner, implementor or auditor, with its status and what it is doing. Drag the nodes, zoom, and click one to see its prompt, its steps as they happen and its answer. The sidebar lists your chats and leads to this changelog and the settings. See [Harness Hub](https://github.com/when27/agent-hub/blob/main/docs/agents.md#harness-hub).
- **The window stays until you are done.** It closes when you close it, or ten seconds after all your harnesses are closed. After you close it, it stays closed for that chat and opens again with a new one. Closing it never stops a helper. `npm run window` opens it by hand.
- **Helpers can be given a role.** The `ask_` tools and `ask_panel` take an optional `role` (`reader`, `planner`, `implementor` or `auditor`). It only labels the node. Without it, the hub picks a label from the access mode and the prompt.
- **Operation presets (`low`, `medium`, `high`) and the High single-branch DevOps pipeline.** Choose a preset in the Harness Hub topbar, Settings, or via the new `pipeline` MCP tool (unset by default; switches take effect on the very next prompt in Claude Code, Codex, and Antigravity without interrupting in-flight tasks). `low` runs 1 architect, 2 Alibaba DeepSeek workers, 1 Gemini/Helium reader, and 1 GPT-6.3 Astra auditor; `medium` scales to 6 parallel DeepSeek workers; `high` runs the 6-stage single-branch multi-model DevOps pipeline under `temporary/` (gitignored) with non-overlapping folder locks and TTL heartbeats (`locks.json`), raw `combined.diff` diff-over-prose gating via `safe-git`, a 4-family Blind Billboard (`GLM-5.4`, `Qwen4-Max`, `Opus 5.5 xhigh`, `Neon high` — sealed in a hub vault until all 4 slots lock), evidence-gated findings, Opus verdict reconciliation, and a hard 2-cycle patch cap before escalation. `ask_panel` also accepts `blind_billboard: true` with `run_id`.
- **Full preset role model customization.** In the **Presets & Pipeline** view (or via `pipeline {"action":"set_preset"}`), you can override the model and thinking effort for every preset role — **Preferred Worker**, dedicated **Preferred Reader**, **Preferred Auditor**, **Architect**, **Orchestrator**, **Compiler / Gate**, and all four **High Blind Billboard** slots — populated automatically via `list_models` (`GET /models`). Each role dropdown shows the active preset's built-in model and effort inline on its `Preset default (<model · effort>)` option, with per-role **Reset** and **Reset all** actions.
- **Canvas positioning guides and tree interaction.** Dragging or keyboard-nudging a node displays alignment guide lines and cross tick marks against neighboring node edges and centers (`Alt+drag` bypasses snapping; `Shift+drag` snaps to the 20 px grid). Also added canvas search and role/status filter pills, a live bottom-right HUD, node failure highlights, panel badges, subtree collapse/expand, zoom reset (`0`), a resizable Inspector with parent/sibling navigation, prompt copy, Markdown export, live step filtering, and a `?` keyboard shortcuts modal.
- **Restart and launch GitHub release checks in Harness Hub.** Harness Hub checks GitHub releases asynchronously on launch (`GET /update`). Settings includes an **App & Updates** card with **Check for updates** and a **Restart** button (`POST /restart`). Whenever a newer stable release is published, an **Update & Restart** button (`POST /update`) appears in both Settings and the sidebar footer.
- **Long-poll background jobs (`wait_jobs`) and automatic yielding.** `ask_*` and `ask_panel` now accept optional `background: true` and `yield_after_sec`. On Antigravity, calls automatically yield a background `job_id` after 150 seconds (clamped at 165s) so Antigravity's 3-minute MCP RPC ceiling never cancels long-running workers, panels, or Opus audits; callers continue waiting, check status, or cancel with `wait_jobs`.
- **Higher parallel capacity.** Shipped `agents.config.json` raises `maxInFlight` from `3` to `6` to support 6 simultaneous workers.

The window uses Microsoft Edge, Chrome, Brave or Chromium with a temporary profile. Without one of them nothing changes. Prompts, steps and answers stay in memory on your machine. Turn the window off with `"enabled": false` in the new `harnessHub` setting of `agents.config.json`.

### Upgrading from 0.5.2

- The installer adds two hooks, for a new prompt and for the end of a turn, next to the existing one in Claude Code, Codex and Antigravity. In a developer checkout, run `npm run setup:skills`.
- Restart your agent apps so they load the updated MCP tools (`pipeline`, `wait_jobs`) and hooks. In Codex, open `/hooks` and trust the new hooks, or the window opens only when a helper runs.
- If you edited `agents.config.json`, the installer keeps your file, and without the `harnessHub` setting the window stays off. To turn it on, copy the setting from `agents.config.json.new` into your file and restart your apps.

## 0.5.2 (2026-12-18)

### New

- **Guide for a second machine.** The install guide explains how to [use the same setup on another machine](https://github.com/when27/agent-hub/blob/main/docs/install.md#use-the-same-setup-on-another-machine): what comes with the release, which keys and settings to enter again, and what not to copy.

### Changed

- **Antigravity helpers can hand over broad searches by default.** The shipped `agents.config.json` now sets `subHelper` for `antigravity` to `gemini-helium-low` with low effort. These searches are read-only and use your Antigravity quota. Whether they save anything has not been measured. Other agents keep it off. See [Sub-helper searches](https://github.com/when27/agent-hub/blob/main/docs/agents.md#sub-helper-searches).

### Fixed

- **Replaced a package with known vulnerabilities.** `adm-zip` is now 0.6.1. Only the install script of `onnxruntime-node` uses it, to unpack a download on 64-bit Linux. The installer and updater never run that script, but a plain `npm ci` in a source checkout can. There, pull and run `npm ci` again.

### Upgrading from 0.5.1

- Restart your agent apps after installing.
- To keep broad searches off, remove the `subHelper` line under `antigravity` in `agents.config.json` and restart your apps. If you edited that file before, the installer keeps yours, so add the line from `agents.config.json.new` if you want them on.

## 0.5.1 (2026-12-18)

### New

- **A helper job table.** `agents.config.json` now has a `jobs` table that advises main agents which helper suits which job when the user names none. A helper the user names always wins, and the table is advice, not permission to call one. The guide appears in full MCP instructions, lifecycle hooks and `list_agents`; helpers never see it. An invalid table is left out without stopping the hub, a hook or a call, and `list_agents` says why. The shipped table lists `find`, `implement`, `small-edit` and `second-opinion`. See [Configuration](https://github.com/when27/agent-hub/blob/main/docs/configuration.md#helper-jobs).
- **Cheaper searches for helpers, off by default.** With the new `subHelper` setting of an agent, for example `{ "model": "gemini-helium-low", "effort": "low" }` for `antigravity`, its helpers get one extra tool, `delegate_search`. It hands one broad search to a cheaper, read-only run of the same agent and returns `file:line` places. The helper chooses only the question; the model, effort and folder are fixed. One search runs at a time, at most five per helper. It does not work for the Gemini reader or for DeepSeek, Qwen and GLM. How much it saves has not been measured. See [Sub-helper searches](https://github.com/when27/agent-hub/blob/main/docs/agents.md#sub-helper-searches).
- **Long tasks in the whole-task benchmark.** `node bin/benchmark-tasks.js --long` lets DeepSeek rebuild a removed feature and judges it with every original test file that covers it. We used it to test two ideas for saving tokens on big jobs: a cheap search run first (`scout`), and a helper that may delegate its search (`manager`). Neither saved anything: the first cost 37% more (95% range 16% to 65%), and helpers never used the second. So DeepSeek helpers work as before. See [Scout and manager on long tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#scout-and-manager-on-long-tasks).

### Changed

- **Fairer ranges in the whole-task benchmark.** The 95% range now includes the variation between repeats of the same task, the report shows the median time, and runs with incomplete token counts are left out.

### Fixed

- **Ranges published for 0.5.0 were a little too narrow.** Recalculated from the same runs, helpers used 35% fewer tokens with a 95% range of 24% to 46%, not 26% to 43%. The averages did not change. This counts all tokens, cached ones included, so the saving in money is smaller. Looked at on its own, the prompt note's effect on new input tokens and on the number of requests is no longer certain. The tables in [Measuring whole tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#measuring-whole-tasks) are corrected.

### Upgrading from 0.5.0

- Restart your agent apps after installing.
- If you edited `agents.config.json`, the installer keeps your file and saves the new one as `agents.config.json.new`. Copy the `jobs` setting from `agents.config.json.new` into your file, then restart your apps. To use `subHelper` with Claude, also copy the `mcp__agent-hub__delegate_search` entries in its two `modeArgs` lists.
- To use `subHelper` with Codex, run the installer's update so Codex also passes on `AGENT_HUB_SUB_HELPER`, or add that name to `env_vars` as shown in [the Codex example](https://github.com/when27/agent-hub/blob/main/examples/codex.md).
- If you added your own rules to `agy/edit.settings.json` or `agy/read-only.settings.json`, the installer replaces these files and keeps your copies in `~/.agent-hub/app/local/replaced/<old version>/agy/`. Copy your rules back from there.
- If you edited a skill in `skills/`, the installer keeps your file and saves the new one next to it with the ending `.new`.

## 0.5.0 (2026-12-18)

### New

- **A prompt note for DeepSeek, Qwen and GLM helpers.** It tells them to read only the lines they need, to send independent lookups together and, when they may edit, how to run Node tests on Windows. Their sandbox there blocks `node --test` and `npm test`, and helpers lost many requests finding a way around that. The note is the `promptNote` setting of each agent in `agents.config.json`.
- **Switch for unused DeepSeek Harness tools.** The new file `dsh/lean.patch.yml` turns off 12 tools that helpers never used in 104 real sessions: workflows, subagents and messages to them, goals, and MCP resources. It applies only to helpers the hub starts. Your own DeepSeek Harness profiles do not change. To get the tools back, see [Configuration](https://github.com/when27/agent-hub/blob/main/docs/configuration.md).

### Changed

- **Helpers use fewer tokens.** Every request of a DeepSeek, Qwen or GLM helper is about 3,000 tokens smaller. In our benchmark, DeepSeek helpers used 35% fewer tokens in total (95% range 26% to 43%) and 19% fewer requests than with 0.4.3, and every task still came out right. Most of the saved tokens are cached ones, so how much money this saves depends on their price. This was measured with one model on this repository. See [Measuring whole tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#measuring-whole-tasks).
- **Fairer whole-task benchmark.** In `node bin/benchmark-tasks.js`, helpers now get the packages, a Git repository that does not give the planted bug away, and a temporary folder of their own. Every run uses the same fixed commit, and fixes are judged in a separate clean folder. The new ways `lean` and `tips` measure the two changes above.

### Upgrading from 0.4.3

- Restart your agent apps after installing.
- If you changed `agents.config.json`, the installer keeps your file and saves the new one as `agents.config.json.new`. To get the savings, copy two things from it for `deepseek`, `qwen` and `glm`: the `--patch` and `{hubRoot}/dsh/lean.patch.yml` pair in `args` (also in the `alibaba` block of `deepseek`) and the `promptNote` setting. Without them, helpers work as before.

## 0.4.3 (2026-12-17)

### New

- **Whole-task benchmark.** `node bin/benchmark-tasks.js` asks DeepSeek reading and bug-fix tasks with and without the lookup tools and compares correctness, tokens, tool calls and time. Checking the tasks is free; only `--run` spends quota. In this repository the lookup tools did not lower the total number of tokens, but they did lower the number of new, uncached ones. Correction (2026-12-18): helpers in that measurement had no packages and no Git repository, so most of them could not test their fixes, and the numbers do not compare the lookup tools fairly. A corrected measurement is described in the guide. See [Measuring whole tasks](https://github.com/when27/agent-hub/blob/main/docs/project-search.md#measuring-whole-tasks).

### Changed

- **Helpers get five lookup tools instead of 15.** The descriptions of all tools were sent with every request, while helpers used only a few of them. A helper now gets `hybrid_search`, `text_search`, `find_files`, `get_symbol_source` and `find_callers`, which adds about half as many tokens to each request. Your own chats keep every tool. To choose other tools, change the new `helperTools` setting in `agents.config.json`; `"all"` brings back all 15. If your config file has no such setting, the five tools apply.
- **Better ranking in `hybrid_search`.** Keyword and meaning matches now count how well they cover your question, not only how high they ranked. A keyword passage is weighed by the share of your question's words it contains, and a meaning match by its score against the best match in that list. Symbol names already worked this way, so two very good matches can now beat three middling ones.

### Fixed

- **Search source notes.** When a long declaration is cut to the lines around a hit, the output now says `[agent-hub: showing lines A-B of X-Y]` even if only the beginning is missing, and a Markdown hit no longer suggests `get_symbol_source`.
- **A config file at another path.** If `AGENT_HUB_CONFIG` points to your settings, helpers now read the same file. For Codex, run the installer once more so that its registration passes the path on.
- **Installing with a saved DeepSeek provider.** The DeepSeek (DSH) app can save its own settings, such as a provider, between the marker comments Agent Hub uses in the profile file. Installing, updating, repairing, uninstalling and `agent-hub doctor` then stopped with `Refusing to change unrelated YAML entries`. The installer now moves its closing marker above those settings and leaves them as they are.

## 0.4.2 (2026-12-17)

### New

- **Comments belong to the declaration below them.** A comment directly above a declaration is shown as `above <signature>` in search results. Its location opens the declaration in `get_symbol_source`, `symbol_context`, `find_callers`, `find_references` and `impact_analysis`, and `include_source` shows the comment with the declaration. This works for `//` and `/* */` comments in C-like files, `#` in Python, Ruby, shell and PowerShell, and `<# #>` in PowerShell. The comment that touches the declaration decides: blank lines between comments in a quoted range and blank lines inside a block comment are fine, but a blank line or an import between the last comment and the declaration breaks the link. A Python docstring stays inside its function.
- **Labels for hits without a declaration.** Search results for top-level code, constants, config, Markdown and header comments show a short quoted snippet instead of no label. Markdown uses a heading and other files use the first meaningful line, at most 80 characters.
- **PowerShell files are split by function.** `.ps1` and `.psm1` files now have declarations, calls and passages per function, so they work in all search tools and the call graph.
- **Familiar parameter aliases work.** Wrong guesses such as `query` for `text_search`'s `pattern` or `file` for `path` on every workspace tool that takes a path (not `project_index`) are renamed before validation. Published tool schemas do not change, and a value you supplied for the real parameter is never overwritten. A missing required name now names the parameter to use, for example `text_search needs "pattern"`.

### Changed

- **`find_dependencies` takes a file or a symbol.** Pass either `path` or `symbol`, and a printed location such as `src/app.js:10` means its file. Results stay grouped per file. `file_outline` also accepts a printed location in `path`.
- **Clearer caller headers.** When a call or reference name is not an indexed declaration, the header says it is a local variable, parameter or external name instead of `(no definition found)`. A search with no results still says `(no definition found)`.
- **Better ranking in `hybrid_search`.** When your question has three or more words, a function name that is neither exact nor strong counts for the share of the words it covers, so covering two of four words counts half as much as covering all four.
- **Faster first meaning search.** Texts are sorted by length before they are sent in batches, so short texts are not padded to the length of the longest one in the batch.
- **`symbol_context` for a location without a declaration.** It now answers `No declaration found at path:line. Try file_outline ...` instead of `symbol must be a non-empty string.`
- Updated the search documentation, skills, known gaps and fresh-install check for these changes.

### Upgrading from 0.4.1

- Restart your agent apps after installing.
- Each project is read again once, the first time you search it.
- Stored meaning-search data is reused for passages that did not change.

## 0.4.1 (2026-12-17)

### New

- Use `list_models` or `node bin/hub.js models <agent>` to see model IDs, aliases, defaults and effort levels without sending a prompt. Claude Code, Codex and Antigravity report their CLI catalogs on demand. If a CLI is unavailable, the hub labels the fallback. Gemini keeps its configured allowlist.
- Use `ask_deepseek` with a saved `provider` and `model` from DeepSeek Harness (DSH). If the same pair appears twice, pass `profile` as `desktop` or `headless`. On the command line use `--provider`, `--model` and optional `--profile`. The hub rereads the profiles on each call. Unsupported entries may appear as discovery only.
- Use `ask_qwen` for `qwen4-max`, `ask_glm` for `glm-5.4`, or `ask_deepseek` with `alibaba: true` for `deepseek-v4.1-flash-1214`. These Alibaba routes accept low, medium, high and max effort. With no saved route selected, omitting `alibaba` or setting it to false keeps native DeepSeek.

### Changed

- **Antigravity now defaults to Turbo in both modes.** Edit commands run without a terminal sandbox and can use your account permissions. Read mode still denies file edits and shell commands. Turbo can approve third-party MCP tools in both modes, including tools that make changes. Review your connected tools before using untrusted projects.
- Saved DSH routes and Alibaba calls run in separate headless processes. Automatic conversations stay separate by endpoint. Qwen and GLM only join a panel when explicitly named.
- Claude's `opus` and `sonnet` aliases follow Claude Code. You can still pass a full model ID or configure custom aliases.
- Updated shared skills, client examples and the fresh-install checks for model discovery, routing options and permissions.

### Upgrading from 0.4.0

- Restart your MCP clients after installing. If you customized `agents.config.json`, compare it with `agents.config.json.new` and merge the new DeepSeek `dynamicRoutes` and `alibaba` settings, Qwen and GLM entries, and updated Antigravity and Claude settings. Review any `.new` files alongside customized skills.
- For the Alibaba shortcuts, use your saved DSH credential or set `ALIBABA_DEEPSEEK_API_KEY` in the environment that starts the hub. For other saved providers, configure credentials in DSH. Use `list_models` to check which routes are available.

## 0.4.0 (2026-12-16)

This version is about searching code. Agents find the right place with fewer calls and read much less text to get there, which saves tokens. The Gemini reader also no longer stops halfway through a long question.

### New

- **`text_search`** finds an exact piece of text or a regular expression in your files as they are right now. Results are grouped by file and by the function they are in, with code before tests and docs.
- **`file_outline`** lists the functions and classes in a file with their line numbers, so an agent can see what is in a long file without reading it.
- **`symbol_context`** shows one function together with what it calls, what calls it and how often tests call it. This used to take several calls.
- **`changed_symbols`** shows which functions changed since a git commit and who uses them. Functions that were removed but are still called come first. It needs Git 2.31 or newer, never writes to your repository, and does not run its hooks or filters.
- **Search tools work together.** Any location a tool prints, such as `src/app.js:10-24`, can be handed straight to the next tool.
- **Filters.** Searches can be limited to a folder or a kind of symbol, and can skip tests.
- **Read several functions at once.** `get_symbol_source` takes up to 10 names in one call, can return only the signatures, and can continue a long function from a given line.
- **Two more skills.** `agent-hub-use` teaches agents how to ask other agents and search code well. `agent-hub-development` is for working on Agent Hub itself. Like the other skills, their text is loaded only when a task needs it.

### Changed

- **The Gemini reader has no step limit.** It used to stop after 25 steps and answer from what it had read so far. It now reads until it has an answer. The call's timeout and your monthly spending cap still stop it, and it then returns an error instead of a partial answer, so give large reviews a longer `timeout_sec`.
- **Results say what they found.** Search results show the function next to the line numbers, and can include the source of the best match.
- **Shorter caller lists.** `find_callers`, `find_references` and `impact_analysis` group results by file and function. In one test on Agent Hub's own code, the same answer went from 1,731 to 419 characters.
- **Better ranking in `hybrid_search`.** It matches whole words in names instead of any run of letters, and lists code before tests and docs unless you ask about those. It returns 10 results by default instead of 20.
- **Meaning search is exact in most projects.** It compares your question with every stored passage, and only approximates from 50,000 passages. It used to approximate from 512.
- **Faster repeat searches on Windows.** The hub watches the project folder and skips checking every file when nothing changed. In a project of about 150 files, asking for callers again went from about 600 ms to about 12 ms.
- **Less work after an edit.** Meaning search reuses what it stored for code that only moved to other lines.

### Fixed

- **Wrong callers.** A call like `list.push()` was reported as a call to your own `Queue.push()`. Calls that match by name only are now marked with `?`, so you can tell them from certain ones.
- **Unclear Gemini errors.** A Gemini call that ran out of time now says so and after how many seconds, and is logged as timed out instead of failed.

### Upgrading from 0.3.0

- Choose **Apply update** in the manager or run `agent-hub update`, then restart your agent apps.
- You do not need to set anything up again. Each project is read again once, the first time you search it. With meaning search on, that first time takes longer because its data is rebuilt.
- If you edited `agents.config.json`, your file is kept and the new one is saved next to it as `agents.config.json.new`. Copy the four new tool names from it, or Claude helpers may not be able to use them. A `maxSteps` setting for Gemini is ignored now.
- The [update guide](https://github.com/when27/agent-hub/blob/main/docs/update-manager.md) covers repair and rollback. New to Agent Hub? Start with the [README](https://github.com/when27/agent-hub#install).

## 0.3.0 (2026-12-16)

### New

- **Clean up old files.** After an install or update, the manager offers to remove old private copies of Node.js, leftover staging folders, temporary update files and duplicate model backups. It shows the files and their sizes first, and keeping them is the default.
- Choose **Clean up old files** in the manager or run `agent-hub cleanup` at any time. `agent-hub cleanup --dry-run` only shows the list. Unattended commands never delete anything.
- Files still needed for running, recovery or rollback are never offered.

## 0.2.1 (2026-12-16)

The first published version with updates in place. Version 0.2.0 was not published, so its changes are listed here.

### New

- **Update without a new download.** Choose **Apply update** in the manager or run `agent-hub update`. The hub downloads the newest release, checks it against the checksum from GitHub and installs it over the old version.
- Your settings, keys, indexes, models and edited skills are kept. If a release changes a settings or skill file you edited, the new version is saved next to it with `.new` at the end.
- An interrupted update can be continued by running `agent-hub update` again. `agent-hub repair` finishes a setup that did not complete.
- Agent Hub now has a license: MIT.

### Changed

- The README is much shorter. The details moved to separate pages in `docs/`.

### Upgrading from 0.1.0

- Run the new launcher or the PowerShell command once, over your existing installation. Later updates work from the manager.

## 0.1.0 (2026-12-16)

The first release.

- **Ask another agent.** Claude Code, Codex, Antigravity and DeepSeek Harness can ask each other for help, each on its own subscription. A Gemini reader with a monthly spending cap can read code.
- **Ask several at once.** A panel puts the answers of several agents side by side.
- **Safe by default.** Questions and reviews can run read-only, only one helper can edit a folder at a time, and helpers cannot call more helpers through the hub.
- **Search your code** by file name, symbol, keyword, meaning or callers, using an index that stays on your computer.
- **Share skills.** One folder of short guides that every agent can load when a task needs them.
- **One-step installer** for Windows, macOS and Linux. You do not need Node.js, Git or npm.
