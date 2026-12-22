// Picture formats: PNG (with APNG), JPEG, GIF, BMP, WebP, ICO, TGA and PSD. EXIF text is never shown.
import { safeMatch } from "../format.js";
import { FormatError } from "../reader.js";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const BMP_DIB_SIZES = new Set([12, 40, 52, 56, 108, 124]);
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const PSD_MODES = new Map([[0, "bitmap"], [1, "grayscale"], [2, "indexed"], [3, "RGB"], [4, "CMYK"], [7, "multichannel"], [8, "duotone"], [9, "Lab"]]);

function skipSubBlocks(reader, offset) {
  for (let count = 0; count < 100000; count += 1) {
    if (offset >= reader.size) throw new FormatError("A GIF block is cut off.");
    const size = reader.u8(offset);
    offset += 1 + size;
    if (size === 0) return offset;
    if (offset > reader.size) throw new FormatError("A GIF block is cut off.");
  }
  throw new FormatError("A GIF has too many sub-blocks.");
}

function parsePng(reader) {
  if (reader.size < 33 || !reader.startsWith(PNG_SIGNATURE)) throw new FormatError("The PNG header is damaged.");
  if (reader.u32(8, "big") !== 13 || !reader.startsWith("IHDR", 12)) throw new FormatError("The PNG has no valid IHDR chunk.");
  const width = reader.u32(16, "big");
  const height = reader.u32(20, "big");
  const depth = reader.u8(24);
  const colorType = reader.u8(25);
  const colorNames = new Map([[0, "grayscale"], [2, "RGB"], [3, "palette"], [4, "grayscale with alpha"], [6, "RGBA"]]);
  const facts = [
    ["Format", "PNG"],
    ["Size", `${width} x ${height} pixels`],
    ["Color depth", `${depth}-bit`],
    ["Color type", colorNames.get(colorType) ?? `unknown (${colorType})`],
  ];
  let frames = null;
  let hasExif = false;
  let offset = 8;
  for (let chunks = 0; chunks < 100000 && offset + 12 <= reader.size; chunks += 1) {
    const length = reader.u32(offset, "big");
    const type = reader.bytes(offset + 4, 4).toString("latin1");
    const dataOffset = offset + 8;
    if (length > reader.size || dataOffset + length + 4 > reader.size) throw new FormatError("A PNG chunk is cut off.");
    if (type === "acTL" && length >= 8) frames = reader.u32(dataOffset, "big");
    else if (type === "eXIf") hasExif = true;
    else if (type === "IEND") break;
    offset = dataOffset + length + 4;
  }
  if (frames !== null) facts.push(["Frames", String(frames)]);
  if (hasExif) facts.push(["EXIF", "has EXIF data"]);
  return { facts, lists: [], notes: [] };
}

function parseJpeg(reader) {
  const facts = [];
  let width = null;
  let height = null;
  let depth = null;
  let components = null;
  let hasExif = false;
  let offset = 2;
  for (let segments = 0; segments < 4096; segments += 1) {
    if (offset + 2 > reader.size) throw new FormatError("The JPEG ends before its image header.");
    if (reader.u8(offset) !== 0xff) throw new FormatError("A JPEG marker is damaged.");
    let marker = reader.u8(offset + 1);
    while (marker === 0xff) {
      offset += 1;
      if (offset + 2 > reader.size) throw new FormatError("A JPEG marker is cut off.");
      marker = reader.u8(offset + 1);
    }
    offset += 2;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > reader.size) throw new FormatError("A JPEG segment is cut off.");
    const length = reader.u16(offset, "big");
    if (length < 2 || offset + length > reader.size) throw new FormatError("A JPEG segment is cut off.");
    const dataOffset = offset + 2;
    if (marker === 0xe1 && length >= 8 && reader.bytes(dataOffset, 6).toString("latin1") === "Exif\0\0") hasExif = true;
    if (SOF_MARKERS.has(marker) && length >= 8) {
      depth = reader.u8(dataOffset);
      height = reader.u16(dataOffset + 1, "big");
      width = reader.u16(dataOffset + 3, "big");
      components = reader.u8(dataOffset + 5);
    }
    offset += length;
  }
  if (width === null || height === null) throw new FormatError("The JPEG has no image size header.");
  facts.push(["Format", "JPEG"], ["Size", `${width} x ${height} pixels`]);
  if (depth !== null) facts.push(["Color depth", `${depth}-bit`]);
  if (components !== null) facts.push(["Components", String(components)]);
  if (hasExif) facts.push(["EXIF", "has EXIF data"]);
  return { facts, lists: [], notes: [] };
}

