// Delimited text tables: CSV, TSV and PSV with RFC 4180 quoting, BOM handling and type guessing.
import { pageOf } from "../format.js";
import { utf16beText, utf16leText } from "../../utf16.js";

export const MAX_TABLE_BYTES = 16 * 1024 * 1024;
export const MAX_ROWS = 200000;
export const MAX_COLUMNS = 1000;

const SEPARATORS = [",", ";", "\t", "|"];
const EXTENSION_SEPARATORS = new Map([[".csv", ","], [".tsv", "\t"], [".psv", "|"]]);

const DATE_PATTERN = /^(?:\d{4}[-/]\d{2}[-/]\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{2}\.\d{2}\.\d{4})$/;

function decodeWithBom(buffer, notes) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { text: buffer.toString("utf8", 3), encoding: "UTF-8 with BOM" };
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: utf16leText(buffer.subarray(2)), encoding: "UTF-16LE" };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    if (buffer.length % 2) notes.push("The file ends in the middle of a UTF-16 character.");
    return { text: utf16beText(buffer.subarray(2)), encoding: "UTF-16BE" };
  }
  return { text: buffer.toString("utf8"), encoding: "UTF-8" };
}

function detectSeparator(text, name) {
  const extension = /\.[^.]+$/.exec(String(name).toLowerCase())?.[0];
  const extensionSeparator = EXTENSION_SEPARATORS.get(extension ?? "");
  const counts = new Map(SEPARATORS.map((separator) => [separator, 0]));
  let inQuotes = false;
  const limit = Math.min(text.length, 64 * 1024);
  for (let index = 0; index < limit; index += 1) {
    const ch = text[index];
    if (ch === "\"") inQuotes = !inQuotes;
    else if (!inQuotes && counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
  }
  let best = ",";
  let bestCount = 0;
  for (const separator of SEPARATORS) {
    if (counts.get(separator) > bestCount) {
      bestCount = counts.get(separator);
      best = separator;
    }
  }
  if (extensionSeparator && extension !== ".csv" && counts.get(extensionSeparator) > 0) return extensionSeparator;
  if (bestCount === 0) return extensionSeparator ?? ",";
  if (extensionSeparator && counts.get(extensionSeparator) === bestCount) return extensionSeparator;
  return best;
}

function parseDelimited(text, separator, notes) {
  const rows = [];
  let row = [];
  let tooWide = false;
  let stopped = false;
  let index = 0;
  const length = text.length;
  const pushField = (field) => {
    if (row.length < MAX_COLUMNS) row.push(field);
    else tooWide = true;
  };
  const pushRow = (field) => {
    pushField(field);
    if (!(row.length === 1 && row[0] === "")) {
      if (rows.length < MAX_ROWS) rows.push(row);
      else stopped = true;
    }
    row = [];
  };
  const endOfField = (start) => {
    let end = start;
    while (end < length) {
      const ch = text[end];
      if (ch === separator || ch === "\n" || ch === "\r") break;
      end += 1;
    }
    return end;
  };
  while (index < length && !stopped) {
    let field;
    let next;
    if (text[index] === "\"") {
      let at = index + 1;
      let contentEnd = length;
      let closed = false;
      let hadDoubles = false;
      while (at < length) {
        const quote = text.indexOf("\"", at);
        if (quote === -1) break;
        let runEnd = quote;
        while (runEnd < length && text[runEnd] === "\"") runEnd += 1;
        if (runEnd - quote >= 2) hadDoubles = true;
        if ((runEnd - quote) % 2 === 1) {
          contentEnd = runEnd - 1;
          at = runEnd;
          closed = true;
          break;
        }
        at = runEnd;
      }
      if (!closed) at = length;
      let quoted = text.slice(index + 1, contentEnd);
      if (hadDoubles) quoted = quoted.replace(/""/g, "\"");
      const tail = endOfField(at);
      field = at < tail ? quoted + text.slice(at, tail) : quoted;
      next = tail;
    } else {
      next = endOfField(index);
      field = text.slice(index, next);
    }
    index = next;
    if (index < length && text[index] === separator) {
      pushField(field);
      index += 1;
      continue;
    }
    if (index < length) {
      if (text[index] === "\r" && text[index + 1] === "\n") index += 1;
      pushRow(field);
      index += 1;
      continue;
    }
    if (field !== "" || row.length > 0) pushRow(field);
    break;
  }
  if (!stopped && row.length > 0) pushRow("");
  if (stopped) notes.push(`Only the first ${MAX_ROWS} rows are parsed.`);
  if (tooWide) notes.push(`Rows with more than ${MAX_COLUMNS} columns were cut.`);
  return rows;
}

function classifyValue(value) {
  const text = value.trim();
  if (text === "") return "empty";
  if (/^[+-]?\d+$/.test(text)) return "integer";
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return "number";
  if (DATE_PATTERN.test(text)) return "date";
  if (/^(?:true|false)$/i.test(text)) return "true/false";
  return "text";
}

function guessColumnType(values) {
  let kind = "empty";
  for (const value of values) {
    if (value.trim() === "") continue;
    const current = classifyValue(value);
    if (kind === "empty") kind = current;
    else if (kind !== current) {
      if ((kind === "integer" && current === "number") || (kind === "number" && current === "integer")) kind = "number";
      else return "text";
    }
  }
  return kind;
}

function looksLikeHeader(row, hasDataRows) {
  if (!row || row.length === 0) return false;
  const cells = row.map((cell) => cell.trim());
  if (cells.some((cell) => cell === "")) return false;
  if (cells.some((cell) => classifyValue(cell) !== "text")) return false;
  const unique = new Set(cells.map((cell) => cell.toLowerCase()));
  if (unique.size !== cells.length) return false;
  return hasDataRows || cells.length > 1;
}

function cutCell(value) {
  const text = String(value).replace(/[\r\n]+/g, " ");
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export const tableParser = {
  id: "table",
  title: "Delimited text table",
  extensions: [".csv", ".tsv", ".psv"],

  matches(reader, name) {
    const lower = String(name ?? "").toLowerCase();
    return EXTENSION_SEPARATORS.has(/\.[^.]+$/.exec(lower)?.[0] ?? "");
  },

  inspect(reader, options) {
    const notes = [];
    const length = Math.min(reader.size, MAX_TABLE_BYTES);
    const buffer = reader.bytes(0, length);
    if (reader.size > MAX_TABLE_BYTES) notes.push(`Only the first ${MAX_TABLE_BYTES / (1024 * 1024)} MB were read.`);
    const { text, encoding } = decodeWithBom(buffer, notes);
    const separator = detectSeparator(text, options.name);
    const rows = parseDelimited(text, separator, notes);
    const separatorLabel = separator === "," ? "comma" : separator === ";" ? "semicolon" : separator === "\t" ? "tab" : "pipe";
    if (rows.length === 0) {
      return {
        facts: [["Separator", separatorLabel], ["Columns", "0"], ["Rows", "0"], ["Encoding", encoding]],
        lists: [],
        notes,
      };
    }
    const headerDetected = looksLikeHeader(rows[0], rows.length > 1);
    const headerRow = headerDetected ? rows[0] : null;
    const dataRows = headerDetected ? rows.slice(1) : rows;
    let columnCount = headerRow ? headerRow.length : 0;
    for (const row of dataRows) columnCount = Math.max(columnCount, row.length);
    const names = [];
    for (let column = 0; column < columnCount; column += 1) {
      const declared = headerRow?.[column]?.trim();
      names.push(declared ? declared : `Column ${column + 1}`);
    }
    const describeColumn = (name, column) => {
      const values = dataRows.map((row) => (column < row.length ? row[column] : ""));
      const empty = values.filter((value) => value.trim() === "").length;
      return `${name}  ${guessColumnType(values)}  ${empty} empty`;
    };
    return {
      facts: [
        ["Separator", separatorLabel],
        ["Columns", String(columnCount)],
        ["Rows", String(dataRows.length)],
        ["Header", headerDetected ? "yes" : "no"],
        ["Encoding", encoding],
      ],
      lists: [
        pageOf("Columns", names.map((name, column) => ({ name, column })), options, ({ name, column }) => describeColumn(name, column)),
        { ...pageOf("Rows", dataRows, options, (row) => row.map(cutCell).join(" | ")), rowChars: 1000 },
      ],
      notes,
    };
  },
};
