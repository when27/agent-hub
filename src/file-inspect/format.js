// Small helpers that the parsers share.
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { FormatError } from "./reader.js";

export const MAX_ENTRY_BYTES = 8 * 1024 * 1024;

/** matches() must never throw, whatever the untrusted bytes contain. */
export function safeMatch(check) {
  try {
    return Boolean(check());
  } catch {
    return false;
  }
}

export function formatSize(sizeBytes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return "unknown size";
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = sizeBytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** The rows from `offset`, at most `limit`, as one list of a report. */
export function pageOf(heading, items, { offset, limit }, describe) {
  return { heading, total: items.length, rows: items.slice(offset, offset + limit).map(describe) };
}

const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;

/** Text shown on one line: control and direction characters are replaced. */
export function cleanText(value, replacement = " ") {
  return String(value).replace(UNSAFE_CHARACTERS, replacement);
}

/** An archive entry name shown on one line, with control and direction characters marked. */
export function cleanName(name) {
  return String(name).replace(UNSAFE_CHARACTERS, (match) => "?".repeat(match.length));
}

function entryPath(name) {
  return String(name).replaceAll("\\", "/").replace(/^(?:\.?\/)+/, "");
}

/** Archive names compared the way games do: either slash, any case, no leading slash. */
export function entryKey(name) {
  return entryPath(name).toLowerCase();
}

/** The archive entry with this name, as it is or as the list shows it, or a FormatError. `nameOf(entry)` gives its full name. */
export function findEntry(entries, entryName, nameOf) {
  const wanted = entryPath(entryName);
  // The closest kind of match wins, so that a name copied from the list never opens another entry of nearly the same name.
  for (const form of [entryPath, (name) => cleanName(entryPath(name)), entryKey, (name) => cleanName(entryKey(name))]) {
    const key = form(wanted);
    const found = entries.find((entry) => form(nameOf(entry)) === key);
    if (found) return found;
  }
  throw new FormatError("There is no such file in this archive. List the archive to see the names.");
}

/** zlib (`raw: false`) or plain deflate data, unpacked up to `maxBytes`. */
export function inflateBounded(data, { raw = false, gzip = false, maxBytes = MAX_ENTRY_BYTES } = {}) {
  try {
    return (gzip ? gunzipSync : raw ? inflateRawSync : inflateSync)(data, { maxOutputLength: maxBytes });
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE") throw new FormatError(`The unpacked file is over the limit of ${formatSize(maxBytes)}.`);
    throw new FormatError("The compressed data is damaged.");
  }
}
