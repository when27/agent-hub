# Programming principles

These are defaults, not laws. Project instructions and existing conventions win over this file. Break a principle when that gives a clearly better result, and say why.

## Before editing

- Read the project instructions, the code you will change, its callers and its tests. Write down for yourself what must change and what must keep working.
- Reproduce a bug before fixing it. Fix the cause, not the symptom: ask which other callers or inputs hit the same cause.
- Look for an existing helper, pattern or library in the project before writing a new one.
- Lasting notes for agents are skills, and skills always go into Agent Hub, not into the project or one app. Load `skill-writing` before you write one.
- Check facts instead of guessing: function signatures, file formats, option names, versions. Say so when something could not be checked.
- Prefer the smallest focused change that solves the whole problem. Leave unrelated code, formatting and other people's unsaved or uncommitted work alone; mention unrelated problems instead of fixing them.

## Naming and readability

- Capitalize function names and use camelCase for normal variables, unless the project has its own convention; then follow the project.
- Choose names that explain purpose at a glance, with units where they matter (`timeoutMs`, `sizeBytes`). Booleans read as statements (`isReady`, `hasLock`). A later reader has only the name to go on.
- Write readable code over clever code. If a trick is really needed, add a short comment saying why.
- Comments explain why, limits and surprises. Do not restate the code or describe the edit history.
- Keep functions to one job and nesting shallow: handle invalid cases first and return early. Keep variables in the smallest scope and constant where possible. Avoid hidden global state.

## Design

- Use SOLID and similar principles where they make the code simpler to change. Do not add layers, options or interfaces for needs that do not exist yet.
- Keep one source of truth for each rule, constant, schema and default. When the same value must live in two places, add a test that compares them.
- Separate decisions from side effects: pure functions decide, thin code at the edge reads files, starts programs or draws.
- Keep public contracts stable (exports, file formats, settings, command output). When one must change, update every caller, old saved data, docs and tests in the same change.

## Defensive programming

- Validate input at trust boundaries: user input, files, network, environment, other programs and model output. Check type, range, size and shape, and reject unknown values. Trust validated data inside.
- Handle empty, missing, very large, duplicate, malformed and non-ASCII input, and paths with spaces.
- Never swallow an error silently. Handle it, or pass it on with context (what was attempted, on what). An empty `catch` needs a comment saying why it is safe and what is left behind.
- Do not report success before it is checked: test exit codes, look at the result, and treat a partial failure as a failure.
- Give every external call a timeout and every loop, queue, cache and buffer a limit.
- Release what you acquire (files, locks, timers, listeners, child processes, temporary folders) on every path, including errors and cancellation.
- Make writes of important files atomic (write a new file, then rename), keep them safe to run twice, and never destroy the old copy before the new one is complete.
- For concurrent code, ask what happens if two run at once, one stops halfway, or answers come back in another order. Re-check state after every wait. Never use a sleep as synchronization.

## Security

- Never put secrets or private data into code, logs, error messages, examples, tests or command lines. If something looks like a non-public key, stop and ask.
- Pass program arguments as a list, never as a built shell string. Use parameters for SQL and escaping or text nodes for HTML.
- Resolve paths and check that they stay inside the allowed folder, including through links, `..` and other drives.
- Use the least permission that works, safe defaults, and refuse when a security check cannot decide.
- Add a dependency only when it earns its place: check that it exists under that exact name, is maintained and pinned. Never weaken a check to make something work.

## Efficiency and bloat

- Choose the right data structure and avoid repeated work: no file read, query, process start or full scan inside a loop when once is enough.
- Measure before optimizing and compare after. Keep an optimization only when the gain is real and the code stays readable.
- Before finishing, reread your own diff and remove what is not needed: dead code, unused options and imports, duplicate helpers, one-use wrappers, debug output, impossible checks and comments that say nothing.

## Platform care

- Do not assume one system. Watch path separators, file name case, line endings, encodings, locale, time zones, file order in listings and executable lookup.
- On Windows a file in use or a loaded library cannot be deleted or replaced, and programs may be locked by a scanner for a moment.
- Compare times from one clock only; use a monotonic clock for durations.

## Tests

- Add or update tests for changed behavior, including a meaningful failure case, then run the relevant checks. Load `testing` for the details.
- Go beyond examples where the code calls for it:
  - parser, decoder or other untrusted input: **fuzz testing** with a printed seed;
  - a rule for all inputs, such as a round trip: **property-based testing**;
  - a security check, limit or other rule that must not break unnoticed: **mutation testing**, which breaks the code on purpose to see whether a test notices;
  - a rewrite, a faster version or a second language: **differential testing** against the old one;
  - state, locks and caches: **model-based** and **concurrency testing**;
  - files, network and processes: **fault injection** at every step;
  - saved data and public formats: **compatibility testing** with real older samples;
  - hot paths and long-running programs: **performance and soak testing** against a measured baseline.
- Make code easy to test: pass in time, randomness, file access and process starts, keep decisions in pure functions, and give loops and input a limit that a test can lower.
- Do not edit a test just to make it pass. Unless the behavior itself was meant to change, a failing test is telling you something. Do the opposite: make tests harder and prepare for the worst case.

## Before you say it is done

1. Read the whole diff once as a critical reviewer. Check every caller of what you changed or removed.
2. Run the affected tests, type check and linter, and use the changed feature the way a user would when possible.
3. Update docs, examples, help text and settings that describe the old behavior.
4. Clean up after yourself: temporary files, folders, copies, build outputs and processes that you, your tests or your helpers created. Check that they are really gone, because a cleanup step that fails quietly still leaves files.
5. Report what changed, what you verified and how, and what is still uncertain. A check you skipped is not a pass.
