// File parsers described as data: a plugin layout says how to read facts and lists from a binary
// file without running code. One description of the limits is shared by validation and reading.
import { isPlainObject } from "../harness-hub/protocol.js";
import { FormatError, READER_LIMITS } from "../file-inspect/reader.js";
import { formatSize, safeMatch } from "../file-inspect/format.js";

export const LAYOUT_VERSION = 1;
export const MAX_LAYOUT_BYTES = 64 * 1024;
export const MAX_LAYOUT_FIELDS = 200;
export const MAX_LIST_ITEMS = 100000;
export const MAX_FIELD_READS = 1000000;
export const MAX_FACTS = 40;
export const MAX_LIST_DEPTH = 3;
export const MAX_BYTES_FIELD = 64;
export const MAX_CSTRING_BYTES = 4096;
export const MAX_MAGIC_ENTRIES = 8;
export const MAX_MAGIC_HEX_CHARS = 512;
export const MAX_EXTENSIONS = 20;
export const MAX_VALUES = 100;
export const MAX_TITLE_LENGTH = 200;
export const MAX_ROW_LENGTH = 300;
export const MAX_FIELD_NAME_LENGTH = 80;
const MAX_LABEL_LENGTH = 100;

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const EXTENSION_PATTERN = /^\.[a-z0-9][a-z0-9._-]{0,19}$/;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;
const INTEGER_KEY_PATTERN = /^-?(?:0|[1-9][0-9]{0,15})$/;
// Control characters other than line breaks and tabs, for multiline text fields (none such in layouts).
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;

const TOP_LEVEL_KEYS = Object.freeze(["version", "id", "title", "extensions", "endian", "magic", "fields"]);
const ELEMENT_TYPES = new Set([
  "u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64", "f32", "f64",
  "text", "cstring", "bytes", "skip", "seek", "list",
]);
const INTEGER_TYPES = new Set(["u8", "i8", "u16", "i16", "u32", "i32", "u64", "i64"]);
const FLOAT_TYPES = new Set(["f32", "f64"]);
const NUMERIC_TYPES = new Set([...INTEGER_TYPES, ...FLOAT_TYPES]);
const NUMERIC_SIZES = Object.freeze({
  u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, f32: 4, f64: 8,
});
const ALLOWED_KEYS = Object.freeze({
  numeric: Object.freeze(["name", "type", "when", "hidden", "endian", "values", "format"]),
  text: Object.freeze(["name", "type", "when", "hidden", "length", "encoding"]),
  cstring: Object.freeze(["name", "type", "when", "hidden", "maxLength", "encoding"]),
  bytes: Object.freeze(["name", "type", "when", "hidden", "length"]),
  skip: Object.freeze(["type", "length", "when"]),
  seek: Object.freeze(["type", "offset", "when"]),
  list: Object.freeze(["name", "type", "when", "hidden", "count", "fields", "row"]),
});
const ENCODINGS = Object.freeze(["utf8", "latin1", "utf16le"]);
const FORMATS = Object.freeze(["hex", "size", "time"]);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

class LayoutProblem extends Error {}

function check(condition, message) {
  if (!condition) throw new LayoutProblem(message);
}

export function displayKey(key) {
  const text = String(key);
  return JSON.stringify(text.length > 40 ? text.slice(0, 37) + "..." : text);
}

export function exceedsCharacters(text, max) {
  if (text.length <= max) return false;
  let count = 0;
  for (const _ of text) {
    count += 1;
    if (count > max) return true;
  }
  return false;
}

function singleLineError(value, { label, max, required = true }) {
  if (typeof value !== "string") return `${label} must be a string.`;
  if (required && value.trim() === "") return `${label} must not be empty.`;
  if (CONTROL_PATTERN.test(value)) return `${label} must not contain control characters.`;
  if (max !== undefined && exceedsCharacters(value, max)) return `${label} must be at most ${max} characters.`;
  return undefined;
}

