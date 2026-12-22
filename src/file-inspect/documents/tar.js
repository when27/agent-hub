// tar archives: ustar headers, octal and base-256 sizes, GNU long names and pax path/size records.
import { FormatError, bufferReader } from "../reader.js";
import { MAX_ENTRY_BYTES, findEntry, formatSize, pageOf, safeMatch } from "../format.js";

export const MAX_ENTRIES = 200000;

const BLOCK = 512;
const MAX_LONG_NAME_BYTES = 64 * 1024;
const MAX_PAX_BYTES = 1024 * 1024;

function cleanName(name) {
  return String(name).replace(/[\u0000-\u001f]/g, "?");
}

function parseSize(bytes, offset, length) {
  const first = bytes[offset];
  if (first & 0x80) {
    if (first & 0x40) throw new FormatError("A tar entry has a negative size.");
    let value = first & 0x3f;
    for (let index = 1; index < length; index += 1) {
      value = value * 256 + bytes[offset + index];
      if (!Number.isSafeInteger(value)) throw new FormatError("A tar entry size is too large.");
    }
    return value;
  }
  const text = bytes.subarray(offset, offset + length).toString("latin1").replace(/\0.*$/, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new FormatError("A tar entry header has a damaged number.");
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new FormatError("A tar entry size is too large.");
  return value;
}

function fieldText(bytes, offset, length) {
  const end = bytes.subarray(offset, offset + length).indexOf(0);
  return bytes.toString("latin1", offset, end === -1 ? offset + length : offset + end);
}

function parsePax(data) {
  const values = new Map();
  let index = 0;
  while (index < data.length) {
    const space = data.indexOf(0x20, index);
    if (space === -1) break;
    const lengthText = data.toString("latin1", index, space);
    if (!/^\d+$/.test(lengthText)) throw new FormatError("A pax record is damaged.");
    const length = Number.parseInt(lengthText, 10);
    if (!Number.isSafeInteger(length) || length < space - index + 2 || index + length > data.length) {
      throw new FormatError("A pax record is damaged.");
    }
    const record = data.toString("utf8", space + 1, index + length);
    const body = record.endsWith("\n") ? record.slice(0, -1) : record;
    const equals = body.indexOf("=");
    if (equals > 0) {
      const key = body.slice(0, equals);
      if (key === "path" || key === "size" || key === "linkpath") values.set(key, body.slice(equals + 1));
    }
    index += length;
  }
  return values;
}

/** All entries of a tar file in file order. */
export function readTarEntries(reader) {
  const entries = [];
  const notes = [];
  let offset = 0;
  let pendingName = null;
  let pendingLink = null;
  let pendingSize = null;
  while (offset + BLOCK <= reader.size) {
    if (entries.length >= MAX_ENTRIES) {
      notes.push(`The archive has more than ${MAX_ENTRIES} entries; only the first ${MAX_ENTRIES} are read.`);
      break;
    }
    const header = reader.bytes(offset, BLOCK);
    if (header.every((value) => value === 0)) break;
    const nameText = fieldText(header, 0, 100);
    const prefixText = fieldText(header, 345, 155);
    const rawSize = parseSize(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] || 0x30);
    const size = pendingSize ?? rawSize;
    const dataOffset = offset + BLOCK;
    if (size < 0 || dataOffset + size > reader.size) {
      throw new FormatError("The tar archive is cut off in the middle of an entry.");
    }
    if (typeFlag === "L") {
      if (rawSize > MAX_LONG_NAME_BYTES) throw new FormatError("A GNU long tar name is too long.");
      const data = reader.bytes(dataOffset, rawSize);
      const end = data.indexOf(0);
      pendingName = data.toString("utf8", 0, end === -1 ? data.length : end);
      offset = dataOffset + Math.ceil(rawSize / BLOCK) * BLOCK;
      continue;
    }
    if (typeFlag === "K") {
      offset = dataOffset + Math.ceil(rawSize / BLOCK) * BLOCK;
      continue;
    }
    if (typeFlag === "x" || typeFlag === "g") {
      if (rawSize > MAX_PAX_BYTES) throw new FormatError("A pax header is too large.");
      if (typeFlag === "x") {
        const values = parsePax(reader.bytes(dataOffset, rawSize));
        if (values.has("path")) pendingName = values.get("path");
        if (values.has("linkpath")) pendingLink = values.get("linkpath");
        if (values.has("size")) {
          const parsed = Number(values.get("size"));
          if (!Number.isSafeInteger(parsed) || parsed < 0) throw new FormatError("A pax size is damaged.");
          pendingSize = parsed;
        }
      }
      offset = dataOffset + Math.ceil(rawSize / BLOCK) * BLOCK;
      continue;
    }
    const headerSize = pendingSize ?? rawSize;
    const headerNext = dataOffset + Math.ceil(headerSize / BLOCK) * BLOCK;
    if (headerNext > reader.size) throw new FormatError("The tar archive is cut off in the middle of an entry.");
    let type = "file";
    if (typeFlag === "5") type = "dir";
    else if (typeFlag === "2") type = "symlink";
    else if (typeFlag === "1") type = "hardlink";
    else if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "7") type = "other";
    let name = pendingName ?? nameText;
    if (!pendingName && prefixText) name = `${prefixText}/${nameText}`;
    const linkname = pendingLink ?? fieldText(header, 157, 100);
    entries.push({ name, size: headerSize, type, linkname, dataOffset });
    pendingName = null;
    pendingLink = null;
    pendingSize = null;
    offset = headerNext;
  }
  return { entries, notes };
}

export function describeTarEntry(entry) {
  const mark = entry.type === "dir" ? "/" : "";
  const link = (entry.type === "symlink" || entry.type === "hardlink") && entry.linkname ? ` -> ${cleanName(entry.linkname)}` : "";
  return `${cleanName(entry.name)}${mark}  ${formatSize(entry.size)}${link}`;
}

export function openTarEntry(entries, reader, entryName) {
  const entry = findEntry(entries, entryName, (item) => item.name);
  if (entry.type === "dir") throw new FormatError("The entry is a folder, not a file.");
  if (entry.type !== "file") throw new FormatError("The entry is a link, not a file.");
  if (entry.size > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  return { reader: bufferReader(reader.bytes(entry.dataOffset, entry.size)) };
}

export const tarParser = {
  id: "tar",
  title: "tar archive",
  extensions: [".tar"],

  matches(reader) {
    return safeMatch(() => reader.size >= BLOCK && reader.startsWith("ustar", 257));
  },

  inspect(reader, options) {
    const { entries, notes } = readTarEntries(reader);
    let total = 0;
    for (const entry of entries) total += entry.size;
    return {
      facts: [["Format", "tar archive"], ["Entries", String(entries.length)], ["Unpacked size", formatSize(total)]],
      lists: [pageOf("Files", entries, options, describeTarEntry)],
      notes,
    };
  },

  openEntry(reader, entryName) {
    const { entries } = readTarEntries(reader);
    return openTarEntry(entries, reader, entryName);
  },
};
