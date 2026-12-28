// Text extraction for PDF documents: cross-reference tables and streams, object streams, filters, fonts and content
// streams. Everything is bounded and read-only; the input is not trusted.
import { inflateSync } from "node:zlib";
import { utf16beText } from "../../utf16.js";
import { glyphNameToText, symbolFontTable } from "./glyph-names.js";
import { FormatError } from "../reader.js";

const MAX_OBJECTS = 200000;
const MAX_OBJECT_NUMBER = 10000000;
const MAX_OBJECT_BYTES = 1024 * 1024;
const MAX_OBJECT_TOKENS = 100000;
const MAX_OBJECT_STREAM_TOKENS = 1000000;
const MAX_DOCUMENT_OBJECT_STREAM_TOKENS = 4 * MAX_OBJECT_STREAM_TOKENS;
const MAX_DOCUMENT_OBJECT_VALUE_BYTES = 32 * 1024 * 1024;
const INITIAL_OBJECT_BYTES = 4096;
const MAX_OBJECT_ITEMS = 100000;
const MAX_OBJECT_DEPTH = 32;
const MAX_NAME_BYTES = 4096;
const MAX_STRING_BYTES = 1024 * 1024;
const MAX_STRING_PAREN_DEPTH = 64;
const MAX_TOKEN_BYTES = 4096;
const MAX_REF_DEPTH = 32;

const MAX_XREF_SECTIONS = 64;
const MAX_XREF_ENTRIES = 200000;
const MAX_XREF_BYTES = 4 * 1024 * 1024;
const MAX_OBJECT_STREAM_COUNT = 10000;
const MAX_OBJECT_STREAM_DEPTH = 8;
const MAX_CID_WIDTHS = 65536;
const MAX_DOCUMENT_CID_WIDTHS = 8 * MAX_CID_WIDTHS;
const MAX_STARTXREF_TRIES = 100;

const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_SEARCH_BYTES = 16 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_FILTERS = 8;
const TAIL_BYTES = 1024 * 1024;
const SCAN_CHUNK_BYTES = 64 * 1024;
const SCAN_OVERLAP_BYTES = 64;

const MAX_PAGE_TREE_DEPTH = 64;
const MAX_PAGES = 10000;
const MAX_PAGE_NODES = 20000;
const MAX_PAGES_IN_REPORT = 20;
const MAX_PAGE_TEXT_CHARS = 100000;
const MAX_TEXT_CHARS = 200000;
const MAX_TEXT_LINES = 2000;
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
const MAX_DOCUMENT_CONTENT_BYTES = 4 * MAX_CONTENT_BYTES;
const MAX_DOCUMENT_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_CONTENT_STREAMS = 64;
const MAX_CONTENT_TOKENS = 200000;
const MAX_OPERANDS = 64;
const MAX_FORM_DEPTH = 4;
const MAX_FORM_VISITS = 100;
const MAX_GRAPHICS_DEPTH = 64;
const MAX_IMAGE_RESOURCES_CHECKED = 256;

const MAX_CMAP_BYTES = 1024 * 1024;
const MAX_CMAP_ENTRIES = 200000;
const MAX_CMAP_TOKENS = 200000;
const MAX_CODESPACE_RANGES = 64;
const MAX_CMAP_DEST_BYTES = 64;
const MAX_CMAP_TEXT_CHARS = 256 * 1024;
const MAX_DOCUMENT_CMAP_ENTRIES = 400000;
const MAX_DOCUMENT_CMAP_TEXT_CHARS = 1024 * 1024;

const SPACE_GAP_RATIO = 0.22;
const UNKNOWN_WIDTH_GAP_RATIO = 0.5;
const TJ_SPACE_RATIO = 0.18;
const LINE_BREAK_RATIO = 0.05;

const ENDSTREAM = Buffer.from("endstream", "latin1");
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const INLINE_KEYS = new Map([
  ["BPC", "BitsPerComponent"],
  ["CS", "ColorSpace"],
  ["D", "Decode"],
  ["DP", "DecodeParms"],
  ["F", "Filter"],
  ["H", "Height"],
  ["IM", "ImageMask"],
  ["I", "Interpolate"],
  ["W", "Width"],
]);
const TEXT_STATE_OPERATORS = new Map([
  ["Tc", ["charSpacing", 1]],
  ["Tw", ["wordSpacing", 1]],
  ["Tz", ["hScale", 100]],
  ["TL", ["leading", 1]],
]);

class PdfName {
  constructor(value) {
    this.value = value;
  }
}

class PdfRef {
  constructor(num, gen) {
    this.num = num;
    this.gen = gen;
  }
}

class PdfStream {
  constructor(dict, offset, length) {
    this.dict = dict;
    this.offset = offset;
    this.length = length;
  }
}

function isDict(value) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === null;
}

function isWhitespace(byte) {
  return byte === 0x00 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d || byte === 0x20;
}

function isDelimiter(byte) {
  return byte === 0x28 || byte === 0x29 || byte === 0x3c || byte === 0x3e
    || byte === 0x5b || byte === 0x5d || byte === 0x7b || byte === 0x7d
    || byte === 0x2f || byte === 0x25;
}

function isHexDigit(byte) {
  return (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);
}

function hexValue(byte) {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  return byte - 0x61 + 10;
}

class PdfLexer {
  constructor(buffer, start = 0, end = buffer.length, maxTokens = MAX_OBJECT_TOKENS) {
    this.buffer = buffer;
    this.position = start;
    this.end = Math.min(end, buffer.length);
    this.maxTokens = maxTokens;
    this.tokenCount = 0;
    this.pending = [];
    this.retainedBytes = 0;
  }

  nextToken() {
    if (this.pending.length > 0) return this.pending.shift();
    return this.scan();
  }

  pushBack(token) {
    this.pending.unshift(token);
  }

  scan() {
    this.tokenCount += 1;
    if (this.tokenCount > this.maxTokens) throw new FormatError("A PDF part has too many values.");
    const buffer = this.buffer;
    const end = this.end;
    let pos = this.position;
    for (;;) {
      while (pos < end && isWhitespace(buffer[pos])) pos += 1;
      if (pos < end && buffer[pos] === 0x25) {
        pos += 1;
        while (pos < end && buffer[pos] !== 0x0a && buffer[pos] !== 0x0d) pos += 1;
        continue;
      }
      break;
    }
    if (pos >= end) {
      this.position = pos;
      return { kind: "eof" };
    }
    const char = buffer[pos];
    if (char === 0x28) {
      const value = this.readLiteralString(pos + 1);
      this.retainedBytes += value.length;
      return { kind: "string", value };
    }
    if (char === 0x3c) {
      if (pos + 1 < end && buffer[pos + 1] === 0x3c) {
        this.position = pos + 2;
        return { kind: "dictStart" };
      }
      const value = this.readHexString(pos + 1);
      this.retainedBytes += value.length;
      return { kind: "hex", value };
    }
    if (char === 0x3e) {
      if (pos + 1 < end && buffer[pos + 1] === 0x3e) {
        this.position = pos + 2;
        return { kind: "dictEnd" };
      }
      this.position = pos + 1;
      return { kind: "keyword", value: ">" };
    }
    if (char === 0x5b) {
      this.position = pos + 1;
      return { kind: "arrayStart" };
    }
    if (char === 0x5d) {
      this.position = pos + 1;
      return { kind: "arrayEnd" };
    }
    if (char === 0x2f) {
      const value = this.readName(pos + 1);
      this.retainedBytes += value.length;
      return { kind: "name", value };
    }
    if (char === 0x29) throw new FormatError("A PDF value has an unexpected closing bracket.");
    const start = pos;
    while (pos < end && !isWhitespace(buffer[pos]) && !isDelimiter(buffer[pos])) pos += 1;
    if (pos === start) throw new FormatError("A PDF value is damaged.");
    if (pos - start > MAX_TOKEN_BYTES) throw new FormatError("A PDF value is too long.");
    const text = buffer.toString("latin1", start, pos);
    this.position = pos;
    if (NUMBER_PATTERN.test(text)) {
      const value = Number(text);
      if (!Number.isFinite(value)) throw new FormatError("A PDF number is too large.");
      return { kind: "number", value };
    }
    return { kind: "keyword", value: text };
  }

  readLiteralString(start) {
    const buffer = this.buffer;
    const end = this.end;
    const bytes = [];
    let pos = start;
    let depth = 1;
    while (pos < end) {
      let byte = buffer[pos];
      pos += 1;
      if (byte === 0x5c) {
        if (pos >= end) break;
        const escaped = buffer[pos];
        pos += 1;
        if (escaped === 0x6e) bytes.push(0x0a);
        else if (escaped === 0x72) bytes.push(0x0d);
        else if (escaped === 0x74) bytes.push(0x09);
        else if (escaped === 0x62) bytes.push(0x08);
        else if (escaped === 0x66) bytes.push(0x0c);
        else if (escaped === 0x28 || escaped === 0x29 || escaped === 0x5c) bytes.push(escaped);
        else if (escaped === 0x0d) {
          if (buffer[pos] === 0x0a) pos += 1;
        } else if (escaped === 0x0a) {
          // A backslash before a line break joins the lines.
        } else if (escaped >= 0x30 && escaped <= 0x37) {
          let value = escaped - 0x30;
          for (let count = 0; count < 2 && pos < end && buffer[pos] >= 0x30 && buffer[pos] <= 0x37; count += 1) {
            value = value * 8 + (buffer[pos] - 0x30);
            pos += 1;
          }
          bytes.push(value & 0xff);
        } else {
          bytes.push(escaped);
        }
      } else if (byte === 0x28) {
        depth += 1;
        if (depth > MAX_STRING_PAREN_DEPTH) throw new FormatError("A PDF string is nested too deeply.");
        bytes.push(byte);
      } else if (byte === 0x29) {
        depth -= 1;
        if (depth === 0) {
          this.position = pos;
          return Buffer.from(bytes);
        }
        bytes.push(byte);
      } else if (byte === 0x0d) {
        if (buffer[pos] === 0x0a) pos += 1;
        bytes.push(0x0a);
      } else {
        bytes.push(byte);
      }
      if (bytes.length > MAX_STRING_BYTES) throw new FormatError("A PDF string is too long.");
    }
    throw new FormatError("A PDF string has no end.");
  }

  readHexString(start) {
    const buffer = this.buffer;
    const end = this.end;
    const bytes = [];
    let pos = start;
    let high = -1;
    while (pos < end) {
      const byte = buffer[pos];
      pos += 1;
      if (isWhitespace(byte)) continue;
      if (byte === 0x3e) {
        if (high !== -1) bytes.push(high * 16);
        this.position = pos;
        return Buffer.from(bytes);
      }
      if (!isHexDigit(byte)) throw new FormatError("A PDF hex string is damaged.");
      const value = hexValue(byte);
      if (high === -1) high = value;
      else {
        bytes.push(high * 16 + value);
        high = -1;
      }
      if (bytes.length > MAX_STRING_BYTES) throw new FormatError("A PDF string is too long.");
    }
    throw new FormatError("A PDF hex string has no end.");
  }

  readName(start) {
    const buffer = this.buffer;
    const end = this.end;
    const bytes = [];
    let pos = start;
    while (pos < end && !isWhitespace(buffer[pos]) && !isDelimiter(buffer[pos])) {
      const byte = buffer[pos];
      if (byte === 0x23 && pos + 2 < end && isHexDigit(buffer[pos + 1]) && isHexDigit(buffer[pos + 2])) {
        bytes.push(hexValue(buffer[pos + 1]) * 16 + hexValue(buffer[pos + 2]));
        pos += 3;
      } else {
        bytes.push(byte);
        pos += 1;
      }
      if (bytes.length > MAX_NAME_BYTES) throw new FormatError("A PDF name is too long.");
    }
    this.position = pos;
    return Buffer.from(bytes).toString("latin1");
  }

  /** Skips an inline image's data after its ID token, `dataLength` bytes, or null for packed data. Returns false when its end is uncertain. */
  skipInlineImage(dataLength, packedEnd) {
    const buffer = this.buffer;
    const end = this.end;
    let dataStart = this.position;
    if (dataStart < end && isWhitespace(buffer[dataStart])) dataStart += 1;
    const length = dataLength ?? packedEnd(buffer.subarray(dataStart, end));
    if (length !== null && dataStart + length <= end) {
      let scan = dataStart + length;
      while (scan < end && isWhitespace(buffer[scan])) scan += 1;
      if (this.isImageEnd(scan)) {
        this.position = scan + 2;
        return true;
      }
    }
    for (let index = dataStart + 1; dataLength === null && index + 1 < end; index += 1) {
      if (!this.isImageEnd(index) || !(isWhitespace(buffer[index - 1]) || buffer[index - 1] === 0x3e)) continue;
      if (!looksLikeContentBytes(buffer, index + 2, end)) continue;
      this.position = index + 2;
      return true;
    }
    this.position = end;
    return false;
  }

  /** Whether the word EI stands at `index`. */
  isImageEnd(index) {
    if (index + 2 > this.end || this.buffer[index] !== 0x45 || this.buffer[index + 1] !== 0x49) return false;
    return index + 2 === this.end || isWhitespace(this.buffer[index + 2]) || isDelimiter(this.buffer[index + 2]);
  }
}

function looksLikeContentBytes(buffer, start, end) {
  const limit = Math.min(end, start + 20);
  let depth = 0; // text in brackets may have any bytes
  for (let index = start; index < limit; index += 1) {
    const byte = buffer[index];
    if (byte === 0x28) depth += 1;
    else if (byte === 0x29) depth -= 1;
    else if (depth <= 0 && !isWhitespace(byte) && (byte < 0x20 || byte > 0x7e)) return false;
  }
  return true;
}

