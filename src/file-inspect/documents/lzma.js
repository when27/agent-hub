// Raw LZMA1 and LZMA2 streams for 7-Zip folders, plus the small BCJ and Delta filters.
import { FormatError } from "../reader.js";

export const MAX_LZMA_DICTIONARY = 256 * 1024 * 1024;
export const MAX_LZMA_OUTPUT_BYTES = 64 * 1024 * 1024 + 64 * 1024;

const MIN_DICTIONARY = 4096;
const LZMA_LCLP_MAX = 8;
const LZMA2_LCLP_MAX = 4;
const PROB_INIT = 1024;
const PROB_TOTAL = 2048;
const TOP = 0x01000000;
const LITERAL_SIZE = 0x300;
const FILTER_LOOKAHEAD = 8;

export { FILTER_LOOKAHEAD };

const damaged = () => new FormatError("The LZMA data is damaged.");

/** A sequential byte source over a buffer. */
export function bufferInput(bytes, start = 0, end = bytes.length) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > bytes.length) {
    throw new FormatError("The LZMA input range is not valid.");
  }
  let position = start;
  return {
    readByte() {
      if (position >= end) throw new FormatError("The compressed data is cut off.");
      return bytes[position++];
    },
  };
}

function limitedInput(input, length) {
  let left = length;
  return {
    readByte() {
      if (left <= 0) throw new FormatError("The compressed data is cut off.");
      left -= 1;
      return input.readByte();
    },
    get remaining() {
      return left;
    },
  };
}

class RangeDecoder {
  constructor(input) {
    this.input = input;
    this.range = 0xFFFFFFFF;
    this.code = 0;
  }

  init() {
    this.range = 0xFFFFFFFF;
    let code = 0;
    for (let index = 0; index < 5; index += 1) {
      const byte = this.input.readByte();
      if (index === 0 && byte !== 0) throw damaged();
      code = ((code << 8) | byte) >>> 0;
    }
    this.code = code;
  }

