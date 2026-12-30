import test from "node:test";
import assert from "node:assert/strict";
import { id, readWorkspaces, packagesFor, buildInvocation, parseReport } from "./index.js";
import { forRounds, damageText } from "../../../dev/generated-input.js";

const cleanStdout = `
running 5 tests
test tests::fails ... FAILED
test tests::ignored ... ignored
test tests::ignored_with_reason ... ignored, not ready
test tests::panics_as_expected - should panic ... ok
test tests::passes ... ok

failures:

---- tests::fails stdout ----

thread 'tests::fails' (8224) panicked at src\\lib.rs:22:9:
assertion \`left == right\` failed
  left: 4
 right: 5
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace


failures:
    tests::fails

test result: FAILED. 2 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 1 test
test integration_passes ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 1 test
test src\\lib.rs - (line 3) ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.01s
`;

const cleanStderr = `   Compiling tiny v0.1.0 (C:\\Users\\Administrator\\AppData\\Local\\Temp\\`
  + `dsh-qEiHJi\\ah-cargo-clean-bd59939e0cd24c629e8b0b39148c943d)
    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 2.26s
     Running unittests src\\lib.rs (target\\debug\\build\\tiny/6dc840da096f3c8f\\out\\tiny-6dc840da096f3c8f.exe)
error: test failed, to rerun pass \`--lib\`
     Running tests\\integration.rs (target\\debug\\build\\tiny/6094d9157e01cd78\\out\\integration-6094d9157e01cd78.exe)
   Doc-tests tiny
error: 1 target failed:
    \`--lib\`
`;

const compileStderr = `   Compiling badcrate v0.1.0 (C:\\Users\\Administrator\\AppData\\Local\\Temp\\`
  + `dsh-qEiHJi\\ah-cargo-clean-bd59939e0cd24c629e8b0b39148c943d\\bad)
error[E0425]: cannot find value \`missing_value\` in this scope
 --> src\\lib.rs:3:12
  |
3 |     text + missing_value
  |            ^^^^^^^^^^^^^ not found in this scope

error[E0308]: mismatched types
 --> src\\lib.rs:2:21
  |
2 |     let text: i32 = "not a number";
  |               ---   ^^^^^^^^^^^^^^ expected \`i32\`, found \`&str\`
  |               |
  |               expected due to this

Some errors have detailed explanations: E0308, E0425.
For more information about an error, try \`rustc --explain E0308\`.
error: could not compile \`badcrate\` (lib) due to 2 previous errors
warning: build failed, waiting for other jobs to finish...
error: could not compile \`badcrate\` (lib test) due to 2 previous errors
`;

const compileErrorExpected = `error[E0425]: cannot find value \`missing_value\` in this scope
 --> src\\lib.rs:3:12
  |
3 |     text + missing_value
  |            ^^^^^^^^^^^^^ not found in this scope

error[E0308]: mismatched types
 --> src\\lib.rs:2:21
  |
2 |     let text: i32 = "not a number";
  |               ---   ^^^^^^^^^^^^^^ expected \`i32\`, found \`&str\`
  |               |
  |               expected due to this

Some errors have detailed explanations: E0308, E0425.
For more information about an error, try \`rustc --explain E0308\`.
error: could not compile \`badcrate\` (lib) due to 2 previous errors
warning: build failed, waiting for other jobs to finish...
error: could not compile \`badcrate\` (lib test) due to 2 previous errors`;