function parseObjectValue(lexer, depth) {
  return parseObjectToken(lexer, lexer.nextToken(), depth);
}

function parseObjectToken(lexer, token, depth) {
  if (depth > MAX_OBJECT_DEPTH) throw new FormatError("The PDF values are nested too deeply.");
  if (token.kind === "number") return parseNumberOrRef(lexer, token.value);
  if (token.kind === "name") return new PdfName(token.value);
  if (token.kind === "string" || token.kind === "hex") return token.value;
  if (token.kind === "arrayStart") {
    const items = [];
    for (;;) {
      const next = lexer.nextToken();
      if (next.kind === "eof") throw new FormatError("A PDF array has no end.");
      if (next.kind === "arrayEnd") return items;
      if (items.length >= MAX_OBJECT_ITEMS) throw new FormatError("A PDF array is too long.");
      items.push(parseObjectToken(lexer, next, depth + 1));
    }
  }
  if (token.kind === "dictStart") {
    const dict = Object.create(null);
    let count = 0;
    for (;;) {
      const key = lexer.nextToken();
      if (key.kind === "eof") throw new FormatError("A PDF dictionary has no end.");
      if (key.kind === "dictEnd") return dict;
      if (key.kind !== "name") throw new FormatError("A PDF dictionary has a damaged key.");
      count += 1;
      if (count > MAX_OBJECT_ITEMS) throw new FormatError("A PDF dictionary is too large.");
      dict[key.value] = parseObjectValue(lexer, depth + 1);
    }
  }
  if (token.kind === "keyword") {
    if (token.value === "true") return true;
    if (token.value === "false") return false;
    if (token.value === "null") return null;
    throw new FormatError("The PDF has an unexpected word.");
  }
  throw new FormatError("The PDF has a damaged value.");
}

function parseNumberOrRef(lexer, value) {
  if (!Number.isInteger(value) || value < 0) return value;
  const second = lexer.nextToken();
  if (second.kind === "number" && Number.isInteger(second.value) && second.value >= 0) {
    const third = lexer.nextToken();
    if (third.kind === "keyword" && third.value === "R") return new PdfRef(value, second.value);
    lexer.pushBack(third);
    lexer.pushBack(second);
  } else {
    lexer.pushBack(second);
  }
  return value;
}

function readBigEndian(bytes, offset, width) {
  if (width === 0) return 0;
  if (offset + width > bytes.length) throw new FormatError("The PDF data is cut off.");
  let value = 0;
  for (let index = 0; index < width; index += 1) {
    value = value * 256 + bytes[offset + index];
    if (value > Number.MAX_SAFE_INTEGER) throw new FormatError("A PDF number is too large.");
  }
  return value;
}

function readLine(text, start) {
  let end = start;
  while (end < text.length && text[end] !== "\r" && text[end] !== "\n") end += 1;
  const line = text.slice(start, end);
  let next = end;
  if (text[next] === "\r" && text[next + 1] === "\n") next += 2;
  else if (next < text.length) next += 1;
  return { line, next };
}

class PdfDocument {
  constructor(reader) {
    this.reader = reader;
    this.xref = new Map();
    this.freeSeen = new Set();
    this.trailer = Object.create(null);
    this.cache = new Map();
    this.loadingObjects = new Set();
    this.resolving = new Set();
    this.streamCache = new WeakMap();
    this.fontCache = new WeakMap();
    this.cmapCache = new WeakMap();
    this.objectStreams = new Map();
    this.loadingObjectStreams = new Set();
    this.scanMap = null;
    this.scanLimited = false;
    this.xrefLimited = false;
    this.readLimited = false;
    this.objectCount = 0;
    this.objectStreamTokens = 0;
    this.objectStreamRetainedBytes = 0;
    this.unpackedBytes = 0;
    this.contentBytes = 0;
    this.cidWidths = new WeakMap();
    this.cidWidthCount = 0;
    this.builtInTables = new WeakMap();
    this.imageBytes = 0;
    this.cmapEntries = 0;
    this.cmapTextChars = 0;
    this.encrypted = false;
    this.catalog = null;
    this.visitedXrefOffsets = new Set();
    this.xrefSections = 0;
    this.xrefEntryCount = 0;
  }

  load() {
    const start = this.findStartXref();
    if (start !== null) {
      try {
        this.readXrefSection(start, 0);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
      }
    }
    if (this.trailer.Encrypt !== undefined) this.encrypted = true;
    let root = this.resolve(this.trailer.Root);
    if (!isDict(root)) {
      this.scanForObjects();
      root = this.findCatalog();
    }
    this.catalog = isDict(root) ? root : null;
  }

  readBytes(offset, length) {
    try {
      return this.reader.bytes(offset, length);
    } catch (error) {
      if (error instanceof FormatError && error.message === "The file needs more reading than one inspection allows.") {
        this.readLimited = true;
      }
      throw error;
    }
  }

  findStartXref() {
    const length = Math.min(this.reader.size, TAIL_BYTES);
    if (length <= 0) return null;
    const start = this.reader.size - length;
    const tail = this.readBytes(start, length).toString("latin1");
    let index = tail.lastIndexOf("startxref");
    for (let tries = 0; index !== -1 && tries < MAX_STARTXREF_TRIES; tries += 1) {
      const match = /^startxref\s+(\d{1,15})/.exec(tail.slice(index, index + 64));
      if (match) {
        const value = Number(match[1]);
        if (Number.isSafeInteger(value) && value >= 0 && value < this.reader.size) return value;
        return null;
      }
      index = tail.lastIndexOf("startxref", index - 1);
    }
    return null;
  }

  readXrefSection(offset, depth) {
    if (depth > MAX_XREF_SECTIONS || this.xrefSections >= MAX_XREF_SECTIONS) return;
    if (!Number.isInteger(offset) || offset < 0 || offset >= this.reader.size) return;
    if (this.visitedXrefOffsets.has(offset)) return;
    this.visitedXrefOffsets.add(offset);
    this.xrefSections += 1;
    const headLength = Math.min(32, this.reader.size - offset);
    const head = this.readBytes(offset, headLength).toString("latin1");
    const entries = new Map();
    const trailer = /^\s*xref\b/.test(head) ? this.readXrefTable(offset, entries) : this.readXrefStream(offset, entries);
    if (!isDict(trailer)) throw new FormatError("The PDF cross-reference is damaged.");
    this.mergeTrailer(trailer);
    if (this.trailer.Encrypt !== undefined) this.encrypted = true;
    const xrefStm = typeof trailer.XRefStm === "number" ? trailer.XRefStm : null;
    let supplementError = null;
    if (xrefStm !== null && !this.visitedXrefOffsets.has(xrefStm)
      && Number.isInteger(xrefStm) && xrefStm >= 0 && xrefStm < this.reader.size
      && this.xrefSections < MAX_XREF_SECTIONS) {
      this.visitedXrefOffsets.add(xrefStm);
      this.xrefSections += 1;
      const extraEntries = new Map();
      try {
        const extraTrailer = this.readXrefStream(xrefStm, extraEntries);
        if (isDict(extraTrailer)) this.mergeTrailer(extraTrailer);
        for (const [num, entry] of extraEntries) entries.set(num, entry);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        supplementError = error;
      }
    }
    this.commitXrefEntries(entries);
    if (supplementError !== null) throw supplementError;
    const prev = typeof trailer.Prev === "number" ? trailer.Prev : null;
    if (prev !== null) this.readXrefSection(prev, depth + 1);
  }

  mergeTrailer(trailer) {
    for (const key of Object.keys(trailer)) {
      if (!(key in this.trailer)) this.trailer[key] = trailer[key];
    }
  }

  commitXrefEntries(entries) {
    for (const [num, entry] of entries) {
      if (this.xref.has(num) || this.freeSeen.has(num)) continue;
      if (entry === null) this.freeSeen.add(num);
      else this.xref.set(num, entry);
    }
  }

