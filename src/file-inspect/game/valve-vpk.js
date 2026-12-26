// Valve VPK directory archives: nested extension/path/name tree and preload bytes.
import { bufferReader, FormatError } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, pageOf, safeMatch } from "../format.js";
import { MAX_ENTRIES, MAX_STRING_BYTES, joinPath, tableReader } from "./common.js";

const SIGNATURE = 0x55aa1234;

function vpkString(tree, state) {
  const { text, next } = tree.cString(state.pos, MAX_STRING_BYTES, "utf8");
  state.pos = next;
  return text;
}

function parseVpk(reader, notes) {
  if (!reader.has(0, 12) || reader.u32(0) !== SIGNATURE) throw new FormatError("The file does not start with the VPK signature.");
  const version = reader.u32(4);
  if (version !== 1 && version !== 2) throw new FormatError(`VPK version ${version} is not supported.`);
  const headerBytes = version === 2 ? 28 : 12;
  if (!reader.has(0, headerBytes)) throw new FormatError("The file is too short for a VPK header.");
  const treeSize = reader.u32(8);
  if (!reader.has(headerBytes, treeSize)) throw new FormatError("The VPK directory tree lies outside the file.");
  const tree = tableReader(reader, headerBytes, treeSize);
  const state = { pos: 0 };
  const entries = [];
  let capped = false;
  while (!capped) {
    const rawExtension = vpkString(tree, state);
    if (rawExtension === "") break;
    const extension = rawExtension === " " ? "" : rawExtension;
    for (;;) {
      const rawPath = vpkString(tree, state);
      if (rawPath === "") break;
      const path = rawPath === " " ? "" : rawPath;
      for (;;) {
        const rawName = vpkString(tree, state);
        if (rawName === "") break;
        const name = rawName === " " ? "" : rawName;
        if (entries.length >= MAX_ENTRIES) {
          notes.push(`Only the first ${MAX_ENTRIES} entries are listed.`);
          capped = true;
          break;
        }
        if (!tree.has(state.pos, 18)) throw new FormatError("A VPK directory entry is shorter than its record.");
        tree.u32(state.pos);
        const preloadBytes = tree.u16(state.pos + 4);
        const archiveIndex = tree.u16(state.pos + 6);
        const offset = tree.u32(state.pos + 8);
        const length = tree.u32(state.pos + 12);
        const terminator = tree.u16(state.pos + 16);
        if (terminator !== 0xffff) throw new FormatError("A VPK directory entry has no terminator.");
        state.pos += 18;
        if (!tree.has(state.pos, preloadBytes)) throw new FormatError("A VPK preload field lies outside the directory tree.");
        const preloadOffset = headerBytes + state.pos;
        state.pos += preloadBytes;
        const fileName = extension ? `${name}.${extension}` : name;
        if (archiveIndex === 0x7fff && length > 0 && !reader.has(headerBytes + treeSize + offset, length)) {
          throw new FormatError("The file data lies outside the archive.");
        }
        entries.push({
          name: joinPath(path, fileName),
          preloadOffset,
          preloadLength: preloadBytes,
          archiveIndex,
          offset,
          length,
          size: preloadBytes + length,
        });
      }
      if (capped) break;
    }
  }
  return { version, headerBytes, treeSize, entries };
}

function describe(entry) {
  const archive = entry.archiveIndex === 0x7fff ? "" : `  (archive ${entry.archiveIndex})`;
  return `${cleanName(entry.name)}  ${formatSize(entry.size)}${archive}`;
}

function openVpkEntry(reader, archive, entry) {
  if (entry.archiveIndex !== 0x7fff) {
    const number = String(entry.archiveIndex).padStart(3, "0");
    throw new FormatError(`The data is in another file of this set, whose name ends in "_${number}.vpk". Only the directory file is read.`);
  }
  if (entry.size > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  const preload = entry.preloadLength > 0 ? reader.bytes(entry.preloadOffset, entry.preloadLength) : Buffer.alloc(0);
  const dataOffset = archive.headerBytes + archive.treeSize + entry.offset;
  if (!reader.has(dataOffset, entry.length)) throw new FormatError("The file data lies outside the archive.");
  const data = entry.length > 0 ? reader.bytes(dataOffset, entry.length) : Buffer.alloc(0);
  return { reader: bufferReader(Buffer.concat([preload, data], entry.size)) };
}

export const valveVpkParser = {
  id: "vpk",
  title: "Valve VPK archive",
  extensions: [".vpk"],
  matches(reader) {
    return safeMatch(() => reader.u32(0) === SIGNATURE);
  },
  inspect(reader, options) {
    const notes = [];
    const archive = parseVpk(reader, notes);
    return {
      facts: [["Format", "Valve VPK"], ["Version", String(archive.version)], ["Files", String(archive.entries.length)]],
      lists: [pageOf("Files", archive.entries, options, describe)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    const archive = parseVpk(reader, []);
    const entry = findEntry(archive.entries, entryName, (item) => item.name);
    return openVpkEntry(reader, archive, entry);
  },
};
