// Linux ELF programs and libraries: class, byte order, machine, interpreter and needed libraries.
import { safeMatch } from "../format.js";
import { FormatError } from "../reader.js";

const MACHINES = new Map([[2, "SPARC"], [3, "x86"], [8, "MIPS"], [20, "PowerPC"], [21, "PowerPC64"], [40, "ARM"], [62, "x86-64"], [183, "AArch64"], [243, "RISC-V"]]);
const TYPES = new Map([[1, "relocatable"], [2, "executable"], [3, "shared object"], [4, "core"]]);

const MAX_PROGRAM_HEADERS = 2048;
const MAX_DYNAMIC_ENTRIES = 4096;
const MAX_NEEDED = 4096;

function word(reader, offset, is64, endian) {
  return is64 ? reader.u64(offset, endian) : reader.u32(offset, endian);
}

function sanitize(text) {
  return String(text).replace(/[\u0000-\u001f\u007f]/g, "?");
}

function vaddrToOffset(segments, vaddr) {
  for (const segment of segments) {
    if (vaddr >= segment.vaddr && vaddr < segment.vaddr + segment.filesz) return segment.offset + (vaddr - segment.vaddr);
  }
  return -1;
}

export const elfParser = {
  id: "elf",
  title: "ELF program",
  extensions: [".so", ".elf", ".o"],

  matches(reader) {
    return safeMatch(() => reader.startsWith([0x7f, 0x45, 0x4c, 0x46]));
  },

  inspect(reader, options) {
    if (reader.size < 52 || !reader.startsWith([0x7f, 0x45, 0x4c, 0x46])) throw new FormatError("This is not an ELF file.");
    const classByte = reader.u8(4);
    if (classByte !== 1 && classByte !== 2) throw new FormatError("The ELF class is unknown.");
    const data = reader.u8(5);
    if (data !== 1 && data !== 2) throw new FormatError("The ELF byte order is unknown.");
    const is64 = classByte === 2;
    const endian = data === 2 ? "big" : "little";
    if (is64 && reader.size < 64) throw new FormatError("The ELF header is cut off.");
    const type = reader.u16(16, endian);
    const machine = reader.u16(18, endian);
    const phoff = is64 ? word(reader, 32, true, endian) : reader.u32(28, endian);
    const phentsize = reader.u16(is64 ? 54 : 42, endian);
    const phnum = reader.u16(is64 ? 56 : 44, endian);
    const minimumEntry = is64 ? 56 : 32;
    if (phnum > MAX_PROGRAM_HEADERS) throw new FormatError("The ELF file has too many program headers.");
    if (phnum > 0) {
      if (phentsize < minimumEntry) throw new FormatError("The ELF program header size is damaged.");
      if (!reader.has(phoff, phnum * phentsize)) throw new FormatError("The ELF program header table is cut off.");
    }
    const segments = [];
    const dynamicHeaders = [];
    let interpreter = null;
    for (let index = 0; index < phnum; index += 1) {
      const at = phoff + index * phentsize;
      const pType = reader.u32(at, endian);
      const offset = is64 ? word(reader, at + 8, true, endian) : reader.u32(at + 4, endian);
      const vaddr = is64 ? word(reader, at + 16, true, endian) : reader.u32(at + 8, endian);
      const filesz = is64 ? word(reader, at + 32, true, endian) : reader.u32(at + 16, endian);
      if (!reader.has(offset, filesz)) throw new FormatError("An ELF segment lies outside the file.");
      if (pType === 1) segments.push({ offset, vaddr, filesz });
      else if (pType === 2) dynamicHeaders.push({ offset, filesz });
      else if (pType === 3 && interpreter === null) {
        const length = Math.min(filesz, 1024);
        interpreter = sanitize(reader.bytes(offset, length).toString("utf8").replace(/\0.*$/, ""));
      }
    }
    const neededOffsets = [];
    let stringTableOffset = -1;
    let stringTableSize = 0;
    for (const dynamic of dynamicHeaders) {
      const entrySize = is64 ? 16 : 8;
      const count = Math.min(MAX_DYNAMIC_ENTRIES, Math.floor(dynamic.filesz / entrySize));
      for (let index = 0; index < count; index += 1) {
        const at = dynamic.offset + index * entrySize;
        const tag = is64 ? word(reader, at, true, endian) : reader.i32(at, endian);
        const value = is64 ? word(reader, at + 8, true, endian) : reader.u32(at + 4, endian);
        if (tag === 0) break;
        if (tag === 1 && neededOffsets.length < MAX_NEEDED) neededOffsets.push(value);
        else if (tag === 5) stringTableOffset = vaddrToOffset(segments, value);
        else if (tag === 10) stringTableSize = value;
      }
    }
    const needed = [];
    if (neededOffsets.length > 0) {
      if (stringTableOffset < 0) throw new FormatError("The ELF dynamic string table is missing.");
      for (const offset of neededOffsets) {
        if (!Number.isSafeInteger(offset) || offset < 0) throw new FormatError("An ELF library name offset is damaged.");
        if (stringTableSize > 0 && offset >= stringTableSize) throw new FormatError("An ELF library name points outside the string table.");
        needed.push(sanitize(reader.cString(stringTableOffset + offset, 4096, "utf8").text));
      }
    }
    return {
      facts: [
        ["Class", is64 ? "ELF64" : "ELF32"],
        ["Byte order", endian === "big" ? "big endian" : "little endian"],
        ["Machine", MACHINES.get(machine) ?? `unknown (${machine})`],
        ["Type", TYPES.get(type) ?? `unknown (${type})`],
        ["Interpreter", interpreter || "(none)"],
        ["Needed libraries", String(needed.length)],
      ],
      lists: [{ heading: "Needed libraries", total: needed.length, rows: needed.slice(options.offset, options.offset + options.limit) }],
      notes: [],
    };
  },
};