const fakeStdout = `
running 7 tests
test tests::fails ... FAILED
test tests::ignored ... ignored
test tests::ignored_with_reason ... ignored, not ready
test tests::panics_as_expected - should panic ... ok
test tests::passes ... ok
test tests::prints_fake_results ... FAILED
test tests::should_panic_without_panic - should panic ... FAILED

failures:

---- tests::fails stdout ----

thread 'tests::fails' (29884) panicked at src\\lib.rs:28:9:
assertion \`left == right\` failed
  left: 4
 right: 5
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace

---- tests::prints_fake_results stdout ----
running 99 tests
test fake::thing ... FAILED
test result: ok. 42 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s

thread 'tests::prints_fake_results' (21584) panicked at src\\lib.rs:58:9:
real failure after fake output

---- tests::should_panic_without_panic stdout ----
note: test did not panic as expected at src\\lib.rs:51:8

failures:
    tests::fails
    tests::prints_fake_results
    tests::should_panic_without_panic

test result: FAILED. 2 passed; 3 failed; 2 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 2 tests
test integration_fails ... FAILED
test integration_passes ... ok

failures:

---- integration_fails stdout ----

thread 'integration_fails' (8148) panicked at tests\\integration.rs:8:5:
one is not two
note: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace


failures:
    integration_fails

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s


running 2 tests
test src\\lib.rs - add (line 3) ... FAILED
test src\\lib.rs - broken_doc (line 12) ... FAILED

failures:

---- src\\lib.rs - add (line 3) stdout ----
error[E0425]: cannot find function \`add\` in this scope
 --> src\\lib.rs:4:12
  |
4 | assert_eq!(add(2, 3), 5);
  |            ^^^ not found in this scope
  |
help: use the \`.\` operator to call the method \`Add::add\` on \`{integer}\`
  |
4 - assert_eq!(add(2, 3), 5);
4 + assert_eq!(2.add(3), 5);
  |

error: aborting due to 1 previous error

For more information about this error, try \`rustc --explain E0425\`.
Couldn't compile the test.
---- src\\lib.rs - broken_doc (line 12) stdout ----
error[E0425]: cannot find function \`add\` in this scope
  --> src\\lib.rs:13:12
   |
13 | assert_eq!(add(1, 1), 3);
   |            ^^^ not found in this scope
   |
help: use the \`.\` operator to call the method \`Add::add\` on \`{integer}\`
   |
13 - assert_eq!(add(1, 1), 3);
13 + assert_eq!(1.add(1), 3);
   |

error: aborting due to 1 previous error

For more information about this error, try \`rustc --explain E0425\`.
Couldn't compile the test.

failures:
    src\\lib.rs - add (line 3)
    src\\lib.rs - broken_doc (line 12)

test result: FAILED. 0 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.27s
`;

const fakeStderr = `    Finished \`test\` profile [unoptimized + debuginfo] target(s) in 0.02s
     Running unittests src\\lib.rs (target\\debug\\build\\tiny/6dc840da096f3c8f\\out\\tiny-6dc840da096f3c8f.exe)
error: test failed, to rerun pass \`--lib\`
     Running tests\\integration.rs (target\\debug\\build\\tiny/6094d9157e01cd78\\out\\integration-6094d9157e01cd78.exe)
error: test failed, to rerun pass \`--test integration\`
   Doc-tests tiny
error: doctest failed, to rerun pass \`--doc\`
error: 3 targets failed:
    \`--lib\`
    \`--test integration\`
    \`--doc\`
`;

const zeroCounts = { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 };

function programOutput(name, outcome) {
  if (outcome === "failed") {
    return `running 1 test\ntest ${name} ... FAILED\n\nfailures:\n\n---- ${name} stdout ----\n`
      + `thread '${name}' panicked at src/lib.rs:1:1:\nboom\n\nfailures:\n    ${name}\n\n`
      + "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n";
  }
  const counts = outcome === "ok" ? "1 passed; 0 failed; 0 ignored" : "0 passed; 0 failed; 1 ignored";
  return `running 1 test\ntest ${name} ... ${outcome}\n\n`
    + `test result: ok. ${counts}; 0 measured; 0 filtered out; finished in 0.00s\n`;
}

function readTextFrom(texts) {
  return (path) => (texts.has(path) ? texts.get(path) : null);
}

