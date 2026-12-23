# Developing Agent Hub

## Start here

- Load `programming-principles` too, and read `AGENTS.md` first. In this repository functions and variables are camelCase starting lowercase, classes are PascalCase, and snake_case is only for MCP tool names and their parameters.
- Find the right file in the project layout table in `docs/development.md` and keep that table current. The code is plain JavaScript modules for Node.js 24 or newer, with no build step. Only `rust/` is built, with Cargo: the optional search addon and the native window.
- Never read, print or commit `local/.env`. `local/`, `logs/`, `run/`, `locks/`, `dist/` and `temporary/` stay out of Git.
- The installer ships everything in `src`, `bin`, `dsh`, `agy`, `skills`, `examples`, `docs` and `packaging` except `*.test.js`, so keep private notes and scratch files out of those folders.
- A feature is finished when code, tests, the matching skill, docs and `CHANGELOG.md` agree. Check skills with `get_skills`.

## Tests

- Run `npm test` before you finish: offline and free. While working, run one file with `node --test src/<name>.test.js`.
- Do not run `npm run smoke`, `bin/hub.js ask` or `bin/hub.js panel` without the user's approval. They call real agents and use quota.
- Tests run on Windows, macOS and Linux. Do not rely on file listing order, on two things happening at different times, on installed agents or on your own shell's settings. On Windows, unset `NoDefaultCurrentDirectoryInExePath` first, because it hides mistakes in how programs are started. Check changed CLI tests with an empty home folder and only Node.js on PATH.
- Put test projects in a temporary folder and remove them afterwards, never inside the repository, because `npm test` would run their tests too. Windows locks a loaded addon until its process ends, so never load one from a per-test copy that must be deleted: see `prepareAddon` in `src/native-search.test.js`.
- Tests never start a real installer or updater. `installerRunner` in `src/updater/clients.js` refuses in a test run without a `runner`; ask `isTestRun()` in `src/updater/platform.js`, not `NODE_TEST_CONTEXT`, which Node.js leaves unset with `--test-isolation=none`; give updater tests their own `runner`, `listClients` and `stateBase` too, because this checkout has real state and real agents may be running. A new test must also be safe on the old code, where you run it to see it fail.
- Tests never open a real window, terminal or browser and never touch the Start menu or the real home folder. Set `AGENT_HUB_WINDOW=0` or use a fake browser or native program; native launch stays off in a test run unless a test sets `AGENT_HUB_NATIVE_UI`; a test that starts a hub copy sets `AGENT_HUB_MANAGER_PROBE=1`.
- `dev/` holds test tools that no installation gets. `dev/generated-input.js` makes seeded input for fuzz and property tests (`FUZZ_SEED`, `FUZZ_ROUNDS`); `npm run test:mutation -- src/FILE.js [TEST.js...] [--lines 10-40]` shows changes to a file that its tests do not notice. It works on copies, refuses files that start programs or delete files, and also runs in a helper's sandbox. Nothing in `src` or `bin` may import `dev/` except tests.

## Rust

- After a change run `cargo test --manifest-path rust/Cargo.toml`, `cargo clippy --workspace --all-targets -- -D warnings` and `rustfmt --check`, then `npm run build:native -- --install` to use it in this checkout. Build only in `rust/target`, and tell helpers so: private target folders have filled the disk.
- The search addon must give the same results as the JavaScript code, which stays as the fallback. Change both together, test with `AGENT_HUB_NATIVE=0` and `=1`, put `#[napi(catch_unwind)]` on every export, and raise `NATIVE_API_VERSION` in `src/native-files.js` and `rust/crates/search-engine/src/lib.rs` when an export changes.
- `rust/crates/hub-terminal` is the Terminal page (`portable-pty`, `vt100`): shell output is untrusted, so keep its size limits, the cleaned environment in `env.rs` and the fuzz test (`FUZZ_ROUNDS`, default 300). Closing must never block the window: the shell is killed first and its output drained on another thread. Only the native window has it, and nothing outside the window may reach it.
- The native window mirrors `src/harness-hub/page/`, and the page's JavaScript is right when they differ. Change both, run `node rust/fixtures/generate.mjs` after changing `page/layout.js` or `page/model.js`, then the Rust suite. Report only results you actually ran.

## MCP tools, search and index

- Every session pays for tool descriptions, core rules and skill descriptions, so keep them short; tests cap them. Skill text is loaded on demand but still costs the reader: no history, no duplicates.
- A new lookup tool is registered in `src/workspace-tools.js`. Add its name to the guide in `src/skill-context.js`, the allow lists in `agents.config.json` and `agy/*.settings.json`, `dsh/skills.js`, `bin/smoke.js`, `LOOKUP_CALLS` in `bin/check-fresh-install.js`, and the docs and examples.
- When full-mode tools or their options change, update the checks in `bin/check-fresh-install.js` and the client tool lists in `examples/`. Verify installed schemas without sending prompts.
- Raise `SYMBOL_VERSION` in `src/project-index.js` when stored symbols or relations change, so existing indexes are read again. Never ask users to delete an index.
- Helpers are read-only on the index and never refresh it. Keep every path check, ignore rule and output limit in place for them.
- Run git on a user's project only through `src/safe-git.js`, which keeps that repository's filters, hooks and settings from running. Start agents and other programs through `programFile` in `src/executable-lookup.js`: Windows looks for a bare name in the project folder first.

