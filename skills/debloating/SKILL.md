# Debloating and optimizing

Make finished code smaller, simpler or faster without changing what it does. Run this after the audit's blocking and major findings are fixed: a cleanup of broken code hides the bug.

## Scope

- Default to the `[agent-hub changes]` section of the prompt, otherwise to the diff against `HEAD` (or the base the caller names), and the code it touches directly. Do not restyle the rest of the repository.
- Know the behavior you must keep: exports, settings, file formats, output texts, error types, limits, order of effects, security checks and fallbacks. Tests, docs and callers show it.
- Start from green tests. If the code to simplify has no test, ask for one first (`requestedRole: "test-writer"`).

## Look for

1. **Dead code:** unused exports, options, parameters, imports, files and settings; branches that cannot be reached; old fallbacks nobody can hit.
2. **Duplication:** the same rule, constant or parsing in several places; helpers the project, language or standard library already has.
3. **Needless layers:** one-use wrappers, options that only ever have one value, pass-through functions, state that can be computed from other state.
4. **Repeated work:** the same read, parse, query, clone or process start more than once; work inside a loop, a frame or a keystroke that could run once.
5. **Oversized parts:** long functions with separate jobs, deep nesting, long lists of near-equal cases that a table would replace.
6. **Noise:** comments that repeat the code, leftover debug output, checks for states that a boundary already excludes.

## Prove it before removing it

- Search for every use: `find_references`, `find_callers`, then `text_search` for the bare name, because names also appear in strings, settings, scripts, docs, HTML, other languages and dynamic lookups. A public export can have users outside the repository.
- Find out why the code is there (comments, tests, history). A strange check is often a fix for a real failure, such as a platform quirk or a race. Leave it unless you can show that the case cannot happen.
- Never remove or merge away: validation at trust boundaries, security or permission checks, locks, limits, timeouts, error handling with a purpose, cleanup, or accessibility.
- Do not weaken, skip or delete tests to shrink code. Remove a test only together with the behavior it covers, or when another test proves exactly the same thing.

## Optimize with numbers

- Measure the real path first (time, memory, count of reads or calls, package size), change one thing, measure again under the same conditions, and report both numbers.
- Fix the algorithm and the repeated work before micro-tuning. Drop an optimization that gains little or makes the code harder to follow.
- A cache needs a limit, a rule for when it is stale and a reason. Often removing the repeated call is better.

## Change safely

- Small, separate steps, each equal in behavior. Run the affected tests after each one, and undo a step that needs a test changed.
- Fewer lines is a result, not the goal. Do not squeeze code into dense one-liners, and do not add an abstraction that is longer than the repetition it replaces.
- Skip a cleanup when its risk outweighs the gain. List it with the reason, so nobody has to find it again.

## Debloater role

`role: "debloater"` works read-only unless the caller explicitly grants edits. In the Low, Medium and High presets it runs after the auditor. Pass `skills: ["debloating", "programming-principles"]` and absolute `cwd`.

Report the reduction (lines, calls or time, before and after) and what you skipped on purpose. Then end with the shared JSON handoff described in `auditing`: exactly `version` (1), `requestedRole` (`none`, `test-writer` or `debloater`) and `findings` with `location`, `severity`, `issue`, `action` and `evidence`. For a cleanup, `evidence` is the proof that behavior stays the same (the search that shows no users, or the test that covers it), and `severity` is normally `minor` or `nit`; use `major` only for a measured, noticeable cost. A real bug you meet is a finding for the orchestrator, not something to fix quietly.
