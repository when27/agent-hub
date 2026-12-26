// A small LZMA1/LZMA2 encoder for tests only. It writes literals, normal matches and rep matches
// through the same range-coder rules as the decoder, so the tests exercise every symbol type.

const PROB_INIT = 1024;
const PROB_TOTAL = 2048;
const TOP = 0x01000000;
const LITERAL_SIZE = 0x300;
const MAX_MATCH = 273;

class RangeEncoder {
  constructor() {
    this.low = 0;
    this.range = 0xFFFFFFFF;
    this.cache = 0;
    this.cacheSize = 1;
    this.out = [];
  }

  shiftLow() {
    if (this.low < 0xFF000000 || this.low >= 0x100000000) {
      const carry = Math.floor(this.low / 0x100000000);
      let temp = this.cache;
      do {
        this.out.push((temp + carry) & 0xFF);
        temp = 0xFF;
      } while (--this.cacheSize > 0);
      this.cache = Math.floor(this.low / 0x1000000) & 0xFF;
    }
    this.cacheSize += 1;
    const low32 = this.low % 0x100000000;
    this.low = (low32 * 256) % 0x100000000;
  }

  encodeBit(probs, index, bit) {
    const prob = probs[index];
    const bound = (this.range >>> 11) * prob;
    if (bit === 0) {
      this.range = bound;
      probs[index] = prob + ((PROB_TOTAL - prob) >> 5);
    } else {
      this.low += bound;
      this.range -= bound;
      probs[index] = prob - (prob >> 5);
    }
    if (this.range < TOP) {
      this.range = (this.range * 256) >>> 0;
      this.shiftLow();
    }
  }

  encodeDirectBits(value, count) {
    for (let index = count - 1; index >= 0; index -= 1) {
      this.range = this.range >>> 1;
      if (((value >>> index) & 1) !== 0) this.low += this.range;
      if (this.range < TOP) {
        this.range = (this.range * 256) >>> 0;
        this.shiftLow();
      }
    }
  }

  finish() {
    for (let index = 0; index < 5; index += 1) this.shiftLow();
    return Buffer.from(this.out);
  }
}

function createLengthModel() {
  return {
    choice: new Uint16Array([PROB_INIT]),
    choice2: new Uint16Array([PROB_INIT]),
    low: new Uint16Array(16 * 8).fill(PROB_INIT),
    mid: new Uint16Array(16 * 8).fill(PROB_INIT),
    high: new Uint16Array(256).fill(PROB_INIT),
  };
}

function createModel(lc, lp, pb) {
  return {
    lc,
    lp,
    pb,
    posStateMask: (1 << pb) - 1,
    lpMask: (1 << lp) - 1,
    literalProbs: new Uint16Array(LITERAL_SIZE * (1 << (lc + lp))).fill(PROB_INIT),
    isMatch: new Uint16Array(12 * 16).fill(PROB_INIT),
    isRep: new Uint16Array(12).fill(PROB_INIT),
    isRepG0: new Uint16Array(12).fill(PROB_INIT),
    isRepG1: new Uint16Array(12).fill(PROB_INIT),
    isRepG2: new Uint16Array(12).fill(PROB_INIT),
    isRep0Long: new Uint16Array(12 * 16).fill(PROB_INIT),
    posSlot: new Uint16Array(4 * 64).fill(PROB_INIT),
    posDecoders: new Uint16Array(128).fill(PROB_INIT),
    align: new Uint16Array(16).fill(PROB_INIT),
    lenCoder: createLengthModel(),
    repLenCoder: createLengthModel(),
    state: 0,
    reps: [1, 1, 1, 1],
  };
}

function encodeTree(rc, probs, offset, bits, value) {
  let m = 1;
  for (let index = bits - 1; index >= 0; index -= 1) {
    const bit = (value >>> index) & 1;
    rc.encodeBit(probs, offset + m, bit);
    m = (m << 1) | bit;
  }
}

function encodeReverseTree(rc, probs, base, bits, value) {
  let m = 1;
  for (let index = 0; index < bits; index += 1) {
    const bit = (value >>> index) & 1;
    rc.encodeBit(probs, base + m, bit);
    m = (m << 1) | bit;
  }
}

function encodeLength(rc, model, posState, length) {
  const code = length - 2;
  if (code < 8) {
    rc.encodeBit(model.choice, 0, 0);
    encodeTree(rc, model.low, posState * 8, 3, code);
  } else if (code < 16) {
    rc.encodeBit(model.choice, 0, 1);
    rc.encodeBit(model.choice2, 0, 0);
    encodeTree(rc, model.mid, posState * 8, 3, code - 8);
  } else {
    rc.encodeBit(model.choice, 0, 1);
    rc.encodeBit(model.choice2, 0, 1);
    encodeTree(rc, model.high, 0, 8, code - 16);
  }
}

