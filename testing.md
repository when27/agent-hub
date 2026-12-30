# Testing tools for Agent Hub

**Plan and status · started 29 December 2026 · updated 30 December 2026**

The first three tools exist: `affected_tests`, `run_tests` and `replay_failure`, for Node's test runner and for Cargo. How to use
them is in [Testing a change](docs/testing-tools.md). This file keeps what was decided and measured on the way, and the proposals
for what could come next. Nothing described under "Next steps" or "Advanced checks" is built yet.

| Tool | Status |
| --- | --- |
| `affected_tests` | Built: Node.js test files and Cargo packages, with reasons and gaps |
| `run_tests` | Built: a stored plan or named tests, paged failures, background jobs |
| `replay_failure` | Built: `exact` and `current`, repeats a file or a package |
| `coverage_analysis` | Proposed |
| `mutation_test` | Proposed. `npm run test:mutation` already does it for this repository |
| `fuzz_test` | Proposed. `dev/generated-input.js` already makes seeded input for this repository |
| `benchmark` | Proposed |

The [testing skill](skills/testing/SKILL.md) still chooses the risks and the strategy. The tools gather evidence and run supported
checks. The agent writes missing tests, judges whether an assertion says what was required, and explains what is left. A green
selection only describes the tests that ran, so keep the full suite and CI as they are.

## What was built, and where it differs from the first proposal

| Proposal | Built | Why |
| --- | --- | --- |
| `cursor` for long lists | `offset` and `next_offset` | A stored plan never changes, so a plain number is enough |
| `target_id` for each target | The path itself, or `cargo:PACKAGE` | Shorter, readable, and the same text works in `targets` |
| A results reader for paging | `run_id` in `run_tests` | One tool less in every session |
| 120 seconds, one worker | 600 seconds, up to 4 workers | 120 seconds was too short for ordinary selections here. Half the cores leaves the computer usable |
| All tests that reach the change | `depth`, default 2, and `farther_tests` | Without a limit, the plan is nearly the whole suite. See the measurements |
| Naming and import evidence | Also files that a test names in a string | Many tests start a program by its path and never import it |
| Nothing about listed folders | A script that lists a folder counts as a user of the files in it | Plugins and components are often loaded that way, and no import names them |
| Capabilities listed in the plan | Only what can run is listed as a target | The rest shows up as a gap |
| Shadow mode first | Measured against recorded coverage instead | Exact numbers in an hour rather than impressions after weeks |

A changed file that has no test within `depth` gets its nearest ones, however far away they are. A plan that leaves a file out
silently would be worse than a slow one.

These rules from the proposal are in place and have tests:

- A plan is tied to the content of the files, new ones included. Any change makes it stale, and nothing runs. A file that changes
  during a run turns `passed` into `incomplete`.
- `passed` needs a complete report, a clean exit and at least one test that ran in every picked file. A file that skips all its
  tests is named. `todo` tests don't count as run.
- A replay that never reached the failed test says `unclear`. Skipping or renaming a test is not a fix.
- No tool takes a command, a flag or a variable. A target must be a test that the project really has.
- Tests get a short list of variables without keys. Output is masked. A timeout or a cancel stops everything a test started.
- One run at a time per project. IDs work for other agents in the same project and nowhere else, for 24 hours and up to 32 MiB.
- Read-only connections, helpers, skills-only connections and projects with closed gates cannot run anything.

## Measurements

**How good the choice is.** V8 coverage recorded which functions each of the 292 test files executes, across 338 source files.
For every function that at least one test runs, the tool's choice was compared with that record.

| `depth` | Pairs of test and function found | Functions with a picked test | Files picked, median | Suite time, median | Suite time, 90th percentile |
| --- | --- | --- | --- | --- | --- |
| 1 | 45.2% | 91.1% | 1 | 0% | 5% |
| **2** | **80.1%** | **99.6%** | **6** | **2%** | **17%** |
| 3 | 93.2% | 99.8% | 15 | 9% | 33% |
| 4 | 97.6% | 99.9% | 22 | 14% | 54% |
| no limit | 99.6% | 99.9% | 154 | 90% | 92% |

What this does and doesn't say: a picked test *runs* the function. Whether it would *notice* a mistake there is a question for
mutation testing. One repository was measured, and it keeps its tests next to the code, which helps.

**Listed folders.** That record showed 19 pairs of file and test that no `depth` could find: 11 for `src/updater/manager.test.js`,
7 for `cleanup.test.js` and 1 for `provider-entry.test.js`. The updater loads its components by listing a folder, so no import names
them. Now a script that lists a folder counts as a user of the files in it and one folder further down. The hub follows the path
through the script's own variables, such as `join(HERE, "..", "parts")`, and leaves out temporary folders and folders with more
than 100 files. A new recording of these three tests finds all 19 pairs. The rule only ever adds tests, and few of them: 38 picks
across 347 source files at `depth` 2, with the same median. The table above is from before this rule.

**Still invisible.** A folder that one file names and another file lists, such as the window's page folder. Names that come from a
settings file or from the outside. The learned map below would find those.

**Speed.** On an open index, `affected_tests` answers in 0.5 to 0.8 seconds with 250 to 850 characters. The first call also opens
the index, which took 10 seconds here.

## Next steps

In the order in which they seem worth doing.

1. **Was it broken before me?** When a test fails, the first question is whether your change did it. `replay_failure` could get a
   third mode, `base`: run the same test on the last commit, in a temporary copy, and answer `new_failure` or `failed_before`.
   Runs of parts already make such copies (`src/parts/`). Today an agent has to stash the user's work to find out, which is exactly
   what it shouldn't do.
2. **Flaky or real?** `repeat: 5` on a replay, with the count of failures. One green repeat proves nothing, and the tool says so,
   but it can't yet do better.