## Helpers, roles and presets

- `src/helper-role.js` owns role inference and the contracts for `auditor`, `test-writer` and `debloater`; `src/runner.js` adds them for CLI helpers only. `src/fallback.js` wraps `askAgent` for `ask_*`, `hub.js ask` and `src/openai-api/`: only when the agent is unavailable and only when configured; an editing call moves only when the first agent certainly used no tool. `src/handoff.js` validates handoff version 1. Roles never grant permissions: `read_only`, locks and guards decide. Keep the role skills, `agent-hub-use`, `docs/agents.md` and `docs/skills.md` aligned with them.
- `src/pipeline/` holds presets, the pure `preflight.js`, `portable.js`, locks, the blind billboard and runs under `temporary/`. Plan, run bookkeeping and preflight share one worker-participation rule and one route resolver. Worker counts are capacity: unused slots stay `unassigned`, reporting one is `WORKER_UNASSIGNED`, and older run files stay readable. Keep the blind billboard, the 2-cycle limit and the debloat step after the verdict intact; runs without a `debloat` field skip that step. The preset guide text is injected into prompts, so its length is capped and it must name concrete routes.
- Rosters, stages and role labels exist in `src/pipeline/presets.js`, `src/harness-hub/page/model.js` and `rust/crates/hub-protocol/src/presets.rs`. Change all three.
- `src/review/` is the review check of Low and Medium: `work.js` keeps a small file per chat, `changes.js` builds the diff for `role` auditor and debloater, `check.js` decides at the end of a turn. It may ask once per prompt, saves that before it asks, and lets the agent stop on any error. Only a hook without `async` can ask, and Codex wants a changed hook trusted again.
- `templates.js` holds the ready-made presets, `run-preview.js` shows who would run, and `remote-preset.js` fetches `https` links with a size and time limit. All go through the same portable checks.
- Portable presets are version 1 JSON only (64 KiB; labels stripped on export and rejected on import; anything unknown rejected; non-null preset preflighted). Validate and `--dry-run` never write. `--apply` re-checks the settings before one update of preset and role keys; that is a compare before saving, not a lock.
- `src/delegation/prepare.js` (dry run) has no side effects: no prompt, environment, arguments, endpoint or credentials in the preview, and no lock, session, slot, log or child process. `src/delegation/policy.js` gates editing calls only, with canonical roles, tighten-only `allow<confirm<deny`, missing = allow and malformed = closed. `runner.js` applies it before routes and locks, and only the interactive local CLI passes an approval. `src/delegation/action-gates.js` takes tools away for the `delete`, `network` and `push` gates; an agent that cannot do that is refused.
- `src/openai-api/` (`agent-hub serve`) listens on loopback only, needs a key, is always read-only and accepts known fields only. Never let a request choose a folder, environment, skill or permission.
- `src/work-queue/`, `src/triggers/`, `src/connections/`: jobs from outside are always read-only and choose no folder, skills or permission. Web hooks need a signature over the raw body, secrets come from environment variables only, and notifications never carry a task or answer. Only one `serve` per state folder runs triggers. Check that timers survive long waits: `setTimeout` fires at once above 24.8 days.
- `src/workspaces/`: the runner asks for the settings of the call's folder. A workspace can only tighten gates and switch agents off, and an unreadable file refuses calls. `src/remotes/`: the prompt goes over stdin, no environment is passed on, and `--edit` needs this hub's gates as well.
- `src/history/` must never fail or slow down a call when it is off, masks keys, and skips blind reviews. Undo touches only files that still look as the call left them.
- `src/plugins/` holds data only: never run or import anything from a plugin. Content is pinned by hash when it is enabled.
- `src/file-inspect/` parsers read through `reader.js` (limits, no writing) and need a fuzz case. The rules for a parser are in `docs/file-parsers.md`.
- Text from elsewhere (diffs, answers, chats) goes into a prompt only through `src/marked-sections.js`, and short fields without control characters. Add a row to `docs/prompt-safety.md` and a case to `src/prompt-safety.test.js`.
- Long runs: `timeout_sec` and `wait_jobs` `wait_sec` accept up to 5400 s, `yield_after_sec` up to 3600, and Antigravity waits are clamped to 165 s. Waiting never stops a job. Keep `LOCK_MAX_AGE_MS` (two hours) above the call limit.

