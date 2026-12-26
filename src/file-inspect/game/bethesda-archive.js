// Bethesda archives: BSA (Oblivion/Skyrim) and BA2 (Fallout 4) containers.
import { bufferReader, FormatError } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, inflateBounded, pageOf, safeMatch } from "../format.js";
import {
  MAX_ENTRIES, MAX_STRING_BYTES, boundedCount, chunkedReader, joinPath, tableReader,
} from "./common.js";

const BSA_VERSIONS = [103, 104, 105];
const BSA_FLAG_FOLDER_NAMES = 0x1;
const BSA_FLAG_FILE_NAMES = 0x2;
const BSA_FLAG_COMPRESSED = 0x4;
const BSA_FLAG_BIG_ENDIAN = 0x40;
const BSA_FLAG_EMBED_NAMES = 0x100;
const BSA_SIZE_TOGGLE = 0x40000000;

function parseBsa(reader, notes) {
  if (!reader.startsWith("BSA\0")) throw new FormatError("The file does not start with the BSA signature.");
  if (reader.size < 36) throw new FormatError("The file is too short for a BSA header.");
  let endian = "little";
  let version = reader.u32(4, "little");
  if (!BSA_VERSIONS.includes(version)) {
    version = reader.u32(4, "big");
    if (!BSA_VERSIONS.includes(version)) throw new FormatError("The BSA version is not 103, 104 or 105.");
    endian = "big";
  }
  const folderRecordOffset = reader.u32(8, endian);
  const archiveFlags = reader.u32(12, endian);
  const folderCount = reader.u32(16, endian);
  const fileCount = reader.u32(20, endian);
  const totalFileNameLength = reader.u32(28, endian);
  const recordSize = version === 105 ? 24 : 16;
  const folderSlots = boundedCount(folderCount, recordSize, reader.size - folderRecordOffset, notes);
  const folderTable = tableReader(reader, folderRecordOffset, folderSlots * recordSize);
  // Each record starts with the hash of the folder name and ends with a place that is not needed: the blocks follow in order.
  const folders = Array.from({ length: folderSlots }, (_, index) => ({ fileCount: folderTable.u32(index * recordSize + 8, endian) }));
  let cursor = folderRecordOffset + folderCount * recordSize;
  if (cursor > reader.size) throw new FormatError("The BSA folder records lie outside the file.");
  const entries = [];
  let capped = false;
  for (const folder of folders) {
    let folderName = "";
    if ((archiveFlags & BSA_FLAG_FOLDER_NAMES) !== 0) {
      if (!reader.has(cursor, 1)) throw new FormatError("The BSA folder names lie outside the file.");
      const nameLength = reader.u8(cursor);
      cursor += 1;
      if (!reader.has(cursor, nameLength)) throw new FormatError("A BSA folder name lies outside the file.");
      folderName = reader.text(cursor, nameLength, "utf8");
      cursor += nameLength;
    }
    if (folder.fileCount * 16 > reader.size - cursor) {
      throw new FormatError("A BSA file record block is larger than the file.");
    }
    const room = MAX_ENTRIES - entries.length;
    const readCount = Math.min(folder.fileCount, room);
    if (folder.fileCount > readCount) {
      notes.push(`Only the first ${MAX_ENTRIES} entries are listed.`);
      capped = true;
    }
    if (readCount > 0) {
      const records = tableReader(reader, cursor, readCount * 16);
      for (let index = 0; index < readCount; index += 1) {
        const at = index * 16;
        const rawSize = records.u32(at + 8, endian);
        const offset = records.u32(at + 12, endian);
        const toggle = (rawSize & BSA_SIZE_TOGGLE) !== 0;
        const size = (rawSize & ~BSA_SIZE_TOGGLE) >>> 0;
        const compressed = ((archiveFlags & BSA_FLAG_COMPRESSED) !== 0) !== toggle;
        if (size > 0 && !reader.has(offset, size)) throw new FormatError("A BSA file lies outside the archive.");
        entries.push({ folder: folderName, fileName: null, path: null, size, offset, compressed });
      }
    }
    cursor += folder.fileCount * 16;
    if (capped) break;
  }
  if (!capped && (archiveFlags & BSA_FLAG_FILE_NAMES) !== 0) {
    const namesEnd = totalFileNameLength > 0 && reader.has(cursor, totalFileNameLength) ? cursor + totalFileNameLength : reader.size;
    const names = chunkedReader(reader, cursor, namesEnd);
    for (const entry of entries) {
      const fileName = names.cString(MAX_STRING_BYTES, "utf8");
      entry.fileName = fileName;
      entry.path = joinPath(entry.folder, fileName);
    }
  } else if (!capped) {
    notes.push("The archive does not store file names.");
    entries.forEach((entry, index) => {
      entry.fileName = `#${index}`;
      entry.path = joinPath(entry.folder, entry.fileName);
    });
  } else {
    entries.forEach((entry, index) => {
      entry.fileName = `#${index}`;
      entry.path = joinPath(entry.folder, entry.fileName);
    });
  }
  return { version, endian, archiveFlags, folders, entries, fileCount };
}

