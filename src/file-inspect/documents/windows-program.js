// Windows PE programs and libraries: headers, sections, exports and imported DLLs.
import { FormatError } from "../reader.js";
import { formatSize, pageOf, safeMatch } from "../format.js";

const MACHINES = new Map([[0x14c, "x86"], [0x8664, "x86-64"], [0xaa64, "ARM64"], [0x1c0, "ARM"], [0x1c4, "ARMv7"], [0x200, "IA-64"]]);
const SUBSYSTEMS = new Map([[1, "Native"], [2, "Windows GUI"], [3, "Windows console"], [5, "OS/2 console"], [7, "POSIX console"],
  [9, "Windows CE"], [10, "EFI application"], [11, "EFI boot driver"], [12, "EFI runtime driver"], [13, "EFI ROM"],
  [14, "Xbox"], [16, "Windows boot"]]);

const MAX_EXPORT_NAMES = 10000;
const MAX_IMPORT_DESCRIPTORS = 1024;
const MAX_THUNKS = 10000;

function sanitize(text) {
  return String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
}

function rvaToOffset(sections, rva) {
  for (const section of sections) {
    const span = Math.max(section.virtualSize, section.sizeOfRawData);
    if (rva >= section.virtualAddress && rva < section.virtualAddress + span) {
      const delta = rva - section.virtualAddress;
      if (delta >= section.sizeOfRawData) return -1;
      return section.pointerToRawData + delta;
    }
  }
  return -1;
}

function parseHeaders(reader) {
  if (reader.size < 64 || !reader.startsWith("MZ")) throw new FormatError("This is not a Windows program.");
  const peOffset = reader.u32(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > reader.size || !reader.startsWith("PE\0\0", peOffset)) {
    throw new FormatError("The PE signature or header offset is damaged.");
  }
  const machine = reader.u16(peOffset + 4);
  const numberOfSections = reader.u16(peOffset + 6);
  const timestamp = reader.u32(peOffset + 8);
  const optionalSize = reader.u16(peOffset + 20);
  const characteristics = reader.u16(peOffset + 22);
  const optionalOffset = peOffset + 24;
  if (optionalSize < 2 || optionalOffset + optionalSize > reader.size) throw new FormatError("The PE optional header is damaged.");
  const magic = reader.u16(optionalOffset);
  if (magic !== 0x10b && magic !== 0x20b) throw new FormatError("The PE optional header has an unknown format.");
  const is64 = magic === 0x20b;
  if (optionalSize < (is64 ? 112 : 96)) throw new FormatError("The PE optional header is too short.");
  const subsystem = reader.u16(optionalOffset + 68);
  const directoriesOffset = optionalOffset + (is64 ? 112 : 96);
  const declaredDirectories = reader.u32(optionalOffset + (is64 ? 108 : 92));
  const room = Math.max(0, Math.floor((optionalOffset + optionalSize - directoriesOffset) / 8));
  const directoryCount = Math.min(declaredDirectories, room, 16);
  const directories = [];
  for (let index = 0; index < directoryCount; index += 1) {
    directories.push({ rva: reader.u32(directoriesOffset + index * 8), size: reader.u32(directoriesOffset + index * 8 + 4) });
  }
  if (numberOfSections > 512) throw new FormatError("The PE file has too many sections.");
  const sectionTable = optionalOffset + optionalSize;
  if (sectionTable + numberOfSections * 40 > reader.size) throw new FormatError("The PE section table is cut off.");
  const sections = [];
  for (let index = 0; index < numberOfSections; index += 1) {
    const at = sectionTable + index * 40;
    const nameBytes = reader.bytes(at, 8);
    const end = nameBytes.indexOf(0);
    sections.push({
      name: sanitize(nameBytes.toString("latin1", 0, end === -1 ? 8 : end)),
      virtualSize: reader.u32(at + 8),
      virtualAddress: reader.u32(at + 12),
      sizeOfRawData: reader.u32(at + 16),
      pointerToRawData: reader.u32(at + 20),
    });
  }
  return { machine, timestamp, characteristics, subsystem, is64, directories, sections };
}

