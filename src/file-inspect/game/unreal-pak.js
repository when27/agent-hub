// Unreal Engine PAK archives: footer at the end, legacy and version 10/11 indexes.
import { bufferReader, FormatError } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, inflateBounded, pageOf, safeMatch } from "../format.js";
import {
  MAX_ENTRIES, MAX_STRING_BYTES, boundedCount, chunkedReader, joinPath, safeText, tableReader,
} from "./common.js";

const MAGIC = 0x5a6f12e1;
const FOOTER_LAYOUTS = [
  { size: 44, prefix: 0, versions: [1, 2, 3], names: 0 },
  { size: 45, prefix: 1, versions: [4, 5, 6], names: 0 },
  { size: 61, prefix: 17, versions: [7], names: 0 },
  { size: 189, prefix: 17, versions: [8], names: 4 },
  { size: 221, prefix: 17, versions: [8, 10, 11], names: 5 },
  { size: 222, prefix: 17, versions: [9], names: 5 },
];
/** Place of a file that a patch removed. */
const DELETED = -(2 ** 31);

function findFooter(reader) {
  if (reader.size < 44) throw new FormatError("The file is too short to be an Unreal PAK file.");
  for (const layout of FOOTER_LAYOUTS) {
    if (reader.size < layout.size) continue;
    const start = reader.size - layout.size;
    const magic = reader.u32(start + layout.prefix);
    const version = reader.u32(start + layout.prefix + 4);
    if (magic === MAGIC && layout.versions.includes(version)) return { ...layout, start, version };
  }
  throw new FormatError("This is not an Unreal PAK file or its footer is damaged.");
}

function parseFooter(reader) {
  const footer = findFooter(reader);
  let pos = footer.start;
  if (footer.version >= 7) pos += 16;
  let indexEncrypted = false;
  if (footer.version >= 4) {
    indexEncrypted = reader.u8(pos) !== 0;
    pos += 1;
  }
  pos += 4;
  const version = reader.u32(pos);
  pos += 4;
  const indexOffset = reader.u64(pos);
  pos += 8;
  const indexSize = reader.u64(pos);
  pos += 8;
  pos += 20;
  let frozen = false;
  if (version === 9) {
    frozen = reader.u8(pos) !== 0;
    pos += 1;
  }
  const compressionNames = [];
  for (let index = 0; index < footer.names; index += 1) {
    compressionNames.push(reader.text(pos, 32, "latin1"));
    pos += 32;
  }
  if (!reader.has(indexOffset, indexSize)) throw new FormatError("The PAK index lies outside the file.");
  return { footer, version, indexEncrypted, indexOffset, indexSize, frozen, compressionNames };
}

function methodName(version, method, names) {
  if (method === 0) return "none";
  if (version < 8) {
    if (method === 1) return "Zlib";
    if (method === 2) return "Gzip";
    if (method === 4) return "Oodle";
    return `method ${method}`;
  }
  const name = names[method - 1];
  return name && name.length > 0 ? name : `method ${method}`;
}

function methodSize(version, namesCount) {
  return version === 8 && namesCount === 4 ? 1 : 4;
}

function readFString(cursor) {
  const length = cursor.i32();
  if (length === 0) return "";
  if (length > 0) {
    if (length > MAX_STRING_BYTES) throw new FormatError("A text field is over the limit of 4096 bytes.");
    return cursor.bytes(length).toString("utf8").replace(/\0+$/, "");
  }
  const units = -length;
  if (units > MAX_STRING_BYTES / 2) throw new FormatError("A text field is over the limit of 4096 bytes.");
  return cursor.bytes(units * 2).toString("utf16le").replace(/\0+$/, "");
}

/** The block table of a record. It stands in front of the file's data too, and is read there. */
function skipBlocks(cursor) {
  const blockCount = cursor.u32();
  if (blockCount > MAX_ENTRIES) throw new FormatError("A file has too many compression blocks.");
  if (blockCount * 16 > cursor.remaining()) throw new FormatError("The compression block table lies outside the index.");
  cursor.skip(blockCount * 16);
}

/** One full record. The same layout stands in old indexes, in front of every file, and in new indexes for odd entries. */
function readRecord(cursor, { version, compressionNames }) {
  const offset = cursor.u64();
  const compressedSize = cursor.u64();
  const uncompressedSize = cursor.u64();
  const method = methodSize(version, compressionNames.length) === 1 ? cursor.u8() : cursor.u32();
  if (version === 1) cursor.skip(8); // timestamp
  cursor.skip(20); // SHA-1 of the file
  let encrypted = false;
  if (version >= 3) {
    if (method !== 0) skipBlocks(cursor);
    encrypted = (cursor.u8() & 1) !== 0;
    cursor.u32();
  }
  return { offset, compressedSize, uncompressedSize, method, methodName: methodName(version, method, compressionNames), encrypted };
}

