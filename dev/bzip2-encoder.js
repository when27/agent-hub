// A tiny bzip2 encoder for tests only: one block, one Huffman tree length, naive BWT.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value += 1) {
    let crc = value << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80000000) !== 0
        ? (((crc << 1) ^ 0x04C11DB7) >>> 0)
        : ((crc << 1) >>> 0);
    }
    table[value] = crc;
  }
  return table;
})();

function bzip2Crc(data) {
  let crc = 0xFFFFFFFF;
  for (const byte of data) {
    crc = (((crc << 8) >>> 0) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xFF]) >>> 0;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.current = 0;
    this.bits = 0;
  }

  writeBit(bit) {
    this.current = (this.current << 1) | (bit & 1);
    this.bits += 1;
    if (this.bits === 8) {
      this.bytes.push(this.current);
      this.current = 0;
      this.bits = 0;
    }
  }

  writeBits(value, count) {
    for (let index = count - 1; index >= 0; index -= 1) {
      this.writeBit(Math.floor(value / 2 ** index) & 1);
    }
  }

  finish() {
    if (this.bits > 0) {
      this.bytes.push((this.current << (8 - this.bits)) & 0xFF);
      this.current = 0;
      this.bits = 0;
    }
    return Buffer.from(this.bytes);
  }
}

function rle1Encode(data) {
  const output = [];
  let position = 0;
  while (position < data.length) {
    let end = position + 1;
    while (end < data.length && data[end] === data[position] && end - position < 259) end += 1;
    const run = end - position;
    if (run >= 4) {
      output.push(data[position], data[position], data[position], data[position], run - 4);
    } else {
      for (let index = 0; index < run; index += 1) output.push(data[position]);
    }
    position = end;
  }
  return Buffer.from(output);
}

function bwt(data) {
  const length = data.length;
  const rotations = Array.from({ length }, (_, index) => index);
  rotations.sort((left, right) => {
    for (let offset = 0; offset < length; offset += 1) {
      const a = data[(left + offset) % length];
      const b = data[(right + offset) % length];
      if (a !== b) return a - b;
    }
    return left - right;
  });
  let origin = 0;
  const last = Buffer.allocUnsafe(length);
  rotations.forEach((start, row) => {
    if (start === 0) origin = row;
    last[row] = data[(start + length - 1) % length];
  });
  return { last, origin };
}

function writeZeroRun(tokens, length) {
  let remaining = length;
  while (remaining > 0) {
    const digit = (remaining - 1) % 2;
    tokens.push(digit === 0 ? 0 : 1);
    remaining = Math.floor((remaining - 1) / 2);
  }
}

function writeBlock(writer, data) {
  const rle1 = rle1Encode(data);
  if (rle1.length > 100000) throw new Error("test bzip2 encoder supports up to 100000 RLE bytes per block");
  const { last, origin } = bwt(rle1);
  const used = [...new Set(rle1)].sort((a, b) => a - b);
  const nInUse = used.length;
  const alphaSize = nInUse + 2;
  const eob = nInUse + 1;
  const mtf = used.slice();
  const tokens = [];
  let zeroRun = 0;
  for (const byte of last) {
    const index = mtf.indexOf(byte);
    if (index === 0) {
      zeroRun += 1;
      continue;
    }
    if (zeroRun > 0) {
      writeZeroRun(tokens, zeroRun);
      zeroRun = 0;
    }
    tokens.push(index + 1);
    for (let position = index; position > 0; position -= 1) mtf[position] = mtf[position - 1];
    mtf[0] = byte;
  }
  if (zeroRun > 0) writeZeroRun(tokens, zeroRun);
  tokens.push(eob);

  const blockCrc = bzip2Crc(data);
  writer.writeBits(0x314159, 24);
  writer.writeBits(0x265359, 24);
  writer.writeBits(blockCrc, 32);
  writer.writeBit(0);
  writer.writeBits(origin, 24);
  let groupMap = 0;
  for (const byte of used) groupMap |= 0x8000 >> (byte >> 4);
  writer.writeBits(groupMap, 16);
  for (let group = 0; group < 16; group += 1) {
    if ((groupMap & (0x8000 >> group)) === 0) continue;
    let map = 0;
    for (let index = 0; index < 16; index += 1) {
      if (used.includes(group * 16 + index)) map |= 0x8000 >> index;
    }
    writer.writeBits(map, 16);
  }
  const nGroups = 2;
  const nSelectors = Math.ceil(tokens.length / 50);
  writer.writeBits(nGroups, 3);
  writer.writeBits(nSelectors, 15);
  for (let index = 0; index < nSelectors; index += 1) writer.writeBit(0);
  const shortLength = Math.max(1, Math.floor(Math.log2(alphaSize)));
  const shortCount = 2 ** (shortLength + 1) - alphaSize;
  const lengths = new Uint8Array(alphaSize);
  for (let symbol = 0; symbol < alphaSize; symbol += 1) {
    lengths[symbol] = symbol < shortCount ? shortLength : shortLength + 1;
  }
  const counts = new Int32Array(22);
  for (const value of lengths) counts[value] += 1;
  const nextCode = new Int32Array(22);
  let code = 0;
  for (let width = 1; width <= shortLength + 1; width += 1) {
    code = (code + counts[width - 1]) << 1;
    nextCode[width] = code;
  }
  const codes = new Uint16Array(alphaSize);
  for (let symbol = 0; symbol < alphaSize; symbol += 1) {
    codes[symbol] = nextCode[lengths[symbol]];
    nextCode[lengths[symbol]] += 1;
  }
  for (let group = 0; group < nGroups; group += 1) {
    let current = lengths[0];
    writer.writeBits(current, 5);
    for (let symbol = 0; symbol < alphaSize; symbol += 1) {
      while (current < lengths[symbol]) {
        writer.writeBit(1);
        writer.writeBit(0);
        current += 1;
      }
      while (current > lengths[symbol]) {
        writer.writeBit(1);
        writer.writeBit(1);
        current -= 1;
      }
      writer.writeBit(0);
    }
  }
  for (const token of tokens) writer.writeBits(codes[token], lengths[token]);
  return blockCrc;
}

/** Compress data into one bzip2 member (tests only; data must be small). `blockSize` splits it into blocks. */
export function encodeBzip2(data, { blockSize = 0 } = {}) {
  const bytes = Buffer.from(data);
  const writer = new BitWriter();
  writer.writeBits(0x42, 8);
  writer.writeBits(0x5A, 8);
  writer.writeBits(0x68, 8);
  writer.writeBits(0x31, 8);
  let combinedCrc = 0;
  if (bytes.length > 0) {
    const step = blockSize > 0 ? blockSize : bytes.length;
    for (let start = 0; start < bytes.length; start += step) {
      const block = bytes.subarray(start, Math.min(bytes.length, start + step));
      const blockCrc = writeBlock(writer, block);
      combinedCrc = ((((combinedCrc << 1) | (combinedCrc >>> 31)) >>> 0) ^ blockCrc) >>> 0;
    }
  }
  writer.writeBits(0x177245, 24);
  writer.writeBits(0x385090, 24);
  writer.writeBits(combinedCrc, 32);
  return writer.finish();
}