  normalize() {
    if (this.range < TOP) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.input.readByte()) >>> 0;
    }
  }

  bit(probs, index) {
    this.normalize();
    const prob = probs[index];
    const bound = (this.range >>> 11) * prob;
    if (this.code < bound) {
      this.range = bound;
      probs[index] = prob + ((PROB_TOTAL - prob) >> 5);
      return 0;
    }
    this.range -= bound;
    this.code -= bound;
    probs[index] = prob - (prob >> 5);
    return 1;
  }

  directBits(count) {
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      this.normalize();
      this.range = this.range >>> 1;
      value *= 2;
      if (this.code >= this.range) {
        this.code -= this.range;
        value += 1;
      }
    }
    return value;
  }

  /** Whether the stream may end here: an undamaged one leaves nothing in the code. */
  isAtEnd() {
    this.normalize();
    return this.code === 0;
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

function resetLengthModel(model) {
  model.choice.fill(PROB_INIT);
  model.choice2.fill(PROB_INIT);
  model.low.fill(PROB_INIT);
  model.mid.fill(PROB_INIT);
  model.high.fill(PROB_INIT);
}

function createModel(lc, lp, pb, dictSize) {
  return {
    lc,
    lp,
    pb,
    dictSize,
    posStateMask: (1 << pb) - 1,
    lpMask: (1 << lp) - 1,
    literalProbs: new Uint16Array(LITERAL_SIZE * (1 << (lc + lp))),
    isMatch: new Uint16Array(12 * 16),
    isRep: new Uint16Array(12),
    isRepG0: new Uint16Array(12),
    isRepG1: new Uint16Array(12),
    isRepG2: new Uint16Array(12),
    isRep0Long: new Uint16Array(12 * 16),
    posSlot: new Uint16Array(4 * 64),
    posDecoders: new Uint16Array(128),
    align: new Uint16Array(16),
    lenCoder: createLengthModel(),
    repLenCoder: createLengthModel(),
    state: 0,
    reps: new Uint32Array([1, 1, 1, 1]),
    processedPos: 0,
  };
}

function updateModelProps(model, lc, lp, pb) {
  model.lc = lc;
  model.lp = lp;
  model.pb = pb;
  model.posStateMask = (1 << pb) - 1;
  model.lpMask = (1 << lp) - 1;
  const count = LITERAL_SIZE * (1 << (lc + lp));
  if (model.literalProbs.length !== count) model.literalProbs = new Uint16Array(count);
}

function resetModelProbs(model) {
  model.literalProbs.fill(PROB_INIT);
  model.isMatch.fill(PROB_INIT);
  model.isRep.fill(PROB_INIT);
  model.isRepG0.fill(PROB_INIT);
  model.isRepG1.fill(PROB_INIT);
  model.isRepG2.fill(PROB_INIT);
  model.isRep0Long.fill(PROB_INIT);
  model.posSlot.fill(PROB_INIT);
  model.posDecoders.fill(PROB_INIT);
  model.align.fill(PROB_INIT);
  resetLengthModel(model.lenCoder);
  resetLengthModel(model.repLenCoder);
  model.state = 0;
  model.reps.fill(1);
}

function decodeTree(rc, probs, offset, bits) {
  let m = 1;
  for (let index = 0; index < bits; index += 1) m = (m << 1) | rc.bit(probs, offset + m);
  return m - (1 << bits);
}

function decodeReverseTree(rc, probs, base, bits) {
  let m = 1;
  let symbol = 0;
  for (let index = 0; index < bits; index += 1) {
    const bit = rc.bit(probs, base + m);
    m = (m << 1) | bit;
    symbol |= bit << index;
  }
  return symbol;
}

function decodeLength(rc, model, posState) {
  if (rc.bit(model.choice, 0) === 0) return 2 + decodeTree(rc, model.low, posState * 8, 3);
  if (rc.bit(model.choice2, 0) === 0) return 10 + decodeTree(rc, model.mid, posState * 8, 3);
  return 18 + decodeTree(rc, model.high, 0, 8);
}

function copyMatch(output, outPos, distance, length, limit, allowTruncate) {
  const available = limit - outPos;
  if (length > available) {
    if (!allowTruncate) throw damaged();
    for (let index = 0; index < available; index += 1) {
      output[outPos + index] = output[outPos + index - distance];
    }
    return { bytes: available, truncated: true };
  }
  for (let index = 0; index < length; index += 1) {
    output[outPos + index] = output[outPos + index - distance];
  }
  return { bytes: length, truncated: false };
}

function decodeSymbols(model, rc, output, start, limit, allowTruncate) {
  let outPos = start;
  while (outPos < limit) {
    const state = model.state;
    const posState = model.processedPos & model.posStateMask;
    if (rc.bit(model.isMatch, state * 16 + posState) === 0) {
      const processed = model.processedPos;
      const prevByte = processed === 0 ? 0 : output[outPos - 1];
      const context = ((processed & model.lpMask) << model.lc) + (prevByte >>> (8 - model.lc));
      const base = context * LITERAL_SIZE;
      let symbol = 1;
      if (state < 7) {
        model.state = state < 4 ? 0 : state - 3;
        for (let index = 0; index < 8; index += 1) {
          symbol = (symbol << 1) | rc.bit(model.literalProbs, base + symbol);
        }
      } else {
        model.state = state < 10 ? state - 3 : state - 6;
        const rep0 = model.reps[0];
        if (rep0 === 0 || rep0 > model.processedPos || rep0 > model.dictSize) throw damaged();
        let matchByte = output[outPos - rep0];
        let offs = 0x100;
        for (let index = 0; index < 8; index += 1) {
          matchByte <<= 1;
          const bit = offs;
          offs &= matchByte;
          const value = rc.bit(model.literalProbs, base + offs + bit + symbol);
          symbol = (symbol << 1) | value;
          if (value === 0) offs ^= bit;
        }
      }
      output[outPos] = symbol & 0xFF;
      outPos += 1;
      model.processedPos += 1;
      continue;
    }

    if (rc.bit(model.isRep, state) === 0) {
      model.state = state < 7 ? 7 : 10;
      const length = decodeLength(rc, model.lenCoder, posState);
      const lengthCode = length - 2;
      const positionState = lengthCode < 4 ? lengthCode : 3;
      const posSlot = decodeTree(rc, model.posSlot, positionState * 64, 6);
      let distanceField;
      if (posSlot < 4) {
        distanceField = posSlot;
      } else {
        const numDirectBits = (posSlot >>> 1) - 1;
        const base = (2 | (posSlot & 1)) * 2 ** numDirectBits;
        if (posSlot < 14) {
          distanceField = (base + decodeReverseTree(rc, model.posDecoders, base, numDirectBits)) >>> 0;
        } else {
          const direct = rc.directBits(numDirectBits - 4);
          const align = decodeReverseTree(rc, model.align, 0, 4);
          distanceField = (base + direct * 16 + align) >>> 0;
        }
      }
      if (distanceField === 0xFFFFFFFF) return outPos; // the end marker
      const distance = (distanceField + 1) >>> 0;
      if (distance === 0 || distance > model.processedPos || distance > model.dictSize) throw damaged();
      model.reps[3] = model.reps[2];
      model.reps[2] = model.reps[1];
      model.reps[1] = model.reps[0];
      model.reps[0] = distance;
      const copied = copyMatch(output, outPos, distance, length, limit, allowTruncate);
      outPos += copied.bytes;
      model.processedPos += copied.bytes;
      if (copied.truncated) return outPos;
      continue;
    }

    let distance;
    if (rc.bit(model.isRepG0, state) === 0) {
      if (rc.bit(model.isRep0Long, state * 16 + posState) === 0) {
        const rep0 = model.reps[0];
        if (rep0 === 0 || rep0 > model.processedPos || rep0 > model.dictSize) throw damaged();
        output[outPos] = output[outPos - rep0];
        outPos += 1;
        model.processedPos += 1;
        model.state = state < 7 ? 9 : 11;
        continue;
      }
      distance = model.reps[0];
    } else {
      if (rc.bit(model.isRepG1, state) === 0) {
        distance = model.reps[1];
      } else {
        if (rc.bit(model.isRepG2, state) === 0) {
          distance = model.reps[2];
        } else {
          distance = model.reps[3];
          model.reps[3] = model.reps[2];
        }
        model.reps[2] = model.reps[1];
      }
      model.reps[1] = model.reps[0];
      model.reps[0] = distance;
    }
    model.state = state < 7 ? 8 : 11;
    const length = decodeLength(rc, model.repLenCoder, posState);
    if (distance === 0 || distance > model.processedPos || distance > model.dictSize) throw damaged();
    const copied = copyMatch(output, outPos, distance, length, limit, allowTruncate);
    outPos += copied.bytes;
    model.processedPos += copied.bytes;
    if (copied.truncated) return outPos;
  }
  return outPos;
}

function outputSize(expectedSize, outputLimit) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new FormatError("The LZMA output size is not valid.");
  const limit = outputLimit === undefined ? expectedSize : outputLimit;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new FormatError("The LZMA output limit is not valid.");
  const size = Math.min(expectedSize, limit);
  if (size > MAX_LZMA_OUTPUT_BYTES) {
    throw new FormatError(`The LZMA output is over the limit of ${MAX_LZMA_OUTPUT_BYTES} bytes.`);
  }
  return size;
}