function lookupKind(scopes, name) {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    if (scopes[index].has(name)) return scopes[index].get(name);
  }
  return undefined;
}

function validateWhen(when, scopes, label) {
  check(isPlainObject(when), `${label} when must be an object with field and is or atLeast.`);
  const unknown = Object.keys(when).find((key) => !["field", "is", "atLeast"].includes(key));
  check(unknown === undefined, `${label} when has unknown key ${displayKey(unknown)}.`);
  check(
    typeof when.field === "string" && when.field !== "" && !CONTROL_PATTERN.test(when.field),
    `${label} when.field must be the name of a number field.`,
  );
  const kind = lookupKind(scopes, when.field);
  check(kind !== undefined, `${label} when.field must name an earlier field.`);
  check(kind === "integer" || kind === "number", `${label} when.field must name an earlier number field.`);
  const hasIs = Object.hasOwn(when, "is");
  const hasAtLeast = Object.hasOwn(when, "atLeast");
  check(hasIs !== hasAtLeast, `${label} when needs exactly one of is and atLeast.`);
  const key = hasIs ? "is" : "atLeast";
  check(typeof when[key] === "number" && Number.isFinite(when[key]), `${label} when.${key} must be a finite number.`);
  return { field: when.field, [key]: when[key] };
}

function validateNumber(
  value,
  scopes,
  label,
  key,
  { allowReference = true, min = 0, max = Number.MAX_SAFE_INTEGER, reason = "the name of an earlier integer field" } = {},
) {
  if (typeof value === "number") {
    check(Number.isSafeInteger(value) && value >= min, `${label} ${key} must be a whole number of at least ${min}.`);
    check(value <= max, `${label} ${key} must be at most ${max}.`);
    return value;
  }
  if (allowReference && typeof value === "string") {
    check(value !== "" && !CONTROL_PATTERN.test(value), `${label} ${key} must be a number or ${reason}.`);
    const kind = lookupKind(scopes, value);
    check(kind !== undefined, `${label} ${key} must name an earlier field.`);
    check(kind === "integer" || kind === "number", `${label} ${key} must name an earlier number field.`);
    return value;
  }
  throw new LayoutProblem(
    allowReference
      ? `${label} ${key} must be a number or ${reason}.`
      : `${label} ${key} must be a whole number.`,
  );
}

function parseRowTemplate(row, itemFields) {
  const byName = new Map();
  for (const field of itemFields) {
    if (field.name !== undefined) byName.set(field.name, field.type);
  }
  const parts = [];
  let index = 0;
  while (index < row.length) {
    const open = row.indexOf("{", index);
    const close = row.indexOf("}", index);
    if (open === -1 && close === -1) {
      parts.push({ text: row.slice(index) });
      break;
    }
    if (open === -1 || (close !== -1 && close < open)) return { error: "has an unmatched }." };
    if (open > index) parts.push({ text: row.slice(index, open) });
    const end = row.indexOf("}", open + 1);
    if (end === -1) return { error: "has an unmatched {." };
    const name = row.slice(open + 1, end);
    if (name === "" || name.includes("{")) return { error: "has a malformed placeholder." };
    if (!byName.has(name)) return { error: `names the unknown field ${JSON.stringify(name)}.` };
    if (byName.get(name) === "list") {
      return { error: `names the list field ${JSON.stringify(name)}; a row can only show scalar fields.` };
    }
    parts.push({ field: name });
    index = end + 1;
  }
  return { parts };
}

function itemConsumesByte(fields) {
  for (const field of fields) {
    if (field.when !== undefined) continue;
    if (field.type === "skip" || field.type === "text" || field.type === "bytes") {
      if (typeof field.length === "number" && field.length >= 1) return true;
    } else if (field.type === "cstring") {
      return true;
    } else if (field.type === "list") {
      if (typeof field.count === "number" && field.count >= 1 && itemConsumesByte(field.fields)) return true;
    } else if (NUMERIC_TYPES.has(field.type)) {
      return true;
    }
  }
  return false;
}

