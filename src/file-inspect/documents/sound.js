// Sound formats: WAV, Ogg (Vorbis/Opus), FLAC, MP3 and MIDI.
import { safeMatch } from "../format.js";
import { FormatError } from "../reader.js";

const BITRATES = {
  "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = {
  1: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  25: [11025, 12000, 8000],
};

function parseWav(reader) {
  if (reader.size < 12) throw new FormatError("The WAV file is too short.");
  let offset = 12;
  let format = null;
  let dataSize = null;
  for (let chunks = 0; chunks < 10000 && offset + 8 <= reader.size; chunks += 1) {
    const id = reader.bytes(offset, 4).toString("latin1");
    const size = reader.u32(offset + 4);
    const dataOffset = offset + 8;
    if (size > reader.size || dataOffset + size > reader.size) throw new FormatError("A WAV chunk is cut off.");
    if (id === "fmt " && size >= 16) {
      format = {
        channels: reader.u16(dataOffset + 2),
        sampleRate: reader.u32(dataOffset + 4),
        byteRate: reader.u32(dataOffset + 8),
        bits: reader.u16(dataOffset + 14),
      };
    } else if (id === "data") {
      dataSize = size;
    }
    offset = dataOffset + size + (size % 2);
  }
  if (!format || format.channels === 0 || format.sampleRate === 0) throw new FormatError("The WAV file has no valid format chunk.");
  let duration = null;
  if (dataSize !== null && format.byteRate > 0) duration = dataSize / format.byteRate;
  else if (dataSize !== null && format.bits > 0) duration = dataSize / ((format.channels * format.sampleRate * format.bits) / 8);
  const facts = [
    ["Format", "WAV"],
    ["Channels", String(format.channels)],
    ["Sample rate", `${format.sampleRate} Hz`],
    ["Bits", `${format.bits}-bit`],
    ["Duration", duration === null ? "unknown" : `${duration.toFixed(2)} s`],
  ];
  return { facts, lists: [], notes: [] };
}

function parseOgg(reader) {
  if (reader.size < 27) throw new FormatError("The Ogg file is too short.");
  if (reader.u8(4) !== 0) throw new FormatError("The Ogg version is unknown.");
  const segmentCount = reader.u8(26);
  if (!reader.has(27, segmentCount)) throw new FormatError("The Ogg page table is cut off.");
  let payloadSize = 0;
  for (let index = 0; index < segmentCount; index += 1) payloadSize += reader.u8(27 + index);
  if (payloadSize === 0 || !reader.has(27 + segmentCount, payloadSize)) throw new FormatError("The Ogg first page is cut off.");
  const payload = reader.bytes(27 + segmentCount, payloadSize);
  let codec;
  let channels;
  let rate;
  if (payload.length >= 30 && payload.toString("latin1", 0, 7) === "\x01vorbis") {
    codec = "Vorbis";
    channels = payload[11];
    rate = payload.readUInt32LE(12);
  } else if (payload.length >= 19 && payload.toString("latin1", 0, 8) === "OpusHead") {
    codec = "Opus";
    channels = payload[9];
    rate = payload.readUInt32LE(12) || 48000;
  } else {
    throw new FormatError("The Ogg codec is not Vorbis or Opus.");
  }
  if (channels === 0 || rate === 0) throw new FormatError("The Ogg codec header is damaged.");
  return {
    facts: [["Format", `Ogg ${codec}`], ["Codec", codec], ["Channels", String(channels)], ["Sample rate", `${rate} Hz`]],
    lists: [],
    notes: [],
  };
}

function parseFlac(reader) {
  if (reader.size < 42) throw new FormatError("The FLAC file is too short.");
  let offset = 4;
  let info = null;
  for (let blocks = 0; blocks < 128 && offset + 4 <= reader.size; blocks += 1) {
    const header = reader.u8(offset);
    const last = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length = (reader.u8(offset + 1) << 16) | (reader.u8(offset + 2) << 8) | reader.u8(offset + 3);
    offset += 4;
    if (offset + length > reader.size) throw new FormatError("A FLAC metadata block is cut off.");
    if (type === 0) {
      if (length < 34) throw new FormatError("The FLAC stream info block is damaged.");
      const data = reader.bytes(offset, 34);
      const value = data.readBigUInt64BE(10);
      info = {
        rate: Number((value >> 44n) & 0xfffffn),
        channels: Number((value >> 41n) & 0x7n) + 1,
        bits: Number((value >> 36n) & 0x1fn) + 1,
        totalSamples: Number(value & 0xfffffffffn),
      };
    }
    offset += length;
    if (last) break;
  }
  if (!info || info.rate === 0) throw new FormatError("The FLAC file has no stream info block.");
  return {
    facts: [
      ["Format", "FLAC"],
      ["Channels", String(info.channels)],
      ["Sample rate", `${info.rate} Hz`],
      ["Bits", `${info.bits}-bit`],
      ["Duration", `${(info.totalSamples / info.rate).toFixed(2)} s`],
    ],
    lists: [],
    notes: [],
  };
}