  chargeXrefEntries(count) {
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_XREF_ENTRIES - this.xrefEntryCount) {
      this.xrefLimited = true;
      throw new FormatError("The PDF cross-reference is too large.");
    }
    this.xrefEntryCount += count;
  }

  readXrefTable(offset, entries) {
    const length = Math.min(MAX_XREF_BYTES, this.reader.size - offset);
    const buffer = this.readBytes(offset, length);
    const text = buffer.toString("latin1");
    const xrefIndex = text.indexOf("xref");
    if (xrefIndex === -1) throw new FormatError("The PDF cross-reference table is damaged.");
    let pos = xrefIndex + 4;
    while (pos < text.length) {
      while (pos < text.length && /\s/.test(text[pos])) pos += 1;
      if (pos >= text.length) break;
      if (text.startsWith("trailer", pos)) {
        const lexer = new PdfLexer(buffer, pos + 7, buffer.length, MAX_OBJECT_TOKENS);
        const trailer = parseObjectValue(lexer, 0);
        if (!isDict(trailer)) throw new FormatError("The PDF trailer is damaged.");
        return trailer;
      }
      const header = readLine(text, pos);
      pos = header.next;
      const headerText = header.line.trim();
      if (!headerText) continue;
      const match = /^(\d+)\s+(\d+)$/.exec(headerText);
      if (!match) throw new FormatError("The PDF cross-reference table is damaged.");
      const start = Number(match[1]);
      const count = Number(match[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count < 0 || start < 0) {
        throw new FormatError("The PDF cross-reference table is damaged or too large.");
      }
      this.chargeXrefEntries(count);
      for (let index = 0; index < count; index += 1) {
        const entry = readLine(text, pos);
        pos = entry.next;
        const entryMatch = /^(\d{1,15})\s+(\d{1,5})\s+([nf])$/.exec(entry.line.trim());
        if (!entryMatch) throw new FormatError("A PDF cross-reference entry is damaged.");
        const num = start + index;
        if (num > MAX_OBJECT_NUMBER) continue;
        if (entryMatch[3] === "n") {
          const entryOffset = Number(entryMatch[1]);
          if (Number.isSafeInteger(entryOffset) && entryOffset >= 0) {
            entries.set(num, { kind: "offset", offset: entryOffset, gen: Number(entryMatch[2]) });
          }
        } else {
          entries.set(num, null);
        }
      }
    }
    throw new FormatError("The PDF trailer is missing.");
  }

  readXrefStream(offset, entries) {
    const parsed = this.readObjectAt(offset);
    if (!parsed || !(parsed.value instanceof PdfStream)) throw new FormatError("The PDF cross-reference stream is damaged.");
    const stream = parsed.value;
    const dict = stream.dict;
    const data = this.decodeStream(stream);
    const widths = this.resolve(dict.W);
    if (!Array.isArray(widths) || widths.length < 3) throw new FormatError("The PDF cross-reference stream is damaged.");
    const fields = widths.slice(0, 3).map((item) => this.resolve(item));
    if (!fields.every((item) => Number.isInteger(item) && item >= 0 && item <= 8)) {
      throw new FormatError("The PDF cross-reference stream is damaged.");
    }
    const entrySize = fields[0] + fields[1] + fields[2];
    if (entrySize <= 0) throw new FormatError("The PDF cross-reference stream is damaged.");
    const size = this.resolve(dict.Size);
    const indexValue = this.resolve(dict.Index);
    const ranges = [];
    if (Array.isArray(indexValue)) {
      if (indexValue.length % 2 !== 0 || indexValue.length > MAX_XREF_ENTRIES * 2) {
        throw new FormatError("The PDF cross-reference stream is damaged.");
      }
      for (let index = 0; index < indexValue.length; index += 2) {
        ranges.push([this.resolve(indexValue[index]), this.resolve(indexValue[index + 1])]);
      }
    } else {
      if (!Number.isInteger(size) || size < 0) throw new FormatError("The PDF cross-reference stream is damaged.");
      ranges.push([0, size]);
    }
    let total = 0;
    for (const [start, count] of ranges) {
      if (!Number.isInteger(start) || !Number.isInteger(count) || start < 0 || count < 0 || count > MAX_XREF_ENTRIES - total) {
        throw new FormatError("The PDF cross-reference stream is damaged or too large.");
      }
      total += count;
    }
    this.chargeXrefEntries(total);
    if (data.length < total * entrySize) throw new FormatError("The PDF cross-reference stream is cut off.");
    let pos = 0;
    for (const [start, count] of ranges) {
      for (let index = 0; index < count; index += 1) {
        const type = fields[0] === 0 ? 1 : readBigEndian(data, pos, fields[0]);
        pos += fields[0];
        const second = readBigEndian(data, pos, fields[1]);
        pos += fields[1];
        const third = readBigEndian(data, pos, fields[2]);
        pos += fields[2];
        const num = start + index;
        if (num > MAX_OBJECT_NUMBER) continue;
        if (type === 1 && Number.isSafeInteger(second) && second >= 0) {
          entries.set(num, { kind: "offset", offset: second, gen: third });
        } else if (type === 2 && Number.isSafeInteger(second) && second >= 0 && second <= MAX_OBJECT_NUMBER) {
          entries.set(num, { kind: "compressed", stream: second });
        } else if (type === 0) {
          entries.set(num, null);
        }
      }
    }
    return dict;
  }

  scanForObjects() {
    if (this.scanMap) return;
    this.scanMap = new Map();
    const size = this.reader.size;
    let matches = 0;
    try {
      for (let base = 0; base < size; base += SCAN_CHUNK_BYTES) {
        const readStart = Math.max(0, base - SCAN_OVERLAP_BYTES);
        const readLength = Math.min(SCAN_CHUNK_BYTES + SCAN_OVERLAP_BYTES * 2, size - readStart);
        const text = this.readBytes(readStart, readLength).toString("latin1");
        const pattern = /(?<![0-9])(\d{1,9})\s+(\d{1,5})\s+obj\b/g;
        let match;
        while ((match = pattern.exec(text))) {
          const absolute = readStart + match.index;
          if (absolute < base) continue;
          if (absolute >= base + SCAN_CHUNK_BYTES) break;
          matches += 1;
          if (matches > MAX_OBJECTS) {
            this.scanLimited = true;
            return;
          }
          const num = Number(match[1]);
          if (Number.isSafeInteger(num) && num >= 0 && num <= MAX_OBJECT_NUMBER) this.scanMap.set(num, absolute);
        }
        if (readStart + readLength >= size) break;
      }
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      this.scanLimited = true;
    }
  }

  findCatalog() {
    this.scanForObjects();
    const numbers = [...this.scanMap.keys()].sort((a, b) => this.scanMap.get(a) - this.scanMap.get(b));
    for (let index = 0; index < numbers.length && index < MAX_OBJECTS; index += 1) {
      const value = this.getObject(numbers[index]);
      if (isDict(value) && this.nameOf(value.Type) === "Catalog") return value;
    }
    return null;
  }

  findPagesRoot() {
    this.scanForObjects();
    const numbers = [...this.scanMap.keys()].sort((a, b) => this.scanMap.get(a) - this.scanMap.get(b));
    for (let index = 0; index < numbers.length && index < MAX_OBJECTS; index += 1) {
      const value = this.getObject(numbers[index]);
      if (!isDict(value) || this.nameOf(value.Type) !== "Pages") continue;
      if (value.Parent === undefined || this.resolve(value.Parent) === null) return value;
    }
    return null;
  }

  getObject(num, expectedGen = null) {
    if (!Number.isInteger(num) || num < 0 || num > MAX_OBJECT_NUMBER) return null;
    if (expectedGen !== null && (!Number.isInteger(expectedGen) || expectedGen < 0)) return null;
    const entry = this.xref.get(num);
    if (entry) {
      if (entry.kind === "offset" && expectedGen !== null && entry.gen !== expectedGen) return null;
      if (entry.kind === "compressed" && expectedGen !== null && expectedGen !== 0) return null;
    }
    if (this.cache.has(num)) return this.cache.get(num);
    if (this.loadingObjects.has(num)) return null;
    this.objectCount += 1;
    if (this.objectCount > MAX_OBJECTS) throw new FormatError("The PDF has too many objects to read.");
    this.loadingObjects.add(num);
    try {
      let value = null;
      let compressedMissing = false;
      if (entry?.kind === "offset") {
        value = this.tryParseAt(entry.offset, num, entry.gen);
      } else if (entry?.kind === "compressed") {
        const objectStream = this.loadObjectStream(entry.stream);
        if (objectStream?.byNumber.has(num)) value = objectStream.byNumber.get(num);
        else compressedMissing = true;
      }
      if (value === null && !compressedMissing && !this.freeSeen.has(num)) {
        this.scanForObjects();
        const offset = this.scanMap.get(num);
        if (offset !== undefined) value = this.tryParseAt(offset, num, entry && expectedGen !== null ? expectedGen : null);
      }
      this.cache.set(num, value);
      return value;
    } finally {
      this.loadingObjects.delete(num);
    }
  }

  loadObjectStream(streamNum) {
    if (this.objectStreams.has(streamNum)) return this.objectStreams.get(streamNum);
    if (this.loadingObjectStreams.has(streamNum) || this.loadingObjectStreams.size >= MAX_OBJECT_STREAM_DEPTH) {
      throw new FormatError("The PDF has a loop in its object streams.");
    }
    this.loadingObjectStreams.add(streamNum);
    try {
      const streamValue = this.getObject(streamNum);
      if (!(streamValue instanceof PdfStream)) return null;
      const count = this.resolve(streamValue.dict.N);
      const first = this.resolve(streamValue.dict.First);
      if (!Number.isInteger(count) || count < 0 || count > MAX_OBJECT_STREAM_COUNT
        || !Number.isInteger(first) || first < 0) {
        throw new FormatError("The PDF object stream is damaged.");
      }
      const data = this.decodeStream(streamValue);
      if (first > data.length) throw new FormatError("The PDF object stream is damaged.");
      const header = new PdfLexer(data, 0, first, MAX_OBJECT_TOKENS);
      const pairs = [];
      const pairOffsets = new Set();
      for (let index = 0; index < count; index += 1) {
        const numToken = header.nextToken();
        const offsetToken = header.nextToken();
        if (numToken.kind !== "number" || !Number.isInteger(numToken.value) || numToken.value < 0
          || offsetToken.kind !== "number" || !Number.isInteger(offsetToken.value) || offsetToken.value < 0) {
          throw new FormatError("The PDF object stream header is damaged.");
        }
        if (pairOffsets.has(offsetToken.value)) throw new FormatError("The PDF object stream has duplicate offsets.");
        pairOffsets.add(offsetToken.value);
        pairs.push({ num: numToken.value, offset: offsetToken.value });
      }
      this.objectCount += count;
      if (this.objectCount > MAX_OBJECTS) throw new FormatError("The PDF has too many objects to read.");
      const offsets = [...new Set(pairs.map((pair) => first + pair.offset).filter((at) => at < data.length))]
        .sort((a, b) => a - b);
      const nextOffset = new Map();
      for (let index = 0; index < offsets.length; index += 1) {
        nextOffset.set(offsets[index], index + 1 < offsets.length ? offsets[index + 1] : data.length);
      }
      const headerTokens = header.tokenCount;
      const streamLimit = Math.min(MAX_OBJECT_STREAM_TOKENS, MAX_DOCUMENT_OBJECT_STREAM_TOKENS - this.objectStreamTokens);
      this.objectStreamTokens += headerTokens;
      let tokensLeft = streamLimit - headerTokens;
      if (tokensLeft <= 0) throw new FormatError("The PDF object stream has too many values.");
      const byNumber = new Map();
      for (const pair of pairs) {
        const at = first + pair.offset;
        if (at >= data.length) continue;
        if (tokensLeft <= 0) throw new FormatError("The PDF object stream has too many values.");
        const end = nextOffset.get(at) ?? data.length;
        const lexer = new PdfLexer(data, at, end, tokensLeft);
        let value;
        try {
          value = parseObjectValue(lexer, 0);
        } catch (error) {
          if (!(error instanceof FormatError)) throw error;
          if (lexer.tokenCount > tokensLeft) throw new FormatError("The PDF object stream has too many values.");
          tokensLeft -= lexer.tokenCount;
          this.objectStreamTokens += lexer.tokenCount;
          continue;
        }
        tokensLeft -= lexer.tokenCount;
        this.objectStreamTokens += lexer.tokenCount;
        if (tokensLeft < 0) throw new FormatError("The PDF object stream has too many values.");
        this.objectStreamRetainedBytes += lexer.retainedBytes + 32;
        if (this.objectStreamRetainedBytes > MAX_DOCUMENT_OBJECT_VALUE_BYTES) {
          throw new FormatError("The PDF object streams hold too much data.");
        }
        byNumber.set(pair.num, value);
      }
      const result = { byNumber };
      this.objectStreams.set(streamNum, result);
      return result;
    } finally {
      this.loadingObjectStreams.delete(streamNum);
    }
  }

  readObjectAt(offset) {
    if (!Number.isInteger(offset) || offset < 0 || offset >= this.reader.size) return null;
    const remaining = this.reader.size - offset;
    let length = Math.min(INITIAL_OBJECT_BYTES, remaining);
    for (;;) {
      const atEnd = length >= remaining;
      let buffer;
      try {
        buffer = this.readBytes(offset, length);
      } catch (error) {
        if (!(error instanceof FormatError)) throw error;
        return null;
      }
      const parsed = this.parseObjectPiece(offset, buffer, atEnd);
      if (parsed !== undefined) return parsed;
      if (atEnd || length >= MAX_OBJECT_BYTES) return null;
      length = Math.min(MAX_OBJECT_BYTES, remaining, length * 4);
    }
  }

  parseObjectPiece(offset, buffer, atEnd) {
    const lexer = new PdfLexer(buffer, 0, buffer.length, MAX_OBJECT_TOKENS);
    let numToken;
    let genToken;
    let objToken;
    let value;
    let next;
    try {
      numToken = lexer.nextToken();
      genToken = lexer.nextToken();
      objToken = lexer.nextToken();
      if (numToken.kind !== "number" || !Number.isInteger(numToken.value) || numToken.value < 0
        || genToken.kind !== "number" || !Number.isInteger(genToken.value) || genToken.value < 0
        || objToken.kind !== "keyword" || objToken.value !== "obj") {
        return atEnd ? null : undefined;
      }
      value = parseObjectValue(lexer, 0);
      next = lexer.nextToken();
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      return atEnd ? null : undefined;
    }
    if (lexer.position >= buffer.length && !atEnd) return undefined;
    if (next.kind === "keyword" && next.value === "endobj") {
      return { num: numToken.value, gen: genToken.value, value };
    }
    if (isDict(value) && next.kind === "keyword" && next.value === "stream") {
      const dataStart = this.streamDataStart(offset + lexer.position);
      let streamLength = null;
      const lengthValue = this.resolve(value.Length);
      if (Number.isInteger(lengthValue) && lengthValue >= 0 && dataStart + lengthValue <= this.reader.size) {
        streamLength = lengthValue;
      }
      if (streamLength === null) streamLength = this.findStreamEnd(dataStart);
      value = new PdfStream(value, dataStart, streamLength);
      return { num: numToken.value, gen: genToken.value, value };
    }
    return atEnd ? null : undefined;
  }

  tryParseAt(offset, expectedNum, expectedGen = null) {
    try {
      const parsed = this.readObjectAt(offset);
      if (!parsed || parsed.num !== expectedNum) return null;
      if (expectedGen !== null && parsed.gen !== expectedGen) return null;
      return parsed.value;
    } catch (error) {
      if (error instanceof FormatError) return null;
      throw error;
    }
  }

  streamDataStart(base) {
    if (base >= this.reader.size) return base;
    const available = Math.min(8, this.reader.size - base);
    const bytes = this.readBytes(base, available);
    let index = 0;
    while (index < bytes.length && (bytes[index] === 0x20 || bytes[index] === 0x09)) index += 1;
    if (bytes[index] === 0x0d) {
      index += 1;
      if (bytes[index] === 0x0a) index += 1;
      return base + index;
    }
    if (bytes[index] === 0x0a) return base + index + 1;
    return base;
  }

  findStreamEnd(dataStart) {
    const limit = Math.min(this.reader.size, dataStart + MAX_STREAM_SEARCH_BYTES);
    let pos = dataStart;
    while (pos < limit) {
      const length = Math.min(SCAN_CHUNK_BYTES + ENDSTREAM.length, limit - pos);
      const bytes = this.readBytes(pos, length);
      const index = bytes.indexOf(ENDSTREAM);
      if (index !== -1) {
        let streamLength = pos + index - dataStart;
        if (streamLength > 0) {
          const before = this.readBytes(dataStart + streamLength - 1, 1)[0];
          if (before === 0x0a) {
            streamLength -= 1;
            if (streamLength > 0 && this.readBytes(dataStart + streamLength - 1, 1)[0] === 0x0d) streamLength -= 1;
          } else if (before === 0x0d) {
            streamLength -= 1;
          }
        }
        return streamLength;
      }
      if (pos + length >= limit) break;
      pos += SCAN_CHUNK_BYTES;
    }
    throw new FormatError("A PDF stream has no end.");
  }

  resolve(value) {
    let current = value;
    const seen = new Set();
    while (current instanceof PdfRef) {
      const key = `${current.num}:${current.gen}`;
      if (seen.has(key) || seen.size >= MAX_REF_DEPTH) return null;
      seen.add(key);
      if (this.resolving.has(key)) return null;
      const num = current.num;
      const gen = current.gen;
      this.resolving.add(key);
      try {
        current = this.getObject(num, gen);
      } finally {
        this.resolving.delete(key);
      }
      if (current === null || current === undefined) return null;
    }
    return current;
  }

  nameOf(value) {
    const resolved = this.resolve(value);
    return resolved instanceof PdfName ? resolved.value : null;
  }

  accountUnpacked(data) {
    if (data.length > MAX_STREAM_BYTES) throw new FormatError("A PDF stream unpacks past the size limit.");
    this.unpackedBytes += data.length;
    if (this.unpackedBytes > MAX_UNPACKED_BYTES) {
      throw new FormatError("The PDF needs more unpacking than one inspection allows.");
    }
  }

  decodeStream(stream) {
    const cached = this.streamCache.get(stream);
    if (cached !== undefined) return cached;
    if (stream.length < 0 || stream.length > MAX_STREAM_BYTES) {
      throw new FormatError("A PDF stream is over the size limit.");
    }
    if (stream.length > 0 && !this.reader.has(stream.offset, stream.length)) {
      throw new FormatError("A PDF stream ends outside the file.");
    }
    let data = stream.length === 0 ? Buffer.alloc(0) : this.readBytes(stream.offset, stream.length);
    const filterValue = this.resolve(stream.dict.Filter);
    let filters = [];
    if (filterValue instanceof PdfName) filters = [filterValue.value];
    else if (Array.isArray(filterValue)) {
      if (filterValue.length > MAX_FILTERS) throw new FormatError("A PDF stream has too many filters.");
      filters = filterValue.map((item) => {
        const resolved = this.resolve(item);
        return resolved instanceof PdfName ? resolved.value : "";
      });
    }
    if (filters.length > MAX_FILTERS) throw new FormatError("A PDF stream has too many filters.");
    const parmsValue = this.resolve(stream.dict.DecodeParms ?? stream.dict.DP);
    let parms = [];
    if (isDict(parmsValue)) parms = [parmsValue];
    else if (Array.isArray(parmsValue)) {
      const count = Math.min(parmsValue.length, filters.length);
      parms = [];
      for (let index = 0; index < count; index += 1) {
        const item = parmsValue[index];
        const resolved = this.resolve(item);
        parms.push(isDict(resolved) ? resolved : null);
      }
    }
    for (let index = 0; index < filters.length; index += 1) {
      data = applyFilter(filters[index], data, parms[index] ?? null, this);
      this.accountUnpacked(data);
    }
    if (filters.length === 0) this.accountUnpacked(data);
    this.streamCache.set(stream, data);
    return data;
  }

  getFontDecoder(fontDict) {
    const cached = this.fontCache.get(fontDict);
    if (cached !== undefined) return cached;
    const decoder = buildFontDecoder(this, fontDict);
    this.fontCache.set(fontDict, decoder);
    return decoder;
  }

  getCmapDecoder(stream) {
    const cached = this.cmapCache.get(stream);
    if (cached !== undefined) return cached;
    const cmap = parseCmap(this.decodeStream(stream), this);
    this.cmapCache.set(stream, cmap);
    return cmap;
  }
}