function validateFields(rawFields, state, scopes, listDepth, label) {
  check(Array.isArray(rawFields), `${label} must be a list of fields.`);
  check(rawFields.length >= 1, `${label} must have at least one field.`);
  check(rawFields.length <= MAX_LAYOUT_FIELDS, `${label} can have at most ${MAX_LAYOUT_FIELDS} fields.`);
  const current = scopes[scopes.length - 1];
  return rawFields.map((raw, index) => {
    state.count += 1;
    check(state.count <= MAX_LAYOUT_FIELDS, `A layout can have at most ${MAX_LAYOUT_FIELDS} fields.`);
    const fieldLabel = `${label}[${index}]`;
    check(isPlainObject(raw), `${fieldLabel} must be a plain object.`);
    const type = raw.type;
    check(typeof type === "string" && ELEMENT_TYPES.has(type), `${fieldLabel} has an unknown field type.`);
    const kinds = NUMERIC_TYPES.has(type) ? "numeric" : type;
    const allowed = ALLOWED_KEYS[kinds];
    const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
    check(
      unknown === undefined,
      `${fieldLabel} (${type}) has unknown key ${displayKey(unknown)}. Allowed keys: ${allowed.join(", ")}.`,
    );
    const out = { type };
    let name;
    if (type !== "skip" && type !== "seek") {
      check(Object.hasOwn(raw, "name"), `${fieldLabel} (${type}) needs a name.`);
      const nameError = singleLineError(raw.name, { label: `${fieldLabel} name`, max: MAX_FIELD_NAME_LENGTH });
      check(nameError === undefined, nameError);
      name = raw.name;
      check(!current.has(name), `${fieldLabel} repeats the field name ${JSON.stringify(name)}.`);
      out.name = name;
    }
    if (Object.hasOwn(raw, "hidden")) {
      check(typeof raw.hidden === "boolean", `${fieldLabel} hidden must be true or false.`);
      out.hidden = raw.hidden;
    }
    if (Object.hasOwn(raw, "when")) out.when = validateWhen(raw.when, scopes, fieldLabel);

    if (NUMERIC_TYPES.has(type)) {
      if (Object.hasOwn(raw, "endian")) {
        check(raw.endian === "little" || raw.endian === "big", `${fieldLabel} endian must be "little" or "big".`);
        out.endian = raw.endian;
      }
      if (Object.hasOwn(raw, "values")) {
        check(isPlainObject(raw.values), `${fieldLabel} values must be an object of number labels.`);
        const keys = Object.keys(raw.values);
        check(keys.length <= MAX_VALUES, `${fieldLabel} values can have at most ${MAX_VALUES} entries.`);
        const values = {};
        for (const key of keys) {
          check(
            INTEGER_KEY_PATTERN.test(key) && Number.isSafeInteger(Number(key)),
            `${fieldLabel} values has a key that is not a whole number.`,
          );
          const valueError = singleLineError(raw.values[key], {
            label: `${fieldLabel} values[${displayKey(key)}]`,
            max: MAX_LABEL_LENGTH,
          });
          check(valueError === undefined, valueError);
          // Define as an own data property so keys such as "__proto__" cannot change a prototype.
          Object.defineProperty(values, key, {
            value: raw.values[key], enumerable: true, configurable: true, writable: true,
          });
        }
        out.values = values;
      }
      if (Object.hasOwn(raw, "format")) {
        check(FORMATS.includes(raw.format), `${fieldLabel} format must be "hex", "size" or "time".`);
        if (raw.format === "hex" || raw.format === "size") {
          check(INTEGER_TYPES.has(type), `${fieldLabel} format "${raw.format}" needs an integer type.`);
        }
        out.format = raw.format;
      }
    } else if (type === "text") {
      check(Object.hasOwn(raw, "length"), `${fieldLabel} (text) needs a length.`);
      out.length = validateNumber(raw.length, scopes, fieldLabel, "length", { max: READER_LIMITS.maxReadBytes });
      if (Object.hasOwn(raw, "encoding")) {
        check(ENCODINGS.includes(raw.encoding), `${fieldLabel} encoding must be utf8, latin1 or utf16le.`);
        out.encoding = raw.encoding;
      }
    } else if (type === "cstring") {
      if (Object.hasOwn(raw, "maxLength")) {
        check(
          Number.isSafeInteger(raw.maxLength) && raw.maxLength >= 1 && raw.maxLength <= MAX_CSTRING_BYTES,
          `${fieldLabel} maxLength must be a whole number from 1 to ${MAX_CSTRING_BYTES}.`,
        );
        out.maxLength = raw.maxLength;
      }
      if (Object.hasOwn(raw, "encoding")) {
        check(ENCODINGS.includes(raw.encoding), `${fieldLabel} encoding must be utf8, latin1 or utf16le.`);
        out.encoding = raw.encoding;
      }
    } else if (type === "bytes") {
      check(Object.hasOwn(raw, "length"), `${fieldLabel} (bytes) needs a length.`);
      out.length = validateNumber(raw.length, scopes, fieldLabel, "length", { max: MAX_BYTES_FIELD });
    } else if (type === "skip") {
      check(Object.hasOwn(raw, "length"), `${fieldLabel} (skip) needs a length.`);
      out.length = validateNumber(raw.length, scopes, fieldLabel, "length", { allowReference: false });
    } else if (type === "seek") {
      check(Object.hasOwn(raw, "offset"), `${fieldLabel} (seek) needs an offset.`);
      out.offset = validateNumber(raw.offset, scopes, fieldLabel, "offset");
    } else if (type === "list") {
      check(Object.hasOwn(raw, "count"), `${fieldLabel} (list) needs a count.`);
      out.count = validateNumber(raw.count, scopes, fieldLabel, "count", { max: MAX_LIST_ITEMS });
      check(listDepth + 1 <= MAX_LIST_DEPTH, `Lists may be nested at most ${MAX_LIST_DEPTH} deep.`);
      check(Object.hasOwn(raw, "fields"), `${fieldLabel} (list) needs fields.`);
      out.fields = validateFields(raw.fields, state, [...scopes, new Map()], listDepth + 1, `${fieldLabel}.fields`);
      if (typeof out.count === "string" && !itemConsumesByte(out.fields)) {
        throw new LayoutProblem(`${fieldLabel} has a count from the file, so each item must read at least 1 byte.`);
      }
      if (Object.hasOwn(raw, "row")) {
        const rowError = singleLineError(raw.row, {
          label: `${fieldLabel} row`, max: MAX_ROW_LENGTH, required: false,
        });
        check(rowError === undefined, rowError);
        const row = parseRowTemplate(raw.row, out.fields);
        check(row.error === undefined, `${fieldLabel} row ${row.error}`);
        out.row = raw.row;
      }
    }

    if (name !== undefined) {
      const kind = NUMERIC_TYPES.has(type) ? (INTEGER_TYPES.has(type) ? "integer" : "number") : type;
      current.set(name, kind);
    }
    return out;
  });
}

