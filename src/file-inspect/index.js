// The inspect_file tool and `agent-hub inspect`: what is inside archives, databases, documents, game files and other
// files that the text tools cannot read. Read-only, in memory, and bounded by reader.js.
import fs from "node:fs";
import path from "node:path";
import { isBlockedSegment, isPrivateDirName, isSecretFileName, isWithinRoot, normalizeForCompare } from "../gemini-files.js";
import { FormatError, fileReader } from "./reader.js";
import { cleanText, formatSize } from "./format.js";
import { gameParsers } from "./game/index.js";
import { binaryParser, documentParsers } from "./documents/index.js";

export const DEFAULT_ROWS = 40;
export const MAX_ROWS = 200;
const MAX_FACTS = 40;
const MAX_ROW_CHARS = 300;
/** A list can ask for longer rows, but never for one row that fills the whole answer. */
const MAX_WIDE_ROW_CHARS = 2000;
const MAX_LISTS = 12;
const MAX_NOTES = 20;
const MAX_OUTPUT_CHARS = 16 * 1024;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_NESTED = 4;
const NESTED = "!";

const PRIVATE_NAME = "Files with such a name can hold passwords or keys, so their content is not shown.";

function lastPart(name) {
  return name.split(/[\\/]/).at(-1);
}

function isPrivatePath(name) {
  const parts = name.split(/[\\/]/).filter(Boolean);
  return parts.some((part, index) => (index === parts.length - 1 ? isSecretFileName(part) : isPrivateDirName(part)));
}

/** One printable line. File content decides what stands here, so control and direction characters are taken out. */
function clean(value, max = MAX_ROW_CHARS) {
  const text = cleanText(value ?? "").trimEnd();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** `file` relative to the folder, whichever way it is written: Windows has a short form of long names too. */
function relativeToRoot(root, rootReal, file) {
  return [root, rootReal].map((base) => path.relative(base, file)).find((relative) => !relative.startsWith("..") && !path.isAbsolute(relative))
    ?? path.relative(rootReal, file);
}

/** The real path of a file below the root, or an Error. Links and names that usually hold keys are refused. */
function resolveInspectPath(root, rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) throw new Error("path must name a file.");
  const rootReal = fs.realpathSync.native(root);
  const relative = path.isAbsolute(rawPath) ? relativeToRoot(path.resolve(root), rootReal, path.resolve(rawPath)) : rawPath;
  const parts = relative.split(/[\\/]/).filter((part, index) => !(index === 0 && part === "."));
  if (!parts.length || path.isAbsolute(relative) || parts.includes("..")) throw new Error("The file must be inside the project folder.");
  if (isPrivatePath(relative)) throw new Error(PRIVATE_NAME);
  let current = rootReal;
  for (const part of parts) {
    if (isBlockedSegment(part)) throw new Error(`This part of the path is not allowed: ${clean(part, 80) || "(empty)"}`);
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new Error(`File not found: ${clean(parts.join("/"))}`);
    if (stat.isSymbolicLink()) throw new Error("Links are not followed.");
  }
  const real = fs.realpathSync.native(current);
  if (!isWithinRoot(rootReal, real) || normalizeForCompare(real) !== normalizeForCompare(current)) throw new Error("Links are not followed.");
  return { fullPath: real, name: parts.join("/") };
}

/** The encoding of text in UTF-8, or in UTF-16 with a mark. Undefined when the start looks like anything else. */
function textEncoding(reader) {
  const start = reader.bytes(0, Math.min(reader.size, 4096));
  if (start[0] === 0xff && start[1] === 0xfe) return "utf-16le";
  if (start[0] === 0xfe && start[1] === 0xff) return "utf-16be";
  if (start.includes(0)) return undefined;
  try {
    // The start of a longer file may end inside a character, which `stream` allows.
    new TextDecoder("utf-8", { fatal: true }).decode(start, { stream: start.length < reader.size });
    return "utf-8";
  } catch {
    return undefined;
  }
}

const textParser = {
  id: "text",
  title: "Text file",
  extensions: [],
  matches: (reader) => textEncoding(reader) !== undefined,
  inspect(reader, { offset, limit }) {
    const length = Math.min(reader.size, MAX_TEXT_BYTES);
    const text = new TextDecoder(textEncoding(reader)).decode(reader.bytes(0, length));
    const lines = text.split(/\r\n|\n|\r/);
    if (lines.at(-1) === "") lines.pop();
    return {
      facts: [["Lines", String(lines.length)]],
      lists: [{ heading: "Text", total: lines.length, rows: lines.slice(offset, offset + limit).map((line, index) => `${offset + index + 1}: ${line}`) }],
      notes: length < reader.size ? [`Only the first ${formatSize(MAX_TEXT_BYTES)} were read.`] : [],
    };
  },
};

export const builtInParsers = Object.freeze([...gameParsers, ...documentParsers]);

