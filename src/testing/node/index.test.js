import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { id, isRunnable, isPlainTestScript, buildInvocation, parseReport } from "./index.js";
import reporter from "./reporter.js";

function lineOf(text, snippet) {
  const index = text.indexOf(snippet);
  assert.notEqual(index, -1, `missing snippet: ${snippet}`);
  return text.slice(0, index).split("\n").length;
}

function makeTempFolder() {
  return realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-node-test-"))); // behind a link on macOS
}

function removeFolder(folder) {
  rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeFiles(folder, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(folder, ...relativePath.split("/"));
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
}

function cleanEnvironment() {
  const env = { PATH: process.env.PATH ?? "", CI: "1", NO_COLOR: "1" };
  for (const name of ["SystemRoot", "SystemDrive", "ComSpec", "PATHEXT", "TEMP", "TMP", "HOME"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function runNodeTests(folder, paths, jobs, reportName) {
  const reportFile = join(folder, reportName);
  const invocation = buildInvocation({ cwd: folder, paths, jobs, reportFile });
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: invocation.cwd, env: cleanEnvironment(), stdio: "ignore", timeout: 30000, windowsHide: true,
  });
  const text = existsSync(reportFile) ? readFileSync(reportFile, "utf8") : "";
  return { invocation, result, text, report: parseReport(text, { cwd: folder, paths }) };
}

function checkFailure(report, expected) {
  const matches = report.failures.filter((failure) => {
    if (failure.path !== expected.path || failure.test !== expected.test || failure.kind !== expected.kind) return false;
    if (expected.messagePrefix !== undefined && !failure.message.startsWith(expected.messagePrefix)) return false;
    for (const part of expected.messageIncludes ?? []) if (!failure.message.includes(part)) return false;
    return true;
  });
  assert.equal(matches.length, 1, `one failure for ${expected.path} ${expected.test} ${expected.kind}`);
  const failure = matches[0];
  assert.equal(failure.line, expected.line);
  if (expected.message !== undefined) assert.equal(failure.message, expected.message);
  if (expected.messageLength !== undefined) assert.equal(failure.message.length, expected.messageLength);
  if (expected.expected !== undefined) assert.equal(failure.expected, expected.expected);
  else assert.equal(Object.hasOwn(failure, "expected"), false);
  if (expected.actual !== undefined) assert.equal(failure.actual, expected.actual);
  else if (expected.omitActual !== true) assert.equal(Object.hasOwn(failure, "actual"), false);
  return failure;
}

async function collectReporter(events) {
  let text = "";
  const source = (async function* () {
    for (const event of events) yield event;
  })();
  for await (const line of reporter(source)) text += line;
  return text;
}

test("exports classify test files and test scripts", () => {
  assert.equal(id, "node");
  const runnable = [
    ["a.test.js", "import test from \"node:test\";"],
    ["a.mjs", "import { test } from 'node:test';"],
    ["a.cjs", "const test = require(\"node:test\");"],
    ["dynamic.js", "const t = await import(\"node:test\");"],
    ["multiline.js", "import {\n  test\n} from \"node:test\";"],
    ["reexport.js", "export { test } from \"node:test\";"],
  ];
  for (const [path, text] of runnable) assert.equal(isRunnable(path, text), true, path);
  const notRunnable = [
    ["a.jsx", "import test from \"node:test\";"],
    ["a.ts", "import test from \"node:test\";"],
    ["a.json", "import test from \"node:test\";"],
    ["a.js", "import test from \"node:assert\";"],
    ["a.js", "const value = 1;"],
  ];
  for (const [path, text] of notRunnable) assert.equal(isRunnable(path, text), false, path);

  for (const script of [undefined, "", "   ", "node --test", "node --test test/", "node --test src/a.test.js test/*.test.js",
    "node --test \"a b.test.js\""]) {
    assert.equal(isPlainTestScript(script), true, String(script));
  }
  for (const script of [null, "node --test --import tsx", "node --require tsx --test", "node --test --env-file=.env",
    "node --test --experimental-strip-types", "node --test && echo done", "npm run test", "node script.js",
    "node --test $FILES", "node --test %FILES%", "NODE_OPTIONS=x node --test", "node --test a.js | tee out",
    "node --test; true", "node --test -lead.test.js", "node --test -- a.test.js", "node --test \"unterminated"]) {
    assert.equal(isPlainTestScript(script), false, String(script));
  }

  const cwd = makeTempFolder();
  try {
    const reportFile = join(cwd, "report file.jsonl");
    const paths = ["src/[id]/a.test.js", "a{b}.test.js", "sp ace.test.js", "-lead.test.js"];
    const invocation = buildInvocation({ cwd, paths, jobs: 3, reportFile });
    assert.equal(invocation.command, process.execPath);
    assert.equal(invocation.cwd, cwd);
    assert.deepEqual(invocation.args, [
      "--test",
      `--test-reporter=${new URL("./reporter.js", import.meta.url).href}`,
      `--test-reporter-destination=${reportFile}`,
      "--test-concurrency=3",
      "--",
      "src/[[]id[]]/a.test.js",
      "a[{]b[}].test.js",
      "sp ace.test.js",
      `${cwd.replaceAll("\\", "/")}/-lead.test.js`,
    ]);
  } finally {
    removeFolder(cwd);
  }
});

test("reporter keeps strange values and report locations", async () => {
  const projectFile = fileURLToPath(import.meta.url);
  const relativeFile = relative(process.cwd(), projectFile).split("\\").join("/");
  const cancelledFile = join(process.cwd(), "cancelled-only.test.mjs");
  const cancelledName = relative(process.cwd(), cancelledFile).split("\\").join("/");
  const nodeModulesFrame = pathToFileURL(join(process.cwd(), "node_modules", "pkg", "x.js")).href;
  const hostileCause = {};
  for (const key of ["message", "stack", "expected", "actual"]) {
    Object.defineProperty(hostileCause, key, { get() { throw new Error(`no ${key}`); } });
  }
  const circular = {};
  circular.self = circular;
  const proxy = new Proxy({}, {
    get() { throw new Error("get"); },
    has() { throw new Error("has"); },
    getOwnPropertyDescriptor() { throw new Error("descriptor"); },
    ownKeys() { throw new Error("keys"); },
  });
  const events = [
    {
      type: "test:fail",
      data: {
        name: "hostile", nesting: 0, file: projectFile, line: 10,
        details: { type: "test", error: { failureType: "testCodeFailure", message: "outer message", cause: hostileCause } },
      },
    },
    {
      type: "test:fail",
      data: {
        name: "circular", nesting: 0, file: projectFile, line: 11,
        details: {
          type: "test",
          error: {
            failureType: "testCodeFailure",
            cause: {
              message: "circular", expected: circular, actual: "a".repeat(5000),
              stack: `Error: circular\n    at fn (${import.meta.url}:3:1)`,
            },
          },
        },
      },
    },
    {
      type: "test:fail",
      data: { name: "proxy", nesting: 0, file: projectFile, line: 12, details: { type: "test", error: proxy } },
    },
    {
      type: "test:fail",
      data: {
        name: "located", nesting: 0, file: projectFile, line: 13,
        details: {
          type: "test",
          error: {
            failureType: "testCodeFailure",
            cause: {
              message: "located",
              stack: `Error: located\n    at node:internal/thing:1:1\n    at other (${nodeModulesFrame}:2:2)\n` +
                `    at real (${import.meta.url}:7:3)`,
            },
          },
        },
      },
    },
    {
      type: "test:fail",
      data: {
        name: "already located", nesting: 0, file: projectFile, line: 14,
        details: {
          type: "test",
          error: {
            failureType: "testCodeFailure",
            cause: { message: "already at foo.js:3:4", stack: `Error: already\n    at fn (${import.meta.url}:8:2)` },
          },
        },
      },
    },
    {
      type: "test:fail",
      data: {
        name: "cancelled one", nesting: 0, file: cancelledFile, line: 1,
        details: { type: "test", error: { failureType: "cancelledByParent", cause: "cancelled one" } },
      },
    },
    {
      type: "test:fail",
      data: {
        name: "cancelled two", nesting: 0, file: cancelledFile, line: 2,
        details: { type: "test", error: { failureType: "testAborted", cause: "cancelled two" } },
      },
    },
  ];
  const text = await collectReporter(events);
  const report = parseReport(text, { cwd: process.cwd(), paths: [relativeFile, cancelledName] });
  assert.equal(report.isComplete, true);
  assert.deepEqual(report.counts, { passed: 0, failed: 5, skipped: 0, todo: 0, cancelled: 2, setupFailed: 0 });
  assert.deepEqual(report.targets, [
    { path: relativeFile, executed: 5, skipped: 0, failed: 5 },
    { path: cancelledName, executed: 0, skipped: 0, failed: 2 },
  ]);
  assert.equal(report.failures.length, 7);
  checkFailure(report, {
    path: relativeFile, test: "hostile", kind: "test", line: 10,
    message: "outer message", expected: "undefined", actual: "undefined",
  });
  const circularFailure = checkFailure(report, {
    path: relativeFile, test: "circular", kind: "test", line: 11,
    message: `circular\nat fn (${import.meta.url}:3:1)`,
    expected: "<ref *1> { self: [Circular *1] }", omitActual: true,
  });
  assert.equal(circularFailure.actual.length <= 300, true);
  assert.equal(circularFailure.actual.includes("4800 more characters"), true);
  checkFailure(report, { path: relativeFile, test: "proxy", kind: "test", line: 12, message: "" });
  checkFailure(report, {
    path: relativeFile, test: "located", kind: "test", line: 13,
    message: `located\nat real (${import.meta.url}:7:3)`,
  });
  checkFailure(report, {
    path: relativeFile, test: "already located", kind: "test", line: 14, message: "already at foo.js:3:4",
  });
  checkFailure(report, {
    path: cancelledName, test: "cancelled one", kind: "cancelled", line: 1, message: "cancelled one",
  });
  checkFailure(report, {
    path: cancelledName, test: "cancelled two", kind: "cancelled", line: 2, message: "cancelled two",
  });
});

test("a failure message with or without a location gets one frame, and a huge one stays fast", async () => {
  const frame = `at fn (${import.meta.url}:3:1)`;
  const messageOf = async (message) => {
    const text = await collectReporter([{
      type: "test:fail",
      data: {
        name: "case", nesting: 0, file: fileURLToPath(import.meta.url), line: 1,
        details: { type: "test", error: { failureType: "testCodeFailure", cause: { message, stack: `Error: x\n    ${frame}` } } },
      },
    }]);
    return JSON.parse(text.split("\n")[0]).message;
  };
  for (const message of ["at src/a.js:3:7", "(C:\\x\\a.js:3:7)", "file:///x/a.js:1:2"]) {
    assert.equal(await messageOf(message), message, message);
  }
  for (const message of ["10:30:45", "2026-12-30T10:30:45.123Z", "a/b"]) {
    assert.equal(await messageOf(message), `${message}\n${frame}`, message);
  }
  const started = performance.now();
  const huge = await messageOf("/".repeat(200000));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `took ${elapsed}ms`);
  assert.equal(huge.length, 2000);
  assert.equal(huge.endsWith(`\n${frame}`), true);
});

test("a real run reports every result kind and weird paths", () => {
  const folder = makeTempFolder();
  try {
    const alpha = [
      "import test, { describe } from \"node:test\";",
      "import assert from \"node:assert/strict\";",
      "test(\"top pass\", () => {});",
      "test(\"equal fails\", () => { assert.equal(1, 2); });",
      "test(\"deep fails\", () => { assert.deepEqual({ a: 1 }, { a: 2 }); });",
      "describe(\"outer suite\", () => {",
      "  test(\"inner pass\", () => {});",
      "  describe(\"inner suite\", () => {",
      "    test(\"deep fail\", () => { assert.ok(false, \"deep boom\"); });",
      "  });",
      "});",
      "test(\"parent with subtests\", async (t) => {",
      "  await t.test(\"sub pass\", () => {});",
      "  await t.test(\"sub fail\", () => { assert.ok(false, \"sub boom\"); });",
      "});",
      "test(\"parent fails itself\", async (t) => {",
      "  await t.test(\"child ok\", () => {});",
      "  assert.ok(false, \"parent own\");",
      "});",
      "test(\"skipped test\", { skip: \"not now\" }, () => {});",
      "test(\"todo fails\", { todo: true }, () => { assert.ok(false, \"todo nope\"); });",
      "test(\"todo passes\", { todo: true }, () => {});",
      "describe(\"empty suite\", () => {});",
      "describe(\"duplicates\", () => {",
      "  test(\"same\", () => { assert.ok(false, \"dup one\"); });",
      "  test(\"same\", () => { assert.ok(false, \"dup two\"); });",
      "});",
      "test(\"long message\", () => { assert.fail(\"x\".repeat(5000)); });",
    ].join("\n") + "\n";
    const beforeHook = [
      "import test, { describe, before } from \"node:test\";",
      "describe(\"broken setup\", () => {",
      "  before(() => {",
      "    throw new Error(\"before boom\");",
      "  });",
      "  test(\"cancelled one\", () => {});",
      "  test(\"cancelled two\", () => {});",
      "});",
    ].join("\n") + "\n";
    const files = {
      "alpha.test.mjs": alpha,
      "before-hook.test.mjs": beforeHook,
      "load-fail.test.mjs": "import \"node:test\";\nthrow new Error(\"load boom\");\n",
      "exit.test.mjs": "import test from \"node:test\";\ntest(\"exits early\", () => { process.exit(3); });\n",
      "no-tests.test.mjs": "import \"node:test\";\nexport const value = 1;\n",
      "sp ace.test.mjs": "import test from \"node:test\";\ntest(\"space path\", () => {});\n",
      "src/[id]/bracket.test.mjs": "import test from \"node:test\";\ntest(\"bracket path\", () => {});\n",
      "brace{a}.test.mjs": "import test from \"node:test\";\ntest(\"brace path\", () => {});\n",
      "-lead.test.mjs": "import test from \"node:test\";\ntest(\"dash path\", () => {});\n",
    };
    writeFiles(folder, files);
    const paths = [
      "src/[id]/bracket.test.mjs", "sp ace.test.mjs", "-lead.test.mjs", "brace{a}.test.mjs",
      "no-tests.test.mjs", "alpha.test.mjs", "before-hook.test.mjs", "load-fail.test.mjs", "exit.test.mjs",
    ];
    const { result, report } = runNodeTests(folder, paths, 2, "main-report.jsonl");
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(report.isComplete, true);
    assert.deepEqual(report.counts, { passed: 8, failed: 7, skipped: 1, todo: 2, cancelled: 2, setupFailed: 3 });
    assert.deepEqual(report.targets, [
      { path: "src/[id]/bracket.test.mjs", executed: 1, skipped: 0, failed: 0 },
      { path: "sp ace.test.mjs", executed: 1, skipped: 0, failed: 0 },
      { path: "-lead.test.mjs", executed: 1, skipped: 0, failed: 0 },
      { path: "brace{a}.test.mjs", executed: 1, skipped: 0, failed: 0 },
      { path: "no-tests.test.mjs", executed: 0, skipped: 0, failed: 0 },
      { path: "alpha.test.mjs", executed: 11, skipped: 3, failed: 8 },
      { path: "before-hook.test.mjs", executed: 0, skipped: 0, failed: 1 },
      { path: "load-fail.test.mjs", executed: 0, skipped: 0, failed: 1 },
      { path: "exit.test.mjs", executed: 0, skipped: 0, failed: 1 },
    ]);
    assert.equal(report.failures.length, 11);

    checkFailure(report, {
      path: "alpha.test.mjs", test: "equal fails", kind: "test", line: lineOf(alpha, "test(\"equal fails\""),
      messagePrefix: "Expected values to be strictly equal:\n\n1 !== 2\nat ", expected: "2", actual: "1",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "deep fails", kind: "test", line: lineOf(alpha, "test(\"deep fails\""),
      messagePrefix: "Expected values to be strictly deep-equal:\n+ actual - expected\n\n  {\n+   a: 1\n-   a: 2\n  }\n",
      expected: "{ a: 2 }", actual: "{ a: 1 }",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "outer suite > inner suite > deep fail", kind: "test",
      line: lineOf(alpha, "test(\"deep fail\""), messagePrefix: "deep boom\nat ", expected: "true", actual: "false",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "parent with subtests > sub fail", kind: "test",
      line: lineOf(alpha, "await t.test(\"sub fail\""), messagePrefix: "sub boom\nat ", expected: "true", actual: "false",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "parent fails itself", kind: "test",
      line: lineOf(alpha, "test(\"parent fails itself\""), messagePrefix: "parent own\nat ",
      expected: "true", actual: "false",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "duplicates > same", kind: "test",
      line: lineOf(alpha, "test(\"same\", () => { assert.ok(false, \"dup one\")"),
      messagePrefix: "dup one\nat ", expected: "true", actual: "false",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "duplicates > same", kind: "test",
      line: lineOf(alpha, "test(\"same\", () => { assert.ok(false, \"dup two\")"),
      messagePrefix: "dup two\nat ", expected: "true", actual: "false",
    });
    checkFailure(report, {
      path: "alpha.test.mjs", test: "long message", kind: "test", line: lineOf(alpha, "test(\"long message\""),
      messageLength: 2000, expected: "undefined", actual: "undefined",
    });
    checkFailure(report, {
      path: "before-hook.test.mjs", test: "broken setup", kind: "setup",
      line: lineOf(beforeHook, "describe(\"broken setup\""), messagePrefix: "before boom\nat ",
    });
    const loadFailure = checkFailure(report, {
      path: "load-fail.test.mjs", test: "load-fail.test.mjs", kind: "file", line: 1,
      messagePrefix: "test failed\nexit code 1\n", messageIncludes: ["load boom"],
    });
    assert.equal(loadFailure.message.length <= 2000, true);
    checkFailure(report, {
      path: "exit.test.mjs", test: "exit.test.mjs", kind: "file", line: 1,
      message: "test failed\nexit code 3",
    });
  } finally {
    removeFolder(folder);
  }
});

test("more than 200 failures are counted but only 200 are stored", () => {
  const folder = makeTempFolder();
  try {
    const many = [
      "import test from \"node:test\";",
      "import assert from \"node:assert/strict\";",
      "for (let index = 0; index < 260; index += 1) {",
      "  test(`failure ${index}`, () => { assert.equal(index, -1); });",
      "}",
    ].join("\n") + "\n";
    writeFiles(folder, { "many.test.mjs": many });
    const paths = ["many.test.mjs"];
    const { result, report } = runNodeTests(folder, paths, 1, "many-report.jsonl");
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(report.isComplete, true);
    assert.deepEqual(report.counts, { passed: 0, failed: 260, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 });
    assert.deepEqual(report.targets, [{ path: "many.test.mjs", executed: 260, skipped: 0, failed: 260 }]);
    assert.equal(report.failures.length, 200);
    const names = Array.from({ length: 200 }, (_, index) => `failure ${index}`);
    assert.deepEqual(report.failures.map((failure) => failure.test), names);
    assert.equal(report.failures.every((failure) => failure.kind === "test" && failure.path === "many.test.mjs"), true);
    assert.equal(report.failures[0].line, lineOf(many, "test(`failure"));
    assert.equal(report.failures[0].expected, "-1");
    assert.equal(report.failures[0].actual, "0");
    assert.equal(report.failures[0].message.startsWith("Expected values to be strictly equal:\n\n0 !== -1\nat "), true);
  } finally {
    removeFolder(folder);
  }
});

test("partial and damaged reports stay useful", () => {
  const folder = makeTempFolder();
  try {
    const tiny = [
      "import test from \"node:test\";",
      "import assert from \"node:assert/strict\";",
      "test(\"tiny pass\", () => {});",
      "test(\"tiny fail\", () => { assert.equal(0, 1); });",
    ].join("\n") + "\n";
    writeFiles(folder, { "tiny.test.mjs": tiny });
    const paths = ["tiny.test.mjs"];
    const { result, text, report: full } = runNodeTests(folder, paths, 1, "tiny-report.jsonl");
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(full.isComplete, true);
    assert.deepEqual(full.counts, { passed: 1, failed: 1, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 });
    assert.deepEqual(full.targets, [{ path: "tiny.test.mjs", executed: 2, skipped: 0, failed: 1 }]);
    assert.equal(full.failures.length, 1);
    checkFailure(full, {
      path: "tiny.test.mjs", test: "tiny fail", kind: "test", line: lineOf(tiny, "test(\"tiny fail\""),
      messagePrefix: "Expected values to be strictly equal:\n\n0 !== 1\nat ", expected: "1", actual: "0",
    });

    const lines = text.split("\n");
    assert.equal(lines[lines.length - 1], "");
    lines.pop();
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]).outcome, "pass");
    assert.equal(JSON.parse(lines[1]).outcome, "fail");
    assert.equal(JSON.parse(lines[2]).type, "end");

    const cutMiddle = `${lines[0]}\n${lines[1].slice(0, 20)}\n`;
    const cut = parseReport(cutMiddle, { cwd: folder, paths });
    assert.equal(cut.isComplete, false);
    assert.deepEqual(cut.counts, { passed: 1, failed: 0, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 });
    assert.deepEqual(cut.targets, [{ path: "tiny.test.mjs", executed: 1, skipped: 0, failed: 0 }]);
    assert.deepEqual(cut.failures, []);

    for (const [label, damaged] of [
      ["the end is cut", `${lines[0]}\n${lines[1]}\n${lines[2].slice(0, 6)}\n`],
      ["a line that is no JSON", `${lines[0]}\nnot json\n${lines[1]}\n${lines[2]}\n`],
      ["a line of another kind", `${lines[0]}\n{"type":"unknown"}\n${lines[1]}\n${lines[2]}\n`],
      ["text after the end", `${text}garbage\n`],
    ]) {
      assert.deepEqual(parseReport(damaged, { cwd: folder, paths }), { ...full, isComplete: false }, label);
    }

    const empty = parseReport("", { cwd: folder, paths });
    assert.equal(empty.isComplete, false);
    assert.deepEqual(empty.counts, { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, setupFailed: 0 });
    assert.deepEqual(empty.targets, []);
    assert.deepEqual(empty.failures, []);

    const hugeLine = JSON.stringify({
      ...JSON.parse(lines[1]), message: "m".repeat(5000), expected: "e".repeat(500), actual: "a".repeat(500),
    });
    const capped = parseReport(`${lines[0]}\n${hugeLine}\n${lines[2]}\n`, { cwd: folder, paths });
    assert.equal(capped.isComplete, true);
    assert.equal(capped.failures.length, 1);
    assert.equal(capped.failures[0].message, "m".repeat(2000));
    assert.equal(capped.failures[0].expected, "e".repeat(300));
    assert.equal(capped.failures[0].actual, "a".repeat(300));
  } finally {
    removeFolder(folder);
  }
});
