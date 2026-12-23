import assert from "node:assert/strict";
import { test } from "node:test";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { damageText, forRounds } from "../../dev/generated-input.js";
import { zstdFrameEnd } from "./zstd-frames.js";

const { ZSTD_c_checksumFlag, ZSTD_c_compressionLevel, ZSTD_c_contentSizeFlag } = constants;
const SKIPPABLE = Buffer.from([0x5f, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);

function frameOf(content, { checksum = 0, contentSize = 1, level = 3 } = {}) {
  return zstdCompressSync(content, {
    params: { [ZSTD_c_checksumFlag]: checksum, [ZSTD_c_contentSizeFlag]: contentSize, [ZSTD_c_compressionLevel]: level },
  });
}

/** Text that packs well, bytes that do not pack, or one repeated byte: the three kinds of blocks. */
function randomContent(random) {
  const size = [0, 1, 200, 255, 256, 300, 65_791, 65_792, 70_000, 300_000][random.int(10)];
  const kind = random.int(3);
  if (kind === 0) return Buffer.alloc(size, 65);
  if (kind === 1) return Buffer.from("tool call ".repeat(size / 10 + 1)).subarray(0, size);
  return Buffer.from(Uint8Array.from({ length: size }, () => random.int(256)));
}

test("property: frames of every size and kind are cut where they were joined", async () => {
  await forRounds(60, (random) => {
    const contents = Array.from({ length: 1 + random.int(4) }, () => randomContent(random));
    const frames = contents.map((content) => frameOf(content, { checksum: random.int(2), contentSize: random.int(2), level: 1 + random.int(5) }));
    const joined = Buffer.concat(frames);
    let at = 0;
    for (const [index, frame] of frames.entries()) {
      const end = zstdFrameEnd(joined, at);
      assert.equal(end, at + frame.length, `frame ${index} of ${contents.map((content) => content.length)}`);
      assert.ok(zstdDecompressSync(joined.subarray(at, end)).equals(contents[index]));
      at = end;
    }
    assert.equal(at, joined.length);
    // Every cut inside the last frame leaves it unfinished.
    const last = frames.at(-1);
    assert.equal(zstdFrameEnd(last.subarray(0, random.int(last.length))), undefined);
  });
});

test("a skippable frame is passed over, also when its size is a lie", () => {
  const frame = frameOf(Buffer.from("after"));
  assert.equal(zstdFrameEnd(Buffer.concat([SKIPPABLE, frame])), SKIPPABLE.length);
  assert.equal(zstdFrameEnd(SKIPPABLE.subarray(0, -1)), undefined);
  assert.equal(zstdFrameEnd(SKIPPABLE.subarray(0, 6)), undefined);
  const huge = Buffer.from(SKIPPABLE);
  huge.writeUInt32LE(0xffffffff, 4);
  assert.equal(zstdFrameEnd(huge), undefined);
});

/** A frame with this descriptor: a raw block, a repeated byte and a last packed block, as RFC 8878 lays them out. */
function handmadeFrame(descriptor) {
  const isSingleSegment = Boolean(descriptor & 32);
  const windowSize = isSingleSegment ? 0 : 1;
  const dictionaryId = [0, 1, 2, 4][descriptor % 4];
  const contentSize = [isSingleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6];
  const checksum = descriptor & 4 ? 4 : 0;
  // Bytes of 0xff in the header: taken for the start of a block they would be of the reserved kind.
  return Buffer.concat([
    Buffer.from([0x28, 0xb5, 0x2f, 0xfd, descriptor]), Buffer.alloc(windowSize + dictionaryId + contentSize, 0xff),
    Buffer.from([5 << 3, 0, 0]), Buffer.alloc(5, 0xff),
    Buffer.from([(200 << 3 | 1 << 1) & 0xff, 200 >> 5, 0]), Buffer.alloc(1, 0xff),
    Buffer.from([(300 << 3 | 2 << 1 | 1) & 0xff, 300 >> 5, 0]), Buffer.alloc(300, 0xff),
    Buffer.alloc(checksum, 0xff),
  ]);
}

test("every kind of header is measured to the byte, and one byte less is unfinished", () => {
  for (let descriptor = 0; descriptor < 256; descriptor += 1) {
    const frame = handmadeFrame(descriptor);
    assert.equal(zstdFrameEnd(frame), frame.length, `descriptor ${descriptor}`);
    assert.equal(zstdFrameEnd(Buffer.concat([frame, Buffer.alloc(9)])), frame.length, `descriptor ${descriptor} with more behind it`);
    assert.equal(zstdFrameEnd(frame.subarray(0, -1)), undefined, `descriptor ${descriptor} cut short`);
  }
});

test("the shortest frames are whole, and a wrong mark or a reserved block is no frame", () => {
  const empty = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0, 1, 0, 0]);
  assert.equal(zstdFrameEnd(empty), empty.length);
  const nothingSkipped = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
  assert.equal(zstdFrameEnd(nothingSkipped), nothingSkipped.length);
  for (const [position, value] of [[0, 0x29], [3, 0xfc], [6, 7]]) {
    const wrong = Buffer.from(empty);
    wrong[position] = value;
    assert.equal(zstdFrameEnd(Buffer.concat([wrong, Buffer.alloc(9)])), undefined, `byte ${position}`);
  }
  for (const data of [Buffer.alloc(0), Buffer.from("{}"), Buffer.from("no frame at all"), Buffer.alloc(64)]) assert.equal(zstdFrameEnd(data), undefined);
});

test("fuzz: damaged frames never throw and never end outside the data", async () => {
  await forRounds(400, (random) => {
    const frame = frameOf(randomContent(random).subarray(0, 2000), { checksum: random.int(2) });
    const data = random.int(2) ? Buffer.from(damageText(random, frame.toString("latin1")), "latin1") : Buffer.from(frame);
    for (let count = random.int(4); count > 0 && data.length; count -= 1) data[random.int(Math.min(20, data.length))] = random.int(256);
    const end = zstdFrameEnd(data);
    assert.ok(end === undefined || (end > 0 && end <= data.length), `${end} of ${data.length}`);
  });
});