function validateLayout(input) {
  let source = input;
  if (typeof source === "string") {
    check(
      Buffer.byteLength(source, "utf8") <= MAX_LAYOUT_BYTES,
      `Layout is too large; maximum size is ${MAX_LAYOUT_BYTES} bytes.`,
    );
    const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
    try {
      source = JSON.parse(text);
    } catch {
      throw new LayoutProblem("Layout must be valid JSON object text.");
    }
  }
  check(isPlainObject(source), "Layout must be a plain JSON object.");
  const unknown = Object.keys(source).find((key) => !TOP_LEVEL_KEYS.includes(key));
  check(
    unknown === undefined,
    `Layout has unknown key ${displayKey(unknown)}. Allowed keys: ${TOP_LEVEL_KEYS.join(", ")}.`,
  );
  for (const key of ["version", "id", "title", "fields"]) {
    check(Object.hasOwn(source, key), `Layout is missing required field ${JSON.stringify(key)}.`);
  }
  check(source.version === LAYOUT_VERSION, `Layout version must be exactly ${LAYOUT_VERSION}.`);
  check(typeof source.id === "string" && ID_PATTERN.test(source.id), 'Layout "id" must use lowercase letters, digits and dashes.');
  const titleError = singleLineError(source.title, { label: "Layout title", max: MAX_TITLE_LENGTH });
  check(titleError === undefined, titleError);

  let extensions = [];
  if (Object.hasOwn(source, "extensions")) {
    check(Array.isArray(source.extensions), 'Layout "extensions" must be a list.');
    check(source.extensions.length <= MAX_EXTENSIONS, `Layout "extensions" can have at most ${MAX_EXTENSIONS} entries.`);
    const seen = new Set();
    extensions = source.extensions.map((value, index) => {
      const label = `Layout extensions[${index}]`;
      check(typeof value === "string" && EXTENSION_PATTERN.test(value), `${label} must be a lowercase extension like ".sav".`);
      check(!seen.has(value), `${label} is a duplicate.`);
      seen.add(value);
      return value;
    });
  }

  let endian = "little";
  if (Object.hasOwn(source, "endian")) {
    check(source.endian === "little" || source.endian === "big", 'Layout "endian" must be "little" or "big".');
    endian = source.endian;
  }

  let magic = [];
  if (Object.hasOwn(source, "magic")) {
    check(Array.isArray(source.magic), 'Layout "magic" must be a list.');
    check(
      source.magic.length >= 1 && source.magic.length <= MAX_MAGIC_ENTRIES,
      `Layout "magic" must have 1 to ${MAX_MAGIC_ENTRIES} entries.`,
    );
    magic = source.magic.map((entry, index) => {
      const label = `Layout magic[${index}]`;
      check(isPlainObject(entry), `${label} must be a plain object.`);
      const extra = Object.keys(entry).find((key) => !["offset", "hex"].includes(key));
      check(extra === undefined, `${label} has unknown key ${displayKey(extra)}. Allowed keys: offset, hex.`);
      check(
        Number.isSafeInteger(entry.offset) && entry.offset >= 0,
        `${label} offset must be a whole number of at least 0.`,
      );
      check(
        typeof entry.hex === "string" && entry.hex.length >= 2 && entry.hex.length <= MAX_MAGIC_HEX_CHARS
          && entry.hex.length % 2 === 0 && HEX_PATTERN.test(entry.hex),
        `${label} hex must be an even number of hexadecimal digits.`,
      );
      return { offset: entry.offset, hex: entry.hex.toLowerCase() };
    });
  }
  check(magic.length > 0 || extensions.length > 0, "A layout needs magic bytes or at least one file extension.");

  check(Array.isArray(source.fields), 'Layout "fields" must be a list.');
  check(source.fields.length >= 1, 'Layout "fields" must have at least one field.');
  const state = { count: 0 };
  const fields = validateFields(source.fields, state, [new Map()], 0, "fields");
  return { version: LAYOUT_VERSION, id: source.id, title: source.title, endian, extensions, magic, fields };
}