function distanceSlot(field) {
  if (field < 4) return field;
  const bit = 31 - Math.clz32(field);
  const threshold = 3 * 2 ** (bit - 1);
  return 2 * bit + (field >= threshold ? 1 : 0);
}

function encodeLiteral(rc, model, data, position, byte) {
  const state = model.state;
  const processed = position;
  const prevByte = processed === 0 ? 0 : data[position - 1];
  const context = ((processed & model.lpMask) << model.lc) + (prevByte >>> (8 - model.lc));
  const base = context * LITERAL_SIZE;
  let symbol = 1;
  if (state < 7) {
    model.state = state < 4 ? 0 : state - 3;
    encodeTree(rc, model.literalProbs, base, 8, byte);
  } else {
    model.state = state < 10 ? state - 3 : state - 6;
    let matchByte = data[position - model.reps[0]];
    let offs = 0x100;
    for (let index = 7; index >= 0; index -= 1) {
      matchByte <<= 1;
      const bitValue = offs;
      offs &= matchByte;
      const bit = (byte >>> index) & 1;
      rc.encodeBit(model.literalProbs, base + offs + bitValue + symbol, bit);
      symbol = (symbol << 1) | bit;
      if (bit === 0) offs ^= bitValue;
    }
  }
}

function encodeDistance(rc, model, length, distance) {
  const lengthCode = length - 2;
  const positionState = lengthCode < 4 ? lengthCode : 3;
  const field = distance - 1;
  const slot = distanceSlot(field);
  encodeTree(rc, model.posSlot, positionState * 64, 6, slot);
  if (slot < 4) return;
  const numDirectBits = (slot >>> 1) - 1;
  const base = (2 | (slot & 1)) * 2 ** numDirectBits;
  if (slot < 14) {
    encodeReverseTree(rc, model.posDecoders, base, numDirectBits, field - base);
  } else {
    const value = field - base;
    rc.encodeDirectBits(Math.floor(value / 16), numDirectBits - 4);
    encodeReverseTree(rc, model.align, 0, 4, value & 15);
  }
}

function encodeMatchToken(rc, model, data, position, length, distance) {
  const state = model.state;
  rc.encodeBit(model.isMatch, state * 16 + (position & model.posStateMask), 1);
  rc.encodeBit(model.isRep, state, 0);
  model.state = state < 7 ? 7 : 10;
  encodeLength(rc, model.lenCoder, position & model.posStateMask, length);
  encodeDistance(rc, model, length, distance);
  model.reps[3] = model.reps[2];
  model.reps[2] = model.reps[1];
  model.reps[1] = model.reps[0];
  model.reps[0] = distance;
  // A matched literal reads the byte before the current position.
  if (data.length < position + length) throw new Error("match runs past the input");
}

function encodeRepToken(rc, model, data, position, length, repIndex) {
  const state = model.state;
  const posState = position & model.posStateMask;
  rc.encodeBit(model.isMatch, state * 16 + posState, 1);
  rc.encodeBit(model.isRep, state, 1);
  if (repIndex === 0) {
    rc.encodeBit(model.isRepG0, state, 0);
    if (length === 1) {
      rc.encodeBit(model.isRep0Long, state * 16 + posState, 0);
      model.state = state < 7 ? 9 : 11;
      return;
    }
    rc.encodeBit(model.isRep0Long, state * 16 + posState, 1);
  } else {
    rc.encodeBit(model.isRepG0, state, 1);
    if (repIndex === 1) {
      rc.encodeBit(model.isRepG1, state, 0);
    } else {
      rc.encodeBit(model.isRepG1, state, 1);
      rc.encodeBit(model.isRepG2, state, repIndex === 3 ? 1 : 0);
    }
    const distance = model.reps[repIndex];
    if (repIndex === 3) model.reps[3] = model.reps[2];
    if (repIndex >= 2) model.reps[2] = model.reps[1];
    model.reps[1] = model.reps[0];
    model.reps[0] = distance;
  }
  model.state = state < 7 ? 8 : 11;
  encodeLength(rc, model.repLenCoder, posState, length);
}

function matchLength(data, position, distance, limit) {
  if (distance <= 0 || distance > position) return 0;
  let length = 0;
  while (length < limit && position + length < data.length
    && data[position + length] === data[position + length - distance]) {
    length += 1;
  }
  return length;
}