function workspaceFixture() {
  const texts = new Map([
    ["ws/Cargo.toml", `[workspace]
resolver = "2"
members = ["crates/*", "tools/cli"]
exclude = ["crates/skip"]

[workspace.dependencies]
shared = { path = "crates/shared" }
`],
    ["ws/crates/shared/Cargo.toml", `[package]
name = "shared"
version = "0.1.0"
`],
    ["ws/crates/mid/Cargo.toml", `[package]
name = "mid"
version = "0.1.0"

[dependencies]
shared = { workspace = true }

[dev-dependencies]
app = { path = "../app" }
`],
    ["ws/crates/app/Cargo.toml", `[package]
name = "app"
version = "0.1.0"

[dependencies]
mid = { path = "../mid" }
`],
    ["ws/crates/skip/Cargo.toml", `[package]
name = "skip"
version = "0.1.0"
`],
    ["ws/tools/cli/Cargo.toml", `[package]
name = "cli"
version = "0.1.0"

[dependencies]
renamed = { path = "../../crates/shared", package = "shared" }

[target.'cfg(unix)'.dependencies]
mid = { path = "../../crates/mid" }
`],
    ["single/Cargo.toml", `[package]
name = "single"
version = "0.1.0"
`],
    ["bad-parse/Cargo.toml", "this is [not toml"],
    ["bad-types/Cargo.toml", `[workspace]
members = "crates/*"
`],
    ["escape/Cargo.toml", `[workspace]
members = ["../../outside"]
`],
    ["huge/Cargo.toml", `[workspace]
members = ["${"a".repeat(600)}"]
`],
    ["bad-dep/Cargo.toml", `[package]
name = "bad-dep"
version = "0.1.0"

[dependencies]
bad = 7
`],
    ["proto/Cargo.toml", `__proto__ = { polluted = true }

[package]
name = "proto"
version = "0.1.0"

[dependencies]
__proto__ = { path = "../single" }
`],
  ]);
  const files = [
    ...texts.keys(),
    "ws/crates/shared/src/lib.rs",
    "ws/crates/app/src/main.rs",
    "ws/crates/mid/src/lib.rs",
    "ws/crates/skip/src/lib.rs",
    "ws/Cargo.lock",
    "ws/rust-toolchain.toml",
    "ws/.cargo/config.toml",
    "ws/fixtures/data.json",
    "ws/target/debug/out",
    "single/src/lib.rs",
  ];
  files.push("no-text/Cargo.toml");
  return { files, readText: readTextFrom(texts) };
}

test("id names the adapter", () => {
  assert.equal(id, "cargo");
});

test("readWorkspaces finds workspaces, globs, path deps and problems", () => {
  const { files, readText } = workspaceFixture();
  const requested = [];
  const result = readWorkspaces({
    files,
    readText: (path) => {
      requested.push(path);
      return readText(path);
    },
  });

  assert.deepEqual(result.problems, [
    { path: "bad-dep/Cargo.toml", reason: "manifest_invalid" },
    { path: "bad-parse/Cargo.toml", reason: "manifest_invalid" },
    { path: "bad-types/Cargo.toml", reason: "manifest_invalid" },
    { path: "escape/Cargo.toml", reason: "manifest_invalid" },
    { path: "huge/Cargo.toml", reason: "manifest_invalid" },
    { path: "no-text/Cargo.toml", reason: "manifest_unreadable" },
  ]);
  assert.deepEqual(result.workspaces.map((workspace) => workspace.manifest), [
    "bad-dep/Cargo.toml",
    "bad-types/Cargo.toml",
    "escape/Cargo.toml",
    "huge/Cargo.toml",
    "proto/Cargo.toml",
    "single/Cargo.toml",
    "ws/Cargo.toml",
    "ws/crates/skip/Cargo.toml",
  ]);
  assert.deepEqual(result.workspaces.find((ws) => ws.manifest === "bad-types/Cargo.toml"), {
    manifest: "bad-types/Cargo.toml",
    dir: "bad-types",
    packages: [],
  });
  assert.deepEqual(result.workspaces.find((ws) => ws.manifest === "proto/Cargo.toml"), {
    manifest: "proto/Cargo.toml",
    dir: "proto",
    packages: [{ name: "proto", dir: "proto", manifest: "proto/Cargo.toml", dependsOn: [] }],
  });
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(result.workspaces.find((ws) => ws.manifest === "ws/Cargo.toml"), {
    manifest: "ws/Cargo.toml",
    dir: "ws",
    packages: [
      { name: "app", dir: "ws/crates/app", manifest: "ws/crates/app/Cargo.toml", dependsOn: ["mid"] },
      { name: "mid", dir: "ws/crates/mid", manifest: "ws/crates/mid/Cargo.toml", dependsOn: ["app", "shared"] },
      { name: "shared", dir: "ws/crates/shared", manifest: "ws/crates/shared/Cargo.toml", dependsOn: [] },
      { name: "cli", dir: "ws/tools/cli", manifest: "ws/tools/cli/Cargo.toml", dependsOn: ["mid", "shared"] },
    ],
  });
  assert.deepEqual(result.workspaces.find((ws) => ws.manifest === "ws/crates/skip/Cargo.toml"), {
    manifest: "ws/crates/skip/Cargo.toml",
    dir: "ws/crates/skip",
    packages: [{ name: "skip", dir: "ws/crates/skip", manifest: "ws/crates/skip/Cargo.toml", dependsOn: [] }],
  });
  assert.deepEqual(
    result.workspaces.find((ws) => ws.manifest === "bad-dep/Cargo.toml").packages.map((pkg) => pkg.name),
    ["bad-dep"],
  );
  assert.deepEqual(requested.sort(), [...new Set(files.filter((path) => path.endsWith("Cargo.toml")))].sort());
});

