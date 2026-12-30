// Node.js test runner adapter: invocation, file checks and report parsing for the testing tools.
import { relative, resolve, sep } from "node:path";

export const id = "node";

const MAX_MESSAGE = 2000;
const MAX_VALUE = 300;
const MAX_FAILURES = 200;
const MAX_STDERR = 4000;
const TEST_IMPORT = new RegExp(
  String.raw`(?:\bfrom\s*(["'])node:test\1|\bimport\s*(["'])node:test\2|\b(?:import|require)\s*\(\s*(["'])node:test\3\s*\))`,
);
const CANCELED = new Set(["cancelledByParent", "testAborted"]);
const COUNTS = ["passed", "failed", "skipped", "todo", "cancelled", "setupFailed"];
const PATHS_ARE_GLOBS = Number.parseInt(process.versions.node, 10) >= 21;

/** Whether node --test can run this project file. */
export function isRunnable(path, text) {
  return typeof path === "string" && typeof text === "string" && /\.(?:c|m)?js$/i.test(path) && TEST_IMPORT.test(text);
}

/** Whether package.json's test script is just `node --test` with path or glob arguments. */
export function isPlainTestScript(script) {
  if (script === undefined) return true;
  if (typeof script !== "string") return false;
  if (script.trim() === "") return true;
  if (/[\r\n;&|<>`$]/.test(script)) return false;
  if (/%[^%\s]+%|%\d/.test(script)) return false;
  const tokens = tokenize(script);
  if (tokens === null || tokens.length < 2) return false;
  if (tokens[0] !== "node" || tokens[1] !== "--test") return false;
  for (let index = 2; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "" || token.startsWith("-")) return false;
  }
  return true;
}

function tokenize(script) {
  const tokens = [];
  let token = "";
  let inToken = false;
  let quote = "";
  for (const character of script) {
    if (quote !== "") {
      if (character === quote) quote = "";
      else token += character;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      inToken = true;
    } else if (/\s/.test(character)) {
      if (inToken) {
        tokens.push(token);
        token = "";
        inToken = false;
      }
    } else {
      token += character;
      inToken = true;
    }
  }
  if (quote !== "") return null;
  if (inToken) tokens.push(token);
  return tokens;
}

function escapeGlobPath(path) {
  return path.replace(/[*?[\]{}()]/g, (character) => (character === "]" ? "[]]" : `[${character}]`));
}

/** Run scheduled test files with the reporting reporter. */
export function buildInvocation(input = {}) {
  const { cwd, paths, jobs, reportFile } = input;
  if (typeof cwd !== "string" || cwd === "") throw new Error("cwd must be a non-empty string.");
  if (!Array.isArray(paths) || paths.length === 0) throw new Error("paths must be a non-empty array.");
  if (paths.some((path) => typeof path !== "string" || path === "")) throw new Error("paths must contain non-empty strings.");
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("jobs must be a positive whole integer.");
  if (typeof reportFile !== "string" || reportFile === "") throw new Error("reportFile must be a non-empty string.");
  const reporterUrl = new URL("./reporter.js", import.meta.url).href;
  return {
    command: process.execPath,
    args: [
      "--test",
      `--test-reporter=${reporterUrl}`,
      `--test-reporter-destination=${reportFile}`,
      `--test-concurrency=${jobs}`,
      "--",
      // Node.js hands a relative "-a.test.js" to its own child process, which takes it for an option.
      ...paths.map((path) => (path.startsWith("-") ? resolve(cwd, path).replaceAll("\\", "/") : path))
        .map((path) => (PATHS_ARE_GLOBS ? escapeGlobPath(path) : path)),
    ],
    cwd,
  };
}

/** A path from the report as a path from cwd with "/", or null. */
function relativeKey(value, cwd) {
  if (typeof value !== "string" || value === "") return null;
  return relative(cwd, resolve(cwd, value)).replaceAll(sep, "/") || null;
}

function isTestRecord(record) {
  const isCount = (value) => Number.isInteger(value) && value >= 0;
  return ["pass", "fail"].includes(record.outcome) && typeof record.name === "string" && isCount(record.line) && isCount(record.nesting)
    && ["testType", "failureType", "message", "expected", "actual"].every((key) => ["undefined", "string"].includes(typeof record[key]))
    && (record.exitCode === undefined || Number.isInteger(record.exitCode));
}

/**
 * Parse the report file written by reporter.js for the files `paths` in `cwd`. `watch` is an earlier failure, { test }; `watchedRan`
 * then says whether it ran and passed.
 */
export function parseReport(text, { cwd, paths, watch }) {
  const root = resolve(cwd);
  const files = new Map();
  const fileOf = (key) => {
    if (!files.has(key)) {
      files.set(key, { key, path: key, isSeen: false, executed: 0, skipped: 0, failed: 0, cancelled: 0, stderr: "", lastNesting: 0, waiting: new Map() });
    }
    return files.get(key);
  };
  const targets = paths.map((path) => Object.assign(fileOf(relativeKey(path, root)), { path }));
  const counts = Object.fromEntries(COUNTS.map((name) => [name, 0]));
  const failures = [], cancelled = [], watched = [];
  const addFailure = (found) => {
    found.file.failed += 1;
    if (failures.length < MAX_FAILURES) failures.push(found);
  };

  function addTest(record, file) {
    const { nesting, outcome, failureType } = record;
    const isIgnored = record.skip || record.todo;
    const isHook = failureType === "hookFailed";
    if (nesting === 0 && record.line === 1 && relativeKey(record.name, root) === file.key) {
      // Node's own entry for the whole file. Its tests are in the report already, so it counts only when the file itself failed.
      if (outcome === "pass" || isIgnored || failureType === "subtestsFailed" || CANCELED.has(failureType)) return;
      counts.setupFailed += 1;
      addFailure({ record, file, kind: isHook ? "setup" : "file", names: [file.path] });
      return;
    }
    // A parent comes after its children: it gives its name to those that wait one level below.
    const waiting = file.waiting.get(nesting) ?? [];
    for (const child of file.waiting.get(nesting + 1) ?? []) {
      child.names.unshift(record.name);
      waiting.push(child);
    }
    file.waiting.set(nesting, waiting).delete(nesting + 1);
    const isLeaf = record.testType !== "suite" && file.lastNesting <= nesting;
    file.lastNesting = nesting;
    const wait = (kind) => {
      const found = { record, file, kind, names: [record.name] };
      waiting.push(found);
      return found;
    };
    if (isIgnored) {
      if (!isLeaf) return;
      counts[record.skip ? "skipped" : "todo"] += 1;
      file.skipped += 1;
    } else if (outcome === "pass") {
      if (isLeaf) {
        counts.passed += 1;
        file.executed += 1;
      }
      if (watch?.test.endsWith(record.name)) watched.push(wait("passed"));
    } else if (CANCELED.has(failureType)) {
      if (!isLeaf) return;
      counts.cancelled += 1;
      file.cancelled += 1;
      cancelled.push(wait("cancelled"));
    } else if (failureType !== "subtestsFailed") { // those children have said why already
      if (isHook) counts.setupFailed += 1;
      else if (isLeaf) {
        counts.failed += 1;
        file.executed += 1;
      }
      addFailure(wait(isHook ? "setup" : "test"));
    }
  }

  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let isValid = true, hasEnded = false;
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      record = null;
    }
    const key = relativeKey(record?.file, root);
    if (hasEnded) isValid = false;
    if (record?.type === "end") hasEnded = true;
    else if (key && record.type === "stderr" && typeof record.message === "string") {
      const file = fileOf(key);
      file.isSeen = true;
      file.stderr = (file.stderr + record.message).slice(-MAX_STDERR);
    } else if (key && record.type === "test" && isTestRecord(record)) {
      const file = fileOf(key);
      file.isSeen = true;
      addTest(record, file);
    } else isValid = false;
  }

  // What was cancelled in a file with a real failure is only a consequence of it.
  const shown = [...failures, ...cancelled.filter(({ file }) => !file.failed)].slice(0, MAX_FAILURES);
  return {
    isComplete: isValid && hasEnded,
    counts,
    targets: targets.filter(({ isSeen }) => isSeen)
      .map(({ path, executed, skipped, failed, cancelled }) => ({ path, executed, skipped, failed: failed || cancelled })),
    failures: shown.map(({ record, file, kind, names }) => {
      const exit = Number.isInteger(record.exitCode) ? `exit code ${record.exitCode}` : "";
      const message = kind === "file" ? [record.message, exit, file.stderr.trim()].filter(Boolean).join("\n") : record.message ?? "";
      return {
        test: names.join(" > "), path: file.path, line: record.line, kind, message: message.slice(0, MAX_MESSAGE),
        ...(record.expected !== undefined && { expected: record.expected.slice(0, MAX_VALUE) }),
        ...(record.actual !== undefined && { actual: record.actual.slice(0, MAX_VALUE) }),
      };
    }),
    ...(watch && { watchedRan: watched.some(({ names }) => names.join(" > ") === watch.test) }),
  };
}