function applyFilter(name, data, parms, doc) {
  if (name === "FlateDecode" || name === "Fl") {
    return withPredictor(decodeFlate(data), parms, doc);
  }
  if (name === "LZWDecode" || name === "LZW") {
    return withPredictor(decodeLzw(data, parms ? numberParm(doc, parms, "EarlyChange", 1) : 1), parms, doc);
  }
  if (name === "ASCII85Decode" || name === "A85") return decodeAscii85(data);
  if (name === "ASCIIHexDecode" || name === "AHx") return decodeAsciiHex(data);
  if (name === "RunLengthDecode" || name === "RL") return decodeRunLength(data);
  throw new FormatError("The PDF stream uses a compression that is not supported.");
}

function decodeFlate(data) {
  try {
    return inflateSync(data, { maxOutputLength: MAX_STREAM_BYTES });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") throw new FormatError("A PDF stream unpacks past the size limit.");
    throw new FormatError("A PDF compressed stream is damaged.");
  }
}

function numberParm(doc, parms, key, fallback) {
  const value = doc.resolve(parms[key]);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function withPredictor(data, parms, doc) {
  if (!parms) return data;
  const predictor = numberParm(doc, parms, "Predictor", 1);
  if (predictor <= 1) return data;
  const columns = numberParm(doc, parms, "Columns", 1);
  const colors = numberParm(doc, parms, "Colors", 1);
  const bits = numberParm(doc, parms, "BitsPerComponent", 8);
  if (!Number.isInteger(columns) || columns < 1 || !Number.isInteger(colors) || colors < 1
    || !Number.isInteger(bits) || bits < 1 || bits > 16) {
    throw new FormatError("A PDF stream predictor is damaged.");
  }
  const rowBytes = Math.ceil((columns * colors * bits) / 8);
  if (rowBytes < 1 || rowBytes > MAX_STREAM_BYTES) throw new FormatError("A PDF stream predictor is damaged.");
  if (predictor === 2) {
    if (bits !== 8 && bits !== 16) throw new FormatError("A PDF stream predictor is not supported.");
    const sampleBytes = bits / 8;
    const stride = colors * sampleBytes;
    const rows = Math.floor(data.length / rowBytes);
    const out = Buffer.from(data);
    for (let row = 0; row < rows; row += 1) {
      const base = row * rowBytes;
      for (let index = stride; index < rowBytes; index += 1) {
        if (bits === 8) {
          out[base + index] = (out[base + index] + out[base + index - stride]) & 0xff;
        } else {
          const at = base + index - (index % 2);
          const before = base + index - stride - (index % 2);
          const value = out.readUInt16BE(at) + out.readUInt16BE(before);
          out.writeUInt16BE(value & 0xffff, at);
          index += 1;
        }
      }
    }
    return out;
  }
  if (predictor < 10 || predictor > 15) throw new FormatError("A PDF stream predictor is not supported.");
  const bytesPerPixel = Math.max(1, Math.ceil((colors * bits) / 8));
  const records = Math.floor(data.length / (rowBytes + 1));
  const out = Buffer.alloc(records * rowBytes);
  let offset = 0;
  for (let rowIndex = 0; rowIndex < records; rowIndex += 1) {
    const kind = data[offset];
    offset += 1;
    if (kind > 4) throw new FormatError("A PDF stream predictor is damaged.");
    const base = rowIndex * rowBytes;
    const previousBase = base - rowBytes;
    for (let index = 0; index < rowBytes; index += 1) {
      const raw = data[offset + index];
      const left = index >= bytesPerPixel ? out[base + index - bytesPerPixel] : 0;
      const up = rowIndex > 0 ? out[previousBase + index] : 0;
      const upLeft = rowIndex > 0 && index >= bytesPerPixel ? out[previousBase + index - bytesPerPixel] : 0;
      let value = raw;
      if (kind === 1) value = raw + left;
      else if (kind === 2) value = raw + up;
      else if (kind === 3) value = raw + ((left + up) >> 1);
      else if (kind === 4) value = raw + paeth(left, up, upLeft);
      out[base + index] = value & 0xff;
    }
    offset += rowBytes;
  }
  return out;
}

function paeth(left, up, upLeft) {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  if (distanceUp <= distanceUpLeft) return up;
  return upLeft;
}

function growOutput(out, used, count) {
  if (used + count > MAX_STREAM_BYTES) throw new FormatError("A PDF stream unpacks past the size limit.");
  if (used + count <= out.length) return out;
  let size = out.length;
  while (size < used + count) size = Math.min(MAX_STREAM_BYTES, size * 2);
  const next = Buffer.allocUnsafe(size);
  out.copy(next, 0, 0, used);
  return next;
}

function decodeLzw(data, earlyChange) {
  const early = earlyChange ? 1 : 0;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4096);
  let bitPosition = 0;
  const bitLength = data.length * 8;
  let codeLength = 9;
  let nextCode = 258;
  let previous = -1;
  let out = Buffer.allocUnsafe(Math.min(MAX_STREAM_BYTES, Math.max(1024, data.length * 2)));
  let used = 0;
  const emit = (bytes, count) => {
    out = growOutput(out, used, count);
    for (let index = 0; index < count; index += 1) out[used + index] = bytes[index];
    used += count;
  };
  const readCode = () => {
    if (bitPosition + codeLength > bitLength) return -1;
    let value = 0;
    for (let count = 0; count < codeLength; count += 1) {
      const byte = data[bitPosition >> 3];
      const bit = (byte >> (7 - (bitPosition & 7))) & 1;
      value = (value << 1) | bit;
      bitPosition += 1;
    }
    return value;
  };
  const fillStack = (code) => {
    let top = stack.length;
    let current = code;
    let steps = 0;
    while (current >= 256) {
      if (current >= nextCode || current >= 4096 || steps > 4096) {
        throw new FormatError("A PDF LZW stream is damaged.");
      }
      stack[--top] = suffix[current];
      current = prefix[current];
      steps += 1;
    }
    stack[--top] = current;
    return top;
  };
  const addEntry = (byte) => {
    if (nextCode >= 4096) return;
    prefix[nextCode] = previous;
    suffix[nextCode] = byte;
    nextCode += 1;
    if (codeLength < 12 && nextCode + early >= (1 << codeLength)) codeLength += 1;
  };
  for (;;) {
    const code = readCode();
    if (code === -1) break;
    if (code === 256) {
      codeLength = 9;
      nextCode = 258;
      previous = -1;
      continue;
    }
    if (code === 257) break;
    if (code < 256) {
      if (previous !== -1) addEntry(code);
      out = growOutput(out, used, 1);
      out[used] = code;
      used += 1;
      previous = code;
      continue;
    }
    if (previous === -1) throw new FormatError("A PDF LZW stream is damaged.");
    if (code < nextCode) {
      const top = fillStack(code);
      const length = stack.length - top;
      emit(stack.subarray(top), length);
      addEntry(stack[top]);
      previous = code;
    } else if (code === nextCode) {
      const top = fillStack(previous);
      const length = stack.length - top;
      emit(stack.subarray(top), length);
      out = growOutput(out, used, 1);
      out[used] = stack[top];
      used += 1;
      addEntry(stack[top]);
      previous = code;
    } else {
      throw new FormatError("A PDF LZW stream is damaged.");
    }
  }
  return out.subarray(0, used);
}

function decodeAscii85(data) {
  let out = Buffer.allocUnsafe(Math.min(MAX_STREAM_BYTES, Math.max(1024, data.length)));
  let used = 0;
  const writeValue = (value, count) => {
    if (value > 0xffffffff) throw new FormatError("A PDF ASCII85 stream is damaged.");
    let shifted = Math.floor(value / 256 ** (4 - count));
    out = growOutput(out, used, count);
    for (let index = count - 1; index >= 0; index -= 1) {
      out[used + index] = shifted % 256;
      shifted = Math.floor(shifted / 256);
    }
    used += count;
  };
  let position = 0;
  if (data.length >= 2 && data[0] === 0x3c && data[1] === 0x7e) position = 2;
  const group = [];
  for (; position < data.length; position += 1) {
    const byte = data[position];
    if (isWhitespace(byte)) continue;
    if (byte === 0x7e) {
      if (data[position + 1] === 0x3e) break;
      continue;
    }
    if (byte === 0x7a) {
      if (group.length !== 0) throw new FormatError("A PDF ASCII85 stream is damaged.");
      out = growOutput(out, used, 4);
      out.fill(0, used, used + 4);
      used += 4;
      continue;
    }
    if (byte < 0x21 || byte > 0x75) throw new FormatError("A PDF ASCII85 stream is damaged.");
    group.push(byte - 0x21);
    if (group.length === 5) {
      let value = 0;
      for (const digit of group) value = value * 85 + digit;
      writeValue(value, 4);
      group.length = 0;
    }
  }
  if (group.length === 1) throw new FormatError("A PDF ASCII85 stream is damaged.");
  if (group.length > 1) {
    const count = group.length - 1;
    while (group.length < 5) group.push(84);
    let value = 0;
    for (const digit of group) value = value * 85 + digit;
    writeValue(value, count);
  }
  return out.subarray(0, used);
}

function decodeAsciiHex(data) {
  let out = Buffer.allocUnsafe(Math.min(MAX_STREAM_BYTES, Math.max(1024, Math.ceil(data.length / 2))));
  let used = 0;
  let high = -1;
  for (const byte of data) {
    if (isWhitespace(byte)) continue;
    if (byte === 0x3e) break;
    if (!isHexDigit(byte)) throw new FormatError("A PDF ASCIIHex stream is damaged.");
    const value = hexValue(byte);
    if (high === -1) {
      high = value;
    } else {
      out = growOutput(out, used, 1);
      out[used] = high * 16 + value;
      used += 1;
      high = -1;
    }
  }
  if (high !== -1) {
    out = growOutput(out, used, 1);
    out[used] = high * 16;
    used += 1;
  }
  return out.subarray(0, used);
}

function decodeRunLength(data) {
  let out = Buffer.allocUnsafe(Math.min(MAX_STREAM_BYTES, Math.max(1024, data.length * 2)));
  let used = 0;
  let position = 0;
  while (position < data.length) {
    const length = data[position];
    position += 1;
    if (length === 128) break;
    if (length <= 127) {
      const count = length + 1;
      if (position + count > data.length) throw new FormatError("A PDF RunLength stream is damaged.");
      out = growOutput(out, used, count);
      data.copy(out, used, position, position + count);
      used += count;
      position += count;
    } else {
      const count = 257 - length;
      if (position >= data.length) throw new FormatError("A PDF RunLength stream is damaged.");
      out = growOutput(out, used, count);
      out.fill(data[position], used, used + count);
      used += count;
      position += 1;
    }
  }
  return out.subarray(0, used);
}

function tokenizeCmap(text) {
  const tokens = [];
  let position = 0;
  const length = text.length;
  while (position < length) {
    const char = text[position];
    if (/\s/.test(char)) {
      position += 1;
      continue;
    }
    if (char === "%") {
      while (position < length && text[position] !== "\n" && text[position] !== "\r") position += 1;
      continue;
    }
    if (char === "<" && text[position + 1] === "<") {
      tokens.push({ kind: "word", value: "" });
      position += 2;
    } else if (char === ">" && text[position + 1] === ">") {
      tokens.push({ kind: "word", value: "" });
      position += 2;
    } else if (char === "<") {
      const end = text.indexOf(">", position + 1);
      if (end === -1) throw new FormatError("The PDF character map is damaged.");
      const hex = text.slice(position + 1, end).replace(/\s+/g, "");
      if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) throw new FormatError("The PDF character map is damaged.");
      tokens.push({ kind: "hex", bytes: Buffer.from(hex, "hex") });
      position = end + 1;
    } else if (char === ">") {
      tokens.push({ kind: "word", value: "" });
      position += 1;
    } else if (char === "[") {
      tokens.push({ kind: "open" });
      position += 1;
    } else if (char === "]") {
      tokens.push({ kind: "close" });
      position += 1;
    } else if (char === "(") {
      let depth = 1;
      let end = position + 1;
      while (end < length && depth > 0) {
        if (text[end] === "\\") end += 1;
        else if (text[end] === "(") depth += 1;
        else if (text[end] === ")") depth -= 1;
        end += 1;
      }
      tokens.push({ kind: "word", value: "" });
      position = end;
    } else if (char === "/") {
      let end = position + 1;
      while (end < length && !/\s/.test(text[end]) && !"<>[]()/%".includes(text[end])) end += 1;
      tokens.push({ kind: "word", value: "" });
      position = end;
    } else {
      let end = position;
      while (end < length && !/\s/.test(text[end]) && !"<>[]()/%".includes(text[end])) end += 1;
      if (end === position) throw new FormatError("The PDF character map is damaged.");
      tokens.push({ kind: "word", value: text.slice(position, end) });
      position = end;
    }
    if (tokens.length > MAX_CMAP_TOKENS) throw new FormatError("The PDF character map is too large.");
  }
  return tokens;
}

