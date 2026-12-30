# Testing a change

You changed a few files. Which tests should run now? The whole suite is safe but slow, and picking by hand misses some. Agent
Hub gives your agents three tools for this: one finds the tests that belong to a change, one runs them, and one repeats a
failure after a fix.

```text
affected_tests {}                                       which tests, and why. Runs nothing
run_tests {"plan_id":"plan_3f0c..."}                    runs exactly those
replay_failure {"replay_id":"replay_...","mode":"current"}   did the fix help?
```

They work for JavaScript projects that use Node's own test runner (`node --test`) and for Rust projects with Cargo. The project
needs an [index](project-search.md) and should be in Git. Only full connections get the tools: helpers and `skills-only`
connections don't see them, so nobody but your own agent starts tests this way.

## 1. Find the tests

`affected_tests` compares your working tree with the last commit, new files included, and looks for tests that reach a changed
file. Every test comes with its reason:

| Reason | Meaning |
| --- | --- |
| `edited_test` | You changed the test itself |
| `matching_test_file` | It carries the name of the changed file: `a.test.js` for `a.js` |
| `imports_changed_file` | It imports the file |
| `names_changed_file` | It mentions the file by name, for example to start it as a program |
| `lists_folder` | It lists the folder that the file is in, for example to load every plugin there |
| `reaches_changed_file` | It gets there through other files. `via` shows the way |
| `changed_package`, `dependent_package`, `workspace_config` | A Cargo package that changed, one that uses it, or all of them after a change to the workspace |

| Option | What it does |
| --- | --- |
| `base` | Compare with another commit, branch or tag. The default is `HEAD` |
| `scope` | `working_tree` (default) covers everything since `base`. `branch` covers only the commits since you left `base`, and needs a clean working tree |
| `paths` | Look only at these changed files or folders |
| `depth` | How many steps away a test may be. The default is 2 |
| `plan_id`, `offset`, `limit` | Show an earlier plan again, or more of a long one |

The answer has a `status`: `ready`, `partial` (some changes could not be judged), `no_matches` or `no_changes`. With `partial` and
`no_matches`, read `gaps` and think about the `fallback`, which is usually the whole suite. The hub never starts that by itself.

| Gap | Why the plan may miss something |
| --- | --- |
| `no_test_found` | No test reaches this file |
| `test_deleted` | A test was removed, so nothing checks what it checked |
| `package_changed` | New versions of packages can break anything |
| `custom_test_script` | `npm test` does more than `node --test`, for example a setup step that is missing here |
| `private_or_ignored` | Changed files that the index leaves out. Their names aren't shown |

Two more fields help you judge the plan. `farther_tests` says how many tests reach the change only after more steps than `depth`,
and `untested` lists changed documents and pictures that no test mentions.

### How good is the choice?

We ran all 292 test files of Agent Hub and recorded which functions each one really executes. Then we checked, for every function
that a test runs, which tests the tool would pick after a change to its file:

| `depth` | Functions with at least one test that runs them | Share of all tests that run them | Time of the picked tests, median and 90th percentile |
| --- | --- | --- | --- |
| 1 | 91.1% | 45.2% | under 1% and 5% of the suite |
| **2** | **99.6%** | **80.1%** | **2% and 17%** |
| 3 | 99.8% | 93.2% | 9% and 33% |
| 4 | 99.9% | 97.6% | 14% and 54% |
| no limit | 99.9% | 99.6% | 90% and 92% |

So the default is right for the many small checks while you work, and the full suite still belongs at the end. Some links leave no
trace in the code, for example a file name that comes from a settings file, and then no `depth` finds them.

## 2. Run them

`run_tests` takes one of three things: a `plan_id`, a list of `targets` such as `["src/a.test.js", "cargo:search-engine"]`, or the
`run_id` of an earlier run whose other failures you want to read.

| Option | What it does |
| --- | --- |
| `timeout_sec` | Time limit for everything together. Default 600, at most 5400 |
| `jobs` | How many test files run at once. The default is half your processor cores, at most 4 |
| `background` | Returns a job at once. `wait_jobs` waits for it or cancels it |

You get the counts, the first five failures with expected and actual values, and a `replay_id` for each. `passed` is strict on
purpose. It means that every picked test file ran at least one test, nothing failed, and no file changed in the meantime. A file
whose tests all skip themselves, for example on another system, is allowed, and `only_skipped_tests` names it. In every other case
the status says so:

| Status | Meaning |
| --- | --- |
| `failed` | A test failed |
| `incomplete` | Nothing failed, but it isn't a clean pass either: no test ran, a file didn't report, or files changed during the run |
| `error` | It could not run: the build failed, files changed since the plan was made (`stale_plan`), or a test now lies behind a link that leaves the project |
| `timeout`, `cancelled` | Stopped, together with every program the tests had started. What finished by then is still counted |
| `unsupported` | Node.js or Cargo isn't installed |
| `blocked` | Not allowed here, or another run is active in the same project |

`passed` speaks only for the tests in the plan. Keep running your full suite before you publish. In a folder without Git, nobody
can tell whether a file changed during the run, so the answer then carries the gap `changes_not_checked`.

## 3. Repeat a failure

`replay_failure` runs the file or the Cargo package of one failure again and compares the result: `same_failure`,
`different_failure`, `did_not_recur` or `unclear`. It is `unclear` when that test didn't run at all, for example because it is now
skipped, renamed, or its file no longer loads.

- `exact`, the default, asks whether the failure happens again on the same code. It refuses when files changed since.
- `current` runs the code as it is now. Use it to check a fix.

The ID works for 24 hours and for every agent of this hub that works in the same project. One agent can find a failure and
another one can fix it. A failure that doesn't come back once isn't proof: a flaky test does that too.

## What to know about safety

Running tests means running the project's code, with your rights on your computer. That is the same as typing `node --test`
yourself, so only do it in projects you trust.

- Your agent's app asks for permission as it does for any other tool, following your settings there.
- A [read-only](agents.md#mcp-modes) connection can plan but not run. So can a project where
  [`approvalGates`](configuration.md) takes commands away from agents.
- No tool here takes a command, a flag or a variable. Targets must be tests the project really has.
- Tests get a short list of normal variables such as `PATH`, and none of your keys. A test that needs one has to run in your
  own terminal.
- When a run ends or is stopped, so is everything its tests started. On Windows this needs the hub's
  [native files](development.md#native-files). Without them, the answer tells you when a program may still be running.
- Keys that show up in test output are masked before an agent sees them. Plans and results stay in the hub's own folder for 24 hours.
