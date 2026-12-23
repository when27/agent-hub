// Where each frame of a zstd file ends. Some Node.js versions unpack only the first frame per call and others all of
// them, and then one damaged frame loses the good ones before it. The format is described in RFC 8878.

const FRAME_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC = 0x184d2a50;
const CONTENT_SIZE_BYTES = [0, 2, 4, 8];
const DICTIONARY_ID_BYTES = [0, 1, 2, 4];
const RLE_BLOCK = 1;
const RESERVED_BLOCK = 3;

/** The position after the frame that starts at `start`, or undefined when it is unfinished or is no frame. */
export function zstdFrameEnd(data, start = 0) {
  if (start + 5 > data.length) return undefined;
  const magic = data.readUInt32LE(start);
  let at = start + 4;
  if ((magic & 0xfffffff0) === SKIPPABLE_MAGIC) {
    if (at + 4 > data.length) return undefined;
    at += 4 + data.readUInt32LE(at);
    return at <= data.length ? at : undefined;
  }
  if (magic !== FRAME_MAGIC) return undefined;

  const descriptor = data[at];
  const isSingleSegment = (descriptor & 0x20) !== 0;
  const contentSizeFlag = descriptor >> 6;
  at += 1 + DICTIONARY_ID_BYTES[descriptor & 3];
  // A single segment has no window size, but always at least one byte of content size.
  at += isSingleSegment ? CONTENT_SIZE_BYTES[contentSizeFlag] || 1 : 1 + CONTENT_SIZE_BYTES[contentSizeFlag];

  for (let isLast = false; !isLast;) {
    if (at + 3 > data.length) return undefined;
    const header = data.readUIntLE(at, 3);
    const type = (header >> 1) & 3;
    if (type === RESERVED_BLOCK) return undefined;
    isLast = (header & 1) !== 0;
    at += 3 + (type === RLE_BLOCK ? 1 : header >> 3);
  }
  if (descriptor & 0x04) at += 4;
  return at <= data.length ? at : undefined;
}