/** Local LZMA1 properties for one decoder. Kept exported for the tests and 7-Zip planner. */
export function parseLzma1Properties(properties, dictionaryLimit = MAX_LZMA_DICTIONARY) {
  if (!properties || properties.length !== 5) throw new FormatError("The LZMA properties are damaged.");
  const d = properties[0];
  if (d >= 9 * 5 * 5) throw new FormatError("The LZMA properties are damaged.");
  const lc = d % 9;
  const lp = Math.floor(d / 9) % 5;
  const pb = Math.floor(d / 45);
  if (lc + lp > LZMA_LCLP_MAX) throw new FormatError("The LZMA literal properties are not supported.");
  let dictSize = properties.readUInt32LE ? properties.readUInt32LE(1) : (
    properties[1] + properties[2] * 0x100 + properties[3] * 0x10000 + properties[4] * 0x1000000
  );
  if (dictSize < MIN_DICTIONARY) dictSize = MIN_DICTIONARY;
  if (dictSize > dictionaryLimit) {
    throw new FormatError(`The LZMA dictionary size is over the limit of ${dictionaryLimit} bytes.`);
  }
  return { lc, lp, pb, dictSize };
}

export function lzma2Dictionary(property, dictionaryLimit = MAX_LZMA_DICTIONARY) {
  if (!Number.isInteger(property) || property < 0 || property > 40) {
    throw new FormatError("The LZMA2 properties are damaged.");
  }
  const dictSize = property === 40 ? 0xFFFFFFFF : (2 | (property & 1)) * 2 ** (Math.floor(property / 2) + 11);
  if (dictSize > dictionaryLimit) {
    throw new FormatError(`The LZMA2 dictionary size is over the limit of ${dictionaryLimit} bytes.`);
  }
  return dictSize;
}