function parseCmap(data, doc) {
  if (data.length > MAX_CMAP_BYTES) throw new FormatError("The PDF character map is too large.");
  const tokens = tokenizeCmap(data.toString("latin1"));
  const ranges = [];
  const maps = [null, new Map(), new Map(), new Map(), new Map()];
  let entries = 0;
  let textChars = Math.min(MAX_CMAP_TEXT_CHARS, Math.max(0, MAX_DOCUMENT_CMAP_TEXT_CHARS - doc.cmapTextChars));
  const entryLimit = Math.min(MAX_CMAP_ENTRIES, Math.max(0, MAX_DOCUMENT_CMAP_ENTRIES - doc.cmapEntries));
  const addEntry = (length, code, text) => {
    if (entries >= entryLimit || text.length > textChars) return false;
    maps[length].set(code, text);
    entries += 1;
    textChars -= text.length;
    doc.cmapEntries += 1;
    doc.cmapTextChars += text.length;
    return true;
  };
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token.kind !== "word" || !token.value.startsWith("begin")) {
      index += 1;
      continue;
    }
    if (token.value === "begincodespacerange") {
      index += 1;
      while (index < tokens.length && !(tokens[index].kind === "word" && tokens[index].value === "endcodespacerange")) {
        const lowToken = tokens[index];
        const highToken = tokens[index + 1];
        if (lowToken?.kind === "hex" && highToken?.kind === "hex") {
          const width = lowToken.bytes.length;
          if (width >= 1 && width <= 4 && highToken.bytes.length === width && ranges.length < MAX_CODESPACE_RANGES) {
            let valid = true;
            for (let index = 0; index < width; index += 1) {
              if (lowToken.bytes[index] > highToken.bytes[index]) {
                valid = false;
                break;
              }
            }
            if (valid) {
              ranges.push({ width, low: lowToken.bytes, high: highToken.bytes });
            }
          }
          index += 2;
        } else {
          index += 1;
        }
      }
      index += 1;
      continue;
    }
    if (token.value === "beginbfchar") {
      index += 1;
      while (index < tokens.length && !(tokens[index].kind === "word" && tokens[index].value === "endbfchar")) {
        const source = tokens[index];
        const target = tokens[index + 1];
        if (source?.kind === "hex" && target?.kind === "hex" && source.bytes.length >= 1 && source.bytes.length <= 4) {
          if (target.bytes.length <= MAX_CMAP_DEST_BYTES) {
            addEntry(source.bytes.length, readBigEndian(source.bytes, 0, source.bytes.length), utf16beText(target.bytes));
          }
          index += 2;
        } else {
          index += 1;
        }
      }
      index += 1;
      continue;
    }
    if (token.value === "beginbfrange") {
      index += 1;
      while (index < tokens.length && !(tokens[index].kind === "word" && tokens[index].value === "endbfrange")) {
        const lowToken = tokens[index];
        const highToken = tokens[index + 1];
        if (lowToken?.kind !== "hex" || highToken?.kind !== "hex") {
          index += 1;
          continue;
        }
        const width = lowToken.bytes.length;
        if (width < 1 || width > 4 || highToken.bytes.length !== width) {
          index += 2;
          continue;
        }
        const low = readBigEndian(lowToken.bytes, 0, width);
        const high = readBigEndian(highToken.bytes, 0, width);
        if (low > high) {
          index += 2;
          continue;
        }
        const next = tokens[index + 2];
        if (next?.kind === "hex") {
          index += 3;
          if (next.bytes.length > MAX_CMAP_DEST_BYTES) continue;
          const count = Math.min(high - low + 1, entryLimit - entries);
          for (let offset = 0; offset < count; offset += 1) {
            if (textChars <= 0) break;
            if (!addEntry(width, low + offset, utf16beText(incrementDst(next.bytes, offset)))) break;
          }
        } else if (next?.kind === "open") {
          let listIndex = index + 3;
          const values = [];
          while (listIndex < tokens.length && tokens[listIndex].kind !== "close") {
            if (tokens[listIndex].kind === "hex") values.push(tokens[listIndex].bytes);
            listIndex += 1;
          }
          const count = Math.min(high - low + 1, values.length, entryLimit - entries);
          for (let offset = 0; offset < count; offset += 1) {
            if (values[offset].length > MAX_CMAP_DEST_BYTES) continue;
            if (textChars <= 0) break;
            if (!addEntry(width, low + offset, utf16beText(values[offset]))) break;
          }
          index = listIndex < tokens.length ? listIndex + 1 : listIndex;
        } else {
          index += 2;
        }
      }
      index += 1;
      continue;
    }
    index += 1;
  }
  const findRange = codespaceLookup(ranges);
  const entryWidths = [1, 2, 3, 4].filter((width) => maps[width].size > 0);
  return {
    decode(bytes, options = {}) {
      const fallback = options.fallback ?? null;
      const widthFor = options.widthFor ?? null;
      const limit = options.limit ?? MAX_PAGE_TEXT_CHARS;
      let text = "";
      let textChars = 0;
      let glyphs = 0;
      let spaces = 0;
      let widthSum = 0;
      let unknownWidth = false;
      let missing = false;
      let truncated = false;
      let position = 0;
      const addGlyph = (code, width, mapped) => {
        glyphs += 1;
        if (width === 1 && code === 32) spaces += 1;
        const glyphWidth = widthFor ? widthFor(code, width) : null;
        if (typeof glyphWidth === "number" && Number.isFinite(glyphWidth)) widthSum += glyphWidth / 1000;
        else {
          widthSum += 0.5;
          unknownWidth = true;
        }
        let value = mapped;
        if (value === undefined && fallback) value = fallback(code, width);
        if (value === undefined || value === null || value === "") {
          missing = true;
          return;
        }
        if (truncated) return;
        if (textChars >= limit) {
          truncated = true;
          return;
        }
        const taken = takeText(value, limit - textChars);
        text += taken.part;
        textChars += taken.chars;
        if (taken.cut) truncated = true;
      };
      while (position < bytes.length && !truncated) {
        const range = findRange(bytes, position);
        if (range) {
          const code = readBigEndian(bytes, position, range.width);
          addGlyph(code, range.width, maps[range.width].get(code));
          position += range.width;
          continue;
        }
        const remaining = bytes.length - position;
        let consumed = false;
        for (const width of entryWidths) {
          if (width > remaining) continue;
          const code = readBigEndian(bytes, position, width);
          const mapped = maps[width].get(code);
          if (mapped === undefined) continue;
          addGlyph(code, width, mapped);
          position += width;
          consumed = true;
          break;
        }
        if (!consumed) {
          addGlyph(bytes[position], 1, undefined);
          position += 1;
        }
      }
      return { text, glyphs, spaces, widthSum, unknownWidth, missing, truncated };
    },
  };
}

/**
 * Finds the first range that a code belongs to, or undefined. Each place in a code has a table that says for every byte which
 * ranges allow it, one bit per range, so a byte costs the same with 64 ranges as with one: a small file can ask for millions.
 */
function codespaceLookup(ranges) {
  const END = 256; // stands for the byte behind the end of the text
  const places = Array.from({ length: 4 }, () => [new Int32Array(END + 1), new Int32Array(END + 1)]);
  ranges.forEach(({ width, low, high }, order) => {
    places.forEach((halves, place) => {
      for (let byte = 0; byte <= END; byte += 1) {
        const allowed = place >= width || (byte !== END && byte >= low[place] && byte <= high[place]);
        if (allowed) halves[order >> 5][byte] |= 1 << (order & 31);
      }
    });
  });
  return (bytes, position) => {
    let first = -1;
    let second = -1;
    for (let place = 0; place < 4; place += 1) {
      const byte = position + place < bytes.length ? bytes[position + place] : END;
      first &= places[place][0][byte];
      second &= places[place][1][byte];
    }
    const found = first || second;
    if (found === 0) return undefined;
    return ranges[31 - Math.clz32(found & -found) + (first === 0 ? 32 : 0)];
  };
}

function takeText(text, limit) {
  let end = 0;
  let chars = 0;
  while (end < text.length && chars < limit) {
    const code = text.codePointAt(end);
    end += code > 0xffff ? 2 : 1;
    chars += 1;
  }
  return { part: text.slice(0, end), chars, cut: end < text.length };
}

function incrementDst(base, delta) {
  const out = Buffer.from(base);
  let add = delta;
  for (let position = out.length - 2; position >= 0 && add > 0; position -= 2) {
    const value = out.readUInt16BE(position) + add;
    out.writeUInt16BE(value & 0xffff, position);
    add = Math.floor(value / 0x10000);
  }
  return out;
}

const STANDARD_HIGH = {
  0xa1: "exclamdown", 0xa2: "cent", 0xa3: "sterling", 0xa4: "fraction", 0xa5: "yen", 0xa6: "florin",
  0xa7: "section", 0xa8: "currency", 0xa9: "quotesingle", 0xaa: "quotedblleft", 0xab: "guillemotleft",
  0xac: "guilsinglleft", 0xad: "guilsinglright", 0xae: "fi", 0xaf: "fl", 0xb1: "endash", 0xb2: "dagger",
  0xb3: "daggerdbl", 0xb4: "periodcentered", 0xb6: "paragraph", 0xb7: "bullet", 0xb8: "quotesinglbase",
  0xb9: "quotedblbase", 0xba: "quotedblright", 0xbb: "guillemotright", 0xbc: "ellipsis", 0xbd: "perthousand",
  0xbf: "questiondown", 0xc1: "grave", 0xc2: "acute", 0xc3: "circumflex", 0xc4: "tilde", 0xc5: "macron",
  0xc6: "breve", 0xc7: "dotaccent", 0xc8: "dieresis", 0xca: "ring", 0xcb: "cedilla", 0xcd: "hungarumlaut",
  0xce: "ogonek", 0xcf: "caron", 0xd0: "emdash", 0xe1: "AE", 0xe3: "ordfeminine", 0xe8: "Lslash",
  0xe9: "Oslash", 0xea: "OE", 0xeb: "ordmasculine", 0xf1: "ae", 0xf5: "dotlessi", 0xf8: "lslash",
  0xf9: "oslash", 0xfa: "oe", 0xfb: "germandbls",
};

function cleanControl(text) {
  let result = "";
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0xfeff) continue;
    result += char;
  }
  return result;
}

const ENCODING_TABLES = new Map();

function buildEncodingTable(name) {
  const lower = String(name ?? "").toLowerCase();
  const key = lower === "winansiencoding" || lower === "winansi" ? "winansi"
    : lower === "macromanencoding" || lower === "macroman" ? "macroman" : "standard";
  const cached = ENCODING_TABLES.get(key);
  if (cached) return cached;
  const table = new Array(256).fill("");
  if (key === "winansi") {
    const decoder = new TextDecoder("windows-1252");
    for (let code = 0; code < 256; code += 1) table[code] = cleanControl(decoder.decode(Buffer.from([code])));
  } else if (key === "macroman") {
    const decoder = new TextDecoder("macintosh");
    for (let code = 0; code < 256; code += 1) table[code] = cleanControl(decoder.decode(Buffer.from([code])));
  } else {
    for (let code = 0x20; code <= 0x7e; code += 1) table[code] = String.fromCharCode(code);
    table[0x27] = "\u2019";
    table[0x60] = "\u2018";
    for (const [code, glyph] of Object.entries(STANDARD_HIGH)) table[Number(code)] = glyphNameToText(glyph);
  }
  ENCODING_TABLES.set(key, table);
  return table;
}

const WINANSI_TABLE = buildEncodingTable("WinAnsiEncoding");

function asciiWidths(values) {
  const table = new Array(128).fill(null);
  for (let index = 0; index < values.length; index += 1) table[32 + index] = values[index];
  return table;
}

const HELVETICA_WIDTHS = asciiWidths([
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]);

const TIMES_WIDTHS = asciiWidths([
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278,
  500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444,
  921, 722, 667, 667, 722, 611, 556, 722, 722, 333, 389, 722, 611, 889, 722, 722,
  556, 722, 667, 556, 611, 722, 722, 944, 722, 722, 611, 333, 278, 333, 469, 500,
  333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500, 278, 778, 500, 500,
  500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541,
]);

const COURIER_WIDTHS = asciiWidths(new Array(95).fill(600));

function standardWidthsFor(baseName) {
  const lower = baseName.toLowerCase();
  if (lower.startsWith("courier")) return COURIER_WIDTHS;
  if (lower.startsWith("helvetica")) return HELVETICA_WIDTHS;
  if (lower.startsWith("times")) return TIMES_WIDTHS;
  return null;
}

function fontBaseName(doc, fontDict) {
  const name = doc.nameOf(fontDict.BaseFont);
  if (typeof name !== "string") return "";
  const plus = name.indexOf("+");
  return plus >= 0 ? name.slice(plus + 1) : name;
}