function parseGif(reader) {
  if (reader.size < 13) throw new FormatError("The GIF file is too short.");
  const width = reader.u16(6);
  const height = reader.u16(8);
  const packed = reader.u8(10);
  let offset = 13;
  if (packed & 0x80) offset += 3 * (1 << ((packed & 0x07) + 1));
  let frames = 0;
  for (let blocks = 0; blocks < 200000 && offset < reader.size; blocks += 1) {
    const block = reader.u8(offset);
    if (block === 0x3b) break;
    if (block === 0x2c) {
      if (offset + 10 > reader.size) throw new FormatError("A GIF image descriptor is cut off.");
      const localPacked = reader.u8(offset + 9);
      offset += 10;
      if (localPacked & 0x80) offset += 3 * (1 << ((localPacked & 0x07) + 1));
      if (offset >= reader.size) throw new FormatError("A GIF image block is cut off.");
      offset += 1;
      offset = skipSubBlocks(reader, offset);
      frames += 1;
    } else if (block === 0x21) {
      if (offset + 2 > reader.size) throw new FormatError("A GIF extension is cut off.");
      offset = skipSubBlocks(reader, offset + 2);
    } else if (block === 0x00) {
      offset += 1;
    } else {
      throw new FormatError("The GIF has a damaged block.");
    }
  }
  return {
    facts: [
      ["Format", "GIF"],
      ["Size", `${width} x ${height} pixels`],
      ["Frames", String(frames)],
      ["Animated", frames > 1 ? "yes" : "no"],
    ],
    lists: [],
    notes: [],
  };
}

function parseBmp(reader) {
  if (reader.size < 18) throw new FormatError("The BMP file is too short.");
  const dibSize = reader.u32(14);
  if (!BMP_DIB_SIZES.has(dibSize)) throw new FormatError("The BMP header format is unknown.");
  let width;
  let height;
  let bits;
  if (dibSize === 12) {
    if (reader.size < 26) throw new FormatError("The BMP header is cut off.");
    width = reader.u16(18);
    height = reader.u16(20);
    bits = reader.u16(24);
  } else {
    if (reader.size < 30) throw new FormatError("The BMP header is cut off.");
    width = reader.i32(18);
    height = Math.abs(reader.i32(22));
    bits = reader.u16(28);
  }
  return {
    facts: [["Format", "BMP"], ["Size", `${width} x ${height} pixels`], ["Color depth", `${bits}-bit`]],
    lists: [],
    notes: [],
  };
}

function parseWebp(reader) {
  let offset = 12;
  let width = null;
  let height = null;
  let frames = null;
  let animated = false;
  let hasAlpha = false;
  for (let chunks = 0; chunks < 100000 && offset + 8 <= reader.size; chunks += 1) {
    const type = reader.bytes(offset, 4).toString("latin1");
    const size = reader.u32(offset + 4);
    const dataOffset = offset + 8;
    if (size > reader.size || dataOffset + size > reader.size) throw new FormatError("A WebP chunk is cut off.");
    if (type === "VP8X" && size >= 10) {
      const flags = reader.u8(dataOffset);
      hasAlpha = (flags & 0x10) !== 0;
      animated = (flags & 0x02) !== 0;
      width = 1 + (reader.u8(dataOffset + 4) | (reader.u8(dataOffset + 5) << 8) | (reader.u8(dataOffset + 6) << 16));
      height = 1 + (reader.u8(dataOffset + 7) | (reader.u8(dataOffset + 8) << 8) | (reader.u8(dataOffset + 9) << 16));
      if (animated) frames = 0;
    } else if (type === "VP8 " && size >= 10) {
      if (reader.u8(dataOffset + 3) !== 0x9d || reader.u8(dataOffset + 4) !== 0x01 || reader.u8(dataOffset + 5) !== 0x2a) {
        throw new FormatError("The WebP VP8 start code is damaged.");
      }
      if (width === null) width = reader.u16(dataOffset + 6) & 0x3fff;
      if (height === null) height = reader.u16(dataOffset + 8) & 0x3fff;
    } else if (type === "VP8L" && size >= 5) {
      if (reader.u8(dataOffset) !== 0x2f) throw new FormatError("The WebP VP8L signature is damaged.");
      const bits = reader.u32(dataOffset + 1);
      if (width === null) width = (bits & 0x3fff) + 1;
      if (height === null) height = ((bits >>> 14) & 0x3fff) + 1;
    } else if (type === "ANMF") {
      if (frames === null) frames = 0;
      frames += 1;
    }
    offset = dataOffset + size + (size % 2);
  }
  if (width === null || height === null) throw new FormatError("The WebP image size is missing.");
  const facts = [["Format", "WebP"], ["Size", `${width} x ${height} pixels`]];
  if (frames !== null && (animated || frames > 1)) facts.push(["Frames", String(frames)]);
  if (hasAlpha) facts.push(["Alpha", "yes"]);
  return { facts, lists: [], notes: [] };
}