function chooseToken(data, position, model, dictSize) {
  const maxLength = Math.min(MAX_MATCH, data.length - position);
  let bestRep = -1;
  let bestRepLength = 0;
  for (let index = 0; index < 4; index += 1) {
    const distance = model.reps[index];
    if (distance > position || distance > dictSize) continue;
    const length = matchLength(data, position, distance, maxLength);
    if (length > bestRepLength) {
      bestRepLength = length;
      bestRep = index;
    }
  }
  let bestDistance = 0;
  let bestLength = 0;
  const search = Math.min(position, dictSize, 512);
  for (let distance = 1; distance <= search; distance += 1) {
    if (data[position] !== data[position - distance]) continue;
    const length = matchLength(data, position, distance, maxLength);
    if (length > bestLength) {
      bestLength = length;
      bestDistance = distance;
    }
  }
  if (bestRepLength >= 2 && bestRepLength >= bestLength) {
    return { type: "rep", length: bestRepLength, repIndex: bestRep };
  }
  if (bestLength >= 2) return { type: "match", length: bestLength, distance: bestDistance };
  if (bestRep === 0 && bestRepLength === 1) return { type: "rep", length: 1, repIndex: 0 };
  return { type: "literal", byte: data[position] };
}

/** Encode the data into a raw LZMA range-coded stream (without the 5-byte property block). */
export function encodeLzmaRaw(data, { lc = 3, lp = 0, pb = 2, dictSize = 4096, onToken, endMarker = false } = {}) {
  const bytes = Buffer.from(data);
  const model = createModel(lc, lp, pb);
  const rc = new RangeEncoder();
  let position = 0;
  while (position < bytes.length) {
    const token = chooseToken(bytes, position, model, dictSize);
    if (onToken) onToken(token);
    if (token.type === "literal") {
      rc.encodeBit(model.isMatch, model.state * 16 + (position & model.posStateMask), 0);
      encodeLiteral(rc, model, bytes, position, token.byte);
      position += 1;
    } else if (token.type === "match") {
      encodeMatchToken(rc, model, bytes, position, token.length, token.distance);
      position += token.length;
    } else {
      encodeRepToken(rc, model, bytes, position, token.length, token.repIndex);
      position += token.length;
    }
  }
  if (endMarker) encodeMatchToken(rc, model, { length: Infinity }, position, 2, 2 ** 32);
  return rc.finish();
}

/** The 5-byte 7-Zip LZMA1 property block. */
export function lzma1Properties({ lc = 3, lp = 0, pb = 2, dictSize = 4096 } = {}) {
  const properties = Buffer.alloc(5);
  properties[0] = lc + lp * 9 + pb * 45;
  properties.writeUInt32LE(dictSize >>> 0, 1);
  return properties;
}

/** Encode a raw LZMA1 stream plus its 5-byte property block. */
export function encodeLzma1(data, options = {}) {
  return {
    properties: lzma1Properties(options),
    stream: encodeLzmaRaw(data, options),
  };
}

/** Encode a single LZMA2 LZMA chunk with a dictionary property byte. */
export function encodeLzma2(data, { dictionaryProperty = 0, lc = 3, lp = 0, pb = 2 } = {}) {
  const bytes = Buffer.from(data);
  const dictSize = (2 | (dictionaryProperty & 1)) * 2 ** (Math.floor(dictionaryProperty / 2) + 11);
  const stream = encodeLzmaRaw(bytes, { lc, lp, pb, dictSize });
  if (bytes.length === 0) return Buffer.from([0]);
  if (bytes.length > 0x200000) throw new Error("test encoder supports chunks up to 2 MiB");
  if (stream.length > 0x10000) throw new Error("test encoder supports packed chunks up to 64 KiB");
  const unpackSize = bytes.length;
  const packSize = stream.length;
  const header = Buffer.alloc(7);
  header[0] = 0xE0 | (((unpackSize - 1) >>> 16) & 0x1F);
  header[1] = ((unpackSize - 1) >>> 8) & 0xFF;
  header[2] = (unpackSize - 1) & 0xFF;
  header[3] = ((packSize - 1) >>> 8) & 0xFF;
  header[4] = (packSize - 1) & 0xFF;
  header[5] = lc + lp * 9 + pb * 45;
  return Buffer.concat([header.subarray(0, 6), stream, Buffer.from([0])]);
}

/** Encode an uncompressed LZMA2 chunk. */
export function encodeLzma2Uncompressed(data) {
  const bytes = Buffer.from(data);
  if (bytes.length === 0) return Buffer.from([0]);
  if (bytes.length > 0x10000) throw new Error("uncompressed LZMA2 chunk is too large");
  const header = Buffer.from([0x01, (bytes.length - 1) >> 8, (bytes.length - 1) & 0xFF]);
  return Buffer.concat([header, bytes, Buffer.from([0])]);
}
