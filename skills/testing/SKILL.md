# Diff-scoped testing

Test the change, not the whole repository. A good test fails when the behavior breaks and only then.

## Scope: the diff first

- Default base is `HEAD`: the working tree diff, including untracked files that belong to the change. Use the base, commit or release tag the user or handoff names instead when there is one.
  - Tracked edits: `git diff --stat HEAD`, then `git diff HEAD -- <paths>`. Untracked: `git ls-files --others --exclude-standard`.
  - Committed work on a branch: `git diff <base>...HEAD`. With working-tree edits: `git diff <base>`.
- Keep git read-only: add `--no-ext-diff --no-textconv`; no hooks, filters, checkout, stash or apply. Hub code reads git through `src/safe-git.js`.
- In Agent Hub, `changed_symbols {"base":"HEAD"}` lists changed declarations with callers. Search test files for those names; `symbol_context` shows a test count.
- Widen only when a changed caller, a shared contract or the request requires it.

## Decide what to test

List the behaviors the change adds, changes or could break, then cover the risky ones first:

- **Normal use**, with values that differ from the defaults, so an ignored input is noticed.
- **Boundaries:** empty, one, many, exactly at the limit and one past it, zero, negative, missing, `null`, duplicate.
- **Bad input:** wrong type, malformed, truncated, too large, unknown keys, non-ASCII, paths with spaces.
- **Failure of a dependency:** file locked or missing, permission denied, timeout, non-zero exit, partial answer, disk or network error.
- **State and order:** run twice, run at the same time, cancel halfway, restart, stale saved data, old file formats.
- **Security limits:** paths outside the allowed folder, links, injection text, refused permission, secrets kept out of output.
- **What must not happen:** nothing written on a dry run, no process started, no file left behind, other settings unchanged.

Use the lowest level that shows the real behavior: a unit test for logic, an integration test where parts meet (process, file, protocol, database). Use a fake only for what is slow, paid, random or outside your control, and keep it as strict as the real thing.

## Write tests that can fail

- **See it fail first.** For a bug, run the new test on the old code. For new behavior, break the code on purpose for a moment (flip the condition, return early), see red, and restore it. A test that never failed proves nothing.
- Name the test after the behavior and its condition, so a failure explains itself.
- Assert exact, observable results: values, specific errors, files, exit codes. Avoid bare truthiness, "does not throw", or a snapshot nobody reads. Do not repeat the implementation's formula in the expected value.
- Check that the interesting path really ran. A parity or fallback test needs proof that both sides were used, and a loop of assertions needs proof that it had items.
- One reason to fail per test. Use a table for many inputs, with the input in the message.
- When a rule should hold for all inputs (round trip, order does not matter, two implementations agree), test many generated inputs with a printed seed.

## Never weaken a test

- Never delete, skip, loosen or rewrite an assertion to get green, and never raise a timeout or add a retry to hide a flaky result.
- If a test encodes behavior the change replaces on purpose, report the conflict (`file:line`, old expectation, new behavior). Update it only when the task authorizes that behavior change, and keep its other assertions.
- When a test fails, decide with evidence whether the test or the code is wrong. Steelman the test: assume it is right until you can show why not.
- Never weaken production code to make testing easier.

## Deterministic, isolated and clean

- No dependence on test order, file listing order, locale, time zone, installed programs, the real home folder, personal settings or the network. Give programs under test their own config, home and environment. Never call paid helpers.
- Wait for a condition with a deadline, never a fixed sleep. Counting short sleeps is not a deadline: timers are coarse on Windows. Do not compare two different clocks. Inject time and randomness where possible.
- Use a fresh temporary folder per test and remove it afterwards, also when the test fails. Close handles, servers and child processes first.
- **Check that cleanup works.** A quiet `catch` around a delete hides leaks. Windows cannot delete a loaded library (`.node`, `.dll`) or an open file until the process ends, so load it from one shared place or in a child process, and count leftovers before and after a run.
- Restore changed globals, environment variables and mocks in a cleanup hook, not in the last line of the test.

## Run in layers

1. The smallest test file covering the change, with the repository's own runner. For Node: `node --test <file>`; if a Windows sandbox blocks child processes: `node --test --test-isolation=none <file>`.
2. Then the directly affected modules, type check, linter or an integration test for the changed path.
3. The full suite when the user asks, the change is cross-cutting, or repository rules require it.

Run a new timing, process or concurrency test several times, also while the machine is busy. Tests that pass here can fail elsewhere: try changed command-line tests with an empty home folder and a minimal PATH. Record each command and exit code. Name every check that was skipped and why; a skipped check is never a pass.

## Test Writer role

An orchestrator or auditor dispatches `role: "test-writer"` through the matching `ask_*` tool: an editing call (omit `read_only`) with absolute `cwd` and `skills: ["testing", "programming-principles"]`. With `read_only` it returns a concrete test plan and no edits. A read-only auditor cannot call `ask_*`; it returns `requestedRole: "test-writer"` and the orchestrator dispatches.

As Test Writer, edit test files and fixtures only. Leave implementation bugs as findings with the failing test in place, and never hide a red test.

## Handoff

First one line each, leaving out empty ones: `Changed: <test files>`; `Tests: <command> -> exit <code> (pass|fail); ...`; `Skipped: <check> (<reason>)`. Then end with the shared JSON handoff. The last fenced block is parsed and only these keys are allowed:

```json
{
  "version": 1,
  "requestedRole": "none",
  "findings": [
    {
      "location": "test/parse.test.js:18",
      "severity": "major",
      "issue": "Regression test for parse(null) still fails: parse throws instead of returning null",
      "action": "Fix the null guard at src/parse.js:42; the new test is left in place as the failing repro",
      "evidence": "node --test test/parse.test.js exits 1: TypeError: Cannot read properties of null (reading 'trim') at src/parse.js:42"
    }
  ]
}
```

- `requestedRole` is `none`, `test-writer` or `debloater`; use `none` when the assignment is complete.
- `findings` lists unresolved failures, conflicts or follow-ups only (`[]` when done). Each has exactly `location` (relative `file:line`), `severity` (`blocking`, `major`, `minor`, `nit`), `issue`, `action` and `evidence`, as single-line text without control characters.