function normalizeLayout(input) {
  try {
    return { layout: validateLayout(input), error: undefined };
  } catch (error) {
    if (error instanceof LayoutProblem) return { layout: undefined, error: error.message };
    return { layout: undefined, error: "Layout could not be checked." };
  }
}

/** Why a layout is invalid, or undefined when it is valid. Never throws. */
export function layoutError(layout) {
  return normalizeLayout(layout).error;
}

function ensureEntry(scope, field) {
  if (field.name === undefined) return undefined;
  let entry = scope.get(field.name);
  if (entry === undefined) {
    const numeric = NUMERIC_TYPES.has(field.type);
    entry = {
      kind: numeric ? (INTEGER_TYPES.has(field.type) ? "integer" : "number") : field.type,
      numeric,
      read: false,
      number: undefined,
      display: undefined,
    };
    scope.set(field.name, entry);
  }
  return entry;
}

function compileRows(fields, rows) {
  for (const field of fields) {
    if (field.type !== "list") continue;
    if (field.row !== undefined) {
      const parsed = parseRowTemplate(field.row, field.fields);
      rows.set(field, parsed.parts ?? []);
    }
    compileRows(field.fields, rows);
  }
}

function offsetText(offset) {
  return Number.isSafeInteger(offset) && offset >= 0 ? `0x${offset.toString(16)}` : String(offset);
}