test("readWorkspaces matches *, ?, ** and exclude patterns", () => {
  const texts = new Map([
    ["glob/Cargo.toml", `[workspace]
members = ["ab/*", "a?/*", "deep/**"]
exclude = ["deep/x/y"]
`],
    ["glob/ab/one/Cargo.toml", `[package]\nname = "one"\n`],
    ["glob/ad/two/Cargo.toml", `[package]\nname = "two"\n`],
    ["glob/abc/three/Cargo.toml", `[package]\nname = "three"\n`],
    ["glob/deep/Cargo.toml", `[package]\nname = "deeproot"\n`],
    ["glob/deep/x/y/Cargo.toml", `[package]\nname = "deepy"\n`],
    ["glob/deep/x/z/Cargo.toml", `[package]\nname = "deepz"\n`],
    ["glob/skip/Cargo.toml", `[package]\nname = "skipper"\n`],
  ]);
  const result = readWorkspaces({ files: [...texts.keys()], readText: readTextFrom(texts) });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.workspaces.find((ws) => ws.manifest === "glob/Cargo.toml"), {
    manifest: "glob/Cargo.toml",
    dir: "glob",
    packages: [
      { name: "one", dir: "glob/ab/one", manifest: "glob/ab/one/Cargo.toml", dependsOn: [] },
      { name: "two", dir: "glob/ad/two", manifest: "glob/ad/two/Cargo.toml", dependsOn: [] },
      { name: "deeproot", dir: "glob/deep", manifest: "glob/deep/Cargo.toml", dependsOn: [] },
      { name: "deepz", dir: "glob/deep/x/z", manifest: "glob/deep/x/z/Cargo.toml", dependsOn: [] },
    ],
  });
  assert.deepEqual(
    result.workspaces.filter((ws) => ws.manifest !== "glob/Cargo.toml").map((ws) => ws.manifest),
    ["glob/abc/three/Cargo.toml", "glob/deep/x/y/Cargo.toml", "glob/skip/Cargo.toml"],
  );
});

test("a root package belongs to its own workspace and owns its folder", () => {
  const texts = new Map([
    ["Cargo.toml", `[workspace]
members = ["pkg"]

[package]
name = "top"
version = "0.1.0"

[dependencies]
pkg = { path = "pkg" }
`],
    ["pkg/Cargo.toml", `[package]\nname = "pkg"\n`],
  ]);
  const result = readWorkspaces({
    files: ["Cargo.toml", "pkg/Cargo.toml", "src/lib.rs", "pkg/src/lib.rs", "target/debug/x"],
    readText: readTextFrom(texts),
  });
  assert.deepEqual(result, {
    workspaces: [{
      manifest: "Cargo.toml",
      dir: "",
      packages: [
        { name: "top", dir: "", manifest: "Cargo.toml", dependsOn: ["pkg"] },
        { name: "pkg", dir: "pkg", manifest: "pkg/Cargo.toml", dependsOn: [] },
      ],
    }],
    problems: [],
  });
  const selected = packagesFor(result.workspaces, "pkg/src/lib.rs");
  assert.deepEqual(selected.packages, [
    { name: "pkg", dir: "pkg", reason: "changed_package", via: ["pkg"] },
    { name: "top", dir: "", reason: "dependent_package", via: ["pkg", "top"] },
  ]);
  assert.deepEqual(packagesFor(result.workspaces, "src/lib.rs").packages, [
    { name: "top", dir: "", reason: "changed_package", via: ["top"] },
  ]);
  assert.deepEqual(packagesFor(result.workspaces, "Cargo.toml").packages, [
    { name: "top", dir: "", reason: "workspace_config", via: [] },
    { name: "pkg", dir: "pkg", reason: "workspace_config", via: [] },
  ]);
  assert.equal(packagesFor(result.workspaces, "target/debug/x"), null);
});