function findFrameHeader(buffer) {
  for (let index = 0; index + 4 <= buffer.length; index += 1) {
    if (buffer[index] !== 0xff) continue;
    const b1 = buffer[index + 1];
    if ((b1 & 0xe0) !== 0xe0) continue;
    const versionBits = (b1 >> 3) & 3;
    const layerBits = (b1 >> 1) & 3;
    if (versionBits === 1 || layerBits === 0) continue;
    const b2 = buffer[index + 2];
    const bitrateIndex = (b2 >> 4) & 0x0f;
    const rateIndex = (b2 >> 2) & 3;
    if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) continue;
    const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 25;
    const layer = 4 - layerBits;
    const bitrateTable = BITRATES[`${version === 25 ? 2 : version}-${layer}`];
    const sampleRate = SAMPLE_RATES[version][rateIndex];
    if (!bitrateTable || !sampleRate) continue;
    return {
      offset: index,
      version,
      layer,
      bitrate: bitrateTable[bitrateIndex],
      sampleRate,
      channels: ((buffer[index + 3] >> 6) & 3) === 3 ? 1 : 2,
    };
  }
  return null;
}

function parseMp3(reader) {
  let start = 0;
  let tagVersion = null;
  if (reader.startsWith("ID3")) {
    if (reader.size < 10) throw new FormatError("The ID3v2 tag is cut off.");
    tagVersion = reader.u8(3);
    const flags = reader.u8(5);
    const sizeBytes = reader.bytes(6, 4);
    for (const byte of sizeBytes) if ((byte & 0x80) !== 0) throw new FormatError("The ID3v2 tag size is damaged.");
    const size = (sizeBytes[0] << 21) | (sizeBytes[1] << 14) | (sizeBytes[2] << 7) | sizeBytes[3];
    start = 10 + size + ((flags & 0x10) !== 0 ? 10 : 0);
    if (start > reader.size) throw new FormatError("The ID3v2 tag is cut off.");
  }
  const scanLength = Math.min(reader.size - start, 65536);
  if (scanLength < 4) throw new FormatError("The MP3 file is too short.");
  const header = findFrameHeader(reader.bytes(start, scanLength));
  if (!header) throw new FormatError("No MP3 frame header was found.");
  const facts = [
    ["Format", "MP3"],
    ["Bitrate", `${header.bitrate} kbps`],
    ["Sample rate", `${header.sampleRate} Hz`],
    ["Channels", String(header.channels)],
    ["MPEG version", header.version === 25 ? "2.5" : String(header.version)],
    ["Layer", ["I", "I", "II", "III"][header.layer] ?? String(header.layer)],
  ];
  if (tagVersion !== null) facts.push(["ID3v2", `2.${tagVersion}`]);
  return { facts, lists: [], notes: [] };
}

function parseMidi(reader) {
  if (reader.size < 14) throw new FormatError("The MIDI file is too short.");
  const headerLength = reader.u32(4, "big");
  if (headerLength < 6 || 8 + headerLength > reader.size) throw new FormatError("The MIDI header is damaged.");
  const format = reader.u16(8, "big");
  const tracks = reader.u16(10, "big");
  const division = reader.u16(12, "big");
  const formatNames = new Map([[0, "single track"], [1, "multi-track synchronous"], [2, "multi-track independent"]]);
  return {
    facts: [
      ["Format", `${format} (${formatNames.get(format) ?? "unknown"})`],
      ["Tracks", String(tracks)],
      ["Division", `${division} ${(division & 0x8000) !== 0 ? "(SMPTE)" : "ticks per quarter note"}`],
    ],
    lists: [],
    notes: [],
  };
}

export const soundParser = {
  id: "sound",
  title: "Sound file",
  extensions: [".wav", ".ogg", ".oga", ".flac", ".mp3", ".mid", ".midi"],

  matches(reader, name) {
    return safeMatch(() => {
      if (reader.startsWith("RIFF") && reader.startsWith("WAVE", 8)) return true;
      if (reader.startsWith("OggS")) return true;
      if (reader.startsWith("fLaC")) return true;
      if (reader.startsWith("MThd")) return true;
      if (reader.startsWith("ID3")) return true;
      const lower = String(name ?? "").toLowerCase();
      if (lower.endsWith(".mp3") && reader.size >= 4) {
        return findFrameHeader(reader.bytes(0, Math.min(reader.size, 4096))) !== null;
      }
      return false;
    });
  },

  inspect(reader, options) {
    const name = String(options.name ?? "").toLowerCase();
    if (reader.startsWith("RIFF") && reader.startsWith("WAVE", 8)) return parseWav(reader);
    if (reader.startsWith("OggS")) return parseOgg(reader);
    if (reader.startsWith("fLaC")) return parseFlac(reader);
    if (reader.startsWith("MThd")) return parseMidi(reader);
    if (reader.startsWith("ID3") || name.endsWith(".mp3")) return parseMp3(reader);
    throw new FormatError("This sound format is not supported.");
  },
};