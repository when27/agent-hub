# Change log

What is new, changed and fixed in each version of Agent Hub, newest first.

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