function lookupScope(scopes, name) {
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const entry = scopes[index].get(name);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

function referenceNumber(value, scopes) {
  if (typeof value === "number") return value;
  const entry = lookupScope(scopes, value);
  if (entry === undefined || !entry.read) {
    throw new FormatError(`The layout refers to the field "${value}", which was not read.`);
  }
  if (!entry.numeric) throw new FormatError(`The layout refers to the field "${value}", which is not a number.`);
  return entry.number;
}

function referenceInteger(value, scopes) {
  const number = referenceNumber(value, scopes);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new FormatError(`The layout refers to the field "${value}", whose value is not a whole number of at least 0.`);
  }
  return number;
}

function whenMatches(when, scopes) {
  const entry = lookupScope(scopes, when.field);
  if (entry === undefined || !entry.read) {
    throw new FormatError(`The layout refers to the field "${when.field}", which was not read.`);
  }
  if (!entry.numeric) throw new FormatError(`The layout refers to the field "${when.field}", which is not a number.`);
  if (Object.hasOwn(when, "is")) return entry.number === when.is;
  return entry.number >= when.atLeast;
}

function countFieldRead(context) {
  if (context.fieldReads >= MAX_FIELD_READS) {
    throw new FormatError(`The file needs more than ${MAX_FIELD_READS} field reads.`);
  }
  context.fieldReads += 1;
}

function readNumber(reader, offset, type, endian) {
  const bytes = reader.bytes(offset, NUMERIC_SIZES[type]);
  const big = endian === "big";
  switch (type) {
    case "u8": return bytes.readUInt8(0);
    case "i8": return bytes.readInt8(0);
    case "u16": return big ? bytes.readUInt16BE(0) : bytes.readUInt16LE(0);
    case "i16": return big ? bytes.readInt16BE(0) : bytes.readInt16LE(0);
    case "u32": return big ? bytes.readUInt32BE(0) : bytes.readUInt32LE(0);
    case "i32": return big ? bytes.readInt32BE(0) : bytes.readInt32LE(0);
    case "u64": {
      const value = big ? bytes.readBigUInt64BE(0) : bytes.readBigUInt64LE(0);
      if (value > MAX_SAFE_BIGINT) {
        throw new FormatError(`The 64-bit number at offset ${offsetText(offset)} is too large to be a size or an offset.`);
      }
      return Number(value);
    }
    case "i64": {
      const value = big ? bytes.readBigInt64BE(0) : bytes.readBigInt64LE(0);
      if (value > MAX_SAFE_BIGINT || value < -MAX_SAFE_BIGINT) {
        throw new FormatError(`The 64-bit number at offset ${offsetText(offset)} is too large to be a size or an offset.`);
      }
      return Number(value);
    }
    case "f32": return big ? bytes.readFloatBE(0) : bytes.readFloatLE(0);
    case "f64": return big ? bytes.readDoubleBE(0) : bytes.readDoubleLE(0);
    default: throw new FormatError("The layout has an unknown field type.");
  }
}

function hexNumber(value) {
  if (!Number.isSafeInteger(value)) return String(value);
  return value < 0 ? `-0x${(-value).toString(16)}` : `0x${value.toString(16)}`;
}