function parseLegacyIndex(reader, parsed, notes) {
  const cursor = chunkedReader(reader, parsed.indexOffset, parsed.indexOffset + parsed.indexSize);
  const mountPoint = readFString(cursor);
  const count = boundedCount(cursor.u32(), 48, cursor.remaining(), notes);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const path = readFString(cursor);
    entries.push({ path, ...readRecord(cursor, parsed) });
  }
  return { mountPoint, entries };
}

/** The packed record at `start` of the encoded data, and where the next one begins. */
function readEncodedRecord(encoded, start, { version, compressionNames }) {
  let position = start;
  const u32 = () => { const value = encoded.u32(position); position += 4; return value; };
  const u64 = () => { const value = encoded.u64(position); position += 8; return value; };
  const flags = u32();
  const has = (bit) => ((flags >>> bit) & 1) !== 0;
  const blockCount = (flags >>> 6) & 0xffff;
  const encrypted = has(22);
  const method = (flags >>> 23) & 0x3f;
  if ((flags & 0x3f) === 0x3f) u32(); // a block size that does not fit in the flags
  const offset = has(31) ? u32() : u64();
  const uncompressedSize = has(30) ? u32() : u64();
  const compressedSize = method === 0 ? uncompressedSize : has(29) ? u32() : u64();
  // Then the size of every block, unless one block is the whole file. The table in front of the data has them too.
  if (blockCount > 1 || encrypted) position += blockCount * 4;
  return {
    next: position,
    record: { offset, compressedSize, uncompressedSize, method, methodName: methodName(version, method, compressionNames), encrypted },
  };
}