function parseIco(reader) {
  if (reader.size < 6) throw new FormatError("The ICO file is too short.");
  const type = reader.u16(2);
  if (type !== 1 && type !== 2) throw new FormatError("The ICO type is unknown.");
  const count = reader.u16(4);
  if (count === 0 || 6 + count * 16 > reader.size) throw new FormatError("The ICO directory is damaged.");
  let best = null;
  const limit = Math.min(count, 256);
  for (let index = 0; index < limit; index += 1) {
    const at = 6 + index * 16;
    const width = reader.u8(at) || 256;
    const height = reader.u8(at + 1) || 256;
    const bits = reader.u16(at + 6);
    if (!best || width * height > best.width * best.height) best = { width, height, bits };
  }
  return {
    facts: [
      ["Format", type === 1 ? "ICO icon" : "ICO cursor"],
      ["Images", String(count)],
      ["Size", `${best.width} x ${best.height} pixels`],
      ["Color depth", `${best.bits}-bit`],
    ],
    lists: [],
    notes: [],
  };
}

function parseTga(reader) {
  if (reader.size < 18) throw new FormatError("The TGA file is too short.");
  const width = reader.u16(12);
  const height = reader.u16(14);
  const bits = reader.u8(16);
  if (width === 0 || height === 0) throw new FormatError("The TGA image size is damaged.");
  return {
    facts: [["Format", "TGA image"], ["Size", `${width} x ${height} pixels`], ["Color depth", `${bits}-bit`]],
    lists: [],
    notes: [],
  };
}

function parsePsd(reader) {
  if (reader.size < 26) throw new FormatError("The PSD file is too short.");
  if (reader.u16(4, "big") !== 1) throw new FormatError("The PSD version is unknown.");
  const channels = reader.u16(12, "big");
  const height = reader.u32(14, "big");
  const width = reader.u32(18, "big");
  const depth = reader.u16(22, "big");
  const mode = reader.u16(24, "big");
  return {
    facts: [
      ["Format", "PSD"],
      ["Size", `${width} x ${height} pixels`],
      ["Color depth", `${depth}-bit`],
      ["Channels", String(channels)],
      ["Color mode", PSD_MODES.get(mode) ?? `unknown (${mode})`],
    ],
    lists: [],
    notes: [],
  };
}

function isTgaName(name) {
  return String(name ?? "").toLowerCase().endsWith(".tga");
}

function detect(reader, name) {
  if (reader.startsWith(PNG_SIGNATURE)) return "png";
  if (reader.startsWith([0xff, 0xd8, 0xff])) return "jpeg";
  if (reader.startsWith("GIF87a") || reader.startsWith("GIF89a")) return "gif";
  if (reader.startsWith("BM") && reader.size >= 18 && BMP_DIB_SIZES.has(reader.u32(14))) return "bmp";
  if (reader.startsWith("RIFF") && reader.startsWith("WEBP", 8)) return "webp";
  // An uncompressed TGA starts like a cursor file, but a cursor file has at least one image.
  if ((reader.startsWith([0, 0, 1, 0]) || reader.startsWith([0, 0, 2, 0])) && reader.has(4, 2) && reader.u16(4) > 0
    && !isTgaName(name)) return "ico";
  if (reader.startsWith("8BPS")) return "psd";
  return isTgaName(name) ? "tga" : null;
}

export const pictureParser = {
  id: "picture",
  title: "Picture",
  extensions: [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico", ".tga", ".psd"],

  matches(reader, name) {
    return safeMatch(() => detect(reader, name) !== null);
  },

  inspect(reader, options) {
    const kind = detect(reader, options.name);
    if (kind === "png") return parsePng(reader);
    if (kind === "jpeg") return parseJpeg(reader);
    if (kind === "gif") return parseGif(reader);
    if (kind === "bmp") return parseBmp(reader);
    if (kind === "webp") return parseWebp(reader);
    if (kind === "ico") return parseIco(reader);
    if (kind === "tga") return parseTga(reader);
    if (kind === "psd") return parsePsd(reader);
    throw new FormatError("This picture format is not supported.");
  },
};