function formatTime(value) {
  if (!Number.isFinite(value)) return String(value);
  const milliseconds = value * 1000;
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > 8.64e15) return String(value);
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function displayNumber(field, value) {
  if (field.values !== undefined) {
    const key = String(value);
    if (Object.hasOwn(field.values, key)) return field.values[key];
  }
  if (field.format === "hex") return hexNumber(value);
  if (field.format === "size") return formatSize(value);
  if (field.format === "time") return formatTime(value);
  return String(value);
}

function setValue(entry, display) {
  if (entry === undefined) return;
  entry.display = display;
  entry.read = true;
}

function addFact(context, topLevel, field, display) {
  if (!topLevel || field.hidden || field.name === undefined) return;
  context.factCount += 1;
  if (context.facts.length < MAX_FACTS) context.facts.push([field.name, display]);
}

function formatItemRow(field, scope, rows) {
  const parts = rows.get(field);
  if (parts !== undefined) {
    let row = "";
    for (const part of parts) {
      if (part.text !== undefined) {
        row += part.text;
      } else {
        const entry = scope.get(part.field);
        row += entry === undefined || entry.display === undefined ? "" : entry.display;
      }
    }
    return row;
  }
  const out = [];
  for (const itemField of field.fields) {
    if (itemField.name === undefined || itemField.hidden || itemField.type === "list") continue;
    const entry = scope.get(itemField.name);
    if (entry?.read && entry.display !== undefined) out.push(`${itemField.name}: ${entry.display}`);
  }
  return out.join("  ");
}

function readField(field, context, scopes, path, topLevel, rows) {
  countFieldRead(context);
  const scope = scopes[scopes.length - 1];
  const entry = ensureEntry(scope, field);
  const reader = context.reader;

  if (NUMERIC_TYPES.has(field.type)) {
    const size = NUMERIC_SIZES[field.type];
    const value = readNumber(reader, context.cursor, field.type, field.endian ?? context.endian);
    context.cursor += size;
    const display = displayNumber(field, value);
    if (entry !== undefined) {
      entry.number = value;
      setValue(entry, display);
    }
    addFact(context, topLevel, field, display);
    return;
  }

  if (field.type === "text") {
    const length = typeof field.length === "number" ? field.length : referenceInteger(field.length, scopes);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new FormatError(`The layout uses an invalid length for the field "${field.name}".`);
    }
    const value = reader.text(context.cursor, length, field.encoding ?? "utf8");
    context.cursor += length;
    setValue(entry, value);
    addFact(context, topLevel, field, value);
    return;
  }

  if (field.type === "cstring") {
    const result = reader.cString(context.cursor, field.maxLength ?? MAX_CSTRING_BYTES, field.encoding ?? "utf8");
    context.cursor = result.next;
    setValue(entry, result.text);
    addFact(context, topLevel, field, result.text);
    return;
  }

  if (field.type === "bytes") {
    const length = typeof field.length === "number" ? field.length : referenceInteger(field.length, scopes);
    if (length > MAX_BYTES_FIELD) {
      throw new FormatError(`The bytes field "${field.name}" is longer than ${MAX_BYTES_FIELD} bytes.`);
    }
    const value = reader.bytes(context.cursor, length).toString("hex");
    context.cursor += length;
    setValue(entry, value);
    addFact(context, topLevel, field, value);
    return;
  }

  if (field.type === "skip") {
    if (!reader.has(context.cursor, field.length)) {
      throw new FormatError(`The file ends before the skipped data at offset ${offsetText(context.cursor)}.`);
    }
    context.cursor += field.length;
    return;
  }

  if (field.type === "seek") {
    const offset = typeof field.offset === "number" ? field.offset : referenceInteger(field.offset, scopes);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > reader.size) {
      throw new FormatError(`The layout seeks to offset ${offsetText(offset)}, which is outside the file.`);
    }
    context.cursor = offset;
    return;
  }

  if (field.type === "list") {
    const count = typeof field.count === "number" ? field.count : referenceInteger(field.count, scopes);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new FormatError(`The list "${field.name}" has an invalid count.`);
    }
    if (count > MAX_LIST_ITEMS) {
      throw new FormatError(`The list "${field.name}" has more than ${MAX_LIST_ITEMS} items.`);
    }
    if (entry !== undefined) entry.read = true;
    let listEntry;
    if (!field.hidden) {
      const listPath = [...path, field.name];
      const key = listPath.join("\u0000");
      listEntry = context.listByPath.get(key);
      if (listEntry === undefined) {
        listEntry = { heading: listPath.join(" / "), total: 0, rows: [] };
        context.listByPath.set(key, listEntry);
        context.lists.push(listEntry);
      }
    }
    for (let index = 0; index < count; index += 1) {
      // An item can consist of skipped fields only, and those do not count on their own.
      countFieldRead(context);
      const itemScope = new Map();
      scopes.push(itemScope);
      try {
        readFieldList(field.fields, context, scopes, [...path, field.name], false, rows);
        if (listEntry !== undefined) {
          const itemIndex = listEntry.total;
          if (itemIndex >= context.offset && itemIndex - context.offset < context.limit) {
            listEntry.rows.push(formatItemRow(field, itemScope, rows));
          }
          listEntry.total = itemIndex + 1;
        }
      } finally {
        scopes.pop();
      }
    }
  }
}

