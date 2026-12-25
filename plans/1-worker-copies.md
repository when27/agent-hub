# Step 1: a separate copy for every worker, merged one at a time

Status on 2026-12-24: built and tested, both the core (part A) and its connection to the hub (part B). Agents reach it only
through [step 2](2-queue-and-chain.md). Part of [the whole plan](README.md). GPT-6.3 Astra (high) reviewed it twice, and its verdict
was "build with changes". They are in here.

This step is the foundation. It is tested completely, but agents get it only together with
[step 2](2-queue-and-chain.md), which starts the helpers by itself.

## What you get

Several workers edit the same project at the same time, each in its own copy. A merger puts the finished parts together
one by one and tests each time. Your own folder changes once, at the end, as uncommitted changes. When the audits and
the debloater run is part of step 2.

## One run

1. **Start.** The architect names the parts, for example `login` and `api`. The hub makes one copy per part and one
   called `merged`. The copies include your uncommitted changes.
2. **Work.** Each worker gets its copy as `cwd`. The edit lock blocks nobody, because the folders lie side by side.
3. **Merge.** The hub merges one part into `merged`. No other part can go in until this one is settled.
4. **Merger.** It works in `merged`: solves conflicts, runs the tests, fixes what only breaks in combination, and
   reports the commands with their exit codes.
5. **Confirm or reject.** All tests passed: the result stays. Otherwise the part's worker gets the merger's report and
   fixes it in its own copy. After two failed rounds the architect decides.
6. **Land.** The hub brings the tested result into your folder. It stages and commits nothing.

If your folder changed during the run, your changes are merged like one more part and tested before anything lands.

## The merger

- It is a copy of the worker: same agent, model and effort, with the role `merger`. There is no new setting. A setting
  of its own can follow if step 3 shows that a stronger model pays off.
- Git does the plain text merge first and for free, so the merger starts from a merged folder.
- It keeps one conversation for the whole run, so it remembers the earlier parts.
- Its orders: keep what both sides meant, add no features, never drop work or weaken a test to get a pass, and send a
  part back when the part itself is wrong.
- The hub lists every file the merger changed beyond git's own merge, and refuses leftover conflict markers.
- With a DeepSeek, Qwen or GLM worker on Windows, the merger cannot run tests, because that sandbox blocks child
  processes (`agents.config.json:50`). Then the hub has to run them, see step 2. Antigravity workers have no such limit.
- It has the permissions of a worker, never more. A rule that forbids workers to edit also holds for the merger. Without
  this, the new role would fall back to the general rule, which can be looser.
- With only one part, no merger is needed.

## Decisions

| Decision | Why |
| --- | --- |
| A private repository per run, not linked worktrees of yours | Tested: a linked worktree writes to your `.git`, runs the project's hooks and filters, and shares stash and branches between workers. |
| It starts from a snapshot, without your history | The hub never needs to write to or clone your repository, and old secrets stay out of the copies. |
| Files are stored as raw bytes | Tested: mixed line ends and files behind a filter (as in Git LFS) come through byte for byte, and no filter runs. |
| Your own repository decides which files are listed | Tested: files hidden by your global ignore file or `.git/info/exclude` stay out. |
| Copies live in `~/.agent-hub/parts/<project>-<hash>/<run>/` | Inside the project they would overlap its edit lock, and `npm test` would run the tests in them. |
| The hub never trusts the `.git` inside a copy | A worker can change it. The hub reads only the files. |
| Dependencies are not shared | A linked `node_modules` would let one worker change everybody's. It is installed in `merged`, again after a rejected merge or a change to the dependencies, and in a copy only when that worker needs it. |
| The existing edit locks guard each action | They hold for as long as an action runs. The pipeline's run mutex does not: it lets go before git has finished. |
| Later, new actions on `pipeline` instead of a new tool | Every tool description costs tokens in each chat. |

Measured on agent-hub (684 files) with the finished code: 0.7 seconds for the snapshot, 0.9 per copy and 0.3 for the
copy's own `.git`. A merge, a decision or a landing takes about half a second in a small project. The `node_modules` of
agent-hub is 343 MB, which is why sharing or repeating it matters.

## Rules that protect your work

- **Landing can be resumed and taken back.** Git alone can stop halfway (tested: one locked file, and three of four
  were changed). So the hub first writes down each file's old and new content, then replaces them one by one. After an
  interruption it continues or goes back, and never touches a file that is neither the old nor the new version.
- **Landing never replaces a file the copies did not contain.** Git silently overwrites ignored files (tested). The hub
  checks every path first, also folders that would become files. Ignored files it left out are named.
- **What was tested is what counts.** The hub saves the exact version that the merger left and compares it before and
  after the tests. If a file changed meanwhile, the test result is void. A late or repeated confirmation cannot approve
  anything else.
- **A rejected merge leaves nothing behind.** The hub makes a new `merged` folder from the last good version, so no
  leftover dependency or build file helps the next part to pass. The rejected version stays in the run's repository.
