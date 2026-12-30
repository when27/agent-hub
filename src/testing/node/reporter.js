// Report stream for the Node.js test runner adapter. Every line is a compact JSON record; the last line marks the end.
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { relative, resolve, sep } from "node:path";

const MAX_MESSAGE = 2000;
const MAX_VALUE = 300;
const MAX_STDERR = 4000;
const CWD = resolve(process.cwd());
const IS_WINDOWS = process.platform === "win32";
const INSPECT_OPTIONS = {
  depth: 2, maxArrayLength: 20, maxStringLength: 200, breakLength: 120,
  compact: 3, sorted: false, getters: false, customInspect: false, showProxy: false,
};
const ROOT_PREFIX = CWD.endsWith(sep) ? CWD : `${CWD}${sep}`;

function safeGet(value, key) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

function safeHas(value, key) {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return key in value;
  } catch {
    return false;
  }
}

function inspectValue(value) {
  try {
    return inspect(value, INSPECT_OPTIONS);
  } catch {
    return "<uninspectable>";
  }
}

function textOf(value) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  return inspectValue(value);
}

function isProjectFile(filePath) {
  if (typeof filePath !== "string" || filePath === "") return false;
  const full = resolve(CWD, filePath);
  const target = IS_WINDOWS ? full.toLowerCase() : full;
  const root = IS_WINDOWS ? CWD.toLowerCase() : CWD;
  const prefix = IS_WINDOWS ? ROOT_PREFIX.toLowerCase() : ROOT_PREFIX;
  if (target !== root && !target.startsWith(prefix)) return false;
  const rel = relative(CWD, full);
  if (rel === "") return false;
  return !rel.split(sep).includes("node_modules");
}

function framePath(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("at ")) return null;
  let rest = trimmed.slice(3).trim();
  if (rest.startsWith("async ")) rest = rest.slice(6).trim();
  if (rest.endsWith(")")) rest = rest.slice(0, -1);
  const match = /^(.*):\d+:\d+$/.exec(rest);
  if (!match) return null;
  let filePart = match[1];
  if (!/^(?:file:\/\/\/|[\\/]|[A-Za-z]:[\\/]|\.{1,2}[\\/])/.test(rest)) {
    const marker = filePart.indexOf(" (");
    if (marker !== -1) filePart = filePart.slice(marker + 2);
  }
  if (filePart.startsWith("file://")) {
    try {
      filePart = fileURLToPath(filePart);
    } catch {
      return null;
    }
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(filePart) && !/^[A-Za-z]:[\\/]/.test(filePart)) return null;
  return filePart;
}

function projectFrame(stack) {
  if (typeof stack !== "string") return undefined;
  for (const line of stack.split(/\r?\n/)) {
    const filePath = framePath(line);
    if (filePath !== null && isProjectFile(filePath)) return line.trim();
  }
  return undefined;
}

/** Whether a text names a place in a file, such as src/a.js:3:7. Word by word, so that a long message takes no longer. */
function hasLocation(text) {
  return text.split(/[\s()]+/).some((word) => /[\\/.]/.test(word.slice(0, Math.max(0, word.search(/:\d+:\d+/)))));
}

function withFrame(message, frame) {
  const base = typeof message === "string" ? message.slice(0, MAX_MESSAGE) : "";
  if (!frame || hasLocation(base)) return base;
  const lead = base === "" ? "" : base.endsWith("\n") ? base : `${base}\n`;
  if (lead.length + frame.length <= MAX_MESSAGE) return lead + frame;
  const room = Math.max(0, MAX_MESSAGE - frame.length - 1);
  return `${base.slice(0, room)}\n${frame}`.slice(0, MAX_MESSAGE);
}

function failureMessage(error, cause) {
  const message = (typeof cause === "string" ? cause : textOf(safeGet(cause, "message"))) ?? textOf(safeGet(error, "message")) ?? "";
  const causeStack = safeGet(cause, "stack");
  const errorStack = safeGet(error, "stack");
  const stack = typeof causeStack === "string" ? causeStack : typeof errorStack === "string" ? errorStack : undefined;
  return withFrame(message, projectFrame(stack));
}

function expectedFrom(error, cause, key) {
  let source = cause;
  if (!safeHas(source, key)) {
    if (!safeHas(error, key)) return undefined;
    source = error;
  }
  return inspectValue(safeGet(source, key)).slice(0, MAX_VALUE);
}

function isFlagSet(value) {
  return value !== undefined && value !== null && value !== false;
}

function testRecord(eventType, data) {
  const rawName = safeGet(data, "name");
  const rawFile = safeGet(data, "file");
  if (typeof rawName !== "string" || typeof rawFile !== "string") return null;
  const rawLine = safeGet(data, "line");
  const rawNesting = safeGet(data, "nesting");
  const record = {
    type: "test",
    outcome: eventType === "test:pass" ? "pass" : "fail",
    name: rawName,
    file: rawFile,
    line: Number.isInteger(rawLine) && rawLine >= 0 ? rawLine : 0,
    nesting: Number.isInteger(rawNesting) && rawNesting >= 0 ? rawNesting : 0,
    skip: isFlagSet(safeGet(data, "skip")),
    todo: isFlagSet(safeGet(data, "todo")),
  };
  const details = safeGet(data, "details");
  const testType = safeGet(details, "type");
  if (typeof testType === "string") record.testType = testType;
  if (eventType === "test:fail") {
    const error = safeGet(details, "error");
    const cause = safeGet(error, "cause");
    const failureType = safeGet(error, "failureType");
    if (typeof failureType === "string") record.failureType = failureType;
    record.message = failureMessage(error, cause);
    const errorExit = safeGet(error, "exitCode");
    const causeExit = safeGet(cause, "exitCode");
    const exitCode = Number.isInteger(errorExit) ? errorExit : Number.isInteger(causeExit) ? causeExit : undefined;
    if (exitCode !== undefined) record.exitCode = exitCode;
    const expected = expectedFrom(error, cause, "expected");
    if (expected !== undefined) record.expected = expected;
    const actual = expectedFrom(error, cause, "actual");
    if (actual !== undefined) record.actual = actual;
  }
  return record;
}

function recordForEvent(event) {
  const eventType = safeGet(event, "type");
  const data = safeGet(event, "data");
  if (eventType === "test:pass" || eventType === "test:fail") return testRecord(eventType, data);
  if (eventType !== "test:stderr") return null;
  const file = safeGet(data, "file");
  const message = safeGet(data, "message");
  if (typeof file !== "string" || typeof message !== "string") return null;
  return { type: "stderr", file, message: message.length > MAX_STDERR ? message.slice(-MAX_STDERR) : message };
}

export default async function* reporter(source) {
  for await (const event of source) {
    const record = recordForEvent(event);
    if (record !== null) yield `${JSON.stringify(record)}\n`;
  }
  yield `${JSON.stringify({ type: "end" })}\n`;
}