function readFieldList(fields, context, scopes, path, topLevel, rows) {
  for (const field of fields) {
    if (field.when !== undefined && !whenMatches(field.when, scopes)) {
      // A skipped field inside a list still hides an outer field of the same name.
      ensureEntry(scopes[scopes.length - 1], field);
      continue;
    }
    readField(field, context, scopes, path, topLevel, rows);
  }
}

/**
 * Create a parser object (see docs/file-parsers.md) from a layout. `options.pluginId` prefixes the
 * parser id as "<plugin id>:<layout id>".
 */
export function createLayoutParser(layout, options = {}) {
  const normalized = normalizeLayout(layout);
  if (normalized.error !== undefined) throw new Error(`Invalid layout: ${normalized.error}`);
  const definition = normalized.layout;
  const pluginId = typeof options === "string" ? options : options?.pluginId;
  const rows = new Map();
  compileRows(definition.fields, rows);
  const magic = definition.magic.map((entry) => ({ offset: entry.offset, bytes: Buffer.from(entry.hex, "hex") }));
  const extensions = [...definition.extensions];
  const parserId = typeof pluginId === "string" && pluginId !== "" ? `${pluginId}:${definition.id}` : definition.id;

  return {
    id: parserId,
    title: definition.title,
    extensions,
    matches: (reader, name) => safeMatch(() => {
      if (magic.length > 0) return magic.every((entry) => reader.startsWith(entry.bytes, entry.offset));
      return typeof name === "string" && extensions.some((extension) => name.toLowerCase().endsWith(extension));
    }),
    inspect(reader, options = {}) {
      const offset = Number.isSafeInteger(options?.offset) && options.offset >= 0 ? options.offset : 0;
      const rawLimit = options?.limit;
      const limit = Number.isSafeInteger(rawLimit) ? Math.min(200, Math.max(0, rawLimit)) : 200;
      const context = {
        reader,
        endian: definition.endian,
        cursor: 0,
        fieldReads: 0,
        facts: [],
        factCount: 0,
        notes: [],
        lists: [],
        listByPath: new Map(),
        offset,
        limit,
      };
      readFieldList(definition.fields, context, [new Map()], [], true, rows);
      if (context.factCount > MAX_FACTS) context.notes.push(`Only the first ${MAX_FACTS} facts are shown.`);
      return { facts: context.facts, lists: context.lists, notes: context.notes };
    },
  };
}