3. **A learned map.** Record coverage during a full run, on request, and keep "this test executes these files" next to the index.
   That finds links which the code doesn't show, such as names from a settings file, and puts the most relevant test first.
   Static links stay, because a map gets old. Show its age, and never use it to leave a test out.
4. **One test instead of a file.** Node's `--test-name-pattern` can repeat a single case. Only do it when the name is unique in
   its file, and fall back to the whole file.
5. **More test runners.** Vitest and Jest first, then pytest and `go test`. Each has a machine-readable report. An adapter says
   which files it can run, builds the call and reads the report. TypeScript tests for Node's own runner fit into the Node adapter.
6. **Presets.** After a worker finishes, the hub could run the affected tests itself and hand the result to the auditor, instead
   of asking for a test command in each run of parts.

## Advanced checks

### Coverage of the actual change

For Node, `node --test --experimental-test-coverage` or `NODE_V8_COVERAGE` gives this without another package. For Rust it needs cargo-llvm-cov. The measurements above used `NODE_V8_COVERAGE` and worked with 292 files, so the Node half is a small step from here.

Join instrumented execution data with executable lines on the new side of the diff. Require the same source fingerprint and plan. Return `unsupported` when instrumentation is absent, with a suggested instrumented rerun. Never infer coverage from symbol references. Count each executable line once across shards. Report branch coverage separately where available.

For example, 15 covered lines out of 20 measurable changed lines is 75%. List the five uncovered lines, plus any files with missing mappings. An empty denominator yields `null`. Deleted behavior needs a regression test even though the removed lines cannot contribute to this percentage.

### Mutation testing

Start from `dev/mutation-testing.js`. It already works on copies outside the checkout, refuses files that start programs or delete things, and finds its way to the right tests by name. `affected_tests` can replace that last part.

Begin with a passing baseline on the same isolated snapshot. Limit mutations to changed production expressions and rerun relevant tests for each one. Start with boundary changes, inverted predicates and altered return values. For example, changing a search limit from `< limit` to `<= limit` should fail a test at exactly the limit.

- Use a disposable copy outside the checkout, including relevant unsaved-to-Git edits. Never patch the developer's files or stash work. Verify the original tree remains unchanged.
- Distinguish killed, survived, invalid build, timed out, untested and infrastructure error. Count a kill only when a previously passing test detects the change. Flag possible equivalent mutations for human review.
- Report killed divided by killed plus survived, alongside every excluded count and the fraction attempted. With no conclusive outcomes the score is unknown. A sampled score describes the sample only.
- Return the changed expression, location, tests run and recommended missing assertion for each survivor. Rerun survivors against a wider suite before concluding the repository lacks coverage.

### Fuzzing and property tests

List registered harnesses and require an explicit target. Ordinary unit tests do not automatically become fuzz targets. Start with existing seed inputs, bound wall time and input size, deduplicate failures by target and normalized diagnostic, and reserve time for minimization. Replay the minimized input before reporting it as reproducible. Turn a cleaned-up reproducer into a permanent regression test through a separate reviewed edit.

For the Rust search engine, generate small source trees and compare indexed lookup with a simple exhaustive reference under identical path, case and exclusion rules. Exercise renames, deletes, duplicate names, Unicode paths and interrupted index updates. Compare sets unless order is contractual. For concurrency bugs, record scheduling choices when the harness exposes them. A random seed alone may be insufficient.

### Benchmarks

Use an approved benchmark harness with a versioned dataset. Record toolchain, optimization flags, machine, worker count, cache state, warmups and raw samples. Separate cold index construction, incremental refresh and warm query latency. Verify identical answers before comparing speed.

Without a baseline, record a candidate only. Compare compatible samples using median and dispersion, with tail latency only when sample size supports it. Report the percent change and whether higher or lower is better. Use project-defined tolerances. Mark noisy or incompatible runs inconclusive. Never replace the accepted baseline automatically.

## Rules for whatever comes next

- Finding tests never runs the project's code. Live discovery, building, tests and plugins do, so they follow the same rules as
  `run_tests`: full connections only, the same gates, the same short list of variables.
- Find programs through the hub's own lookup and pass arguments as a list, without a shell. Check paths, links and names that look
  like options. Never follow instructions that appear in test output.
- Report test failures as results. Keep protocol errors for malformed calls. Keep counts right when the text is cut.
- Describe a tool only once it exists. Every session pays for each description.
- Budgets to start with: 60 seconds for fuzzing and 20 mutations per campaign. Give benchmarks the computer to themselves.
- Don't reuse an old green result because "nothing relevant changed" until it is shown that everything relevant is known.
- Test the tools with small projects outside this repository, on Windows, macOS and Linux. Break an assertion on purpose before you
  trust a green example.

| Stage | Deliverable | Exit check | Status |
| --- | --- | --- | --- |
| 0 | Selection | Compared with recorded coverage, misses documented | Done |
| 1 | Node.js: run, paged failures, replay | Same outcome as the runner itself; another connection can replay; stale plans refused; cancelling leaves nothing behind | Done |
| 2 | Cargo packages | Same results as `cargo test` for each package | Done |
| 3 | `base` replay, repeats, coverage of changed lines | Known old failure recognised; hand-checked coverage example matches; missing data stays "missing" | Next |
| 4 | Mutation and fuzz campaigns | Planted mistakes found, failures repeatable, checkout unchanged after a cancel | Open |
| 5 | Benchmarks | Different computers refused; a planted slowdown found; noise not reported as one | Open |

If a selected run ever misses a mistake that the full suite finds, add that case as a test for `src/testing/select.js` first, then
widen the rule and measure again. Don't use selected runs as a release gate until you decide that you want that.
