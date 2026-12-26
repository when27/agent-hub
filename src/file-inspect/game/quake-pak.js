// Quake PAK archives: 12-byte header and 64-byte directory entries.
import { FormatError } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, pageOf, safeMatch } from "../format.js";
import { boundedCount, tableReader } from "./common.js";

const HEADER_BYTES = 12;
const ENTRY_BYTES = 64;
const NAME_BYTES = 56;

function readDirectory(reader, notes) {
  if (!reader.startsWith("PACK")) throw new FormatError("The file does not start with the Quake PAK signature.");
  if (reader.size < HEADER_BYTES) throw new FormatError("The file is too short for a Quake PAK header.");
  const directoryOffset = reader.u32(4);
  const directoryLength = reader.u32(8);
  if (directoryLength % ENTRY_BYTES !== 0) throw new FormatError("The PAK directory length is not a multiple of 64 bytes.");
  const declared = directoryLength / ENTRY_BYTES;
  const count = boundedCount(declared, ENTRY_BYTES, reader.size - directoryOffset, notes);
  const table = tableReader(reader, directoryOffset, count * ENTRY_BYTES);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const at = index * ENTRY_BYTES;
    const name = table.text(at, NAME_BYTES, "latin1");
    const offset = table.u32(at + 56);
    const length = table.u32(at + 60);
    if (!reader.has(offset, length)) throw new FormatError("A PAK entry lies outside the file.");
    entries.push({ name, offset, length });
  }
  return { entries, directoryOffset, directoryLength };
}

function describe(entry) {
  return `${cleanName(entry.name)}  ${formatSize(entry.length)}`;
}

export const quakePakParser = {
  id: "quake-pak",
  title: "Quake PAK archive",
  extensions: [".pak"],
  matches(reader) {
    return safeMatch(() => reader.startsWith("PACK"));
  },
  inspect(reader, options) {
    const notes = [];
    const { entries } = readDirectory(reader, notes);
    return {
      facts: [["Format", "Quake PAK"], ["Files", String(entries.length)]],
      lists: [pageOf("Files", entries, options, describe)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    const { entries } = readDirectory(reader, []);
    const entry = findEntry(entries, entryName, (item) => item.name);
    if (entry.length > MAX_ENTRY_BYTES) throw new FormatError(`The file is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
    if (!reader.has(entry.offset, entry.length)) throw new FormatError("The file entry lies outside the archive.");
    return { reader: reader.slice(entry.offset, entry.length) };
  },
};
