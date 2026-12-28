// Text configuration files: encoding detection, sections, keys and values.
import { pageOf, safeMatch } from "../format.js";
import { MAX_ENTRIES, MAX_STRING_BYTES } from "./common.js";

const EXTENSIONS = [".ini", ".cfg", ".conf", ".inf", ".properties", ".editorconfig"];
const MAX_BYTES = 2 * 1024 * 1024;
const SECRET_TERMS = ["password", "passwd", "secret", "token", "apikey", "private", "credential"];

function decodeUtf8(bytes, notes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    notes.push("The file is not valid UTF-8; invalid bytes were replaced.");
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function decodeText(bytes, notes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: "UTF-8 with BOM", text: decodeUtf8(bytes.subarray(3), notes) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: "UTF-16LE with BOM", text: new TextDecoder("utf-16le").decode(bytes.subarray(2)) };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: "UTF-16BE with BOM", text: new TextDecoder("utf-16be").decode(bytes.subarray(2)) };
  }
  return { encoding: "UTF-8", text: decodeUtf8(bytes, notes) };
}

function lineEndingOf(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lineFeeds = (text.match(/\n/g) ?? []).length - crlf;
  const carriageReturns = (text.match(/\r/g) ?? []).length - crlf;
  const kinds = [];
  if (crlf > 0) kinds.push("CRLF");
  if (lineFeeds > 0) kinds.push("LF");
  if (carriageReturns > 0) kinds.push("CR");
  if (kinds.length === 0) return "none";
  return kinds.length === 1 ? kinds[0] : `mixed (${kinds.join(", ")})`;
}

function stripComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\" && quote === "\"") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
      continue;
    }
    const beforeIsSpace = index > 0 && /\s/.test(line[index - 1]);
    if ((char === ";" || char === "#") && (beforeIsSpace || (index === 0 && char === ";"))) {
      return line.slice(0, index).trimEnd();
    }
    if (char === "/" && line[index + 1] === "/" && beforeIsSpace) {
      return line.slice(0, index).trimEnd();
    }
  }
  return line.trimEnd();
}

function isSecretKey(key) {
  const normalized = key.toLowerCase().replace(/[_-]/g, "");
  return SECRET_TERMS.some((term) => normalized.includes(term));
}

function parseText(text, notes) {
  const lines = text.split(/\r\n|\n|\r/);
  const sections = [];
  const values = [];
  let current = null;
  let sectionCount = 0;
  let keyCount = 0;
  let prefixedCount = 0;
  let sectionLimitNoted = false;
  let valueLimitNoted = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === "" || line.startsWith(";") || line.startsWith("#") || line.startsWith("//")) continue;
    const cleaned = stripComment(line);
    if (cleaned === "") continue;
    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const name = cleaned.slice(1, -1).trim();
      current = { name, line: index + 1, keys: 0 };
      sectionCount += 1;
      if (sections.length < MAX_ENTRIES) sections.push(current);
      else if (!sectionLimitNoted) {
        sectionLimitNoted = true;
        notes.push(`Only the first ${MAX_ENTRIES} sections are listed.`);
      }
      continue;
    }
    const equals = cleaned.indexOf("=");
    if (equals === -1) continue;
    const key = cleaned.slice(0, equals).trim();
    if (key === "") continue;
    const value = cleaned.slice(equals + 1).trim();
    keyCount += 1;
    if (current) current.keys += 1;
    if (/^[+\-.!]/.test(key)) prefixedCount += 1;
    if (values.length < MAX_ENTRIES) {
      values.push({
        section: current ? current.name : null,
        key: key.slice(0, MAX_STRING_BYTES),
        value: isSecretKey(key) ? "[hidden]" : value.slice(0, MAX_STRING_BYTES),
        line: index + 1,
      });
    } else if (!valueLimitNoted) {
      valueLimitNoted = true;
      notes.push(`Only the first ${MAX_ENTRIES} values are listed.`);
    }
  }
  return { sections, sectionCount, values, keyCount, prefixedCount };
}

function describeSection(section) {
  const count = section.keys === 1 ? "1 key" : `${section.keys} keys`;
  return `${section.name}  ${count}  (line ${section.line})`;
}

function describeValue(item) {
  return `[${item.section ?? ""}] ${item.key} = ${item.value}  (line ${item.line})`;
}

export const iniParser = {
  id: "ini",
  title: "Text configuration file",
  extensions: EXTENSIONS,
  matches(reader, name) {
    return safeMatch(() => {
      const lower = String(name ?? "").toLowerCase();
      if (!EXTENSIONS.some((extension) => lower.endsWith(extension))) return false;
      if (reader.size === 0) return true;
      const bytes = reader.bytes(0, Math.min(4096, reader.size));
      if (bytes.indexOf(0) === -1) return true;
      return bytes.length >= 2
        && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
    });
  },
  inspect(reader, options) {
    const notes = [];
    const readBytes = Math.min(reader.size, MAX_BYTES);
    if (reader.size > MAX_BYTES) notes.push("Only the first 2 MB of the file was read.");
    const bytes = reader.size > 0 ? reader.bytes(0, readBytes) : Buffer.alloc(0);
    const { encoding, text } = decodeText(bytes, notes);
    const parsed = parseText(text, notes);
    return {
      facts: [
        ["Encoding", encoding],
        ["Sections", String(parsed.sectionCount)],
        ["Keys", String(parsed.keyCount)],
        ["Prefixed keys", String(parsed.prefixedCount)],
        ["Line endings", lineEndingOf(text)],
      ],
      lists: [
        pageOf("Sections", parsed.sections, options, describeSection),
        pageOf("Values", parsed.values, options, describeValue),
      ],
      notes,
    };
  },
};