function readExportNames(reader, header, notes) {
  const directory = header.directories[0];
  if (!directory || directory.rva === 0 || directory.size === 0) return [];
  const offset = rvaToOffset(header.sections, directory.rva);
  if (offset < 0 || offset + 40 > reader.size) return [];
  const numberOfNames = reader.u32(offset + 24);
  const namesRva = reader.u32(offset + 32);
  if (numberOfNames === 0 || namesRva === 0) return [];
  const arrayOffset = rvaToOffset(header.sections, namesRva);
  if (arrayOffset < 0) return [];
  const count = Math.min(numberOfNames, MAX_EXPORT_NAMES);
  if (numberOfNames > MAX_EXPORT_NAMES) notes.push(`Only the first ${MAX_EXPORT_NAMES} exported names are read.`);
  const names = [];
  for (let index = 0; index < count; index += 1) {
    const entryOffset = arrayOffset + index * 4;
    if (entryOffset + 4 > reader.size) throw new FormatError("The PE export name table is cut off.");
    const nameOffset = rvaToOffset(header.sections, reader.u32(entryOffset));
    if (nameOffset < 0) throw new FormatError("A PE export name points outside the file.");
    names.push(sanitize(reader.cString(nameOffset, 1024, "latin1").text));
  }
  return names;
}

function readImports(reader, header, notes) {
  const directory = header.directories[1];
  if (!directory || directory.rva === 0 || directory.size === 0) return [];
  const offset = rvaToOffset(header.sections, directory.rva);
  if (offset < 0) throw new FormatError("The PE import directory points outside the file.");
  const imports = [];
  // A descriptor of zeros ends the list.
  for (let index = 0; ; index += 1) {
    const at = offset + index * 20;
    if (at + 20 > reader.size) break;
    if (index === MAX_IMPORT_DESCRIPTORS) {
      notes.push(`Only the first ${MAX_IMPORT_DESCRIPTORS} imported DLLs are read.`);
      break;
    }
    const originalFirstThunk = reader.u32(at);
    const nameRva = reader.u32(at + 12);
    const firstThunk = reader.u32(at + 16);
    if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;
    if (nameRva === 0) continue;
    const nameOffset = rvaToOffset(header.sections, nameRva);
    if (nameOffset < 0) throw new FormatError("A PE import name points outside the file.");
    const dll = sanitize(reader.cString(nameOffset, 1024, "latin1").text);
    const thunkRva = originalFirstThunk || firstThunk;
    let functionCount = 0;
    if (thunkRva !== 0) {
      const thunkOffset = rvaToOffset(header.sections, thunkRva);
      if (thunkOffset >= 0) {
        const step = header.is64 ? 8 : 4;
        for (let thunk = 0; thunk < MAX_THUNKS; thunk += 1) {
          const thunkAt = thunkOffset + thunk * step;
          if (thunkAt + step > reader.size) break;
          const value = header.is64 ? reader.bytes(thunkAt, 8).readBigUInt64LE(0) : BigInt(reader.u32(thunkAt));
          if (value === 0n) break;
          functionCount += 1;
        }
      }
    }
    imports.push({ dll, functionCount });
  }
  return imports;
}

function formatTimestamp(seconds) {
  if (seconds === 0) return "not set";
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${date.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export const peParser = {
  id: "pe",
  title: "Windows PE program",
  extensions: [".exe", ".dll", ".sys", ".node"],

  matches(reader) {
    return safeMatch(() => {
      if (reader.size < 64 || !reader.startsWith("MZ")) return false;
      const peOffset = reader.u32(0x3c);
      return peOffset >= 0x40 && peOffset + 4 <= reader.size && reader.startsWith("PE\0\0", peOffset);
    });
  },

  inspect(reader, options) {
    const header = parseHeaders(reader);
    const notes = [];
    const exportNames = readExportNames(reader, header, notes);
    const imports = readImports(reader, header, notes);
    const kind = (header.characteristics & 0x2000) !== 0 ? "library" : "program";
    const machineName = MACHINES.get(header.machine) ?? "unknown";
    const subsystemName = SUBSYSTEMS.get(header.subsystem) ?? "unknown";
    return {
      facts: [
        ["Machine", `${machineName} (0x${header.machine.toString(16)})`],
        ["Bitness", header.is64 ? "64-bit" : "32-bit"],
        ["Kind", kind],
        ["Subsystem", `${subsystemName} (${header.subsystem})`],
        ["Timestamp", formatTimestamp(header.timestamp)],
        ["Sections", String(header.sections.length)],
        ["Exports", String(exportNames.length)],
        ["Imports", String(imports.length)],
      ],
      lists: [
        pageOf("Sections", header.sections, options, (section) => `${section.name || "(unnamed)"}  ${formatSize(section.sizeOfRawData)}  at 0x${section.virtualAddress.toString(16).padStart(8, "0")}`),
        pageOf("Exported names", exportNames, options, String),
        pageOf("Imported DLLs", imports, options, (entry) => `${entry.dll}  ${entry.functionCount} ${entry.functionCount === 1 ? "function" : "functions"}`),
      ],
      notes,
    };
  },
};