## Harness Hub window

- It must never slow down or break a call or prompt: `src/live-feed.js` and the hooks catch their own errors, wait briefly and never change what an agent sees. A new helper event format needs a case in `src/live-transcript.js`; a new harness needs one in `src/harness-report.js` and `src/harness-hub/harness-watch.js`.
- `process-inventory.js` builds records from cleaned watcher fields only, never command lines or window titles. `mcp` needs live hub evidence, known external apps are `foreign`, name matches are `unknown`, and unknown activity is shown as unavailable, not guessed.
- `snapshot.js` keeps the restart snapshot short-lived (30 minutes), bounded (30 sessions, 64 processes, 256 KiB) and free of prompts, transcripts, command lines and full paths. It is removed on a clean close and flushed before a replacement.
- Settings saves go through `createSettingsSaveQueue` and drain before a restart or update; keep the `X-Hub-Write` numbers. The one-time code travels on stdin only, and a failed native start falls back to the browser.
- `page/layout.js` has one rule for helpers and chats: the arrangement that shows them largest in `options.view`, kept until another is `REARRANGE_GAIN` better. Selecting a node must not change the view it is given.
- `page/` stays pure DOM: no `innerHTML` or inline scripts under the strict CSP. Program cards are flat and read-only, manual zoom stays at 0.25 or more while automatic fit may reach `FIT_MIN_SCALE`, and an empty filtered lane says so.

## Manager, status and settings

- `src/runtime-mode.js` owns the saved `auto|js|rust` choice in `local/runtime-mode.json`. Order: `AGENT_HUB_NATIVE=0`, explicit `AGENT_HUB_NATIVE_SEARCH`/`AGENT_HUB_NATIVE_UI` path, saved choice, `harnessHub.renderer` (window, `auto` only), fallback. Keep `native-search.js`, `native-ui.js`, manager status and docs aligned.
- `src/updater/app.js` owns the Windows Start menu app Harness Hub: two copies of the native program at fixed paths, `Harness Hub.exe` and `Agent Hub Manager.exe`, with one `.json` (`{v:1,node,root,start}`) naming the hub they belong to. Without arguments the file name selects the mode: Harness Hub runs `bin/harness-hub.js` and falls back to the manager, `--window` is the window itself. The page and the native window open the manager with `POST /manager`. `app-server.js` serves the manager window over stdout JSON lines and stops with stdin. Extra `doctor` checks go into `checks.js`. Keep `rust/crates/harness-hub-ui/src/manager/` aligned with `manager.html` and `gui.js` in actions, texts and payloads.
- The manager must start without npm packages: never import `src/runner.js` or `src/openai-api/server.js` from `src/updater`. `components/settings/` joins the user's settings with a new version's (user values win, the old file is kept, a linked or unreadable file is only reported). `auto-update.js` updates connected agent apps at most once a day, leaves open ones alone and never replaces an npm or Homebrew install. `local-models.js` only asks Ollama and LM Studio on this computer.
- `autolaunch.js` is loaded only by `src/server.js`, because it needs npm packages and the manager must start without them. `terminal.js` opens an allowed terminal in an existing folder: no command input, shell text or history.
- Status (`status.js`, `presence.js`, `runtime-status.js`) only reads: it never starts a window, takes the manager lock, creates or prunes files, or shows a key, address, token or port.
- `src/metrics/` keeps bounded counts only (`toolCounts:{v:1,hub,other,unknown}`), never tool arguments, prompts, paths or output, and `report.js` reads the newest 8 MiB of the log. Only `computer.js` with `chat-logs.js` (`stats --computer`) reads chat logs of other apps, and it keeps tool names only: call nothing else machine-wide.

## Docs and releases

- Guides: `docs/agents.md` (tools, roles, handoffs, Harness Hub), `docs/pipeline.md` (presets, runs), `docs/configuration.md` (settings, order), `docs/update-manager.md` (manager), `docs/skills.md`, `docs/development.md` (files, tests), `docs/known-gaps.md` (limits), and one page each for `automation`, `projects-and-remotes`, `history`, `plugins` and `file-parsers`.
- Write user-facing changes in `CHANGELOG.md` under the version being released (or `## Unreleased`): New, Changed, Fixed and Upgrading. Use plain words, check each claim against the code, and never point at commit history.
- Apps load new hub code only after a restart. Tell the user when one is needed, also for the Harness Hub window and for a changed runtime variant.
- Commit, push, tag or publish only when the user asks. To release, set `version` in `package.json` and `rust/Cargo.toml`, run `npm install --package-lock-only` and `cargo metadata --offline --format-version 1 --manifest-path rust/Cargo.toml` (updates `rust/Cargo.lock`), `npm run build:manager` and `npm run check:fresh`, push, and wait until every job of the Manager checks workflow passes. Then push the tag `v<version>`, which builds a draft release for the user to review and publish.