- **Every action is written down before it starts**, with the version it starts from. After a crash the hub compares
  the folder with that note. If it cannot tell what happened, it keeps the folder and asks.
- **Accepted parts are final.** A merged part cannot be dropped, because later parts build on it. A run cannot be
  landed before it is ready, or ended while anything still works or reads in it.
- Files with names that suggest credentials are left out before anything is stored, and the answer names them. Source code
  that git tracks or a worker wrote comes along even with such a name, or the project would not build: agent-hub itself
  has files like `credentials.js`. `.env`, keys and your own untracked files with such names always stay out.
- A worker's new files that git ignores do not travel either. The answer to a merge names them.
- Approval gates and workspace rules of the project apply to its copies, and are checked again when landing.
- Merging, confirming and landing are refused while a helper still edits a folder involved.
- Landing stops if you switched branches since the start.
- Your `.git` and your staged changes are never written.
- Nothing is deleted by itself. Ending a run deletes it, and says first if work in it never landed. `agent-hub cleanup`
  offers runs that nothing touched for 14 days, names what never landed, and removes them only after your yes.
- A run whose notes can't be read refuses every call in its copies, because nobody can tell which rules hold there.

Refused in this version, with a clear message: submodules and nested repositories, sparse checkouts, a project without
a commit, new links made by a worker, names that differ only in upper and lower case (also a rename that changes only that), more than 200 MB of untracked
files, `editLocks: false`, and Git older than 2.38.

## Actions

These are functions of the hub, not tools for agents yet. Step 2 decides which of them an agent sees.

| Action | Result |
| --- | --- |
| start | a run with a folder per part |
| merge a part | the candidate and the files in conflict |
| confirm | the exact version stays, with its commands and exit codes |
| reject | back to the last good version, with a reason. Needs no command, for conflicts nobody could solve |
| land | files changed in your folder, or why it stopped. Calling it again resumes |
| status | each part: working, merging, merged, sent back, dropped |
| drop a part, end the run | only when nothing depends on it |

All of them go through one state machine. Each change names the run's owner and the state it expects, so an old or
second chat cannot change a run in between.

## Work pieces

**A. The core, without any agent**

1. `src/parts/repository.js`: private repository, file list, snapshot, merge. It gets its own git runner, because
   `src/safe-git.js` is made for reading: it treats the exit code of a conflict as an error and writes new objects into
   the project's repository.
2. `src/parts/land.js`: checks, journal, writing, resuming and taking back. It follows the comparison in
   `src/history/checkpoints.js:628`.
3. `src/parts/store.js` and `actions.js`: the saved state, its owner, the allowed changes and recovery after a crash.
4. `dev/parts.js`: a small script to try a run by hand without agents.

**B. The connection to the hub**

5. `src/parts/origin.js`: from a copy to its project and subfolder. Used for the settings in `src/runner.js`, the
   Harness Hub label and the review check. A changed copy counts as work on its project, but a review inside a copy
   never counts as the project's review. Where the project has a link, the rules of the last folder before it hold.
6. The diff for a reviewer in a copy comes from the run's repository, not from the `.git` in the copy, which a worker
   can change. A part is compared with the start of the run, and `merged` with your project as the run last saw it.
7. The `merger` role: contract in `src/helper-role.js`, permissions of `implementor` in `src/delegation/policy.js`, name
   in `src/harness-hub/protocol.js`, the page and the Rust window. No change to portable presets.
8. `src/updater/cleanup.js`: list old runs and what in them never landed.

A is built and tested completely before B starts. Within B, 5 and 7 can go to separate workers.

## Tests

- Fault injection: stop after every single step of merging and landing, start again, and check that no work is lost.
- Model-based: random edits, merges, rejections and landings compared with a simple model in memory.
- Real temporary repositories: line ends, non-ASCII names, long paths, renames, deletions, binary files, file modes.
- Late, repeated and mixed-up actions; two chats on one run; two merges at once; landing while a helper edits.
- A file that changes between test and confirmation, and tests that change files themselves.
- A rule that forbids workers to edit, tried with the merger.
- Your `.git` is byte-identical before and after a run.
- Mutation testing on the landing checks.

## What step 2 can build on

Every merge has an id, a known start state and a saved outcome. The queue can repeat a step safely after a restart, and
an audit can name exactly which version of a part it read.

## Known limits

- Copies are not a sandbox. A worker with a full terminal can still reach your real folder by its path.
- Helpers in a copy have only the basic search tools, because the project's index covers the original folder.
- A copy has no project history, so `git log` and `git blame` show only the start.
- Part A was tested on Windows only. Executable bits and links to files behave differently on macOS and Linux; their tests
  exist and run in the checks on GitHub after a push.
- The saved history of calls (`docs/history.md`) files a helper's call under its copy, not under your project.
- The merger role was never tried with a real agent. That comes with step 2.
- Cleaning up names parts that never landed, but not changes a worker made to a part after it was merged. Ending a run
  does name them.
- If you save a file in the same instant in which landing replaces it, your save can be lost. The old content is in the
  journal.
