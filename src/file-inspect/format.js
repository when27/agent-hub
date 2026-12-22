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

/** Text in UTF-16BE without its byte order mark. Half a character at the end is left out. */
export function utf16beText(bytes) {
  return Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2))).swap16().toString("utf16le");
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

/** Archive names compared the way games do: either slash, any case, no leading slash. */
export function entryKey(name) {
  return String(name).replaceAll("\\", "/").replace(/^(?:\.?\/)+/, "").toLowerCase();
}

/** The archive entry with this name, or a FormatError. `nameOf(entry)` gives its full name. */
export function findEntry(entries, entryName, nameOf) {
  const wanted = entryKey(entryName);
  const found = entries.find((entry) => entryKey(nameOf(entry)) === wanted);
  if (!found) throw new FormatError("There is no such file in this archive. List the archive to see the names.");
  return found;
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
