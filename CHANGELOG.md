# Change log

What's new in each version of Agent Hub, newest first.

## 1.2.0 (2026-12-31)

If the Harness Hub window flickers on your Windows computer, this version is for you: it no longer draws through Vulkan first, the
most likely cause. The installer and the manager got a full check, with real installs instead of only tests. They now get back on
their feet by themselves after a run that was cut off, and tell you what went wrong. And your agents can find the tests that belong
to a change, run just those, and repeat a failure after a fix.

### New

- [Three tools for testing a change](docs/testing-tools.md), for Node's own test runner and for Cargo. `affected_tests` lists the
  tests that reach your changed files and says why, `run_tests` runs them, and `replay_failure` repeats one failure and tells you
  whether it is still the same. In Agent Hub itself, the default choice usually takes about 2% of the full suite's time,
  and it finds a test for 99.6% of the functions that any test runs. Helpers don't get these tools.
- `agent-hub doctor` tells you more: why the last install, update or repair failed, until one succeeds, and which graphics card
  and interface the Harness Hub window uses. If a window looks wrong, that one line helps to find out why.

### Changed

- On Windows, the Harness Hub window and the manager draw through Direct3D 12 first, then Vulkan, then OpenGL. If your graphics
  card can't do any of them, Windows draws the window itself. `WGPU_BACKEND` still picks one.
- `install`, `update`, `repair` and `uninstall` go on by themselves after a run that was cut off. Before, you had to run `repair`,
  which only took the half-done run back, and then start again.
- The manager shows what it's doing while it installs or repairs, not only during an update.
- When something goes wrong, the manager window tells you the reason. Before, it knew about 40 of them and answered everything else
  with "Update failed".
- In a developer checkout, `doctor` and the manager now warn you when the native files belong to another version, and name the
  command that builds new ones. Before, a new version number quietly switched you to the slower search and the browser window.

### Fixed

The Harness Hub window:

- It could flicker with black and white boxes on some Windows computers. Other programs built with the same graphics library do
  that through Vulkan, too, mostly on Intel graphics, and stopped when they left it. We haven't tried it on a computer that
  flickers yet. If yours still does, set `WGPU_BACKEND` to `gl`.

Installing and updating:

- A first install could fail at its last step and remove everything it had downloaded, because the new hub had only ten seconds
  to answer. On a slow or busy computer it needs more, so it now gets two minutes. If it can't start, you see its own error.
- One file that changed at the wrong moment could block `repair`, and with it every later install and update, for good. Such a
  file is now left alone and named.
- Damaged notes of the manager, or a damaged record of the installed files, no longer stop everything. They are written again.
  The advice to delete the app folder, which holds your settings, is gone.
- Downloads on a slow connection are no longer cut off after two minutes as long as something arrives, and npm gets a second try
  when the network or a virus scanner got in the way.
- `install.ps1` ignored `AGENT_HUB_NODE`. All launchers now use it, and say so when that Node.js is too old. The agent apps start
  the hub with it, too, so it no longer has to be on the `PATH`.
- Two hub folders on one computer could write the settings of the same agent app at the same moment.

Everything else:

- When you delete the hub's folder while an agent still uses the hub, the folder stays gone. Before, it came back with a single
  file in it, the counts of how often each tool was used.

### Upgrading

- Restart your agent apps, and close Harness Hub once and open it again.
- If you set `WGPU_BACKEND` to stop the flicker, you can remove it again. While it's set, the window doesn't try another way of
  drawing when that one fails.
