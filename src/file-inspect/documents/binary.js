// Unknown binary fallback: size, first bytes, printable/zero shares, entropy, hex dump and found text.
import { formatSize } from "../format.js";

const STATS_BYTES = 64 * 1024;
const TEXT_BYTES = 1024 * 1024;
const MAX_STRINGS = 5000;
const MAX_STRING_CHARS = 120;

function isPrintable(byte) {
  return (byte >= 0x20 && byte <= 0x7e) || byte === 9 || byte === 10 || byte === 13;
}

function isAsciiText(byte) {
  return byte >= 0x20 && byte <= 0x7e;
}

function entropyOf(bytes) {
  if (bytes.length === 0) return 0;
  const counts = new Uint32Array(256);
  for (const byte of bytes) counts[byte] += 1;
  let entropy = 0;
  for (const count of counts) {
    if (count === 0) continue;
    const probability = count / bytes.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function findStrings(buffer) {
  const found = [];
  let start = -1;
  for (let index = 0; index <= buffer.length; index += 1) {
    const printable = index < buffer.length && isAsciiText(buffer[index]);
    if (printable) {
      if (start < 0) start = index;
    } else if (start >= 0) {
      if (index - start >= 6) found.push({ offset: start, kind: "ASCII", text: buffer.toString("latin1", start, index) });
      start = -1;
    }
  }
  let offset = 0;
  while (offset + 1 < buffer.length) {
    if (isAsciiText(buffer[offset]) && buffer[offset + 1] === 0) {
      let end = offset;
      while (end + 1 < buffer.length && isAsciiText(buffer[end]) && buffer[end + 1] === 0) end += 2;
      if ((end - offset) / 2 >= 6) {
        found.push({ offset, kind: "UTF-16LE", text: buffer.toString("utf16le", offset, end) });
      }
      offset = end;
    } else {
      offset += 1;
    }
  }
  found.sort((a, b) => a.offset - b.offset || a.kind.localeCompare(b.kind));
  return found;
}

function cutString(text) {
  return text.length > MAX_STRING_CHARS ? `${text.slice(0, MAX_STRING_CHARS - 1)}…` : text;
}

function hexDumpRow(reader, row) {
  const offset = row * 16;
  const chunk = reader.bytes(offset, Math.min(16, reader.size - offset));
  const hex = [...chunk].map((byte) => byte.toString(16).padStart(2, "0")).join(" ").padEnd(47, " ");
  const ascii = [...chunk].map((byte) => (isAsciiText(byte) ? String.fromCharCode(byte) : ".")).join("");
  return `${offset.toString(16).padStart(8, "0")}  ${hex}  |${ascii}|`;
}

export const binaryParser = {
  id: "binary",
  title: "Unknown binary file",
  extensions: [],

  matches() {
    return true;
  },

  inspect(reader, options) {
    const notes = [];
    const start = reader.bytes(0, Math.min(reader.size, TEXT_BYTES));
    const stats = start.subarray(0, STATS_BYTES);
    const first = start.subarray(0, 16);
    let printable = 0;
    let zeros = 0;
    for (const byte of stats) {
      if (isPrintable(byte)) printable += 1;
      if (byte === 0) zeros += 1;
    }
    const percent = (count) => (stats.length === 0 ? "0.0%" : `${((count / stats.length) * 100).toFixed(1)}%`);
    const entropy = entropyOf(stats);
    const entropyText = `${entropy.toFixed(2)} bits per byte${entropy > 7.5 ? ", likely compressed or encrypted" : ""}`;
    const facts = [
      ["Size", `${formatSize(reader.size)} (${reader.size} bytes)`],
      ["First 16 bytes", first.length > 0 ? [...first].map((byte) => byte.toString(16).padStart(2, "0")).join(" ") : "(empty)"],
      ["Printable bytes", percent(printable)],
      ["Zero bytes", percent(zeros)],
      ["Entropy", entropyText],
    ];
    if (reader.size > TEXT_BYTES) notes.push(`Only the first ${TEXT_BYTES / (1024 * 1024)} MB was searched for text.`);
    let strings = findStrings(start);
    if (strings.length > MAX_STRINGS) {
      strings = strings.slice(0, MAX_STRINGS);
      notes.push(`Only the first ${MAX_STRINGS} text strings are listed.`);
    }
    const totalRows = Math.ceil(reader.size / 16);
    const rows = [];
    const firstRow = Math.min(Math.max(0, options.offset), totalRows);
    const lastRow = Math.min(totalRows, firstRow + options.limit);
    for (let row = firstRow; row < lastRow; row += 1) rows.push(hexDumpRow(reader, row));
    const stringRows = strings.slice(options.offset, options.offset + options.limit).map((entry) => (
      `${entry.offset.toString(16).padStart(8, "0")}  ${entry.kind}  ${cutString(entry.text)}`
    ));
    return {
      facts,
      lists: [
        { heading: "Bytes", total: totalRows, rows },
        { heading: "Text found", total: strings.length, rows: stringRows },
      ],
      notes,
    };
  },
};