test("packagesFor selects changed packages, dependents and workspace config", () => {
  const { workspaces } = readWorkspaces(workspaceFixture());

  assert.deepEqual(packagesFor(workspaces, "ws/crates/shared/src/lib.rs"), {
    workspace: workspaces.find((ws) => ws.manifest === "ws/Cargo.toml"),
    packages: [
      { name: "shared", dir: "ws/crates/shared", reason: "changed_package", via: ["shared"] },
      { name: "app", dir: "ws/crates/app", reason: "dependent_package", via: ["shared", "mid", "app"] },
      { name: "cli", dir: "ws/tools/cli", reason: "dependent_package", via: ["shared", "cli"] },
      { name: "mid", dir: "ws/crates/mid", reason: "dependent_package", via: ["shared", "mid"] },
    ],
  });
  assert.deepEqual(packagesFor(workspaces, "ws/crates/app/src/main.rs").packages, [
    { name: "app", dir: "ws/crates/app", reason: "changed_package", via: ["app"] },
    { name: "cli", dir: "ws/tools/cli", reason: "dependent_package", via: ["app", "mid", "cli"] },
    { name: "mid", dir: "ws/crates/mid", reason: "dependent_package", via: ["app", "mid"] },
  ]);
  assert.deepEqual(packagesFor(workspaces, "ws/crates/mid/src/lib.rs").packages, [
    { name: "mid", dir: "ws/crates/mid", reason: "changed_package", via: ["mid"] },
    { name: "app", dir: "ws/crates/app", reason: "dependent_package", via: ["mid", "app"] },
    { name: "cli", dir: "ws/tools/cli", reason: "dependent_package", via: ["mid", "cli"] },
  ]);
  assert.deepEqual(packagesFor(workspaces, "ws/Cargo.toml").packages, [
    { name: "app", dir: "ws/crates/app", reason: "workspace_config", via: [] },
    { name: "mid", dir: "ws/crates/mid", reason: "workspace_config", via: [] },
    { name: "shared", dir: "ws/crates/shared", reason: "workspace_config", via: [] },
    { name: "cli", dir: "ws/tools/cli", reason: "workspace_config", via: [] },
  ]);
  for (const path of ["ws/fixtures/data.json", "ws/Cargo.lock", "ws/rust-toolchain.toml", "ws/.cargo/config.toml"]) {
    assert.deepEqual(
      packagesFor(workspaces, path).packages.map((pkg) => pkg.reason),
      ["workspace_config", "workspace_config", "workspace_config", "workspace_config"],
      path,
    );
  }
  assert.equal(packagesFor(workspaces, "ws/target/debug/out"), null);
  assert.equal(packagesFor(workspaces, "ws/crates/app/target/x"), null);
  assert.equal(packagesFor(workspaces, "docs/readme.md"), null);
  assert.deepEqual(packagesFor(workspaces, "single/src/lib.rs").packages, [
    { name: "single", dir: "single", reason: "changed_package", via: ["single"] },
  ]);
  assert.deepEqual(packagesFor(workspaces, "ws/crates/skip/src/lib.rs").packages, [
    { name: "skip", dir: "ws/crates/skip", reason: "changed_package", via: ["skip"] },
  ]);
  assert.deepEqual(packagesFor(workspaces, "bad-types/Cargo.toml").packages, []);
  assert.equal(packagesFor(workspaces, "../outside.txt"), null);
});

test("buildInvocation builds validated cargo test arguments", () => {
  assert.deepEqual(buildInvocation({ workspace: { dir: "rust" }, packageName: "search-engine", jobs: 4 }), {
    command: "cargo",
    args: [
      "test",
      "--manifest-path", "Cargo.toml",
      "--package", "search-engine",
      "--no-fail-fast",
      "--jobs", "4",
      "--",
      "--test-threads=4",
    ],
    cwd: "rust",
  });
  assert.deepEqual(buildInvocation({ workspace: { dir: "rust" }, packageName: "_abc", jobs: 1 }).args, [
    "test",
    "--manifest-path", "Cargo.toml",
    "--package", "_abc",
    "--no-fail-fast",
    "--jobs", "1",
    "--",
    "--test-threads=1",
  ]);
  for (const badName of ["", "-pkg", "123abc", "bad name", "a/b", "a=b", "é", "a\nb"]) {
    assert.throws(
      () => buildInvocation({ workspace: { dir: "rust" }, packageName: badName, jobs: 1 }),
      /Invalid Cargo package name/,
    );
  }
  for (const badJobs of [0, -1, 1.5, Number.NaN, "2", undefined]) {
    assert.throws(() => buildInvocation({ workspace: { dir: "rust" }, packageName: "pkg", jobs: badJobs }), /jobs must be/);
  }
});