/** Parsers whose content check agrees come first; plugins go before the hub's own, so a user can replace one. */
export function pickParser(reader, name, plugins = []) {
  const extension = path.extname(name).toLowerCase();
  const byExtension = (parser) => (parser.extensions.includes(extension) ? 0 : 1);
  return [
    ...[...plugins].sort((a, b) => byExtension(a) - byExtension(b)),
    ...[...builtInParsers].sort((a, b) => byExtension(a) - byExtension(b)),
    textParser,
    binaryParser,
  ].find((parser) => parser.matches(reader, name));
}

/** Follows "inner.zip!folder/file.txt". A name that contains "!" itself is tried first. */
function openNested({ reader, name, trail }, entry, plugins) {
  let rest = entry;
  for (let depth = 0; ; depth += 1) {
    if (depth === MAX_NESTED) throw new FormatError(`Archives inside archives are opened up to ${MAX_NESTED} levels.`);
    const parser = pickParser(reader, name, plugins);
    if (!parser.openEntry) throw new FormatError(`${clean(trail)} is no archive (${parser.title}), so it has no entry to open.`);
    if (rest.split(NESTED).some(isPrivatePath)) throw new FormatError(PRIVATE_NAME);
    const split = rest.indexOf(NESTED);
    let opened;
    let used = rest;
    try {
      opened = parser.openEntry(reader, rest);
    } catch (error) {
      if (split <= 0 || !(error instanceof FormatError)) throw error;
      used = rest.slice(0, split);
      opened = parser.openEntry(reader, used);
    }
    reader = opened.reader;
    name = lastPart(used);
    trail = `${trail}${NESTED}${used}`;
    if (used === rest) return { reader, name, trail };
    rest = rest.slice(split + 1);
  }
}

function formatReport({ trail, parser, size, report, offset }) {
  const lines = [`${clean(trail)}: ${clean(parser.title, 80)}, ${formatSize(size)}`];
  for (const [label, value] of (report.facts ?? []).slice(0, MAX_FACTS)) lines.push(`${clean(label, 60)}: ${clean(value)}`);
  const notes = report.notes ?? [];
  for (const note of notes.slice(0, MAX_NOTES)) lines.push(`Note: ${clean(note)}`);
  if (notes.length > MAX_NOTES) lines.push(`${notes.length - MAX_NOTES} more notes are not shown.`);
  const lists = (report.lists ?? []).slice(0, MAX_LISTS);
  let room = MAX_OUTPUT_CHARS - lines.join("\n").length;
  for (const [index, { heading, total, rows, rowChars = MAX_ROW_CHARS }] of lists.entries()) {
    // Every list gets its share, so a long first one does not hide the others.
    let share = Math.floor(room / (lists.length - index));
    const shown = [];
    for (const row of rows) {
      const line = `  ${clean(row, Math.min(rowChars, MAX_WIDE_ROW_CHARS))}`;
      if (shown.length > 0 && line.length >= share) break;
      share -= line.length + 1;
      room -= line.length + 1;
      shown.push(line);
    }
    const next = offset + shown.length;
    if (!rows.length) lines.push("", `${clean(heading, 80)}: ${total === 0 ? "none" : `${total}, none from row ${offset} on`}`);
    else {
      const more = next < total ? `; pass offset ${next} for more` : "";
      lines.push("", `${clean(heading, 80)} (${offset + 1}-${next} of ${total}${more}):`, ...shown);
    }
  }
  return lines.join("\n");
}

function wholeNumber(value, fallback, { min, max, name }) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

function inspectFileResult({ root, path: rawPath, entry, offset: rawOffset, limit: rawLimit, plugins = [] }) {
  const offset = wholeNumber(rawOffset, 0, { min: 0, max: Number.MAX_SAFE_INTEGER, name: "offset" });
  const limit = wholeNumber(rawLimit, DEFAULT_ROWS, { min: 1, max: MAX_ROWS, name: "limit" });
  const { fullPath, name } = resolveInspectPath(root, rawPath);
  const descriptor = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("This is not a regular file.");
    let target = { reader: fileReader(descriptor, stat.size), name: lastPart(name), trail: name };
    if (entry !== undefined && entry !== "") target = openNested(target, String(entry), plugins);
    const parser = pickParser(target.reader, target.name, plugins);
    try {
      const report = parser.inspect(target.reader, { name: target.name, offset, limit });
      return formatReport({ ...target, parser, size: target.reader.size, report, offset });
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      throw new FormatError(`${clean(target.trail)} looks like: ${parser.title}. It could not be read: ${error.message}`);
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Describes one file, or one entry of an archive, as text. `root` limits which files may be read. Throws an Error with a clear message. */
export function inspectFile(options) {
  try {
    return inspectFileResult(options);
  } catch (error) {
    if (error instanceof Error) error.message = clean(error.message);
    throw error;
  }
}