function embeddedNameSize(reader, entry) {
  if (!entry.fileName || !reader.has(entry.offset, 1)) return 0;
  const length = reader.u8(entry.offset);
  if (length < 1 || !reader.has(entry.offset + 1, length)) return 0;
  const embedded = reader.text(entry.offset + 1, length, "utf8").replaceAll("\\", "/").split("/").pop().toLowerCase();
  const expected = entry.fileName.replaceAll("\\", "/").split("/").pop().toLowerCase();
  return expected.length > 0 && embedded === expected ? 1 + length : 0;
}

function openBsaEntry(reader, entryName) {
  const archive = parseBsa(reader, []);
  const entry = findEntry(archive.entries, entryName, (item) => item.path);
  let dataOffset = entry.offset;
  let storedSize = entry.size;
  if ((archive.archiveFlags & BSA_FLAG_EMBED_NAMES) !== 0) {
    const skip = embeddedNameSize(reader, entry);
    if (skip > 0) {
      dataOffset += skip;
      storedSize -= skip;
    }
  }
  if (storedSize < 0 || !reader.has(dataOffset, storedSize)) throw new FormatError("The file data lies outside the archive.");
  if (entry.compressed) {
    if (archive.version === 105) {
      throw new FormatError("Version 105 BSA files use LZ4 compression, which is not supported.");
    }
    if (storedSize < 4) throw new FormatError("The compressed BSA file is too short.");
    const originalSize = reader.u32(dataOffset, archive.endian);
    if (originalSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    const compressedData = reader.bytes(dataOffset + 4, storedSize - 4);
    const output = inflateBounded(compressedData, { maxBytes: MAX_ENTRY_BYTES });
    if (output.length !== originalSize) throw new FormatError("The unpacked size does not match the recorded size.");
    return { reader: bufferReader(output) };
  }
  if (storedSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  return { reader: reader.slice(dataOffset, storedSize) };
}

function describeBsa(entry) {
  return `${cleanName(entry.path)}  ${formatSize(entry.size)}${entry.compressed ? "  (compressed)" : ""}`;
}

export const bsaParser = {
  id: "bsa",
  title: "Bethesda BSA archive",
  extensions: [".bsa"],
  matches(reader) {
    return safeMatch(() => reader.startsWith("BSA\0"));
  },
  inspect(reader, options) {
    const notes = [];
    const archive = parseBsa(reader, notes);
    const bigEndian = (archive.archiveFlags & BSA_FLAG_BIG_ENDIAN) !== 0 || archive.endian === "big";
    return {
      facts: [
        ["Format", "Bethesda BSA"],
        ["Version", String(archive.version)],
        ["Folders", String(archive.folders.length)],
        ["Files", String(archive.entries.length)],
        ["Byte order", bigEndian ? "big-endian" : "little-endian"],
      ],
      lists: [pageOf("Files", archive.entries, options, describeBsa)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    return openBsaEntry(reader, entryName);
  },
};

function parseBa2(reader, notes) {
  if (!reader.startsWith("BTDX")) throw new FormatError("The file does not start with the BA2 signature.");
  if (reader.size < 24) throw new FormatError("The file is too short for a BA2 header.");
  const version = reader.u32(4);
  const type = reader.text(8, 4, "latin1");
  if (type !== "GNRL" && type !== "DX10" && type !== "GNMF") throw new FormatError("The BA2 archive type is not known.");
  let headerSize;
  if (version === 2) headerSize = 32;
  else if (version === 3) headerSize = 36;
  else if (version === 1 || version === 7 || version === 8) headerSize = 24;
  else throw new FormatError(`BA2 version ${version} is not supported.`);
  if (!reader.has(0, headerSize)) throw new FormatError("The file is too short for a BA2 header.");
  const fileCount = reader.u32(12);
  const nameTableOffset = reader.u64(16);
  const compression = version === 3 ? reader.u32(32) : 0;
  const facts = [["Format", "Bethesda BA2"], ["Version", String(version)], ["Type", type]];
  if (type !== "GNRL") {
    notes.push("Only GNRL archives can list and open their files.");
    facts.push(["Files", String(fileCount)]);
    return { version, type, compression, facts, entries: [] };
  }
  const count = boundedCount(fileCount, 36, reader.size - headerSize, notes);
  const records = tableReader(reader, headerSize, count * 36);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const at = index * 36;
    const nameHash = records.u32(at);
    const extension = records.text(at + 4, 4, "latin1");
    const directoryHash = records.u32(at + 8);
    const flags = records.u32(at + 12);
    const offset = records.u64(at + 16);
    const packedSize = records.u32(at + 24);
    const unpackedSize = records.u32(at + 28);
    if (records.u32(at + 32) !== 0xbaadf00d) throw new FormatError("A BA2 file record has no end marker.");
    const stored = packedSize === 0 ? unpackedSize : packedSize;
    if (stored > 0 && !reader.has(offset, stored)) throw new FormatError("A BA2 file lies outside the archive.");
    entries.push({ name: null, extension, nameHash, directoryHash, flags, offset, packedSize, unpackedSize, compressed: packedSize !== 0 });
  }
  if (count > 0) {
    if (!reader.has(nameTableOffset, 2)) throw new FormatError("The BA2 name table lies outside the file.");
    const names = chunkedReader(reader, nameTableOffset, reader.size);
    for (const entry of entries) {
      const length = names.u16();
      if (length > MAX_STRING_BYTES) throw new FormatError("A file name is over the limit of 4096 bytes.");
      entry.name = names.text(length, "utf8");
    }
  }
  facts.push(["Files", String(entries.length)]);
  return { version, type, compression, facts, entries };
}

function describeBa2(entry) {
  return `${cleanName(entry.name)}  ${formatSize(entry.unpackedSize)}${entry.compressed ? "  (compressed)" : ""}`;
}

function openBa2Entry(reader, entryName) {
  const archive = parseBa2(reader, []);
  const entry = findEntry(archive.entries, entryName, (item) => item.name ?? "");
  if (entry.compressed) {
    const method = archive.version === 3 && archive.compression === 3 ? "LZ4" : "compressed";
    throw new FormatError(`This ${method} BA2 file is not supported.`);
  }
  if (entry.unpackedSize > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  if (!reader.has(entry.offset, entry.unpackedSize)) throw new FormatError("The file data lies outside the archive.");
  return { reader: reader.slice(entry.offset, entry.unpackedSize) };
}

export const ba2Parser = {
  id: "ba2",
  title: "Bethesda BA2 archive",
  extensions: [".ba2"],
  matches(reader) {
    return safeMatch(() => reader.startsWith("BTDX"));
  },
  inspect(reader, options) {
    const notes = [];
    const archive = parseBa2(reader, notes);
    return {
      facts: archive.facts,
      lists: [pageOf("Files", archive.entries, options, describeBa2)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    return openBa2Entry(reader, entryName);
  },
};
