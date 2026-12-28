// JSON Lines: line count, key and type statistics, invalid line numbers and paged line text.
import { pageOf } from "../format.js";

export const MAX_JSONL_BYTES = 16 * 1024 * 1024;
export const MAX_LINES = 200000;
export const MAX_KEYS = 10000;

const MAX_ROW_CHARS = 300;

function cut(text, limit = MAX_ROW_CHARS) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function valueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

export const jsonLinesParser = {
  id: "json-lines",
  title: "JSON Lines file",
  extensions: [".jsonl", ".ndjson"],

  matches(reader, name) {
    const lower = String(name ?? "").toLowerCase();
    return lower.endsWith(".jsonl") || lower.endsWith(".ndjson");
  },

  inspect(reader, options) {
    const notes = [];
    const length = Math.min(reader.size, MAX_JSONL_BYTES);
    let text = reader.bytes(0, length).toString("utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (reader.size > MAX_JSONL_BYTES) notes.push(`Only the first ${MAX_JSONL_BYTES / (1024 * 1024)} MB were read.`);
    const stats = new Map();
    const invalid = [];
    const lines = [];
    let truncated = false;
    let keysCapped = false;
    const lineBreak = /\r\n|\n|\r/g;
    let lineStart = 0;
    let lineNumber = 1;
    for (;;) {
      lineBreak.lastIndex = lineStart;
      const match = lineBreak.exec(text);
      const lineEnd = match ? match.index : text.length;
      const lineText = text.slice(lineStart, lineEnd);
      if (lineText.trim() !== "") {
        if (lines.length >= MAX_LINES) {
          truncated = true;
          break;
        }
        lines.push({ number: lineNumber, text: lineText });
        let value;
        try {
          value = JSON.parse(lineText);
        } catch {
          invalid.push({ number: lineNumber, text: lineText });
        }
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          for (const key of Object.keys(value)) {
            let entry = stats.get(key);
            if (!entry) {
              if (stats.size >= MAX_KEYS) {
                keysCapped = true;
                continue;
              }
              entry = { count: 0, types: new Set() };
              stats.set(key, entry);
            }
            entry.count += 1;
            entry.types.add(valueType(value[key]));
          }
        }
      }
      if (!match) break;
      lineNumber += 1;
      lineStart = match.index + match[0].length;
    }
    if (truncated) notes.push(`Only the first ${MAX_LINES} lines are read.`);
    if (keysCapped) notes.push(`Only the first ${MAX_KEYS} keys are counted.`);
    const keys = [...stats.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
    return {
      facts: [
        ["Lines", String(lines.length)],
        ["Valid lines", String(lines.length - invalid.length)],
        ["Invalid lines", String(invalid.length)],
        ["Keys", String(stats.size)],
      ],
      lists: [
        pageOf("Keys", keys, options, ([key, entry]) => `${cut(key, 120)}  ${entry.count}  (${[...entry.types].sort().join(", ")})`),
        pageOf("Invalid lines", invalid, options, (line) => `Line ${line.number}: ${cut(line.text, 120)}`),
        pageOf("Lines", lines, options, (line) => cut(line.text)),
      ],
      notes,
    };
  },
};
