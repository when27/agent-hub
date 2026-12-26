// Small byte helpers shared by the file inspection tests.
import { crc32 } from "node:zlib";

export function u32(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value >>> 0);
  return out;
}

export function u64(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
}

export function deltaEncode(data, distance) {
  const out = Buffer.alloc(data.length);
  for (let index = 0; index < data.length; index += 1) {
    out[index] = (data[index] - (index >= distance ? data[index - distance] : 0)) & 0xFF;
  }
  return out;
}

export function rar4Header(type, flags, body) {
  const header = Buffer.alloc(7 + body.length);
  header[2] = type;
  header.writeUInt16LE(flags, 3);
  header.writeUInt16LE(header.length, 5);
  body.copy(header, 7);
  header.writeUInt16LE(crc32(header.subarray(2)) & 0xFFFF, 0);
  return header;
}
