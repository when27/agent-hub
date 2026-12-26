// Doom WAD archives: IWAD/PWAD header and 16-byte directory entries with repeated lump names.
import { FormatError } from "../reader.js";
import { MAX_ENTRY_BYTES, cleanName, findEntry, formatSize, pageOf, safeMatch } from "../format.js";
import { boundedCount, tableReader } from "./common.js";

const HEADER_BYTES = 12;
const ENTRY_BYTES = 16;
const NAME_BYTES = 8;

function readDirectory(reader, notes) {
  if (!reader.startsWith("IWAD") && !reader.startsWith("PWAD")) {
    throw new FormatError("The file does not start with the Doom WAD signature.");
  }
  if (reader.size < HEADER_BYTES) throw new FormatError("The file is too short for a WAD header.");
  const type = reader.startsWith("IWAD") ? "IWAD" : "PWAD";
  const declared = reader.u32(4);
  const directoryOffset = reader.u32(8);
  const count = boundedCount(declared, ENTRY_BYTES, reader.size - directoryOffset, notes);
  const table = tableReader(reader, directoryOffset, count * ENTRY_BYTES);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const at = index * ENTRY_BYTES;
    const offset = table.u32(at);
    const size = table.u32(at + 4);
    const name = table.text(at + 8, NAME_BYTES, "latin1");
    if (size > 0 && !reader.has(offset, size)) throw new FormatError("A WAD lump lies outside the file.");
    entries.push({ index, name, offset, size });
  }
  return { type, entries, directoryOffset };
}

function describe(entry) {
  return `${cleanName(entry.name)}  ${formatSize(entry.size)}  #${entry.index}`;
}

function openLump(reader, entry) {
  if (entry.size > MAX_ENTRY_BYTES) throw new FormatError(`The lump is over the limit of ${formatSize(MAX_ENTRY_BYTES)}.`);
  if (!reader.has(entry.offset, entry.size)) throw new FormatError("The lump lies outside the archive.");
  return { reader: reader.slice(entry.offset, entry.size) };
}

export const doomWadParser = {
  id: "doom-wad",
  title: "Doom WAD archive",
  extensions: [".wad"],
  matches(reader) {
    return safeMatch(() => reader.startsWith("IWAD") || reader.startsWith("PWAD"));
  },
  inspect(reader, options) {
    const notes = [];
    const { type, entries } = readDirectory(reader, notes);
    return {
      facts: [["Format", "Doom WAD"], ["Type", type], ["Lumps", String(entries.length)]],
      lists: [pageOf("Lumps", entries, options, describe)],
      notes,
    };
  },
  openEntry(reader, entryName) {
    const { entries } = readDirectory(reader, []);
    const text = String(entryName);
    const byIndex = /^#(\d+)$/.exec(text);
    if (byIndex) {
      const index = Number(byIndex[1]);
      if (!Number.isSafeInteger(index) || index < 0 || index >= entries.length) {
        throw new FormatError(`There is no lump with index ${byIndex[1]}.`);
      }
      return openLump(reader, entries[index]);
    }
    return openLump(reader, findEntry(entries, text, (entry) => entry.name));
  },
};