/** Decode a raw LZMA1 stream. Returns the first min(expectedSize, outputLimit) bytes. */
export function decodeLzma1(input, { properties, expectedSize, outputLimit, dictionaryLimit = MAX_LZMA_DICTIONARY }) {
  const props = parseLzma1Properties(properties, dictionaryLimit);
  const target = outputSize(expectedSize, outputLimit);
  const output = Buffer.allocUnsafe(target);
  if (target === 0) return output;
  const model = createModel(props.lc, props.lp, props.pb, props.dictSize);
  resetModelProbs(model);
  const rc = new RangeDecoder(input);
  rc.init();
  const full = target === expectedSize;
  const end = decodeSymbols(model, rc, output, 0, target, !full);
  if (end !== target) throw new FormatError("The LZMA data is cut off.");
  // Some programs, such as the tar of Windows, write an end marker although the size is known.
  if (full && !rc.isAtEnd() && (decodeSymbols(model, rc, output, target, target + 1, true) !== target || !rc.isAtEnd())) throw damaged();
  return output;
}

/** Decode a raw LZMA2 stream. Returns the first min(expectedSize, outputLimit) bytes. */
export function decodeLzma2(input, { properties, expectedSize, outputLimit, dictionaryLimit = MAX_LZMA_DICTIONARY }) {
  if (!properties || properties.length !== 1) throw new FormatError("The LZMA2 properties are damaged.");
  const dictSize = lzma2Dictionary(properties[0], dictionaryLimit);
  const target = outputSize(expectedSize, outputLimit);
  const output = Buffer.allocUnsafe(target);
  if (target === 0 && expectedSize === 0) {
    const control = input.readByte();
    if (control !== 0) throw damaged();
    return output;
  }
  if (target === 0) return output;
  const model = createModel(4, 0, 0, dictSize);
  resetModelProbs(model);
  let needDict = true;
  let needProps = true;
  let needState = true;
  let outPos = 0;
  for (;;) {
    const control = input.readByte();
    if (control === 0) {
      if (outPos !== target) throw damaged();
      return output;
    }
    if (control < 0x80) {
      if (control === 1) {
        needDict = false;
        needProps = true;
        needState = true;
        model.processedPos = 0;
      } else if (control === 2) {
        if (needDict) throw damaged();
      } else {
        throw damaged();
      }
      const high = input.readByte();
      const low = input.readByte();
      const unpackSize = ((high << 8) | low) + 1;
      const remaining = target - outPos;
      if (remaining <= 0) throw damaged();
      const partial = target < expectedSize;
      if (remaining < unpackSize && !partial) throw damaged();
      const count = Math.min(unpackSize, remaining);
      for (let index = 0; index < count; index += 1) output[outPos + index] = input.readByte();
      outPos += count;
      model.processedPos += count;
      if (count < unpackSize || (outPos === target && partial)) return output;
      continue;
    }

    const resetDict = control >= 0xE0;
    const resetProps = control >= 0xC0;
    const resetState = control >= 0xA0;
    if ((needDict && !resetDict) || (needProps && !resetProps) || (needState && !resetState)) throw damaged();
    const unpackHigh = control & 0x1F;
    const u0 = input.readByte();
    const u1 = input.readByte();
    const unpackSize = ((unpackHigh << 16) | (u0 << 8) | u1) + 1;
    const p0 = input.readByte();
    const p1 = input.readByte();
    const packSize = ((p0 << 8) | p1) + 1;
    if (resetDict) {
      needDict = false;
      model.processedPos = 0;
    }
    if (resetProps) {
      const d = input.readByte();
      if (d >= 9 * 5 * 5) throw damaged();
      const lc = d % 9;
      const lp = Math.floor(d / 9) % 5;
      const pb = Math.floor(d / 45);
      if (lc + lp > LZMA2_LCLP_MAX) throw damaged();
      updateModelProps(model, lc, lp, pb);
      needProps = false;
    }
    if (resetState) {
      resetModelProbs(model);
      needState = false;
    }

    const remaining = target - outPos;
    if (remaining <= 0) throw damaged();
    const partial = target < expectedSize;
    if (remaining < unpackSize && !partial) throw damaged();
    const wanted = Math.min(unpackSize, remaining);
    const chunk = limitedInput(input, packSize);
    const rc = new RangeDecoder(chunk);
    rc.init();
    const end = decodeSymbols(model, rc, output, outPos, outPos + wanted, wanted < unpackSize);
    if (end !== outPos + wanted) throw damaged();
    outPos = end;
    if (wanted < unpackSize) return output;
    if (!rc.isAtEnd() || chunk.remaining !== 0) throw damaged();
    if (partial && outPos === target) return output;
  }
}

function read32(buffer, offset) {
  return (buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16) | (buffer[offset + 3] << 24)) >>> 0;
}