test("parseReport reads the recorded passing and failing run", () => {
  const report = parseReport({ stdout: cleanStdout, stderr: cleanStderr, exitCode: 101 });
  assert.deepEqual(report, {
    isComplete: true,
    buildFailed: false,
    counts: { passed: 4, failed: 1, skipped: 2, todo: 0, cancelled: 0, setupFailed: 0 },
    failures: [{
      test: "tests::fails",
      path: "src/lib.rs",
      line: 22,
      kind: "test",
      message: "assertion `left == right` failed\n  left: 4\n right: 5\n"
        + "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    }],
    buildError: undefined,
  });
});

test("parseReport reads the recorded compile failure", () => {
  const report = parseReport({ stdout: "", stderr: compileStderr, exitCode: 101 });
  assert.deepEqual(report, {
    isComplete: false,
    buildFailed: true,
    counts: zeroCounts,
    failures: [],
    buildError: compileErrorExpected,
  });
  assert.ok(report.buildError.length <= 2000);
});

test("parseReport ignores fake results inside failure blocks and handles doc and should_panic failures", () => {
  const report = parseReport({ stdout: fakeStdout, stderr: fakeStderr, exitCode: 101 });
  assert.equal(report.isComplete, true);
  assert.equal(report.buildFailed, false);
  assert.deepEqual(report.counts, { passed: 3, failed: 6, skipped: 2, todo: 0, cancelled: 0, setupFailed: 0 });
  assert.equal(report.buildError, undefined);
  assert.deepEqual(report.failures, [
    {
      test: "tests::fails",
      path: "src/lib.rs",
      line: 28,
      kind: "test",
      message: "assertion `left == right` failed\n  left: 4\n right: 5\n"
        + "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    },
    {
      test: "tests::prints_fake_results",
      path: "src/lib.rs",
      line: 58,
      kind: "test",
      message: "running 99 tests\ntest fake::thing ... FAILED\n"
        + "test result: ok. 42 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n"
        + "real failure after fake output",
    },
    {
      test: "tests::should_panic_without_panic",
      path: null,
      line: null,
      kind: "test",
      message: "note: test did not panic as expected at src\\lib.rs:51:8",
    },
    {
      test: "integration_fails",
      path: "tests/integration.rs",
      line: 8,
      kind: "test",
      message: "one is not two\n"
        + "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    },
    {
      test: "src\\lib.rs - add (line 3)",
      path: null,
      line: null,
      kind: "test",
      message: "error[E0425]: cannot find function `add` in this scope\n --> src\\lib.rs:4:12\n  |\n"
        + "4 | assert_eq!(add(2, 3), 5);\n  |            ^^^ not found in this scope\n  |\n"
        + "help: use the `.` operator to call the method `Add::add` on `{integer}`\n  |\n"
        + "4 - assert_eq!(add(2, 3), 5);\n4 + assert_eq!(2.add(3), 5);\n  |\n\n"
        + "error: aborting due to 1 previous error\n\n"
        + "For more information about this error, try `rustc --explain E0425`.\nCouldn't compile the test.",
    },
    {
      test: "src\\lib.rs - broken_doc (line 12)",
      path: null,
      line: null,
      kind: "test",
      message: "error[E0425]: cannot find function `add` in this scope\n  --> src\\lib.rs:13:12\n   |\n"
        + "13 | assert_eq!(add(1, 1), 3);\n   |            ^^^ not found in this scope\n   |\n"
        + "help: use the `.` operator to call the method `Add::add` on `{integer}`\n   |\n"
        + "13 - assert_eq!(add(1, 1), 3);\n13 + assert_eq!(1.add(1), 3);\n   |\n\n"
        + "error: aborting due to 1 previous error\n\n"
        + "For more information about this error, try `rustc --explain E0425`.\nCouldn't compile the test.",
    },
  ]);
});

test("parseReport handles old panic lines and missing locations", () => {
  const stdout = `
running 2 tests
test old_fails ... FAILED
test plain ... FAILED

failures:

---- old_fails stdout ----
thread 'old_fails' panicked at 'one, two', src/old.rs:7:3

---- plain stdout ----
thread 'plain' panicked at src/plain.rs:12:4:
plain message

failures:
    old_fails
    plain

test result: FAILED. 0 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;
  const report = parseReport({ stdout, stderr: "", exitCode: 101 });
  assert.deepEqual(report.failures, [
    { test: "old_fails", path: "src/old.rs", line: 7, kind: "test", message: "one, two" },
    { test: "plain", path: "src/plain.rs", line: 12, kind: "test", message: "plain message" },
  ]);
  assert.equal(report.isComplete, true);
});

test("parseReport reports incomplete runs and number disagreements", () => {
  const crashed = parseReport({
    stdout: "\nrunning 3 tests\ntest a ... ok\n",
    stderr: "error: test failed, to rerun pass `--lib`\n",
    exitCode: 3221225477,
  });
  assert.deepEqual(crashed, {
    isComplete: false,
    buildFailed: false,
    counts: zeroCounts,
    failures: [],
    buildError: undefined,
  });
  const mismatch = parseReport({
    stdout: "running 5 tests\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n",
    stderr: "",
    exitCode: 0,
  });
  assert.equal(mismatch.isComplete, false);
  assert.deepEqual(mismatch.counts, { ...zeroCounts, passed: 1 });
  const orphan = parseReport({
    stdout: "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n",
    stderr: "",
    exitCode: 0,
  });
  assert.deepEqual(orphan, {
    isComplete: false,
    buildFailed: false,
    counts: zeroCounts,
    failures: [],
    buildError: undefined,
  });
  const malformedResult = parseReport({
    stdout: "running 1 test\ntest a ... ok\n\ntest result: maybe\n",
    stderr: "",
    exitCode: 0,
  });
  assert.equal(malformedResult.isComplete, false);
  assert.deepEqual(malformedResult.counts, zeroCounts);
});

test("parseReport caps failures and messages without changing counts", () => {
  const lines = ["running 205 tests"];
  for (let index = 0; index < 205; index += 1) lines.push(`test t${index} ... FAILED`);
  lines.push("", "failures:", "");
  for (let index = 0; index < 205; index += 1) {
    lines.push(`---- t${index} stdout ----`);
    lines.push(`thread 't${index}' panicked at src/lib.rs:${index + 1}:1:`);
    lines.push(`boom ${index}`, "");
  }
  lines.push("failures:");
  for (let index = 0; index < 205; index += 1) lines.push(`    t${index}`);
  lines.push("", "test result: FAILED. 0 passed; 205 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s");
  const report = parseReport({ stdout: lines.join("\n"), stderr: "", exitCode: 101 });
  assert.equal(report.isComplete, true);
  assert.equal(report.counts.failed, 205);
  assert.equal(report.failures.length, 200);
  assert.deepEqual(report.failures[0], {
    test: "t0",
    path: "src/lib.rs",
    line: 1,
    kind: "test",
    message: "boom 0",
  });
  assert.deepEqual(report.failures[199], {
    test: "t199",
    path: "src/lib.rs",
    line: 200,
    kind: "test",
    message: "boom 199",
  });

  const longMessage = "x".repeat(3000);
  const truncated = parseReport({
    stdout: `running 1 test\ntest big ... FAILED\n\nfailures:\n\n---- big stdout ----\n`
      + `thread 'big' panicked at src/big.rs:2:3:\n${longMessage}\n\nfailures:\n    big\n\n`
      + "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n",
    stderr: "",
    exitCode: 1,
  });
  assert.equal(truncated.failures[0].path, "src/big.rs");
  assert.equal(truncated.failures[0].line, 2);
  assert.equal(truncated.failures[0].message.length, 2000);
  assert.equal(truncated.failures[0].message, "x".repeat(2000));

  const longStderr = `error: could not compile \`x\` due to 1 previous error\n${"y".repeat(3000)}\n`;
  const buildTruncated = parseReport({ stdout: "", stderr: longStderr, exitCode: 101 });
  assert.equal(buildTruncated.buildFailed, true);
  assert.equal(buildTruncated.buildError.length, 2000);
  assert.equal(buildTruncated.buildError, longStderr.trimEnd().slice(0, 2000));
});

test("parseReport says whether a watched test ran and how many programs share a name", () => {
  for (const [label, programs, watch, expected] of [
    ["one program passes", [["smoke", "ok"]], { test: "smoke" }, true],
    ["the test is missing", [["other", "ok"]], { test: "smoke" }, false],
    ["the test is ignored", [["smoke", "ignored"]], { test: "smoke" }, false],
    ["two programs pass", [["smoke", "ok"], ["smoke", "ok"]], { test: "smoke", programs: 2 }, true],
    ["one program is ignored", [["smoke", "ignored"], ["smoke", "ok"]], { test: "smoke", programs: 2 }, false],
    ["a program is missing", [["smoke", "ok"]], { test: "smoke", programs: 2 }, false],
  ]) {
    const report = parseReport({
      stdout: programs.map(([name, outcome]) => programOutput(name, outcome)).join("\n"), stderr: "", watch,
    });
    assert.equal(report.watchedRan, expected, label);
  }

  const mixed = parseReport({
    stdout: [programOutput("smoke", "failed"), programOutput("smoke", "ok")].join("\n"),
    stderr: "",
    watch: { test: "smoke", programs: 2 },
  });
  assert.equal(mixed.failures.length, 1);
  assert.deepEqual(
    [mixed.failures[0].test, mixed.failures[0].programs, mixed.watchedRan],
    ["smoke", 2, false],
  );
  const single = parseReport({ stdout: programOutput("smoke", "failed"), stderr: "", watch: { test: "smoke" } });
  assert.equal(single.failures.length, 1);
  assert.equal(Object.hasOwn(single.failures[0], "programs"), false);
});

test("parseReport handles a one megabyte line quickly", () => {
  const huge = "x".repeat(1024 * 1024);
  const started = performance.now();
  const report = parseReport({
    stdout: `running 1 test\ntest big ... FAILED\n\nfailures:\n\n---- big stdout ----\n`
      + `thread 'big' panicked at src/${huge}.rs:1:2:\n${huge}\n\nfailures:\n    big\n\n`
      + "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n",
    stderr: `error: could not compile x\n${huge}\n`,
    exitCode: 1,
  });
  const odd = parseReport({ stdout: `running ${huge} tests\ntest result: ${huge}`, stderr: huge, exitCode: 1 });
  const elapsed = performance.now() - started;
  assert.equal(report.isComplete, true);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].path, null);
  assert.ok(report.failures[0].message.length <= 2000);
  assert.equal(odd.isComplete, false);
  assert.equal(odd.buildFailed, false);
  assert.deepEqual(odd.counts, zeroCounts);
  assert.ok(elapsed < 2000, `took ${elapsed}ms`);
});

test("damaged manifests and runner output never throw and keep counts sane", async () => {
  const validManifest = `[workspace]
members = ["crates/*"]

[workspace.dependencies]
shared = { path = "crates/shared" }
`;
  const validCrate = `[package]
name = "crate"
version = "0.1.0"

[dependencies]
shared = { workspace = true }
`;
  const rounds = await forRounds(120, (random, round) => {
    const texts = new Map([
      ["m/Cargo.toml", damageText(random, validManifest)],
      ["m/crates/shared/Cargo.toml", validCrate],
      ["m/crates/app/Cargo.toml", validCrate],
    ]);
    const files = [...texts.keys(), "m/crates/shared/src/lib.rs"];
    const result = readWorkspaces({ files, readText: readTextFrom(texts) });
    assert.ok(Array.isArray(result.workspaces), `round ${round}`);
    for (const workspace of result.workspaces) {
      assert.equal(typeof workspace.manifest, "string");
      assert.ok(!workspace.dir.split("/").includes(".."));
      for (const pkg of workspace.packages) {
        assert.ok(typeof pkg.name === "string" && pkg.name.length > 0);
        assert.ok(!pkg.dir.split("/").includes(".."));
        assert.ok(Array.isArray(pkg.dependsOn));
      }
    }
    for (const problem of result.problems) {
      assert.ok(typeof problem.path === "string");
      assert.ok(problem.reason === "manifest_unreadable" || problem.reason === "manifest_invalid");
    }
    packagesFor(result.workspaces, "m/crates/shared/src/lib.rs");

    const report = parseReport({
      stdout: damageText(random, cleanStdout),
      stderr: damageText(random, cleanStderr),
      exitCode: 101,
    });
    assert.equal(typeof report.isComplete, "boolean", `round ${round}`);
    assert.equal(typeof report.buildFailed, "boolean", `round ${round}`);
    for (const key of ["passed", "failed", "skipped", "todo", "cancelled", "setupFailed"]) {
      assert.ok(Number.isInteger(report.counts[key]) && report.counts[key] >= 0, `round ${round} ${key}`);
    }
    assert.ok(report.failures.length <= 200, `round ${round}`);
    for (const failure of report.failures) {
      assert.equal(failure.kind, "test");
      assert.equal(typeof failure.message, "string");
      assert.ok(failure.message.length <= 2000, `round ${round}`);
      assert.ok(failure.path === null || typeof failure.path === "string");
      assert.ok(failure.line === null || (Number.isInteger(failure.line) && failure.line >= 0));
    }
    assert.ok(report.buildError === undefined || (typeof report.buildError === "string" && report.buildError.length <= 2000));
  });
  assert.equal(rounds, 120);
});
