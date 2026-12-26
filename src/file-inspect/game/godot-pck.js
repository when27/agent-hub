// Godot PCK packs, standalone or embedded at the end of a program.
import { FormatError } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, pageOf, safeMatch } from "../format.js";
import { MAX_STRING_BYTES, boundedCount, chunkedReader } from "./common.js";

const MAGIC = "GDPC";

function packStartOf(reader) {
  if (reader.startsWith(MAGIC, 0)) return 0;
  if (reader.size >= 12 && reader.startsWith(MAGIC, reader.size - 4)) {
    const packSize = reader.u64(reader.size - 12);
    const start = reader.size - 12 - packSize;
    if (reader.has(start, 4) && reader.startsWith(MAGIC, start)) return start;
  }
  throw new FormatError("The file does not contain a Godot pack.");
}

function parsePack(reader, notes) {
  const packStart = packStartOf(reader);
  const version = reader.u32(packStart + 4);
  if (version < 1 || version > 3) throw new FormatError(`Godot pack version ${version} is not supported.`);
  const engineVersion = `${reader.u32(packStart + 8)}.${reader.u32(packStart + 12)}.${reader.u32(packStart + 16)}`;
  let packFlags = 0;
  let fileBase = 0;
  let declared = 0;
  let entriesStart = 0;
  if (version === 1) {
    if (!reader.has(packStart, 88)) throw new FormatError("The file is too short for a Godot version 1 header.");
    declared = reader.u32(packStart + 84);
    entriesStart = packStart + 88;
  } else if (version === 2) {
    if (!reader.has(packStart, 100)) throw new FormatError("The file is too short for a Godot version 2 header.");
    packFlags = reader.u32(packStart + 20);
    fileBase = reader.u64(packStart + 24);
    declared = reader.u32(packStart + 96);
    entriesStart = packStart + 100;
  } else {
    if (!reader.has(packStart, 40)) throw new FormatError("The file is too short for a Godot version 3 header.");
    packFlags = reader.u32(packStart + 20);
    fileBase = reader.u64(packStart + 24);
    const directoryOffset = reader.u64(packStart + 32);
    const directoryStart = packStart + directoryOffset;
    if (!reader.has(directoryStart, 4)) throw new FormatError("The Godot pack directory lies outside the file.");
    if ((packFlags & 1) === 0) declared = reader.u32(directoryStart);
    entriesStart = directoryStart + 4;
  }
  const encryptedDirectory = (packFlags & 1) !== 0;
  if (encryptedDirectory) {
    notes.push("The directory is encrypted, so the file names cannot be read.");
    return { packStart, version, engineVersion, packFlags, fileBase, entries: [], encryptedDirectory, embedded: packStart !== 0 };
  }
  if (packStart !== 0) notes.push(`The pack is embedded at offset ${packStart}.`);
  if ((packFlags & 4) !== 0) notes.push("This pack is a sparse bundle.");
  if (!reader.has(entriesStart, 0)) throw new FormatError("The Godot pack directory lies outside the file.");
  const minEntryBytes = 4 + 8 + 8 + 16 + (version >= 2 ? 4 : 0);
  const count = boundedCount(declared, minEntryBytes, reader.size - entriesStart, notes);
  const cursor = chunkedReader(reader, entriesStart, reader.size);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const pathLength = cursor.u32();
    if (pathLength > MAX_STRING_BYTES) throw new FormatError("A file name is over the limit of 4096 bytes.");
    const name = cursor.text(pathLength, "utf8");
    const offset = cursor.u64();
    const size = cursor.u64();
    cursor.bytes(16);
    const flags = version >= 2 ? cursor.u32() : 0;
    let position;
    if (version === 1) position = offset;
    else if (version === 2) position = (packFlags & 2) !== 0 ? packStart + fileBase + offset : fileBase + offset;
    else position = packStart + fileBase + offset;
    const encrypted = (flags & 1) !== 0;
    const removed = (flags & 2) !== 0;
    if (!removed && size > 0 && !reader.has(position, size)) {
      throw new FormatError("A file in the pack lies outside the file.");
    }
    entries.push({ name, offset, size, flags, encrypted, removed, position });
  }
  return { packStart, version, engineVersion, packFlags, fileBase, entries, encryptedDirectory, embedded: packStart !== 0 };
}

function describe(entry) {
  const marks = [];
  if (entry.encrypted) marks.push("encrypted");
  if (entry.removed) marks.push("removed");
  return `${cleanName(entry.name)}  ${formatSize(entry.size)}${marks.length ? `  (${marks.join(", ")})` : ""}`;
}

function factsOf(pack) {
  const facts = [["Pack format", String(pack.version)], ["Engine version", pack.engineVersion]];
  if (pack.version >= 2) facts.push(["Pack flags", String(pack.packFlags)]);
  facts.push(["Files", pack.encryptedDirectory ? "unknown" : String(pack.entries.length)]);
  return facts;
}

function openPackEntry(reader, entryName) {
  const pack = parsePack(reader, []);
  if (pack.encryptedDirectory) throw new FormatError("The directory is encrypted, so its files cannot be opened.");
  const entry = findEntry(pack.entries, entryName, (item) => item.name);
  if (entry.removed) throw new FormatError("This file is marked as removed.");
  if (entry.encrypted) throw new FormatError("This file is encrypted and cannot be read.");
  if (entry.size > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  if (!reader.has(entry.position, entry.size)) throw new FormatError("The file lies outside the pack.");
  return { reader: reader.slice(entry.position, entry.size) };
}

export const godotPckParser = {
  id: "godot-pck",
  title: "Godot PCK pack",
  extensions: [".pck"],
  matches(reader) {
    return safeMatch(() => packStartOf(reader) >= 0);
  },
  inspect(reader, options) {
    const notes = [];
    const pack = parsePack(reader, notes);
    return {
      facts: factsOf(pack),
      lists: [pageOf("Files", pack.entries, options, describe)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    return openPackEntry(reader, entryName);
  },
};