- If your old version can't update itself, run the new launcher from
  [Releases](https://github.com/when27/agent-hub/releases/latest) once. It keeps your settings.

## 1.1.1 (2026-12-30)

This release fixes Harness Hub's in-app updater and shows live progress while an update runs. Background agent app updates no
longer block Agent Hub from updating itself, and clicking Update turns the button into a non-clickable progress bar instead of
sitting idle while you wonder if anything is happening.

### Changed

- Clicking **Update** in Harness Hub's sidebar or **Settings** page now replaces the button with a loading indicator, live stage
  label, percentage and progress bar (in both the native window and the browser page, including the folded sidebar). Repeat
  clicks, update checks and restarts wait until the update finishes.

### Fixed

- Background agent app updates (`clients update --due`) that start when Harness Hub opens used the same lock as Agent Hub
  itself, so clicking **Update** right after opening the window failed with "Another update is running." Agent app updates now
  keep their own lock, stay out while Agent Hub is updating, and re-check your auto-update setting and connected apps before
  each app.
- Harness Hub no longer restarts into the same old version when an update hits a warning, finds no published release, or is
  already up to date. It only restarts after a new release package or Git fast-forward is confirmed, and shows any warning
  clearly instead.
- Update reconciliation waits for a timed-out phase process to stop before rolling back, and late progress messages after an
  update ends can no longer leave the progress bar stuck on screen.

### Upgrading

- Restart your agent apps, and close Harness Hub once and open it again.
- If you're updating from version `1.1.0` or earlier and clicking **Update** says another update is running, wait a minute for
  the background agent app check to finish or run `agent-hub update` in a terminal once.

## 1.1.0 (2026-12-29)

This version is a big clean-up and a smoother look for Harness Hub. We read every part of Agent Hub again, fixed what turned up,
and removed code that nothing used. Long lists in Harness Hub can be folded away now, and on Windows the native window drops its
system title bar for a single seamless header. Harness Hub also integrates Reverse Engineer Anything (REA), adds model search,
custom model typing, provider icons and a page refresh button, and brings a new Indexes page where you can fly through your
project indexes in 3D.

### New

- **Reverse Engineer Anything (REA)** (created by **morluto and contributors**, MIT License) is now integrated as an optional
  tool in Harness Hub's **REA** page, **Manage Agent Hub**, `agent-hub doctor` and `agent-hub rea`. Install exact versions in
  `local/rea/versions/`, enable daily background updates, roll back to the previous working version, remove only hub-managed
  registrations, or run read-only file identification with hash-keyed caching. Nothing contacts npm while REA is off.
- **Presets & Pipeline** now lets you search models or type any specific model ID directly (with automatic agent detection,
  agent chips, effort selection for custom models and a **Copy preset** button).
- **Indexes** is a new page in Harness Hub. It lists every project that your agents have indexed on this computer, with how much
  is in each index and how old it is. Open one and you see it as a map in 3D: each point is a piece of a file, and pieces about
  similar things lie close together. A line leads from the middle of the project to every one of them, and lines that go the same
  way run together like a cable. Click a point to see what it is and what comes closest. You can turn, zoom and move the map with
  a mouse, two fingers on a trackpad, a touchscreen, the keyboard or the buttons on it.
- **Provider icons** now appear next to models in Presets, on Canvas cards and in the Details panel, so you see at a glance where
  each model comes from. They are the real logos of DeepSeek, Claude, Gemini, OpenAI, Qwen, Z.ai (GLM), Antigravity, Ollama and
  LM Studio.
- A **Refresh** button (`R`) in Harness Hub's top bar refreshes the active page on demand.

### Changed

- On Windows, Harness Hub and Agent Hub Manager no longer draw a separate system title bar. Minimize, Maximize/Restore and Close
  now sit cleanly on the right of the 52 px header. Drag the window by any empty header space, page title or the Harness Hub brand,
  double-click to maximize or restore, and resize from any edge or corner.
- The header bar runs seamlessly across the sidebar and main toolbar, with soft dividers between toolbar groups when wide. The
  Refresh button hides on the Terminal page, where it has nothing to reload.
- The lists of **Skills** and **Tools** in Harness Hub are easier to read. Titles stand out from what is below them, and a click
  on a title folds its list away. A skill with topics has an arrow that does the same.
- Your chats and helpers now hear that they should begin with the index. A new session knows nothing about your project yet, so
  that's when one search by meaning saves the most reading.
- A helper's card no longer has a row of short bars beside its steps. They looked like progress but were full after six steps, and
  nobody knows beforehand how many steps a job takes. The number of steps and the time are still there.

### Fixed

Your private files:

- Files that hold keys, such as `.npmrc`, `server.key` or `cert.pem`, could end up in the undo copies of the history and in the
  changes a reviewer gets to see. The same went for a file such as `config.env` after you gave it a harmless name. They're left
  out now.
- `agent-hub history remove` left copies of your files behind. Now they go with the call.

Installing and updating:

- On a computer that never had Agent Hub, the setup page could stop with "Cannot find package 'yaml'" instead of opening.
- After an installation or an update that was cut off at a bad moment, for example by a power cut, every later one could be
  refused. The next one now simply starts over.
- A settings file saved with Windows Notepad could stop an update, switch off the settings of your projects, or make the
  manager show the wrong state.

Helpers:

- An answer could be lost on Windows when a virus scanner held one of the hub's small files for a moment.
- When a helper was done but had left a program running, the hub waited until the time limit and then said that the helper had
  run out of time.
- Models that you saved in DeepSeek Harness were sometimes offered but refused when a chat used them.
- A preset could tell your chats to ask a reader that you had switched off. It names one that is on.
- Helpers could still change your presets or switch on `serve` at login through the command line. Only you can.
- Notifications that didn't get through at once weren't tried again when a command ended quickly.
- In runs of parts, an empty report from the merger could count as a finished merge without a test. A run whose landing stopped
  halfway can be ended now: `agent-hub parts end ID --discard` puts your files back first.

Reading and searching files:

- A small file made to cause trouble could keep the hub busy for half a minute or fill its memory. PDF, 7-Zip, tar, JSON lines,
  table and WebAssembly files all have firm limits now.
- One damaged font no longer hides the text of the whole page of a PDF.
- When you rename a file and remove a function from it, `changed_symbols` also finds the callers that use the new name.

Harness Hub:

- Zooming with many cards on the canvas made the view jump.
- Saving a template with many roles failed because it was too long.
- A skill you were still writing could disappear: when its file was removed elsewhere, or when it only had a name so far. The
  window keeps it, or asks.
- In the native window, a failed **Clear** says so, the wheel works above the small overview map, Escape on another page leaves
  the canvas alone, and closing a maximized or fullscreen window keeps your last normal window size instead of saving the full
  monitor rectangle.

### Upgrading

- Restart your agent apps, and close Harness Hub once and open it again.
- If you use the history and had such private files in a project, `agent-hub history remove --all` deletes the old copies.

## 1.0.0 (2026-12-27)

This is version 1.0, and Harness Hub has a new look for it. It shows your agents as a team: every helper has a badge with its own
colour and picture, so you see who is working on what without reading. The window opens this way by itself, on your computer and
in the browser, and the manager matches it. It also has pages for your plugins, skills and tools now, and shows which skills and
tools your agents really use.

### New

- Each card has a badge for its role and says in the same corner how the work is going. A chat shows its crew: one small
  badge per helper, with a mark for working, done or failed. Click one to open that helper. The sidebar shows the same crews.
- When you zoom out, cards show less but stay readable: first badge, status and title, then only the badge. Point at one to
  see its name.
- A helper's card has a short bar for each step, and the blue one is the step it's on.
- **Presets & Pipeline** shows None, Low, Medium and High as teams, and one list of who does what with which model. A badge that
  stands for several helpers has their number in the same frame, such as ×6. See
  [the guide](docs/pipeline.md#presets-and-runs-in-harness-hub).
- **Plugins** lists the plugins of Agent Hub and of your agent apps in one place, says what each one adds, and marks the apps
  that aren't open.
- **Skills** shows every skill as a file you can read and change. Drop Markdown files on the page to add skills of your own.
  They stay on this computer, and your agents know them as `my-` and their name. The window asks before it closes with text
  you haven't saved.
- **Tools** explains every tool that the hub gives to your agents.
- Skills and Tools each have a leader board that shows how often your chats and helpers used every one, and which ones nobody
  used. It counts from the day you update, and keeps names and numbers only. See
  [Plugins, skills and tools](docs/agents.md#plugins-skills-and-tools).
- A plugin can have 50 skills instead of 20.

### Changed

- The new look takes the place of the old one, and there is no switch back. Your settings and chats stay as they are.
- The small map only appears when some cards are out of view. Before, it was always there.
- Search and roles are in a bar above the canvas, and the numbers of working, done and failed cards in a bar below it. Nothing
  covers your cards anymore. You only see the roles that are there.
- The details, the settings, the change log, the terminal and the manager have the same style as the canvas now. You can do
  everything there that you could before.
- The window moves a little when something happens, such as when a helper joins or finishes. If you've asked your system for less
  motion, it stays still.

### Fixed

- A setting could jump back to its old value for a moment when you changed two at almost the same time.
- When a setting couldn't be saved, the page in the browser went back to its own old value, even if you had changed it in another
  window since. Now it shows what is really saved.
- On macOS and Linux, starting the launcher several times at once could, very rarely, set up Node.js twice at the same time. This
  took an earlier launcher that was stopped halfway.

### Upgrading

- Close Harness Hub once and open it again to see the new look.
- Restart your agent apps too. Only then do they start to count skills and tools.

## 0.11.0 (2026-12-25)

This version can take the walking off your agent: it splits a task once, and the hub passes every part through audit, merge
and tests by itself. It also makes it quicker to tidy up the canvas in Harness Hub, and shows what your helpers cost you in
tokens. And we went through the list of [known gaps](docs/known-gaps.md) and closed what we could: the Harness Hub app now
comes to macOS and Linux, `agent-hub serve` can start with your computer, your agents can read PDFs, and read-only really
means read-only.

### New

- [Runs of parts](docs/pipeline.md#runs-of-parts): several workers build at the same time, each in its own copy of your
  project. Whatever is finished goes through the auditor, its fixes and the merge on its own, one part at a time, and the
  debloater looks at the whole at the end. Your agent answers questions, checks the result and brings it into your project
  as uncommitted changes. It's switched off: set `"workerChain": { "enabled": true }` in `agents.config.json` to try it. For
  small parts your agent is quicker without it, see [our comparison](docs/pipeline.md#is-it-worth-switching-on).
- `agent-hub parts` lists your runs of parts, and you can continue, land or end one in a terminal, without a chat. Runs also
  work with submodules, with other repositories inside the project, and with a sparse checkout.
- You can save how a project is tested, with `agent-hub workspaces set NAME testCommand "npm test"`. The hub then runs the
  tests of such a run itself. Only you can save a command, in a terminal. See
  [Test commands](docs/projects-and-remotes.md#test-commands).
- Right-click the empty canvas to close all cards at once, or to clear only the finished helpers of one role, such as the
  readers. You can also clear chats that are closed. Pinned cards stay, and nothing that's running is stopped. See
  [the right-click menu](docs/agents.md#the-right-click-menu).
- A new shared skill, `skill-writing`, tells your agents how to write a good skill and to always put it in Agent Hub, so
  every agent gets it and not just one. Notes about a single project go into a [plugin](docs/plugins.md).
- `agent-hub stats` now shows how many tokens your helpers used, in total and per agent: new input, input from a cache, and
  output. It counts from now on, so older calls have no numbers, and says how many calls reported theirs.
  DeepSeek reports none while it runs as a worker. See [the limits](docs/known-gaps.md).
- Helpers can have the role `merger` now, for putting the finished work of several workers together: it solves conflicts, runs
  the tests and never drops work to get a pass. A rule that stops workers from editing also stops the merger. See
  [the roles](docs/agents.md#roles-and-handoffs).
- `agent-hub triggers add ... --catch-up` makes up for a scheduled job that you missed because your computer was off. You get
  one job, not one for every missed night. See [missed times](docs/automation.md#missed-times).
- `agent-hub doctor --provider ollama` (or `lmstudio`) prints a ready entry for DeepSeek Harness, so you no longer have to
  write one by hand to use your own local models. Add `--add` and the hub writes it for you, keeps everything else in the
  file, and `agent-hub rollback` undoes it. See
  [the model list](docs/configuration.md#deepseek-harness-model-discovery).
- The [Harness Hub app](docs/update-manager.md#harness-hub-app) isn't only for Windows anymore. On a Mac you can add it to your
  Applications folder, on Linux to your app menu, from the manager or with `agent-hub app install`. We could only test this
  with automatic checks, so tell us if something looks wrong on yours.
- `agent-hub serve autostart on` starts `serve` when you log in, so your triggers and the work queue run without an open
  terminal. See [Start with the computer](docs/automation.md#start-with-the-computer).
- The terminal in the Harness Hub window has tabs, up to eight. Switch with Ctrl+Tab and open one with Ctrl+Shift+T. You can
  choose how many lines it keeps, up to 20,000, and more programs understand your mouse in it. See
  [the terminal](docs/agents.md#the-terminal).
- Your agents can read the text of a PDF, page by page, also with Greek, Cyrillic and mathematical letters. They can look into
  7-Zip archives too. Of RAR archives they see the list of files, and those that were stored without compression. See
  [the file types](docs/file-parsers.md).
- Search now finds the functions in your shell scripts and who calls them. Before, a script was only cut into pieces of 48
  lines. It also follows the files that a shell or PowerShell script loads, still finds the functions of a script with a mistake in
  it, and connects comments to the code below them in more languages.
- Want to keep more variables away from helpers? Name them in `hideFromHelpers`, for example `"*_SECRET"`. See
  [the settings](docs/configuration.md).
- `agent-hub doctor` warns you when the hub lies in a folder that OneDrive, Dropbox, Google Drive, iCloud Drive or Nextcloud
  uploads, because your Gemini key would go along.

### Changed

- When you've closed every card, the empty canvas tells you how to bring them back instead of "Waiting for a harness".
- The [review check](docs/pipeline.md#review-check) asks more calmly. It now tells your agent first that it can skip the
  review when you said so, and only then which calls to make. When it asks hasn't changed.
- Helpers no longer see the secrets of your connections and web hooks, which the hub used to pass on with the rest of its
  environment. Only an agent's own key, such as `OPENAI_API_KEY`, stays visible to it.
- A read-only helper no longer gets the MCP servers that you added to Codex, Antigravity or DeepSeek Harness, because nobody can
  know whether their tools write. The same goes for editing helpers whose `delete` or `network` gate is closed. See
  [Read-only calls](docs/agents.md#read-only-calls).
- Agent apps that you installed with pnpm, Bun or Volta are kept up to date now, with that same manager. Before, they were left
  alone.
- An editing call that starts above one of your workspaces now follows the gates of that workspace too.
- A web hook request can start its job only once, also after a restart of `serve`. So GitHub's **Redeliver** button does nothing
  for a delivery that already worked. Use `agent-hub triggers test NAME` instead.

### Fixed

- **Add to Start menu** failed on Windows when your user name has letters that the computer's own language doesn't use, such as a
  Chinese name on an English Windows. It works now.
- The manager refuses to change a settings file that isn't saved as UTF-8. Before, letters such as `é` in it could turn into
  question marks.
- A damaged file with UTF-16 text could end the whole hub, because of a mistake in Node.js 24.18. The hub now avoids it.
- In the Harness Hub window, a right-click on the text in the middle of an empty canvas did nothing. It opens the menu now.
- Right-clicking in Harness Hub no longer highlights the first item of the menu until you point at it or use the arrow keys.
- If you start the launcher twice at the same moment on Windows, the second one now waits for the first, where it could sometimes
  stop with "Cannot update install.lock".
- Launchers or installers started at the same moment could rarely install at once, mostly after an installation that had
  crashed. Now one goes first and the others wait.
- When the hub was killed, for example in Task Manager, its helpers kept running and using your quota. They're stopped now.
- Skill hooks work on Windows when a folder name has an apostrophe, spaces, `&` or `^` in it.
- When a `.gitignore` above your project counted, helpers weren't told about files that are new since the last index. They are
  now.
- `agent-hub cleanup` also finds the temporary browser profile that a killed Harness Hub window left behind.
- A key that arrived in two pieces in a helper's output could show in Harness Hub and in the history. It's masked now.
- Two programs that saved Harness Hub settings at the same moment could undo each other's change.
- One folder that you may not open could stop the search of a whole project. It's left out now, and the search tells you
  that something is missing.
- Search sees the calls inside `$( ... )` in PowerShell strings.
- The notes of a blind review could lie inside your project before all of them were in, when the project was the hub's own
  folder. They wait outside it now.
- The manager's key no longer appears in the address that your browser is started with, where other accounts on the same
  computer could see it.

### Upgrading

- Update with the manager, or run `npm run setup:skills` in a checkout. Then restart your apps and the Harness Hub window.
- The first time you open a project that has an index, the hub reads its code once more. That takes a little longer, and
  you don't have to do anything.
- Did a read-only helper use an MCP server that you added yourself? It doesn't get that one anymore. Let your main agent
  ask the server and pass on what the helper needs.

## 0.10.0 (2026-12-23)

This version is about seeing what is going on, and about not having to look after things yourself. The canvas in Harness Hub
now shows only your work, with chats you can tell apart. The hub keeps your agents' programs up to date, and your agents
stick to the preset you picked.

### New

- Right-click a card in Harness Hub to pin it, highlight it in a colour, update its app, copy its details or close it.
  A pinned card stays where you put it, even when you arrange or clear. Closing only takes the card away: your chats,
  helpers and programs keep running. See [the right-click menu](docs/agents.md#the-right-click-menu).
- Your agents now learn what the hub is for, not just which tools it has: when a search tool beats reading whole files, and
  when a reader, a worker or an auditor pays off. While you have a preset selected, Claude Code and Codex remind an agent
  that searched and read six times in a row without the hub.
- The [README](README.md) now starts with a picture, so you can see at a glance what the hub does.
- The cards of your chats and running helpers now say which program runs them, such as `Claude Code · 5204`, and whether
  that app holds more of your chats. See [What the cards tell you](docs/agents.md#what-the-cards-tell-you).
- Your agent apps stay up to date by themselves. When Harness Hub opens, it updates the command-line programs of the agents
  you connected. One that you're using gets its turn when you close it. **Settings** shows what the last check did. See
  [Update the agent apps by themselves](docs/update-manager.md#update-the-agent-apps-by-themselves).
- Your agents follow the Low or Medium preset on their own. Choosing one counts as your permission, so they stop asking.
  After changing code they call the auditor, fix what it found and then call the debloater. What you say in the chat
  still wins. See [What the agent is told](docs/pipeline.md#what-the-agent-is-told).
- If an agent changed code under Low or Medium and forgets the audit or the debloat step, the hub sends it back once
  with the call it missed. Small edits, documentation and lock files don't count. To turn this off, set
  `"reviewCheck": false` in `agents.config.json`. See [Review check](docs/pipeline.md#review-check).
- Reviewers now see what changed. A call with `role: "auditor"` or `"debloater"` carries the diff of the folder,
  including commits made since the work began. Before, a read-only helper that can't run commands, such as Antigravity,
  only saw the finished files.
- A chat's card in Harness Hub tells you whether its audit and debloat steps are done, missing or skipped.

### Changed

- AI programs no longer have cards of their own on the canvas. With a few apps open, they took more room than your chats. A
  program is now named on the cards it runs, and the rest, such as Cursor or Ollama, are a short list in the sidebar:
  [Other AI programs](docs/agents.md#other-ai-programs). The tabs above the canvas, the **Processes** filter and **Show on
  canvas** are gone, because there is nothing left for them to do.
- A chat's card is named after your last prompt instead of "The Architect", so you can tell your chats apart.
- Cards are smaller. Model, effort and access share one line, and a helper names its folder only when it differs from the
  chat's. More cards fit in the window at a readable size.
- Updating the agent apps by themselves used to be off until you turned it on, and ran once a day. It's now on until you
  turn it off, and runs each time Harness Hub opens, at most once an hour.
- Agents used to get two answers to "which helper should I ask?": the preset you picked and a general table. Under Low and
  Medium they now only see the preset, and it says more clearly when to split work and when to ask the reader.
- `agent-hub clients update claude --due` updates that app now, or as soon as you close it.
- A quiet chat no longer says "Process closed" while its app is still open. It now says "Chat closed · app still open",
  or "Chat closed" when the app is gone too.
- The presets say "Opus" instead of "Opus 5.5", because they use whatever Opus your Claude Code has.
- The guides, the README and this change log are rewritten in plainer words. The facts are the same.
- The call log also notes the role, preset and chat of a call, and how many changed files a reviewer was given.

### Fixed

- Agent programs that came from npm were never updated. They now are, with npm itself. If a new version doesn't work, the
  hub puts the old one back, and a `claude` command that npm 12 left half installed gets repaired.
- An open desktop app, such as Claude or Codex, kept the separate command-line program from being updated. It no longer
  does.
- New Claude models were missing from the menus in **Presets & Pipeline**. The hub only asked your `claude` command, and
  that one can be older than the Claude app. Now it asks the app's own copy too, adds the models your command doesn't
  know yet, and tells you when the command is behind.
- The **Changelog** page in Harness Hub broke longer points into pieces.
- In Claude Code, a changed preset only took effect one message late.
- When you had picked the agent you're chatting with as auditor or debloater, the preset told it to call itself, which
  the hub doesn't allow. It's now told to do that step on its own.

### Upgrading

- Update with the manager, or run `npm run setup:skills` in a checkout, so that the hooks are registered again. Then
  restart your apps and the Harness Hub window.
- In Codex, open `/hooks` once more and trust the SessionStart, UserPromptSubmit, PostToolUse and Stop hooks. Until you
  do, the review check and the reminder stay off there.
- Don't want automatic updates of your agent apps? Clear **Update the agent apps when Harness Hub opens** in the manager, or
  run `agent-hub autoupdate off`. If you had turned them off before, they stay off.

## 0.9.1 (2026-12-22)

A tidy-up release. We went through the whole program looking for bugs and slow spots, and this is what we found.

### Changed

- Search is faster in large projects. On Windows, listing a project's files is about six times as fast, so a refresh takes
  about a third less time. Helpers there now watch their folder and only compare it with the index after something
  changed. On our test computer, `find_symbol` and `file_outline` answer in about 10 ms instead of 400 ms.
- Scoring names in `hybrid_search` takes a third of the time it did.
- The hub does less in the background. A new chat only looks for updates when the daily check is due, checking whether an
  agent is installed no longer starts a program, and the native window draws its dotted background with less work.
- If you ask `find_symbol` for a kind of symbol that doesn't exist, it now tells you which kinds there are.

### Fixed

- On Windows, a project with its own `codex.cmd`, `ssh.exe` or similar could have it started in place of the real one. The
  hub now starts agents and remotes by their full path.
- Harness Hub: a helper that went quiet and came back no longer stays "stopped" on the page. The end of a chat's last call
  isn't lost any more when the window was away for a moment, and a very large update no longer leaves a gap in a helper's
  steps. A setting that couldn't be saved goes back to what it was.
- Helper calls: very long output is now stopped instead of ending the whole hub. A Codex turn without an answer is reported
  as such. An agent whose output the hub couldn't read is no longer taken for one that did nothing. Panels refuse a time
  limit they can't use, and other files in the `locks` folder no longer take up a place for a call.
- Two `agent-hub serve` that start together no longer both run the triggers. A file that Windows holds for a moment no
  longer costs you a job or the state of your triggers. Notifications also accept a time limit such as 1.2345 seconds.
- Search: deeply nested code no longer stops the JavaScript reader, and a file that can't be opened no longer ends the whole
  search. `file_outline` puts members that share a line next to each other. `changed_symbols` tells you when it didn't
  look at every changed file.
- `inspect_file` no longer mistakes long Chinese, Japanese or emoji texts for binary files, and it reads UTF-16 in both byte
  orders.
- Installing and updating: settings files that start with a byte order mark are accepted, and so are other ways to write an
  empty DeepSeek profile. A crash can't leave a lock behind that blocks every later update. A folder name that hook
  commands can't hold only stops the agents that need such a command. If removing the Start menu app fails because one of
  its files is in use, you can try again.
- Worker folders in a preset that differ only in upper and lower case now count as the same folder on macOS too.
- The guide had the wrong address for canceling a job. It's `DELETE /v1/work/ID`. It now also says which addresses may use
  plain `http`, and how to put back a job that a closed chat still holds.

### Upgrading

- Restart your apps and the Harness Hub window so that they load the new version.

## 0.9.0 (2026-12-22)

The big one. Other programs can now give your agents work, jobs can start by themselves, and you can look back at what
happened and undo it. Harness Hub also got a terminal and a place in the Start menu.

### New

Working with other programs:

- With the **work queue**, programs on this computer can hand jobs to your agents through `agent-hub serve` (`/v1/work`) or
  `agent-hub work add`, and pick up the answers there. A job that names an agent is answered read-only. One that names
  nobody waits until a chat takes it. See [Work queue](docs/automation.md#work-queue).
- **Triggers** start a job at set times, after files changed, after a branch moved, or when GitHub or another program sends
  a signed web hook. They run while `agent-hub serve` is open. See [Triggers](docs/automation.md#triggers).
- **Connections** let your chats call a program you choose, within the paths you allow. The hub can also message Slack,
  Discord or your own program when a job is done. Keys stay in environment variables. Set them up with
  `agent-hub connections`. See [Connections](docs/automation.md#connections).
- `agent-hub serve` also answers programs that speak the OpenAI format. It listens on this computer only, needs a key and
  is always read-only. See [OpenAI-compatible endpoint](docs/openai-endpoint.md).

Working in more places:

- **Workspaces** give a project folder its own default models, limits and approval gates. `agent-hub workspaces run` asks
  one question in several projects at once. See [Workspaces](docs/projects-and-remotes.md#workspaces).
- **Remotes** let you ask the Agent Hub on another computer, over `ssh`, in WSL or in a container, with
  `agent-hub remotes ask`. Nothing is opened to the network. See [Remotes](docs/projects-and-remotes.md#remotes).

Looking back and looking inside:

- **History** keeps your helper calls, so you can compare two of them, ask one again with another agent, or put back the
  files that a call changed. It's off until you run `agent-hub history on`. See [History](docs/history.md).
- `inspect_file` and `agent-hub inspect` show what is inside archives, Office files, databases, programs, media and game
  files such as Unreal and Quake PAK, Unity bundles, Valve VPK and Doom WAD. They only read. See
  [Looking inside other files](docs/file-parsers.md).
- `agent-hub stats --computer` counts the tool calls in the chat logs of Claude Code, Codex, Antigravity and DeepSeek
  Harness on this computer. It only looks at names, and nothing is stored or sent.

Harness Hub:

- Harness Hub is now in the Windows Start menu. Choose **Add to Start menu** in the manager or run `agent-hub app install`,
  then pin it to the taskbar if you like. The window that opens with your first chat uses the same button. **Manage Agent
  Hub** in its sidebar opens the manager in its own window. If Harness Hub can't start, the entry opens the manager so
  that you can repair it.
- The native window has a **Terminal** page with your own shell. Programs keep running while you look at another page, and
  the window asks before it restarts or updates with a terminal open.
- The canvas follows the shape of your window: chats and helpers sit side by side in a wide one and below each other in a
  narrow one. They stay where they are until another arrangement is clearly better, and selecting a node never moves
  them. The automatic view keeps them clear of the small map and the status bar.

Presets and helpers:

- Every preset now ends with a **debloater**. It reads the finished work after the auditor and looks for dead code,
  duplication and repeated work. In a High run, an approved verdict moves on to a new **Debloat** step.
  `pipeline {"action":"submit_debloat"}` records it and clears the push, and asks for passing checks when the step changed
  files. You can pick another agent for the **Debloater** role in Presets & Pipeline.
- Start from one of five ready-made presets, on the Presets & Pipeline page or with `presets import template:ID`.
  `presets preview` shows who would run, and `presets import` also takes an `https` link.
- Fallback agents step in when another one has reached its limit, is overloaded, or isn't signed in or installed. The
  answer says who gave it. An editing call only moves when the first agent hadn't started its work and no earlier
  conversation is needed. They're off until you set `readOnlyFallback` or `editFallback` in `agents.config.json`. See
  [Fallback agents](docs/configuration.md#fallback-agents).
- `approvalGates` can now keep editing helpers from deleting files (`delete`), using the network (`network`) or contacting
  Git servers (`push`). It's a guard rail, not a sandbox. See [Approval gates](docs/configuration.md#approval-gates).
- A dry run also tells you roughly how many tokens a call starts with, which files the task names, and which actions are
  switched off.

Skills and plugins:

- A **plugin** is a folder with skills, roles, file formats and presets that you can add and share. It holds no code, and
  when its content changes it stays off until you enable it again. See [Plugins](docs/plugins.md).
- The new `language-notes` skill has a short page for each of 14 languages. An agent loads only the page it needs, for
  example with `get_skills {"names":["language-notes/rust"]}`.
- There's a new `debloating` skill, and `programming-principles`, `testing` and `auditing` are stronger. `testing` now says
  when and how to use fuzz, property-based, mutation, fault injection and ten other kinds of tests.

Installing and updating:

- An update no longer leaves you with an `agents.config.json.new` to compare. It joins your changes with the new version's
  settings. Your values win, and your old file is kept.
- `agent-hub clients update [ID...]` updates the agent command-line tools you have installed. Add `--dry-run` to see the
  commands first. `agent-hub autoupdate on` does it once a day when Harness Hub opens, and leaves open apps alone. That
  one is off by default.
- `agent-hub doctor` checks more things, among them Ollama and LM Studio with the models they offer. `agent-hub cleanup`
  also offers old temporary folders that stopped helpers left behind.

### Changed

- The Start menu entry **Agent Hub Manager** from 0.8.0 becomes **Harness Hub** with the first update or repair. If you
  pinned Agent Hub Manager, it keeps working and opens the manager.
- The preset guide that every chat gets names each role's actual route, such as `claude / opus (xhigh)`, instead of the
  label you gave it.
- Panel answers and the prompt of the blind billboard review now use headings with a random mark. That way, text in an
  answer or a diff can't pass for another section. [Prompt safety](docs/prompt-safety.md) lists everything the hub puts
  into prompts.
- In a new High run, `submit_verdict` with `approve_push` leads to `debloat` instead of `ready_to_push`. Runs that were
  already started keep the old order.

### Fixed

- The tests of the native search addon no longer leave folders in the temporary folder on Windows.
- A High run that is already cleared for the push no longer accepts another verdict (`RUN_COMPLETED`). To change and review
  it again, start a patch cycle.

### Upgrading

- Restart your agent apps and the Harness Hub window after updating.
- If you edited `agents.config.json`, compare it with `agents.config.json.new` one last time after this update. From the
  next update on, the two are joined for you.

## 0.8.0 (2026-12-21)

Agent Hub learned to look around in this version. Harness Hub shows every AI program on your computer, new commands tell
you what is running and what your agents have been doing, and you can check a call or a preset before you spend any
quota on it.

### New

Harness Hub:

- Every AI program the hub finds on your computer gets its own card, in an **AI Processes** lane below your chats. A card
  shows the program's name, its process number, whether it's working, and how the hub knows it: `MCP native` for programs
  connected to the hub, `Foreign AI` for other known AI apps, and `Unknown` for programs that only match by name. When
  the hub can't see what a program is doing, it says so. You can look at the cards but not stop anything from there, and
  command lines and window titles are never shown.
- Tabs above the canvas (**All**, **MCP native**, **Foreign AI** and **Unknown**) choose which kinds you see, with a count
  for each. Click a tab for one kind, or tick its box or Ctrl+click to combine kinds. Your choice is remembered.
- Restarting the window no longer empties it. The hub keeps a small, short-lived note of your chats and programs, without
  prompts, transcripts, command lines or full paths. It holds at most 30 chats and 64 programs in 256 KiB, expires after
  30 minutes, and is deleted when you close the window normally.

The manager:

- The manager can be a Windows app of its own. Choose **Add to Start menu** or run `agent-hub app install`, and pin it to
  the taskbar if you like. It stays at the same place through updates, and `agent-hub app remove` takes it away.
- It can open together with your agent apps. Turn on **Open this manager when an agent app starts**, or run
  `agent-hub autolaunch on`. It opens once per start of Claude, Codex, DeepSeek or Antigravity, not once per chat, and
  not when it's already open. This is off until you turn it on.
- **Runtime variant** lets you choose between the browser window with JavaScript search and the native window with native
  search, or leave it on Auto. The manager shows which one is in use and why. `agent-hub variant auto|js|rust` does the
  same from a terminal. Restart your apps and the Harness Hub window afterwards.
- **Open terminal**, or `agent-hub terminal [--projects DIR]`, opens a terminal window in a folder you choose.

Helpers and roles:

- There are two new roles. A **Test Writer** adds focused tests for a change, or returns a test plan when it may not edit.
  A **Debloater** looks for dead code, duplication and needless complexity, and only reads unless you allow editing. Pass
  `role: "test-writer"` or `role: "debloater"`, or `--role` on the command line. A role never gives a helper more rights.
- Auditor, Test Writer and Debloater end their answer with a short, structured handoff, so that your main agent can pass
  each finding on without digging through text. See [Roles and handoffs](docs/agents.md#roles-and-handoffs).
- The `testing` and `auditing` skills start from what changed instead of scanning the whole repository, and `auditing` asks
  for evidence with every finding.
- Calls can run for up to 5400 seconds (90 minutes), and `wait_jobs` can wait as long. Progress notes show the time so far,
  the latest activity and how much time is left.
- You can decide who may edit. `approvalGates.edit` in `agents.config.json` sets `allow`, `confirm` or `deny`, for everyone
  or per role. `confirm` asks you, and works only in a terminal on your own computer. Calls from an agent app can't be
  confirmed, so they're refused. If the setting has a mistake in it, editing is refused until you fix it. See
  [Approval gates](docs/configuration.md#approval-gates).

Looking before you leap:

- `agent-hub ask <agent> "<task>" --dry-run` shows what a call would do: which agent, model, effort, role, access, skills,
  folder and time limit, and whether it's allowed. Nothing is started and nothing is written.
- `pipeline {"action":"preflight"}` checks whether every agent in your preset can be used, without starting any of them.
- `agent-hub presets export`, `validate` and `import` move your preset and its 12 roles to another computer as a small JSON
  file. Nothing is saved until you add `--apply`. See [Portable presets](docs/pipeline.md#portable-presets).

Looking back:

- `agent-hub status` shows what is running right now: the hub, its connections, the Harness Hub window, the manager and
  the helpers at work. `agent-hub gui status` shows only the manager. Both only look and change nothing. See
  [Status commands](docs/update-manager.md#status-commands).
- `agent-hub stats` adds up the calls in the hub's own log: how many, how they ended, how long they took and which kinds of
  tools the helpers used. Add `--since 7d` for the last week. It only knows calls that went through this hub, and it says
  so when it has no tool counts for a call.

### Changed

- AI programs moved from the sidebar onto the canvas. The sidebar keeps a count, a legend and a **Show on canvas** button.
  You can search the cards by name, process number, status and more. Fitting the canvas may now zoom out to 4% so that
  a lane of 64 cards fits, while zooming by hand still stops at 25%.
- The worker numbers in a preset are now a maximum: up to 2 for Low, up to 6 for Medium and High. Places that nobody needs
  stay `unassigned`, and a report for one is refused with `WORKER_UNASSIGNED`.
- You can choose the model of the Test Writer and the Debloater in **Preset Role Models**. By default both use DeepSeek
  through Alibaba. The Test Writer follows your worker choice unless you set it separately.
- The browser page saves settings one after the other, and finishes before a restart or update. A slow answer can't
  overwrite a newer choice any more.
- The app you're chatting in can now plan and judge a High run itself. The check used to block that, and now it warns.
- The `programming-principles` skill asks agents to remove the temporary files, copies and processes they made, and to
  check that they're really gone.

### Fixed

- AI programs get the right label on Windows. Programs with an unfamiliar AI name never showed up as `Unknown`, helpers
  started by the hub were labeled `Foreign AI`, the Codex desktop app wasn't recognized, and one Gemini window showed up as several
  cards.
- The hub looks for AI programs right after a restart instead of five seconds later. Chats and programs that were quiet for
  over 30 minutes but still open are no longer forgotten.
- **Open terminal** now really opens a window on Windows. It uses the system's own PowerShell, so a project folder can't
  slip in a program with the same name.
- `agent-hub ask` finds agents you installed after opening the terminal on Windows, and its progress lines no longer cover
  the approval question.
- A Gemini reviewer in the blind billboard keeps the model you chose. Starting a patch cycle no longer turns unused worker
  places into open work, and the reviewers keep their own answer format.
- The native window shows the start panel on an empty canvas and names the model a Test Writer takes over from the worker,
  as the browser page does. **Show on canvas** no longer covers the helper count, and fitting the canvas keeps the cards
  clear of the filter bar.
- Native search looks up its settings once for a series of calls instead of for every file.
- A saved preset is no longer overwritten by a late refresh, and a program that reuses an old process number is no longer
  taken for the one before it.

### Upgrading

- Restart your agent apps and the Harness Hub window. You don't need to change any settings, and no preset is chosen until
  you pick one.
- Test Writer and Debloater use Alibaba by default. If you want them, set up Alibaba or choose other agents for those roles.
  `pipeline {"action":"preflight"}` tells you whether your preset is ready.
- If you edited a skill, your copy stays. Compare it with the `.new` file next to it.
- Calls made before this version have no tool counts, so `agent-hub stats` lists them as missing.
- In a developer checkout, run `npm run build:native -- --install` before you add the manager to the Start menu.

## 0.7.1 (2026-12-20)

A small release that makes the new native parts faster, and fixes what could get lost when you close the window.

### Changed

- The Harness Hub window opens faster and uses less memory on Windows. With 12 helpers on a test computer, it was ready
  after about 150 ms instead of 265 ms, with about 139 MB of memory instead of 166 MB. It tries Vulkan first, then
  Direct3D 12, then OpenGL. To use only one of them, set `WGPU_BACKEND`, for example to `dx12` or `gl`.
- The first index of a project is faster with the native addon. On a busy development computer, this repository took about
  1.5 seconds, against 6.1 seconds without the addon (about 4×). The stored index is the same.
- Files with emoji use the fast word index too. Before, a single emoji sent the whole file to the slower JavaScript code.
  Your existing indexes stay as they are, and results don't change.

### Fixed

- Closing the window no longer loses a setting or the window's position when Harness Hub is slow to answer. The window used
  to save one thing at a time and give up after 5 seconds. Now it sends everything at once.
- On Windows, the hub no longer loses track of the window when another program reads its state file at the wrong moment.
- Four rare characters (U+A7DD, U+A7E2, U+AB6C and U+AB6D) gave different words with and without the addon, so a
  search could miss them. Now both agree.

### Upgrading from 0.7.0

- The search addon of 0.7.0 doesn't work with this version. The installer and `agent-hub repair` fetch the matching one. In
  a developer checkout, run `npm run build:native -- --install`. Until then, search uses the JavaScript code.
- Restart your agent apps so that they load the new hub code.

## 0.7.0 (2026-12-20)

Harness Hub gets a window of its own, and searching gets a lot faster. Both come from new native programs that the
installer adds for you.

### New

- Harness Hub no longer needs a browser. Its own window shows the same tree, inspector and settings. The title shows how
  many helpers are running, and the bracket keys in the inspector move between members of the same panel. If the window
  can't start, the browser opens as before. To keep using the browser, set `"renderer": "browser"` under `harnessHub` in
  `agents.config.json`. See [Native files](docs/development.md#native-files).
- Indexing and searching are faster. A first index of this repository took 1.7 seconds instead of 4.8. Searches follow the
  same rules, limits and ignore files as before, and the JavaScript code still does the work where the native addon is
  missing.
- The installer fetches these native files for you, for Windows, macOS and Linux on x64 and arm64 (about 9 MB on Windows
  x64). It checks the download, starts both programs once as a test, and puts them in
  `~/.agent-hub/app/native/<version>/`. If something fails, it says so and Agent Hub works as before.
  `agent-hub repair` tries again, and `AGENT_HUB_NATIVE=0` turns the native files off.

### Upgrading from 0.6.0

- Restart your agent apps after installing. Settings need no changes.
- The first search in each project reads its files once more, because symbols are stored a little differently. Stored
  meaning-search data is kept.
- The native files need macOS 13.5 or newer, or glibc 2.28 or newer on Linux. Elsewhere you keep the browser window and the
  JavaScript search.

## 0.6.0 (2026-12-19)

You can now watch your agents work. This is the first version with Harness Hub, a window that draws your chats and their
helpers as a tree.

### New

- **Harness Hub** opens when you prompt Claude Code, Codex, Antigravity or DeepSeek Harness. Each chat is a node called the
  architect, with its model, effort and folder. Every helper it asks appears below it, with its status and what it's
  doing. Drag the nodes, zoom, and click one to read its prompt, its steps as they happen and its answer. See
  [Harness Hub](docs/agents.md#harness-hub).
- The window stays until you close it, or until ten seconds after all your harnesses are closed. If you close it, it stays
  closed for that chat and opens again with a new one. Closing it never stops a helper. `npm run window` opens it by
  hand.
- You can give a helper a role: `reader`, `planner`, `implementor` or `auditor`. It only labels the node. If you don't give
  one, the hub picks a label from the access and the prompt.
- **Presets** decide which helpers your agent may use, and none is set until you choose one. `low` has 2 DeepSeek workers
  through Alibaba, a Gemini or Helium reader and a GPT-6.3 Astra auditor. `medium` goes up to 6 workers. `high` runs a
  whole pipeline on one branch: folders are locked so that workers don't collide, four reviewers from different model
  families judge the change without seeing each other's notes, and Opus decides. After two rounds of patches it stops
  and hands the decision to you. Choose a preset at the top of Harness Hub, in Settings or with the new `pipeline` tool.
- You can pick the model and effort for every role in a preset, on the **Presets & Pipeline** page. The menus list the
  models your agents offer, and each role has its own **Reset**.
- Moving around the canvas got easier. Guide lines show when a node lines up with its neighbors (hold Alt to ignore them,
  or Shift to snap to a 20 px grid). You can search and filter nodes, fold parts of the tree, resize the inspector, copy
  a prompt and export a call as Markdown. Press `?` for all shortcuts.
- Harness Hub looks for a new release when it starts. When there is one, **Update & Restart** appears in Settings and in the
  sidebar.
- Long calls no longer break in Antigravity, which cuts every call off after 3 minutes. The hub moves such a call to the
  background after 150 seconds, and your agent picks it up with the new `wait_jobs` tool. Any agent can also ask for
  this with `background: true` or `yield_after_sec`.
- Up to 6 helpers can work at the same time instead of 3 (`maxInFlight`).

The window uses Microsoft Edge, Chrome, Brave or Chromium with a temporary profile. Without one of them nothing changes.
Prompts, steps and answers stay in memory on your machine. To turn the window off, set `"enabled": false` in the new
`harnessHub` setting of `agents.config.json`.

### Upgrading from 0.5.2

- The installer adds two hooks to Claude Code, Codex and Antigravity: one for a new prompt and one for the end of a turn. In
  a developer checkout, run `npm run setup:skills`.
- Restart your agent apps so that they load the new tools and hooks. In Codex, open `/hooks` and trust the new ones, or the
  window opens only when a helper runs.
- If you edited `agents.config.json`, the installer keeps your file, and the window stays off because the `harnessHub`
  setting is missing. To turn it on, copy the setting from `agents.config.json.new` into your file and restart your apps.

## 0.5.2 (2026-12-18)

A few small things, and a fix for a package with known security problems.

### New

- The install guide explains how to
  [use the same setup on another machine](docs/install.md#use-the-same-setup-on-another-machine): what comes with the
  release, which keys and settings to enter again, and what not to copy.

### Changed

- Antigravity helpers can now hand a broad search to a cheaper model (`gemini-helium-low`, low effort). These searches only
  read, and they use your Antigravity quota. We haven't measured whether they save anything. Other agents keep this off.
  See [Sub-helper searches](docs/agents.md#sub-helper-searches).

### Fixed

- `adm-zip` is now 0.6.1, because the old version had known security problems. Only the install script of
  `onnxruntime-node` uses it, to unpack a download on 64-bit Linux. The installer and updater never run that script, but
  a plain `npm ci` in a source checkout can. If you have one, pull and run `npm ci` again.

### Upgrading from 0.5.1

- Restart your agent apps after installing.
- To keep broad searches off, remove the `subHelper` line under `antigravity` in `agents.config.json` and restart your apps.
  If you edited that file before, the installer keeps yours, so add the line from `agents.config.json.new` if you want
  them on.

## 0.5.1 (2026-12-18)

This version helps your agent pick the right helper, and tests two ideas for saving tokens that turned out not to work.

### New

- When you want a helper but don't say which, your agent can now look at a small table of jobs and who suits them: `find`,
  `implement`, `small-edit` and `second-opinion`. A helper you name always wins, and the table is advice, not permission
  to call one. You can change it under `jobs` in `agents.config.json`. A mistake in it doesn't stop anything, and
  `list_agents` says what is wrong. See [Configuration](docs/configuration.md#helper-jobs).
- Helpers can hand one broad search to a cheaper, read-only run of the same agent, with a tool called `delegate_search`. Turn
  it on with the `subHelper` setting of an agent. The helper only chooses the question. The model, effort and folder are
  fixed, one search runs at a time, and a helper gets at most five. It's off by default, and it doesn't work for the
  Gemini reader or for DeepSeek, Qwen and GLM. We haven't measured how much it saves. See
  [Sub-helper searches](docs/agents.md#sub-helper-searches).
- `node bin/benchmark-tasks.js --long` lets DeepSeek rebuild a removed feature and checks the result with the original tests.
  We used it to try two ideas for big jobs: a cheap search first (`scout`), and a helper that may delegate its search
  (`manager`). Neither saved anything. The first cost 37% more (95% range 16% to 65%), and helpers never used the
  second. So DeepSeek helpers work as before. See
  [Scout and manager on long tasks](docs/project-search.md#scout-and-manager-on-long-tasks).

### Changed

- The whole-task benchmark is fairer. Its 95% range now includes how much repeats of the same task differ, the report shows
  the median time, and runs with incomplete token counts are left out.

### Fixed

- The ranges we published for 0.5.0 were a little too narrow. Helpers used 35% fewer tokens with a 95% range of 24% to 46%,
  not 26% to 43%. The averages did not change. This counts all tokens, cached ones included, so you save less in money.
  Looked at on its own, it's no longer certain that the prompt note lowers new input tokens or the number of requests.
  The tables in [Measuring whole tasks](docs/project-search.md#measuring-whole-tasks) are corrected.

### Upgrading from 0.5.0

- Restart your agent apps after installing.
- If you edited `agents.config.json`, the installer keeps your file and saves the new one as `agents.config.json.new`. Copy
  the `jobs` setting from it into your file, then restart your apps. To use `subHelper` with Claude, also copy the
  `mcp__agent-hub__delegate_search` entries in its two `modeArgs` lists.
- To use `subHelper` with Codex, run the installer's update so that Codex also passes on `AGENT_HUB_SUB_HELPER`, or add that
  name to `env_vars` as shown in [the Codex example](examples/codex.md).
- If you added your own rules to `agy/edit.settings.json` or `agy/read-only.settings.json`, the installer replaces these
  files and keeps your copies in `~/.agent-hub/app/local/replaced/<old version>/agy/`. Copy your rules back from there.
- If you edited a skill in `skills/`, the installer keeps your file and saves the new one next to it with the ending `.new`.

## 0.5.0 (2026-12-18)

Helpers get cheaper. DeepSeek, Qwen and GLM helpers now send less with every request and waste fewer steps.

### New

- DeepSeek, Qwen and GLM helpers get a short note with their task. It tells them to read only the lines they need, to send
  independent lookups together and, when they may edit, how to run Node tests on Windows. Their sandbox blocks
  `node --test` and `npm test` there, and helpers lost many requests looking for a way around that. You can change the
  note with `promptNote` in `agents.config.json`.
- 12 tools that helpers never used in 104 real sessions are now turned off for them: workflows, subagents and messages to
  them, goals, and MCP resources. This is done in the new file `dsh/lean.patch.yml` and applies only to helpers the hub
  starts. Your own DeepSeek Harness profiles don't change. To get the tools back, see
  [Configuration](docs/configuration.md).

### Changed

- Every request of these helpers is about 3,000 tokens smaller. In our benchmark, DeepSeek helpers used 35% fewer tokens in
  total (95% range 26% to 43%) and 19% fewer requests than with 0.4.3, and every task still came out right. Most of the
  saved tokens are cached ones, so how much money this saves depends on their price. We measured it with one model on
  this repository. See [Measuring whole tasks](docs/project-search.md#measuring-whole-tasks).
- The whole-task benchmark, `node bin/benchmark-tasks.js`, is fairer. Helpers now get the packages, a Git repository that
  doesn't give the planted bug away, and a temporary folder of their own. Every run uses the same commit, and fixes are
  judged in a separate clean folder. The new ways `lean` and `tips` measure the two changes above.

### Upgrading from 0.4.3

- Restart your agent apps after installing.
- If you changed `agents.config.json`, the installer keeps your file and saves the new one as `agents.config.json.new`. To
  get the savings, copy two things from it for `deepseek`, `qwen` and `glm`: the `--patch` and
  `{hubRoot}/dsh/lean.patch.yml` pair in `args` (also in the `alibaba` block of `deepseek`) and the `promptNote`
  setting. Without them, helpers work as before.

## 0.4.3 (2026-12-17)

We started measuring what helpers really cost, and trimmed the tools they get.

### New

- `node bin/benchmark-tasks.js` gives DeepSeek reading and bug-fix tasks, with and without the lookup tools, and compares
  correctness, tokens, tool calls and time. Checking the tasks is free. Only `--run` spends quota. In this repository the
  lookup tools did not lower the total number of tokens, but they did lower the number of new, uncached ones. See
  [Measuring whole tasks](docs/project-search.md#measuring-whole-tasks).
  Correction (2026-12-18): helpers in that measurement had no packages and no Git repository, so most of them could not
  test their fixes. The numbers don't compare the lookup tools fairly. The guide describes a corrected measurement.

### Changed

- Helpers get five lookup tools instead of 15: `hybrid_search`, `text_search`, `find_files`, `get_symbol_source` and
  `find_callers`. The descriptions of all tools were sent with every request, although helpers used only a few. Now they
  add about half as many tokens. Your own chats keep every tool. To choose other tools, change `helperTools` in
  `agents.config.json`; `"all"` brings back all 15. Without that setting, the five tools apply.
- `hybrid_search` ranks better. It now looks at how well a match covers your question, not only at its place in the list, so
  two very good matches can beat three middling ones.

### Fixed

- When a long declaration is cut to the lines around a hit, the output now says `[agent-hub: showing lines A-B of X-Y]` even
  if only the beginning is missing. A Markdown hit no longer suggests `get_symbol_source`.
- If `AGENT_HUB_CONFIG` points to your settings, helpers now read the same file. For Codex, run the installer once more so
  that it passes the path on.
- Agent Hub can be installed again when the DeepSeek (DSH) app has saved its own settings, such as a provider, in the middle
  of Agent Hub's part of the profile file. Installing, updating, repairing, uninstalling and `agent-hub doctor` used to
  stop with `Refusing to change unrelated YAML entries`. The installer now leaves those settings as they are and works
  around them.

## 0.4.2 (2026-12-17)

Search results got easier to read: comments, constants and plain text now tell you where they belong.

### New

- A comment right above a declaration now belongs to it. Search shows it as `above <signature>`, and its location opens the
  declaration in `get_symbol_source`, `symbol_context`, `find_callers`, `find_references` and `impact_analysis`. With
  `include_source` you see both. It works for `//` and `/* */` comments in C-like files, `#` in Python, Ruby, shell and
  PowerShell, and `<# #>` in PowerShell. A blank line or an import between the last comment and the declaration breaks
  the link. A Python docstring stays inside its function.
- Hits outside a declaration, such as constants, config and Markdown, now show a short quoted snippet instead of no label:
  the heading in Markdown, and the first meaningful line elsewhere, at most 80 characters.
- PowerShell files (`.ps1` and `.psm1`) are split by function, so they work in all search tools and the call graph.
- Search tools forgive a wrong parameter name, such as `query` for `text_search`'s `pattern`, or `file` for `path`. This
  works on every workspace tool that takes a path, except `project_index`. A value you gave for the real parameter is
  never overwritten. If a required name is missing, the error says which one to use, for example
  `text_search needs "pattern"`.

### Changed

- `find_dependencies` takes a file (`path`) or a symbol (`symbol`), and a printed location such as `src/app.js:10` means its
  file. Results stay grouped per file. `file_outline` also accepts a printed location in `path`.
- When you ask for callers of a name that isn't in the index, the header says that it's a local variable, a parameter or an
  external name. It used to say `(no definition found)`, which now only appears when the search found nothing at all.
- `hybrid_search` ranks better for questions of three or more words. A function name that only partly matches counts for the
  share of the words it covers.
- The first meaning search is faster, because texts of similar length are now sent together.
- `symbol_context` for a location without a declaration now answers `No declaration found at path:line. Try file_outline ...`
  instead of `symbol must be a non-empty string.`
- The search guide, the skills, the known gaps and the fresh-install check cover these changes.

### Upgrading from 0.4.1

- Restart your agent apps after installing.
- Each project is read again once, the first time you search it. Stored meaning-search data is reused for passages that did
  not change.

## 0.4.1 (2026-12-17)

More models to choose from, and a way to see which ones you have.

### New

- `list_models`, or `node bin/hub.js models <agent>`, shows model IDs, short names, defaults and effort levels without
  sending a prompt. Claude Code, Codex and Antigravity are asked directly. If one of them doesn't answer, the hub shows
  its own list and says so. Gemini keeps the list from the settings.
- `ask_deepseek` can use a provider you saved in DeepSeek Harness (DSH): pass its `provider` and `model`. If the same pair
  appears twice, add `profile` with `desktop` or `headless`. On the command line, use `--provider`, `--model` and
  `--profile`. The hub reads the profiles again on each call. Entries it can't use may still be listed.
- Three Alibaba models: `ask_qwen` for `qwen4-max`, `ask_glm` for `glm-5.4`, and `ask_deepseek` with `alibaba: true` for
  `deepseek-v4.1-flash-1214`. They take low, medium, high and max effort. Without `alibaba` and without a saved provider,
  `ask_deepseek` still uses DeepSeek itself.

### Changed

- Antigravity now uses Turbo by default, for reading and editing. Please know what that means: when it may edit, its
  commands run without a terminal sandbox and with your account's permissions. In read mode it still can't edit files or
  run shell commands. In both modes, Turbo can approve MCP tools from others, including tools that change things. Look
  at the tools you have connected before you use it on projects you don't trust.
- Saved DSH providers and Alibaba calls run in programs of their own, and conversations stay separate for each. Qwen and GLM
  only join a panel when you name them.
- Claude's `opus` and `sonnet` follow Claude Code. You can still pass a full model ID or set up your own short names.
- The skills, the client examples and the fresh-install checks cover models, routes and permissions.

### Upgrading from 0.4.0

- Restart your agent apps after installing. If you changed `agents.config.json`, compare it with `agents.config.json.new` and
  copy the new DeepSeek settings `dynamicRoutes` and `alibaba`, the Qwen and GLM entries, and the updated Antigravity and
  Claude settings. Look at the `.new` files next to skills you changed, too.
- For the Alibaba models, use the key you saved in DSH, or set `ALIBABA_DEEPSEEK_API_KEY` in the environment that starts the
  hub. Keys for other saved providers belong in DSH. `list_models` shows which ones are ready.

## 0.4.0 (2026-12-16)

This version is about searching code. Agents find the right place with fewer calls and read much less text to get there,
which saves tokens. The Gemini reader also no longer stops halfway through a long question.

### New

- `text_search` finds an exact piece of text or a regular expression in your files as they are right now. Results are
  grouped by file and by the function they are in, with code before tests and docs.
- `file_outline` lists the functions and classes in a file with their line numbers, so an agent can see what is in a long
  file without reading it.
- `symbol_context` shows one function together with what it calls, what calls it and how often tests call it. This used to
  take several calls.
- `changed_symbols` shows which functions changed since a git commit and who uses them. Functions that were removed but are
  still called come first. It needs Git 2.31 or newer, never writes to your repository, and doesn't run its hooks or
  filters.
- The search tools work together. Any location a tool prints, such as `src/app.js:10-24`, can be handed straight to the
  next one.
- Searches can be limited to a folder or a kind of symbol, and can skip tests.
- `get_symbol_source` takes up to 10 names in one call, can return only the signatures, and can continue a long function
  from a given line.
- There are two more skills. `agent-hub-use` teaches agents how to ask other agents and search code well.
  `agent-hub-development` is for working on Agent Hub itself. Like the others, they're loaded only when a task needs
  them.

### Changed

- The Gemini reader has no step limit. It used to stop after 25 steps and answer from what it had read so far. Now it reads
  until it has an answer. The call's timeout and your monthly spending cap still stop it, and then you get an error
  instead of half an answer. Give large reviews a longer `timeout_sec`.
- Search results show the function next to the line numbers, and can include the source of the best match.
- `find_callers`, `find_references` and `impact_analysis` group their results by file and function. In one test on Agent
  Hub's own code, the same answer went from 1,731 to 419 characters.
- `hybrid_search` matches whole words in names instead of any run of letters, and lists code before tests and docs unless
  you ask about those. It returns 10 results by default instead of 20.
- Meaning search is exact in most projects. It compares your question with every stored passage, and only approximates from
  50,000 passages. It used to approximate from 512.
- Repeat searches are faster on Windows. The hub watches the project folder and skips checking every file when nothing
  changed. In a project of about 150 files, asking for callers again went from about 600 ms to about 12 ms.
- After an edit, meaning search reuses what it stored for code that only moved to other lines.

### Fixed

- A call like `list.push()` was reported as a call to your own `Queue.push()`. Calls that match by name only are now marked
  with `?`, so you can tell them from certain ones.
- A Gemini call that ran out of time now says so, and after how many seconds. It's logged as timed out instead of failed.

### Upgrading from 0.3.0

- Choose **Apply update** in the manager or run `agent-hub update`, then restart your agent apps.
- You don't need to set anything up again. Each project is read again once, the first time you search it. With meaning search
  on, that first time takes longer because its data is rebuilt.
- If you edited `agents.config.json`, your file is kept and the new one is saved next to it as `agents.config.json.new`. Copy
  the four new tool names from it, or Claude helpers may not be able to use them. A `maxSteps` setting for Gemini is
  ignored now.
- The [update guide](docs/update-manager.md) covers repair and rollback. New to Agent Hub? Start with the
  [README](README.md#install).

## 0.3.0 (2026-12-16)

A small release that helps you tidy up.

### New

- After an install or update, the manager offers to remove old private copies of Node.js, leftover staging folders, temporary
  update files and duplicate model backups. It shows you the files and their sizes first, and keeping them is the
  default.
- You can also do this at any time: choose **Clean up old files** in the manager or run `agent-hub cleanup`. With
  `agent-hub cleanup --dry-run` you only see the list. Commands that run without you never delete anything.
- Files that are still needed for running, recovery or rollback are never offered.

## 0.2.1 (2026-12-16)

Updating no longer means downloading everything again. Version 0.2.0 was never published, so its changes are listed here.

### New

- Choose **Apply update** in the manager or run `agent-hub update`. The hub downloads the newest release, checks it against
  the checksum from GitHub and installs it over the old version.
- Your settings, keys, indexes, models and edited skills are kept. If a release changes a settings or skill file you edited,
  the new version is saved next to it with `.new` at the end.
- If an update is interrupted, run `agent-hub update` again to continue. `agent-hub repair` finishes a setup that did not
  complete.
- Agent Hub now has a license: MIT.

### Changed

- The README is much shorter. The details moved to separate pages in `docs/`.

### Upgrading from 0.1.0

- Run the new launcher or the PowerShell command once, over your existing installation. Later updates work from the manager.

## 0.1.0 (2026-12-16)

The first release.

- Claude Code, Codex, Antigravity and DeepSeek Harness can ask each other for help, each on its own subscription. A Gemini
  reader with a monthly spending cap can read code.
- Ask several agents at once, and a panel puts their answers side by side.
- Questions and reviews can run read-only, only one helper can edit a folder at a time, and helpers can't call more helpers
  through the hub.
- Search your code by file name, symbol, keyword, meaning or callers, with an index that stays on your computer.
- Share skills: one folder of short guides that every agent can load when a task needs them.
- One installer for Windows, macOS and Linux. You don't need Node.js, Git or npm.