function buildSimpleWidths(doc, fontDict, baseName) {
  const widthsValue = doc.resolve(fontDict.Widths);
  const firstChar = doc.resolve(fontDict.FirstChar);
  let missingWidth = null;
  const descriptor = doc.resolve(fontDict.FontDescriptor);
  if (isDict(descriptor)) {
    const value = doc.resolve(descriptor.MissingWidth);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) missingWidth = value;
  }
  const standard = standardWidthsFor(baseName);
  if (Array.isArray(widthsValue) && Number.isInteger(firstChar) && firstChar >= 0 && firstChar <= 255) {
    const explicit = new Array(256).fill(null);
    const limit = Math.min(widthsValue.length, 256 - firstChar);
    for (let index = 0; index < limit; index += 1) {
      const width = doc.resolve(widthsValue[index]);
      if (typeof width === "number" && Number.isFinite(width) && width >= 0) explicit[firstChar + index] = width;
    }
    return (code) => {
      if (code >= 0 && code < 256 && explicit[code] !== null) return explicit[code];
      if (missingWidth !== null) return missingWidth;
      return standard ? standard[code] : null;
    };
  }
  if (standard) return (code) => standard[code];
  if (missingWidth !== null) return () => missingWidth;
  return null;
}

function buildCidWidths(doc, fontDict) {
  const descendants = doc.resolve(fontDict.DescendantFonts);
  if (!Array.isArray(descendants) || descendants.length === 0) return null;
  const cidFont = doc.resolve(descendants[0]);
  if (!isDict(cidFont)) return null;
  const known = doc.cidWidths.get(cidFont);
  if (known) return known;
  const dwValue = doc.resolve(cidFont.DW);
  const dw = typeof dwValue === "number" && Number.isFinite(dwValue) && dwValue >= 0 ? dwValue : 1000;
  const widths = new Map();
  const wArray = doc.resolve(cidFont.W);
  const maxWidths = Math.min(MAX_CID_WIDTHS, MAX_DOCUMENT_CID_WIDTHS - doc.cidWidthCount);
  if (Array.isArray(wArray)) {
    let index = 0;
    let count = 0;
    while (index < wArray.length && count < MAX_OBJECT_ITEMS && widths.size < maxWidths) {
      count += 1;
      const first = doc.resolve(wArray[index]);
      const next = doc.resolve(wArray[index + 1]);
      if (!Number.isInteger(first) || first < 0) {
        index += 1;
        continue;
      }
      if (Array.isArray(next)) {
        index += 2;
        const limit = Math.min(next.length, maxWidths - widths.size);
        for (let item = 0; item < limit; item += 1) {
          const width = doc.resolve(next[item]);
          if (typeof width === "number" && Number.isFinite(width) && width >= 0) widths.set(first + item, width);
        }
        continue;
      }
      if (Number.isInteger(next) && next >= first) {
        const width = doc.resolve(wArray[index + 2]);
        index += 3;
        if (typeof width !== "number" || !Number.isFinite(width) || width < 0) continue;
        const span = next - first + 1;
        const limit = Math.min(span, maxWidths - widths.size);
        for (let item = 0; item < limit; item += 1) widths.set(first + item, width);
        if (span > limit) break;
        continue;
      }
      index += 1;
    }
  }
  doc.cidWidthCount += widths.size;
  const widthFor = (code) => widths.get(code) ?? dw;
  doc.cidWidths.set(cidFont, widthFor);
  return widthFor;
}

function simpleDecodeBytes(bytes, table, widthFor) {
  let text = "";
  let textChars = 0;
  let glyphs = 0;
  let spaces = 0;
  let widthSum = 0;
  let unknownWidth = false;
  let missing = false;
  let truncated = false;
  for (const byte of bytes) {
    glyphs += 1;
    if (byte === 32) spaces += 1;
    const width = widthFor ? widthFor(byte) : null;
    if (typeof width === "number" && Number.isFinite(width)) widthSum += width / 1000;
    else {
      widthSum += 0.5;
      unknownWidth = true;
    }
    const char = table[byte];
    if (!char) {
      missing = true;
      continue;
    }
    if (truncated) continue;
    if (textChars >= MAX_PAGE_TEXT_CHARS) {
      truncated = true;
      continue;
    }
    const taken = takeText(char, MAX_PAGE_TEXT_CHARS - textChars);
    text += taken.part;
    textChars += taken.chars;
    if (taken.cut) truncated = true;
  }
  return { text, glyphs, spaces, widthSum, unknownWidth, missing, truncated };
}

const MAX_FONT_HEADER_BYTES = 64 * 1024;

/** The letters of an embedded Type 1 font, which says at its start which glyph each code means. Null when it says nothing. */
function builtInTable(doc, fontDict) {
  const descriptor = doc.resolve(fontDict.FontDescriptor);
  const file = isDict(descriptor) ? doc.resolve(descriptor.FontFile) : null;
  if (!(file instanceof PdfStream)) return null;
  if (!doc.builtInTables.has(file)) doc.builtInTables.set(file, readBuiltInTable(doc, file));
  return doc.builtInTables.get(file);
}

function readBuiltInTable(doc, file) {
  let header;
  try {
    header = doc.decodeStream(file).toString("latin1", 0, MAX_FONT_HEADER_BYTES);
  } catch (error) {
    if (error instanceof FormatError) return null;
    throw error;
  }
  const start = header.search(/\/Encoding\s+256\s+array\b/);
  if (start === -1) return null; // most often it has the standard one
  const table = new Array(256).fill("");
  for (const [, code, name] of header.slice(start).split("eexec", 1)[0].matchAll(/\bdup\s+(\d{1,3})\s*\/([^\s/]{1,64})\s+put\b/g)) {
    if (Number(code) < 256) table[Number(code)] = glyphNameToText(name);
  }
  return table;
}

function buildSimpleFont(doc, fontDict, subtype) {
  let baseEncoding = subtype === "TrueType" ? "WinAnsiEncoding" : null;
  let differences = null;
  const encoding = doc.resolve(fontDict.Encoding);
  if (encoding instanceof PdfName) {
    baseEncoding = encoding.value;
  } else if (isDict(encoding)) {
    const base = doc.resolve(encoding.BaseEncoding);
    if (base instanceof PdfName) baseEncoding = base.value;
    differences = doc.resolve(encoding.Differences);
  }
  const baseName = fontBaseName(doc, fontDict);
  const baseTable = symbolFontTable(baseName) ?? (baseEncoding === null ? builtInTable(doc, fontDict) : null) ?? buildEncodingTable(baseEncoding);
  const table = Array.isArray(differences) ? baseTable.slice() : baseTable;
  if (Array.isArray(differences)) {
    let code = 0;
    let count = 0;
    for (const item of differences) {
      if (count >= 2048) break;
      count += 1;
      const resolved = doc.resolve(item);
      if (typeof resolved === "number" && Number.isInteger(resolved)) code = resolved;
      else if (resolved instanceof PdfName) {
        if (code >= 0 && code < 256) table[code] = glyphNameToText(resolved.value);
        code += 1;
      }
    }
  }
  return { table, widthFor: buildSimpleWidths(doc, fontDict, baseName) };
}

function isPredefinedUnicodeCmap(name) {
  return typeof name === "string" && /^Uni[A-Za-z0-9]*-(?:UCS2|UTF16)(?:-HW)?-[HV]$/.test(name);
}

/** The codes are UTF-16 letters. Widths are listed by glyph number, which only the font's own table could tell, so they are estimated. */
const UTF16_DECODER = {
  decode(bytes) {
    const taken = takeText(utf16beText(bytes), MAX_PAGE_TEXT_CHARS);
    let widthSum = 0;
    for (let index = 0; index + 1 < bytes.length; index += 2) widthSum += bytes[index] < 0x11 ? 0.5 : 1;
    return {
      text: taken.part,
      glyphs: Math.floor(bytes.length / 2),
      spaces: 0,
      widthSum,
      unknownWidth: true,
      missing: bytes.length % 2 !== 0,
      truncated: taken.cut,
    };
  },
};

const FALLBACK_SIMPLE_DECODER = {
  decode(bytes) {
    return simpleDecodeBytes(bytes, WINANSI_TABLE, null);
  },
};

/** The font's own table of letters, or undefined for a damaged one: the rest of the page is still readable. */
function readableCmap(doc, stream) {
  try {
    return doc.getCmapDecoder(stream);
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
    return undefined;
  }
}

function buildFontDecoder(doc, fontDict) {
  const subtype = doc.nameOf(fontDict.Subtype);
  const toUnicode = doc.resolve(fontDict.ToUnicode);
  if (subtype === "Type0") {
    if (toUnicode instanceof PdfStream) {
      const cmap = readableCmap(doc, toUnicode);
      if (!cmap) return { unreadable: true };
      const widthFor = buildCidWidths(doc, fontDict);
      return {
        decode(bytes) {
          return cmap.decode(bytes, { widthFor });
        },
      };
    }
    const encodingName = doc.nameOf(fontDict.Encoding);
    if (isPredefinedUnicodeCmap(encodingName)) return UTF16_DECODER;
    return { unreadable: true };
  }
  const simple = buildSimpleFont(doc, fontDict, subtype);
  if (toUnicode instanceof PdfStream) {
    const cmap = readableCmap(doc, toUnicode);
    if (!cmap) return { unreadable: true };
    const fallback = (code, width) => width === 1 && code >= 0 && code <= 255
      ? (simple.table[code] || undefined) : undefined;
    return {
      decode(bytes) {
        return cmap.decode(bytes, { fallback, widthFor: simple.widthFor });
      },
    };
  }
  return {
    decode(bytes) {
      return simpleDecodeBytes(bytes, simple.table, simple.widthFor);
    },
  };
}

function multiplyMatrix(first, second) {
  return [
    first[0] * second[0] + first[1] * second[2],
    first[0] * second[1] + first[1] * second[3],
    first[2] * second[0] + first[3] * second[2],
    first[2] * second[1] + first[3] * second[3],
    first[4] * second[0] + first[5] * second[2] + second[4],
    first[4] * second[1] + first[5] * second[3] + second[5],
  ];
}

function translateMatrix(x, y) {
  return [1, 0, 0, 1, x, y];
}

function identityMatrix() {
  return [1, 0, 0, 1, 0, 0];
}

function createPageBuilder() {
  return {
    lines: [],
    chars: [],
    charCount: 0,
    hasVisibleText: false,
    lastEndY: null,
    lastEndX: null,
    lastDirX: 1,
    lastDirY: 0,
    truncated: false,
  };
}

function appendBuilderChar(builder, char) {
  if (builder.charCount >= MAX_PAGE_TEXT_CHARS || builder.lines.length >= MAX_TEXT_LINES) {
    builder.truncated = true;
    return false;
  }
  if (char === " ") {
    if (builder.chars.length === 0) return true;
    if (builder.chars.at(-1) === " ") return true;
  } else {
    builder.hasVisibleText = true;
  }
  builder.chars.push(char);
  builder.charCount += 1;
  return true;
}

function breakBuilderLine(builder) {
  while (builder.chars.length > 0 && builder.chars.at(-1) === " ") builder.chars.pop();
  if (builder.chars.length > 0) {
    if (builder.lines.length >= MAX_TEXT_LINES) {
      builder.truncated = true;
      builder.chars = [];
      return false;
    }
    builder.lines.push(builder.chars.join(""));
  }
  builder.chars = [];
  return true;
}

function finishBuilder(builder) {
  breakBuilderLine(builder);
  return builder.lines.join("\n");
}

function sanitizeChars(text) {
  let result = "";
  for (const char of text) {
    const code = char.codePointAt(0);
    if (char === "\t" || char === "\n" || char === "\r" || char === "\f" || code === 0x00a0
      || (code >= 0x2000 && code <= 0x200a) || code === 0x202f || code === 0x205f) {
      result += " ";
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)
      || (code >= 0x200e && code <= 0x200f) || (code >= 0x2028 && code <= 0x202e)
      || (code >= 0x2066 && code <= 0x2069) || code === 0xfeff) {
      // Control and direction text is dropped when text is assembled.
    } else if ((code >= 0x2f00 && code <= 0x2fd5) || (code >= 0xfb00 && code <= 0xfb06)) {
      result += char.normalize("NFKC"); // a look-alike sign or a joined "fi", which no search would find
    } else {
      result += char;
    }
  }
  return result;
}

function computeAdvance(ctx, info) {
  const size = Math.abs(ctx.fontSize);
  const widthSum = typeof info.widthSum === "number" && Number.isFinite(info.widthSum)
    ? info.widthSum : info.glyphs * 0.5;
  return (widthSum * size + info.glyphs * ctx.charSpacing + info.spaces * ctx.wordSpacing) * ctx.hScale;
}

function advanceTextMatrix(ctx, amount) {
  ctx.tm = multiplyMatrix(translateMatrix(amount, 0), ctx.tm);
}

function showText(ctx, bytes, preSpace) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return;
  const decoder = ctx.fontDecoder ?? FALLBACK_SIMPLE_DECODER;
  if (decoder.unreadable) {
    ctx.hasUnreadable = true;
    ctx.missingFontMap = true;
    advanceTextMatrix(ctx, computeAdvance(ctx, { glyphs: bytes.length, spaces: 0, widthSum: bytes.length * 0.5 }));
    return;
  }
  const info = decoder.decode(bytes);
  if (info.missing) {
    ctx.hasUnreadable = true;
    ctx.missingChars = true;
  }
  const builder = ctx.builder;
  const matrix = multiplyMatrix(ctx.tm, ctx.ctm);
  const x = matrix[4];
  const y = matrix[5];
  const scaleX = Math.hypot(matrix[0], matrix[1]) || 1;
  const scaleY = Math.hypot(matrix[2], matrix[3]) || 1;
  const lineScale = Math.abs(ctx.fontSize) * (scaleY || scaleX || 1);
  const gapScale = Math.abs(ctx.fontSize) * (scaleX || scaleY || 1);
  let dirX = 1;
  let dirY = 0;
  if (Math.hypot(matrix[0], matrix[1]) > 1e-9) {
    const length = Math.hypot(matrix[0], matrix[1]);
    dirX = matrix[0] / length;
    dirY = matrix[1] / length;
  }
  let lineChanged = false;
  let along = 0;
  if (builder.lastEndX !== null) {
    const dx = x - builder.lastEndX;
    const dy = y - builder.lastEndY;
    const prevX = builder.lastDirX;
    const prevY = builder.lastDirY;
    along = dx * prevX + dy * prevY;
    const across = dx * -prevY + dy * prevX;
    const aligned = prevX * dirX + prevY * dirY > 0.99;
    if (!aligned || Math.abs(across) > Math.max(0.05, lineScale * LINE_BREAK_RATIO)) {
      breakBuilderLine(builder);
      lineChanged = true;
    }
  }
  let addSpace = lineChanged ? false : preSpace;
  if (!addSpace && !lineChanged && builder.lastEndX !== null && builder.chars.length > 0) {
    const ratio = info.unknownWidth ? UNKNOWN_WIDTH_GAP_RATIO : SPACE_GAP_RATIO;
    if (along > gapScale * ratio) addSpace = true;
  }
  if (addSpace) appendBuilderChar(builder, " ");
  for (const char of sanitizeChars(info.text)) {
    if (!appendBuilderChar(builder, char)) break;
  }
  if (info.truncated) builder.truncated = true;
  const advance = computeAdvance(ctx, info);
  advanceTextMatrix(ctx, advance);
  builder.lastEndX = x + advance * matrix[0];
  builder.lastEndY = y + advance * matrix[1];
  builder.lastDirX = dirX;
  builder.lastDirY = dirY;
}

