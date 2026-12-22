# Diff-scoped testing

Use before adding or updating tests or verifying a change. Test the change, not the whole repository.

## Scope: the diff first

- Default base is `HEAD`: the working tree diff against it, including relevant untracked files.
  - `git diff --stat HEAD` then `git diff HEAD -- <paths>` for tracked edits.
  - `git ls-files --others --exclude-standard` for untracked files; include only those that belong to the change.
- If the user or handoff names a base, commit or release tag, use that instead. For committed work on the branch: `git diff <base>...HEAD`; to include working-tree edits: `git diff <base>` (list untracked files separately as above).
- In Agent Hub, `changed_symbols {"base":"HEAD"}` (or the explicit base) lists added, changed and removed declarations with their callers and caps large diffs. Use those symbols and the diff to find affected tests: search test files for the symbol names; `symbol_context` shows a declaration's test count.
- Hub git reads go through `src/safe-git.js`. A direct `git diff` must stay read-only: use `--no-ext-diff --no-textconv` and never run filters, hooks, checkout or apply.
- Do not scan or test unrelated modules. Widen only when a changed caller or the request requires it.

## Run targeted tests first

1. Run the smallest existing test file(s) covering the change with the repository's own runner. For Node: `node --test <file>`; if a Windows sandbox blocks child processes: `node --test --test-isolation=none <file>`.
2. Only after they pass, run the next layer: directly affected modules, type check, or an integration test for the changed path. Run the full suite only when the user asks, the change is cross-cutting, or repository rules require it.
3. Record each command and its exit code. If a check was skipped or could not run, name it and say why. A skipped check is never a pass.

## Add or update tests without weakening them

- Preserve existing assertions. Never delete, skip, loosen or rewrite an assertion just to get green. If an existing test encodes behavior this change intentionally replaces, stop and report a conflict (`file:line`, old expectation, new behavior). Update it only when the task explicitly authorizes that behavior change.
- Add a meaningful regression test for the defect or new behavior: it should fail on the old code and pass with the fix. When reproducing a bug, observe the failure first if feasible.
- Include a real failure case (invalid input, missing permission, error branch, boundary or empty state), not only the happy path. Assert observable outcomes and specific errors, not internals.
- Keep tests deterministic and isolated: temporary folders, cleanup, no real network or paid helpers, no dependence on file order or local settings. Add or edit only tests covering the change.
- Never weaken production checks or tests to hide a failure. If a test fails, decide with evidence whether the test or the implementation is wrong and report it honestly.

## Test Writer role

`test-writer` is a role an orchestrator or auditor dispatches through the matching `ask_*` tool with `role: "test-writer"` (an editing call: do not pass `read_only`; pass `skills: ["testing", "programming-principles"]` and absolute `cwd`). A read-only call gets a concrete test plan and no edits. A read-only auditor helper cannot call `ask_*`; it returns `requestedRole: "test-writer"` in its handoff so the orchestrator can dispatch.

## Handoff

Report commands, exit codes and skipped checks in up to three compact lines, then end with the shared fenced JSON handoff (last fenced block is parsed; only these keys are allowed):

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

- Before the block, one single line each: `Changed: <test files>`; `Tests: <command> -> exit <code> (pass|fail); ...`; `Skipped: <check> (<reason>)`. Omit empty lines.
- `version` is `1`. `requestedRole` is one of `none`, `test-writer`, `debloater`; use `none` when the assignment is complete.
- `findings` lists unresolved failures, conflicts or follow-ups only (`[]` when done). Each finding has exactly `location` (relative `file:line`, e.g. `src/parse.js:42` or `test/parse.test.js:18`), `severity` (`blocking`, `major`, `minor`, `nit`), `issue`, `action`, `evidence` — single-line text, no control characters. Leave implementation bugs for the orchestrator as findings; never hide a red test.