function write32(buffer, offset, value) {
  buffer[offset] = value & 0xFF;
  buffer[offset + 1] = (value >>> 8) & 0xFF;
  buffer[offset + 2] = (value >>> 16) & 0xFF;
  buffer[offset + 3] = (value >>> 24) & 0xFF;
}

function testMsByte(value) {
  return ((value + 1) & 0xFE) === 0;
}

/** Undo the x86 CALL/JMP BCJ filter in place. */
export function decodeBcjX86(buffer, startOffset = 0) {
  const size = buffer.length;
  if (size <= 4) return;
  const limit = size - 4;
  const nowPos = (startOffset + 5) >>> 0;
  let prevMask = 0;
  let prevPos = 0;
  for (let i = 0; i < limit; i += 1) {
    if ((buffer[i] & 0xFE) !== 0xE8) continue;
    prevPos = i - prevPos;
    prevMask = prevPos > 3 ? 0 : prevMask >>> prevPos;
    prevPos = i;
    if (testMsByte(buffer[i + 4]) && (prevMask === 0 || (
      prevMask <= 4 && prevMask !== 3 && !testMsByte(buffer[i + 1 + (prevMask >> 1)])
    ))) {
      const src = read32(buffer, i + 1);
      const pc = (0 - ((nowPos + i) >>> 0)) >>> 0;
      let dest = (src + pc) >>> 0;
      if (prevMask !== 0) {
        const j = (prevMask & 6) << 2;
        if (testMsByte(dest >>> j)) {
          dest = (dest ^ (((0x100 << j) >>> 0) - 1)) >>> 0;
          dest = (dest + pc) >>> 0;
        }
      }
      dest &= 0x01FFFFFF;
      dest = (dest | ((0 - (dest & 0x01000000)) >>> 0)) >>> 0;
      write32(buffer, i + 1, dest);
      i += 4;
    } else {
      prevMask |= 8;
    }
  }
}

/** Undo the ARM BCJ filter in place. */
export function decodeBcjArm(buffer, startOffset = 0) {
  const size = buffer.length & ~3;
  for (let i = 0; i < size; i += 4) {
    if (buffer[i + 3] !== 0xEB) continue;
    let src = ((buffer[i + 2] << 16) | (buffer[i + 1] << 8) | buffer[i]) * 4;
    let dest = (src - ((startOffset + i + 8) >>> 0)) >>> 0;
    dest >>>= 2;
    buffer[i] = dest & 0xFF;
    buffer[i + 1] = (dest >>> 8) & 0xFF;
    buffer[i + 2] = (dest >>> 16) & 0xFF;
  }
}

/** Undo the ARM64 BCJ filter in place. */
export function decodeBcjArm64(buffer, startOffset = 0) {
  const size = buffer.length & ~3;
  for (let i = 0; i < size; i += 4) {
    const pc = ((startOffset >>> 0) + i) >>> 0;
    const instr = read32(buffer, i);
    if ((instr >>> 26) === 0x25) {
      const offset = (instr + ((0 - (pc >>> 2)) >>> 0)) & 0x03FFFFFF;
      write32(buffer, i, (0x94000000 | offset) >>> 0);
    } else if (((instr & 0x9F000000) >>> 0) === 0x90000000) {
      const src = ((instr >>> 29) & 3) | ((instr >>> 3) & 0x001FFFFC);
      if (((src + 0x00020000) & 0x001C0000) !== 0) continue;
      let value = instr & 0x9000001F;
      const dest = (src + ((0 - (pc >>> 12)) >>> 0)) >>> 0;
      value |= ((dest & 3) << 29) >>> 0;
      value |= ((dest & 0x0003FFFC) << 3) >>> 0;
      value |= ((0 - (dest & 0x00020000)) & 0x00E00000) >>> 0;
      write32(buffer, i, value >>> 0);
    }
  }
}

/** Undo the Delta filter in place. */
export function decodeDelta(buffer, distance) {
  if (!Number.isInteger(distance) || distance < 1 || distance > 256) {
    throw new FormatError("The Delta filter properties are damaged.");
  }
  for (let i = 0; i < buffer.length; i += 1) {
    if (i >= distance) buffer[i] = (buffer[i] + buffer[i - distance]) & 0xFF;
  }
}

/** A 4-byte start offset property, or zero when the property is absent. */
export function filterOffset(properties) {
  if (!properties || properties.length === 0) return 0;
  if (properties.length !== 4) throw new FormatError("The BCJ filter properties are damaged.");
  return properties.readUInt32LE ? properties.readUInt32LE(0) : read32(properties, 0);
}