function newTextLine(ctx) {
  ctx.tlm = multiplyMatrix(translateMatrix(0, -ctx.leading), ctx.tlm);
  ctx.tm = ctx.tlm;
}

function saveGraphics(ctx) {
  return {
    ctm: ctx.ctm,
    fontDecoder: ctx.fontDecoder,
    fontSize: ctx.fontSize,
    charSpacing: ctx.charSpacing,
    wordSpacing: ctx.wordSpacing,
    hScale: ctx.hScale,
    leading: ctx.leading,
  };
}

function restoreGraphics(ctx, state) {
  Object.assign(ctx, state);
}

function resourceCategory(ctx, category) {
  if (!isDict(ctx.resources)) return null;
  const value = ctx.doc.resolve(ctx.resources[category]);
  return isDict(value) ? value : null;
}

function hasImageResource(doc, resources) {
  if (!isDict(resources)) return false;
  try {
    const xobjects = doc.resolve(resources.XObject);
    if (!isDict(xobjects)) return false;
    let checked = 0;
    for (const name of Object.keys(xobjects)) {
      if (checked >= MAX_IMAGE_RESOURCES_CHECKED) break;
      checked += 1;
      const stream = doc.resolve(xobjects[name]);
      if (stream instanceof PdfStream && doc.nameOf(stream.dict.Subtype) === "Image") return true;
    }
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
  }
  return false;
}

function fontForName(ctx, name) {
  const fonts = resourceCategory(ctx, "Font");
  if (!fonts) return null;
  const fontValue = ctx.doc.resolve(fonts[name]);
  if (!isDict(fontValue)) return null;
  return ctx.doc.getFontDecoder(fontValue);
}

function takeContentBytes(ctx, count) {
  const pageLeft = Math.max(0, MAX_CONTENT_BYTES - ctx.contentBytes);
  const docLeft = Math.max(0, MAX_DOCUMENT_CONTENT_BYTES - ctx.doc.contentBytes);
  const take = Math.min(count, pageLeft, docLeft);
  ctx.contentBytes += take;
  ctx.doc.contentBytes += take;
  if (take < count) ctx.contentTruncated = true;
  return take;
}

function renderForm(ctx, stream) {
  if (ctx.formDepth >= MAX_FORM_DEPTH || ctx.formVisits >= MAX_FORM_VISITS) {
    ctx.contentTruncated = true;
    return;
  }
  if (ctx.activeForms.has(stream)) return;
  if (ctx.contentBytes >= MAX_CONTENT_BYTES || ctx.doc.contentBytes >= MAX_DOCUMENT_CONTENT_BYTES) {
    ctx.contentTruncated = true;
    return;
  }
  ctx.formDepth += 1;
  ctx.formVisits += 1;
  ctx.activeForms.add(stream);
  const savedGraphics = saveGraphics(ctx);
  const savedTm = ctx.tm;
  const savedTlm = ctx.tlm;
  const savedResources = ctx.resources;
  try {
    const matrixValue = ctx.doc.resolve(stream.dict.Matrix);
    if (Array.isArray(matrixValue) && matrixValue.length >= 6) {
      const matrix = matrixValue.slice(0, 6).map((item) => ctx.doc.resolve(item));
      if (matrix.every((item) => typeof item === "number" && Number.isFinite(item))) {
        ctx.ctm = multiplyMatrix(matrix, ctx.ctm);
      }
    }
    const ownResources = ctx.doc.resolve(stream.dict.Resources);
    if (isDict(ownResources)) ctx.resources = ownResources;
    const data = ctx.doc.decodeStream(stream);
    const take = takeContentBytes(ctx, data.length);
    if (take > 0) {
      try {
        interpretContent(ctx, take === data.length ? data : data.subarray(0, take));
      } catch (error) {
        if (!(take < data.length && error instanceof FormatError)) throw error;
      }
    }
  } finally {
    restoreGraphics(ctx, savedGraphics);
    ctx.tm = savedTm;
    ctx.tlm = savedTlm;
    ctx.resources = savedResources;
    ctx.formDepth -= 1;
    ctx.activeForms.delete(stream);
  }
}

function applyOperator(ctx, word, operands) {
  const last = () => operands.at(-1);
  if (word === "BT") {
    ctx.tm = identityMatrix();
    ctx.tlm = identityMatrix();
    return;
  }
  if (word === "Tf") {
    const name = operands.at(-2);
    const size = last();
    if (name instanceof PdfName && typeof size === "number" && Number.isFinite(size)) {
      ctx.fontDecoder = fontForName(ctx, name.value) ?? { unreadable: true };
      ctx.fontSize = size;
    }
    return;
  }
  if (word === "Td" || word === "TD") {
    const tx = operands.at(-2);
    const ty = last();
    if (typeof tx !== "number" || typeof ty !== "number" || !Number.isFinite(tx) || !Number.isFinite(ty)) return;
    if (word === "TD") ctx.leading = -ty;
    ctx.tlm = multiplyMatrix(translateMatrix(tx, ty), ctx.tlm);
    ctx.tm = ctx.tlm;
    return;
  }
  if (word === "Tm") {
    if (operands.length < 6) return;
    const values = operands.slice(-6);
    if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return;
    ctx.tm = values.slice();
    ctx.tlm = values.slice();
    return;
  }
  if (word === "T*") {
    newTextLine(ctx);
    return;
  }
  if (word === "Tj") {
    showText(ctx, last(), false);
    return;
  }
  if (word === "TJ") {
    const items = last();
    if (!Array.isArray(items)) return;
    let adjustment = 0;
    for (const item of items) {
      if (ctx.builder.truncated) break;
      if (Buffer.isBuffer(item)) {
        if (item.length === 0) continue;
        showText(ctx, item, adjustment >= TJ_SPACE_RATIO && ctx.builder.hasVisibleText);
        adjustment = 0;
      } else if (typeof item === "number" && Number.isFinite(item)) {
        const em = -item / 1000;
        adjustment += em;
        advanceTextMatrix(ctx, (em * ctx.fontSize) * ctx.hScale);
      }
    }
    return;
  }
  if (word === "'") {
    newTextLine(ctx);
    showText(ctx, last(), false);
    return;
  }
  if (word === "\"") {
    const wordSpacing = operands.at(-3);
    const charSpacing = operands.at(-2);
    const text = last();
    if (typeof wordSpacing === "number" && Number.isFinite(wordSpacing)) ctx.wordSpacing = wordSpacing;
    if (typeof charSpacing === "number" && Number.isFinite(charSpacing)) ctx.charSpacing = charSpacing;
    newTextLine(ctx);
    showText(ctx, text, false);
    return;
  }
  const textState = TEXT_STATE_OPERATORS.get(word);
  if (textState) {
    const value = last();
    if (typeof value === "number" && Number.isFinite(value)) ctx[textState[0]] = value / textState[1];
    return;
  }
  if (word === "cm") {
    if (operands.length < 6) return;
    const values = operands.slice(-6);
    if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return;
    ctx.ctm = multiplyMatrix(values, ctx.ctm);
    return;
  }
  if (word === "q") {
    if (ctx.graphicsStack.length >= MAX_GRAPHICS_DEPTH) throw new FormatError("The PDF graphics state is nested too deeply.");
    ctx.graphicsStack.push(saveGraphics(ctx));
    return;
  }
  if (word === "Q") {
    if (ctx.graphicsStack.length > 0) restoreGraphics(ctx, ctx.graphicsStack.pop());
    return;
  }
  if (word === "gs") {
    const name = last();
    if (!(name instanceof PdfName)) return;
    const states = resourceCategory(ctx, "ExtGState");
    if (!states) return;
    const state = ctx.doc.resolve(states[name.value]);
    if (!isDict(state)) return;
    const fontEntry = ctx.doc.resolve(state.Font);
    if (!Array.isArray(fontEntry) || fontEntry.length < 2) return;
    const fontDict = ctx.doc.resolve(fontEntry[0]);
    const size = ctx.doc.resolve(fontEntry[1]);
    if (typeof size !== "number" || !Number.isFinite(size)) return;
    ctx.fontDecoder = isDict(fontDict) ? ctx.doc.getFontDecoder(fontDict) : { unreadable: true };
    ctx.fontSize = size;
    return;
  }
  if (word === "Do") {
    const name = last();
    if (!(name instanceof PdfName)) return;
    const xobjects = resourceCategory(ctx, "XObject");
    if (!xobjects) return;
    const stream = ctx.doc.resolve(xobjects[name.value]);
    if (!(stream instanceof PdfStream)) return;
    const subtype = ctx.doc.nameOf(stream.dict.Subtype);
    if (subtype === "Image") ctx.hasImage = true;
    else if (subtype === "Form") renderForm(ctx, stream);
  }
}

function countContentToken(ctx) {
  ctx.tokenCount += 1;
  if (ctx.tokenCount > MAX_CONTENT_TOKENS) throw new FormatError("The page content is too complex.");
}

function parseContentValue(ctx, lexer, token, depth) {
  if (depth > MAX_OBJECT_DEPTH) throw new FormatError("The PDF content is nested too deeply.");
  if (token.kind === "number") return token.value;
  if (token.kind === "name") return new PdfName(token.value);
  if (token.kind === "string" || token.kind === "hex") return token.value;
  if (token.kind === "arrayStart") return parseContentArray(ctx, lexer, depth + 1);
  if (token.kind === "dictStart") return parseContentDict(ctx, lexer, depth + 1);
  if (token.kind === "keyword") {
    if (token.value === "true") return true;
    if (token.value === "false") return false;
    if (token.value === "null") return null;
  }
  throw new FormatError("The PDF content has a damaged value.");
}

function parseContentArray(ctx, lexer, depth) {
  const items = [];
  for (;;) {
    const token = lexer.nextToken();
    countContentToken(ctx);
    if (token.kind === "eof") throw new FormatError("A PDF array has no end.");
    if (token.kind === "arrayEnd") return items;
    if (items.length >= MAX_OBJECT_ITEMS) throw new FormatError("A PDF array is too long.");
    items.push(parseContentValue(ctx, lexer, token, depth));
  }
}

function parseContentDict(ctx, lexer, depth) {
  const dict = Object.create(null);
  let count = 0;
  for (;;) {
    const key = lexer.nextToken();
    countContentToken(ctx);
    if (key.kind === "eof") throw new FormatError("A PDF dictionary has no end.");
    if (key.kind === "dictEnd") return dict;
    if (key.kind !== "name") throw new FormatError("A PDF dictionary has a damaged key.");
    count += 1;
    if (count > MAX_OBJECT_ITEMS) throw new FormatError("A PDF dictionary is too large.");
    const valueToken = lexer.nextToken();
    countContentToken(ctx);
    dict[key.value] = parseContentValue(ctx, lexer, valueToken, depth);
  }
}

function inlineKey(name) {
  return INLINE_KEYS.get(name) ?? name;
}

function inlineImageComponents(colorSpace) {
  if (colorSpace instanceof PdfName) {
    const name = colorSpace.value;
    if (name === "DeviceGray" || name === "G" || name === "CalGray") return 1;
    if (name === "DeviceRGB" || name === "RGB" || name === "CalRGB" || name === "Lab") return 3;
    if (name === "DeviceCMYK" || name === "CMYK") return 4;
    if (name === "Indexed" || name === "I" || name === "Separation" || name === "Sep") return 1;
    return null;
  }
  if (!Array.isArray(colorSpace) || colorSpace.length === 0 || !(colorSpace[0] instanceof PdfName)) return null;
  const name = colorSpace[0].value;
  if (name === "Indexed" || name === "I" || name === "Separation" || name === "Sep") return 1;
  if (name === "CalGray") return 1;
  if (name === "CalRGB" || name === "Lab") return 3;
  if (name === "DeviceN" && Array.isArray(colorSpace[1])) {
    return colorSpace[1].length > 0 && colorSpace[1].length <= 32 ? colorSpace[1].length : null;
  }
  return null;
}