/** Versions 10 and 11: all records packed into one block of data, and a folder list that points into it. */
function parseModernIndex(reader, parsed, notes) {
  const cursor = chunkedReader(reader, parsed.indexOffset, parsed.indexOffset + parsed.indexSize);
  const mountPoint = readFString(cursor);
  const declared = cursor.u32();
  cursor.skip(8); // seed of the path hashes, which uses all 64 bits
  const secondaryIndex = () => {
    if (cursor.u32() === 0) return undefined;
    const place = { offset: cursor.u64(), size: cursor.u64() };
    cursor.bytes(20);
    return place;
  };
  secondaryIndex(); // names as hashes only
  const folderList = secondaryIndex();
  const encodedSize = cursor.u32();
  if (encodedSize > cursor.remaining()) throw new FormatError("The packed file records lie outside the index.");
  const encoded = tableReader(reader, cursor.position, encodedSize);
  cursor.skip(encodedSize);
  // Records that cannot be packed, each about 53 bytes.
  const plainCount = boundedCount(cursor.u32(), 45, cursor.remaining(), notes);
  const plain = Array.from({ length: plainCount }, () => readRecord(cursor, parsed));

  if (!folderList) {
    notes.push("The archive does not store file names.");
    const entries = [];
    for (let start = 0; start < encodedSize && entries.length < Math.min(declared, MAX_ENTRIES);) {
      const { record, next } = readEncodedRecord(encoded, start, parsed);
      entries.push({ path: `#${entries.length}`, ...record });
      start = next;
    }
    return { mountPoint, entries };
  }
  if (!reader.has(folderList.offset, folderList.size)) throw new FormatError("The full directory index lies outside the file.");
  const folders = chunkedReader(reader, folderList.offset, folderList.offset + folderList.size);
  const folderCount = boundedCount(folders.u32(), 8, folders.remaining(), notes);
  const entries = [];
  for (let folder = 0; folder < folderCount; folder += 1) {
    const folderName = readFString(folders).replace(/^\//, "");
    const fileCount = folders.u32();
    if (fileCount * 8 > folders.remaining()) throw new FormatError("A folder in the directory index is larger than its data.");
    for (let file = 0; file < fileCount; file += 1) {
      const path = joinPath(folderName, readFString(folders));
      const place = folders.i32();
      if (place === DELETED) continue;
      if (entries.length === MAX_ENTRIES) {
        notes.push(`Only the first ${MAX_ENTRIES} entries are listed.`);
        return { mountPoint, entries };
      }
      const record = place >= 0 ? readEncodedRecord(encoded, place, parsed).record : plain[-place - 1];
      if (!record) throw new FormatError("A directory entry points outside the file records.");
      entries.push({ path, ...record });
    }
  }
  return { mountPoint, entries };
}

function parseIndex(reader, parsed, notes) {
  return parsed.version >= 10 ? parseModernIndex(reader, parsed, notes) : parseLegacyIndex(reader, parsed, notes);
}

function describe(entry) {
  const marks = [];
  if (entry.method !== 0) marks.push(entry.methodName.toLowerCase());
  if (entry.encrypted) marks.push("encrypted");
  return `${cleanName(entry.path)}  ${formatSize(entry.uncompressedSize)}${marks.length ? `  (${marks.join(", ")})` : ""}`;
}

function readLocalHeader(reader, entry, version, namesCount) {
  let pos = entry.offset + 24 + methodSize(version, namesCount) + (version === 1 ? 8 : 0) + 20;
  let blocks = [];
  if (version >= 3) {
    if (entry.method !== 0) {
      const blockCount = reader.u32(pos);
      pos += 4;
      if (blockCount > MAX_ENTRIES) throw new FormatError("A file has too many compression blocks.");
      if (!reader.has(pos, blockCount * 16)) throw new FormatError("The compression block table lies outside the archive.");
      const table = tableReader(reader, pos, blockCount * 16);
      for (let index = 0; index < blockCount; index += 1) {
        blocks.push({ start: table.u64(index * 16), end: table.u64(index * 16 + 8) });
      }
      pos += blockCount * 16;
    }
    if (!reader.has(pos, 5)) throw new FormatError("The file data lies outside the archive.");
    const encrypted = (reader.u8(pos) & 1) !== 0;
    pos += 1;
    reader.u32(pos);
    pos += 4;
    return { headerSize: pos - entry.offset, blocks, encrypted };
  }
  return { headerSize: pos - entry.offset, blocks, encrypted: false };
}

function inflateBlocks(reader, entry, blocks, base) {
  if (blocks.length === 0) throw new FormatError("The compressed file has no blocks.");
  const pieces = [];
  let total = 0;
  for (const block of blocks) {
    if (block.end < block.start) throw new FormatError("A compression block has an invalid range.");
    const length = block.end - block.start;
    const fileStart = base + block.start;
    if (!reader.has(fileStart, length)) throw new FormatError("A compression block lies outside the archive.");
    const maxBytes = MAX_ENTRY_BYTES - total;
    if (maxBytes <= 0) throw new FormatError(`The unpacked file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    const data = length > 0 ? reader.bytes(fileStart, length) : Buffer.alloc(0);
    const output = inflateBounded(data, { maxBytes });
    total += output.length;
    if (total > entry.uncompressedSize) throw new FormatError("The unpacked size does not match the recorded size.");
    pieces.push(output);
  }
  if (total !== entry.uncompressedSize) throw new FormatError("The unpacked size does not match the recorded size.");
  return Buffer.concat(pieces, total);
}

function openPakEntry(reader, parsed, entry) {
  if (entry.encrypted) throw new FormatError("This file is encrypted and cannot be read.");
  const local = readLocalHeader(reader, entry, parsed.version, parsed.compressionNames.length);
  if (local.encrypted) throw new FormatError("This file is encrypted and cannot be read.");
  if (entry.method === 0) {
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    const start = entry.offset + local.headerSize;
    if (!reader.has(start, entry.uncompressedSize)) throw new FormatError("The file data lies outside the archive.");
    return { reader: reader.slice(start, entry.uncompressedSize) };
  }
  if (entry.methodName.toLowerCase() !== "zlib") {
    throw new FormatError(`The file uses ${entry.methodName} compression, which is not supported.`);
  }
  if (entry.uncompressedSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  if (parsed.version < 3) {
    const start = entry.offset + local.headerSize;
    if (!reader.has(start, entry.compressedSize)) throw new FormatError("The file data lies outside the archive.");
    const data = entry.compressedSize > 0 ? reader.bytes(start, entry.compressedSize) : Buffer.alloc(0);
    const output = inflateBounded(data, { maxBytes: MAX_ENTRY_BYTES });
    if (output.length !== entry.uncompressedSize) throw new FormatError("The unpacked size does not match the recorded size.");
    return { reader: bufferReader(output) };
  }
  const base = parsed.version >= 5 ? entry.offset : 0;
  return { reader: bufferReader(inflateBlocks(reader, entry, local.blocks, base)) };
}

export const unrealPakParser = {
  id: "unreal-pak",
  title: "Unreal Engine PAK archive",
  extensions: [".pak"],
  matches(reader) {
    return safeMatch(() => findFooter(reader) !== null);
  },
  inspect(reader, options) {
    const notes = [];
    const parsed = parseFooter(reader);
    const facts = [["Format", "Unreal PAK"], ["Version", String(parsed.version)]];
    if (parsed.indexEncrypted) {
      notes.push("The index is encrypted, so the file names cannot be read.");
      facts.push(["Files", "unknown"]);
      return { facts, lists: [pageOf("Files", [], options, describe)], notes };
    }
    const index = parseIndex(reader, parsed, notes);
    facts.push(["Mount point", safeText(index.mountPoint, 100) || "(none)"]);
    facts.push(["Files", String(index.entries.length)]);
    const names = parsed.compressionNames.filter((name) => name.length > 0);
    if (names.length > 0) facts.push(["Compression methods", names.join(", ")]);
    if (parsed.frozen) facts.push(["Frozen index", "yes"]);
    return {
      facts,
      lists: [pageOf("Files", index.entries, options, describe)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    const parsed = parseFooter(reader);
    if (parsed.indexEncrypted) throw new FormatError("The index is encrypted, so its files cannot be read.");
    const index = parseIndex(reader, parsed, []);
    const entry = findEntry(index.entries, entryName, (item) => item.path ?? "");
    return openPakEntry(reader, parsed, entry);
  },
};
