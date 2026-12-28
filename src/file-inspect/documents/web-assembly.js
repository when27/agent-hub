// WebAssembly modules: version, sections, imports and exports. All LEB128 numbers are bounded.
import { FormatError } from "../reader.js";
import { cleanName, pageOf, safeMatch } from "../format.js";

const MAX_WASM_BYTES = 16 * 1024 * 1024;
const MAX_SECTIONS = 10000;
const MAX_ITEMS = 10000;

const SECTION_NAMES = new Map([
  [0, "custom"], [1, "type"], [2, "import"], [3, "function"], [4, "table"], [5, "memory"],
  [6, "global"], [7, "export"], [8, "start"], [9, "element"], [10, "code"], [11, "data"], [12, "data count"],
]);
const KINDS = new Map([[0, "function"], [1, "table"], [2, "memory"], [3, "global"]]);

function readU32Leb(buffer, offset, limit) {
  let value = 0;
  let shift = 0;
  for (let index = 0; index < 5; index += 1) {
    if (offset + index >= limit) throw new FormatError("A WebAssembly number is cut off.");
    const byte = buffer[offset + index];
    if (index === 4 && (byte & 0xf0) !== 0) throw new FormatError("A WebAssembly number is too large or too long.");
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (value > 0xffffffff) throw new FormatError("A WebAssembly number is too large.");
      return { value, next: offset + index + 1 };
    }
    shift += 7;
  }
  throw new FormatError("A WebAssembly number is too long.");
}

function readName(buffer, offset, limit) {
  const length = readU32Leb(buffer, offset, limit);
  if (length.next + length.value > limit) throw new FormatError("A WebAssembly name is cut off.");
  const text = cleanName(buffer.toString("utf8", length.next, length.next + length.value));
  return { text, next: length.next + length.value };
}

function readLimits(buffer, offset, limit) {
  if (offset >= limit) throw new FormatError("A WebAssembly limits field is cut off.");
  const flags = buffer[offset];
  let next = offset + 1;
  const min = readU32Leb(buffer, next, limit);
  next = min.next;
  if ((flags & 0x01) !== 0) {
    const max = readU32Leb(buffer, next, limit);
    next = max.next;
  }
  return next;
}

function readImportDescriptor(buffer, offset, limit, kind) {
  if (kind === 0) return readU32Leb(buffer, offset, limit).next;
  if (kind === 1) {
    if (offset >= limit) throw new FormatError("A WebAssembly table type is cut off.");
    return readLimits(buffer, offset + 1, limit);
  }
  if (kind === 2) return readLimits(buffer, offset, limit);
  if (kind === 3) {
    if (offset + 2 > limit) throw new FormatError("A WebAssembly global type is cut off.");
    return offset + 2;
  }
  throw new FormatError("A WebAssembly import has an unknown kind.");
}

export const wasmParser = {
  id: "wasm",
  title: "WebAssembly module",
  extensions: [".wasm"],

  matches(reader) {
    return safeMatch(() => reader.startsWith([0x00, 0x61, 0x73, 0x6d]));
  },

  inspect(reader, options) {
    if (reader.size < 8) throw new FormatError("The WebAssembly file is too short.");
    const notes = [];
    const length = Math.min(reader.size, MAX_WASM_BYTES);
    if (reader.size > MAX_WASM_BYTES) notes.push(`Only the first ${MAX_WASM_BYTES / (1024 * 1024)} MB are parsed.`);
    const buffer = reader.bytes(0, length);
    if (!buffer.subarray(0, 4).equals(Buffer.from([0x00, 0x61, 0x73, 0x6d]))) throw new FormatError("This is not a WebAssembly module.");
    const version = buffer.readUInt32LE(4);
    if (version !== 1) throw new FormatError("The WebAssembly version is not 1.");
    const sections = [];
    const imports = [];
    const exports = [];
    let importsCapped = false;
    let exportsCapped = false;
    let offset = 8;
    while (offset < buffer.length) {
      if (sections.length >= MAX_SECTIONS) {
        notes.push(`Only the first ${MAX_SECTIONS} sections are read.`);
        break;
      }
      const id = buffer[offset];
      offset += 1;
      const size = readU32Leb(buffer, offset, buffer.length);
      const payloadStart = size.next;
      const payloadEnd = payloadStart + size.value;
      if (payloadEnd > buffer.length) throw new FormatError("A WebAssembly section is cut off.");
      let name = SECTION_NAMES.get(id) ?? `unknown (${id})`;
      if (id === 0) {
        const custom = readName(buffer, payloadStart, payloadEnd);
        name = `custom (${custom.text.slice(0, 100)})`;
      } else if (id === 2) {
        const count = readU32Leb(buffer, payloadStart, payloadEnd);
        let at = count.next;
        const items = Math.min(count.value, Math.max(0, MAX_ITEMS - imports.length));
        if (count.value > items && !importsCapped) {
          importsCapped = true;
          notes.push(`Only the first ${MAX_ITEMS} imports are read.`);
        }
        for (let index = 0; index < items; index += 1) {
          const module = readName(buffer, at, payloadEnd);
          const field = readName(buffer, module.next, payloadEnd);
          if (field.next >= payloadEnd) throw new FormatError("A WebAssembly import is cut off.");
          const kind = buffer[field.next];
          at = readImportDescriptor(buffer, field.next + 1, payloadEnd, kind);
          imports.push({ text: `${module.text}.${field.text} (${KINDS.get(kind) ?? `unknown ${kind}`})` });
        }
      } else if (id === 7) {
        const count = readU32Leb(buffer, payloadStart, payloadEnd);
        let at = count.next;
        const items = Math.min(count.value, Math.max(0, MAX_ITEMS - exports.length));
        if (count.value > items && !exportsCapped) {
          exportsCapped = true;
          notes.push(`Only the first ${MAX_ITEMS} exports are read.`);
        }
        for (let index = 0; index < items; index += 1) {
          const nameInfo = readName(buffer, at, payloadEnd);
          if (nameInfo.next + 1 > payloadEnd) throw new FormatError("A WebAssembly export is cut off.");
          const kind = buffer[nameInfo.next];
          const indexInfo = readU32Leb(buffer, nameInfo.next + 1, payloadEnd);
          at = indexInfo.next;
          exports.push({ text: `${nameInfo.text} (${KINDS.get(kind) ?? `unknown ${kind}`})` });
        }
      }
      sections.push({ name, size: size.value });
      offset = payloadEnd;
    }
    return {
      facts: [
        ["Version", String(version)],
        ["Sections", String(sections.length)],
        ["Imports", String(imports.length)],
        ["Exports", String(exports.length)],
      ],
      lists: [
        pageOf("Sections", sections, options, (section) => `${section.name}  ${section.size} bytes`),
        pageOf("Imports", imports, options, (item) => item.text),
        pageOf("Exports", exports, options, (item) => item.text),
      ],
      notes,
    };
  },
};