function inlineImageDataLength(params) {
  const imageMask = params.ImageMask === true;
  const width = params.Width;
  const height = params.Height;
  const bits = imageMask ? 1 : params.BitsPerComponent;
  if (typeof width !== "number" || !Number.isInteger(width) || width <= 0 || width > MAX_CONTENT_BYTES
    || typeof height !== "number" || !Number.isInteger(height) || height <= 0 || height > MAX_CONTENT_BYTES
    || typeof bits !== "number" || !Number.isInteger(bits) || bits < 1 || bits > 16) return null;
  const components = imageMask ? 1 : inlineImageComponents(params.ColorSpace);
  if (components === null) return null;
  const rowBits = width * components * bits;
  if (!Number.isSafeInteger(rowBits)) return null;
  const total = Math.ceil(rowBits / 8) * height;
  if (!Number.isSafeInteger(total) || total > MAX_CONTENT_BYTES) return null;
  return total;
}

/** How many bytes of `data` an image packed with Flate takes. Null when that can't be told, also for the other filters. */
function packedImageLength(doc, filter, data) {
  const first = Array.isArray(filter) ? filter[0] : filter;
  const maxOutputLength = Math.min(MAX_STREAM_BYTES, MAX_DOCUMENT_IMAGE_BYTES - doc.imageBytes);
  if (!(first instanceof PdfName) || !["Fl", "FlateDecode"].includes(first.value) || maxOutputLength <= 0) return null;
  try {
    const { buffer, engine } = inflateSync(data, { info: true, maxOutputLength });
    doc.imageBytes += buffer.length;
    return engine.bytesWritten;
  } catch (error) {
    doc.imageBytes += error.code === "ERR_BUFFER_TOO_LARGE" ? maxOutputLength : data.length;
    return null; // damaged: the word that ends the image is looked for instead
  }
}

function readInlineImage(ctx, lexer) {
  const params = Object.create(null);
  const fail = () => {
    ctx.hasImage = true;
    ctx.imageUncertain = true;
    return false;
  };
  for (;;) {
    const token = lexer.nextToken();
    countContentToken(ctx);
    if (token.kind === "eof") return fail();
    if (token.kind === "keyword" && token.value === "ID") break;
    if (token.kind !== "name") return fail();
    const valueToken = lexer.nextToken();
    countContentToken(ctx);
    if (valueToken.kind === "eof") return fail();
    try {
      params[inlineKey(token.value)] = parseContentValue(ctx, lexer, valueToken, 0);
    } catch (error) {
      if (!(error instanceof FormatError)) throw error;
      return fail();
    }
  }
  const filter = params.Filter;
  const hasFilter = filter instanceof PdfName
    || (Array.isArray(filter) ? filter.some((item) => item instanceof PdfName) : filter !== undefined && filter !== null);
  const dataLength = hasFilter ? null : inlineImageDataLength(params);
  ctx.hasImage = true;
  if (!hasFilter && dataLength === null) return fail();
  if (!lexer.skipInlineImage(dataLength, (data) => packedImageLength(ctx.doc, filter, data))) return fail();
  return true;
}

function interpretContent(ctx, buffer) {
  const lexer = new PdfLexer(buffer, 0, buffer.length, MAX_CONTENT_TOKENS);
  const operands = [];
  for (;;) {
    const token = lexer.nextToken();
    countContentToken(ctx);
    if (token.kind === "eof") break;
    if (token.kind === "keyword") {
      if (token.value === "true" || token.value === "false" || token.value === "null") {
        operands.push(parseContentValue(ctx, lexer, token, 0));
      } else if (token.value === "BI") {
        operands.length = 0;
        if (!readInlineImage(ctx, lexer)) break;
      } else if (token.value === "ID") {
        operands.length = 0;
        ctx.hasImage = true;
        ctx.imageUncertain = true;
        break;
      } else {
        applyOperator(ctx, token.value, operands);
        operands.length = 0;
      }
      if (ctx.builder.truncated) break;
      continue;
    }
    if (token.kind === "arrayEnd" || token.kind === "dictEnd") continue;
    if (token.kind === "arrayStart") operands.push(parseContentArray(ctx, lexer, 0));
    else if (token.kind === "dictStart") operands.push(parseContentDict(ctx, lexer, 0));
    else operands.push(parseContentValue(ctx, lexer, token, 0));
    if (operands.length > MAX_OPERANDS) operands.shift();
  }
}

function extractPage(doc, page) {
  const ctx = {
    doc,
    resources: page.resources,
    ctm: identityMatrix(),
    tm: identityMatrix(),
    tlm: identityMatrix(),
    fontDecoder: null,
    fontSize: 12,
    charSpacing: 0,
    wordSpacing: 0,
    hScale: 1,
    leading: 0,
    graphicsStack: [],
    formDepth: 0,
    formVisits: 0,
    activeForms: new Set(),
    builder: createPageBuilder(),
    hasImage: false,
    hasUnreadable: false,
    missingFontMap: false,
    missingChars: false,
    imageUncertain: false,
    tokenCount: 0,
    contentBytes: 0,
    contentTruncated: false,
  };
  try {
    const contents = doc.resolve(page.dict.Contents);
    const streams = [];
    if (contents instanceof PdfStream) streams.push(contents);
    else if (Array.isArray(contents)) {
      if (contents.length > MAX_CONTENT_STREAMS) ctx.contentTruncated = true;
      for (let index = 0; index < contents.length && streams.length < MAX_CONTENT_STREAMS; index += 1) {
        const item = doc.resolve(contents[index]);
        if (item instanceof PdfStream) streams.push(item);
      }
    }
    const parts = [];
    let total = 0;
    for (const stream of streams) {
      const data = doc.decodeStream(stream);
      const take = takeContentBytes(ctx, data.length);
      if (take > 0) {
        parts.push(take === data.length ? data : data.subarray(0, take));
        total += take;
      }
      if (take < data.length) {
        break;
      }
    }
    if (parts.length > 0) {
      const content = parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
      try {
        interpretContent(ctx, content);
      } catch (error) {
        if (!(ctx.contentTruncated && error instanceof FormatError)) throw error;
      }
    }
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
    return {
      number: page.number,
      text: "The text of this page could not be read.",
      hasText: false,
      unreadable: false,
      error: true,
      truncated: false,
      missingFontMap: false,
      missingChars: false,
      imageUncertain: false,
      cutTruncated: false,
    };
  }
  const builder = ctx.builder;
  const cutTruncated = builder.truncated || ctx.contentTruncated;
  const truncated = cutTruncated || ctx.imageUncertain;
  const common = {
    number: page.number,
    hasText: false,
    unreadable: ctx.hasUnreadable,
    error: false,
    truncated,
    missingFontMap: ctx.missingFontMap,
    missingChars: ctx.missingChars,
    imageUncertain: ctx.imageUncertain,
    cutTruncated,
  };
  if (builder.hasVisibleText) {
    let text = finishBuilder(builder);
    if (cutTruncated) text += "\n[The rest of this page was cut at the size limit.]";
    else if (truncated) text += "\n[The rest of this page was not read because an inline image has no clear end.]";
    return { ...common, text, hasText: true };
  }
  if (cutTruncated) {
    return { ...common, text: "The text of this page was cut at the size limit, so it may be missing." };
  }
  if (ctx.imageUncertain) {
    return { ...common, text: "The rest of this page was not read because an inline image has no clear end." };
  }
  if (ctx.hasUnreadable) {
    const text = ctx.missingChars && !ctx.missingFontMap
      ? "This page has text without a character mapping, so it cannot be read."
      : "This page has text in a font without a character map, so it cannot be read.";
    return { ...common, text };
  }
  if (ctx.hasImage || hasImageResource(doc, page.resources)) {
    return { ...common, text: "This page holds only pictures." };
  }
  return { ...common, text: "This page has no text." };
}

function collectPages(doc, target) {
  let pagesRoot = doc.catalog ? doc.resolve(doc.catalog.Pages) : null;
  if (!isDict(pagesRoot)) pagesRoot = doc.findPagesRoot();
  const pages = [];
  const visited = new Set();
  let cycle = false;
  let capped = false;
  let stopped = false;
  let visits = 0;
  const visit = (nodeValue, inheritedResources, depth) => {
    if (stopped || !nodeValue) return;
    if (depth > MAX_PAGE_TREE_DEPTH) {
      cycle = true;
      return;
    }
    visits += 1;
    if (visits > MAX_PAGE_NODES) {
      capped = true;
      stopped = true;
      return;
    }
    const node = doc.resolve(nodeValue);
    if (!isDict(node)) return;
    if (visited.has(node)) {
      cycle = true;
      return;
    }
    visited.add(node);
    const ownResources = node.Resources !== undefined ? doc.resolve(node.Resources) : null;
    const resources = isDict(ownResources) ? ownResources : inheritedResources;
    const type = doc.nameOf(node.Type);
    const kids = node.Kids !== undefined ? doc.resolve(node.Kids) : null;
    if (type === "Pages" || (type !== "Page" && Array.isArray(kids))) {
      if (!Array.isArray(kids)) return;
      for (const kid of kids) {
        if (stopped) break;
        visit(kid, resources, depth + 1);
      }
      return;
    }
    if (type === "Page" || type === null || node.Contents !== undefined || node.MediaBox !== undefined) {
      if (pages.length >= MAX_PAGES) {
        capped = true;
        stopped = true;
        return;
      }
      pages.push({ number: pages.length + 1, dict: node, resources });
      if (target !== null && pages.length >= target) stopped = true;
    }
  };
  if (isDict(pagesRoot)) visit(pagesRoot, null, 0);
  else if (doc.catalog) visit(doc.catalog, null, 0);
  const declared = isDict(pagesRoot) ? doc.resolve(pagesRoot.Count) : null;
  // After an early stop only the number that the file gives is left, if it can be true.
  const total = !stopped ? pages.length : Number.isSafeInteger(declared) && declared >= pages.length ? declared : null;
  return { pages, cycle, capped, total };
}

function noSuchPage(pageNumber, count) {
  return count === 1
    ? `There is no page ${pageNumber} in this PDF; it has 1 page.`
    : `There is no page ${pageNumber} in this PDF; it has ${count} pages.`;
}

/** The page number of a page entry such as "3", "page 3" or "Page 3". */
export function parsePageEntry(entryName) {
  const text = String(entryName ?? "").trim();
  const match = /^(?:page\s*)?(\d+)$/i.exec(text);
  if (!match) throw new FormatError("A PDF entry must name a page, such as 3 or page 3.");
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number < 1) throw new FormatError("PDF page numbers start at 1.");
  return number;
}

/**
 * Extracts the text of a PDF. With no page, the first pages are returned up to the normal report limits; with a
 * page number, only that page is read. Errors inside one page are kept in that page.
 */
export function extractPdfText(reader, { page = null } = {}) {
  const doc = new PdfDocument(reader);
  const notes = [];
  const addLimitNotes = () => {
    if (doc.xrefLimited) notes.push("The PDF cross-reference is too large, so some objects could not be read.");
    if (doc.scanLimited) notes.push("The file was too large to scan completely for objects.");
    if (doc.readLimited) notes.push("The file needs more reading than one inspection allows, so some objects could not be read.");
  };
  const omissionNotes = [
    ["missingFontMap", "fontMap", "Some text uses a font without a character map, such as Identity-H, so it cannot be read."],
    ["missingChars", "missingChars", "Some text uses characters or glyph names without a text mapping, so it is missing."],
    ["cutTruncated", "cutTruncated", "Some text was cut at the size limit, so it is missing."],
    ["imageUncertain", "imageUncertain", "The rest of a page was not read because an inline image has no clear end."],
  ];
  const noteOmissions = (result, state) => {
    for (const [resultKey, stateKey, note] of omissionNotes) {
      if (result[resultKey] && !state[stateKey]) {
        state[stateKey] = true;
        notes.push(note);
      }
    }
  };
  try {
    doc.load();
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
  }
  if (doc.encrypted) return { encrypted: true, pageCount: 0, pages: [], notes };
  let collected;
  try {
    collected = collectPages(doc, page !== null ? page : MAX_PAGES_IN_REPORT + 1);
  } catch (error) {
    if (!(error instanceof FormatError)) throw error;
    addLimitNotes();
    return { encrypted: false, pageCount: 0, pages: [], notes };
  }
  if (collected.cycle) notes.push("The page tree has a loop or is too deep, so only some pages could be read.");
  if (page !== null) {
    if (page > collected.pages.length) {
      if (collected.capped) throw new FormatError("The PDF has too many pages to look for that page.");
      if (collected.pages.length === 0) throw new FormatError("This PDF has no pages that can be read.");
      throw new FormatError(noSuchPage(page, collected.pages.length));
    }
    const result = extractPage(doc, collected.pages[page - 1]);
    noteOmissions(result, {});
    if (result.error) notes.push("The text of the page could not be read.");
    addLimitNotes();
    return { encrypted: false, pageCount: collected.total, pages: [result], notes };
  }
  const pages = [];
  let totalChars = 0;
  let totalLines = 0;
  const omissionState = {};
  let errorCount = 0;
  let truncatedByLimit = false;
  for (const descriptor of collected.pages) {
    if (pages.length >= MAX_PAGES_IN_REPORT || totalChars >= MAX_TEXT_CHARS || totalLines >= MAX_TEXT_LINES
      || doc.contentBytes >= MAX_DOCUMENT_CONTENT_BYTES) {
      truncatedByLimit = pages.length < collected.pages.length;
      break;
    }
    const result = extractPage(doc, descriptor);
    pages.push(result);
    totalChars += result.text.length;
    totalLines += result.text.split("\n").length;
    if (result.error) errorCount += 1;
    noteOmissions(result, omissionState);
  }
  if (truncatedByLimit) notes.push(`Only the first ${pages.length} pages of text are shown.`);
  if (errorCount > 0) notes.push(errorCount === 1 ? "The text of 1 page could not be read." : `The text of ${errorCount} pages could not be read.`);
  addLimitNotes();
  if (collected.capped) notes.push(`Only the first ${MAX_PAGES} pages were considered.`);
  return { encrypted: false, pageCount: collected.total, pages, notes };
}
