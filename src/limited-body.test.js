import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readLimitedBody, readRequestBody } from "./limited-body.js";
import { damageText, forRounds } from "../dev/generated-input.js";

const DEFAULT_ROUNDS = 400;

/** An async body that yields chunks with their shape and can fail at any position, including after the last one. */
function fakeBody(chunks, failAt = -1, failure = new Error("boom")) {
  const state = { pulled: 0, closed: false };
  const body = {
    async *[Symbol.asyncIterator]() {
      try {
        for (const chunk of chunks) {
          if (state.pulled === failAt) throw failure;
          state.pulled += 1;
          yield chunk;
        }
        if (state.pulled === failAt) throw failure;
      } finally {
        state.closed = true;
      }
    },
  };
  return { body, state, failure };
}

test("an exact limit is accepted and one byte past it is refused", async () => {
  for (const [maxBytes, chunks, expected] of [
    [4, ["ab", "cd"], "abcd"],
    [4, [Buffer.from("abcd")], "abcd"],
    [2, ["é"], "é"],
    [1, ["é"], { tooLarge: true }],
    [0, [], ""],
    [0, ["x"], { tooLarge: true }],
    [4, ["abcde", "f"], { tooLarge: true }],
    [4, ["abcd", "ef"], { tooLarge: true }],
  ]) {
    const request = fakeBody(chunks);
    const label = JSON.stringify({ maxBytes, chunks: chunks.map(String) });
    assert.deepEqual(await readRequestBody(request.body, maxBytes), typeof expected === "string" ? { text: expected } : expected, label);
    if (typeof expected === "string") {
      const bytes = chunks.map((chunk) => Buffer.from(chunk));
      assert.deepEqual(await readLimitedBody({ body: fakeBody(bytes).body }, maxBytes), Buffer.from(expected), label);
    } else {
      const { body } = fakeBody(chunks.map((chunk) => Buffer.from(chunk)));
      await assert.rejects(readLimitedBody({ body }, maxBytes), (error) => {
        assert.ok(error instanceof RangeError);
        assert.equal(error.message, `The answer is larger than ${maxBytes} bytes.`);
        return true;
      }, label);
    }
  }
  assert.deepEqual(await readLimitedBody({ body: null }, 4), Buffer.alloc(0));
  assert.deepEqual(await readLimitedBody({}, 4), Buffer.alloc(0));
});

test("readLimitedBody stops reading as soon as the limit is crossed", async () => {
  const { body, state } = fakeBody([Buffer.alloc(4), Buffer.alloc(1), Buffer.alloc(10)]);
  await assert.rejects(readLimitedBody({ body }, 4), RangeError);
  assert.equal(state.pulled, 2, "the third chunk was never pulled");
  assert.equal(state.closed, true, "the download was closed");
});

test("an error, abort or premature close at each chunk is reported and releases the stream", async () => {
  const failures = [
    new Error("socket error"),
    Object.assign(new Error("aborted"), { name: "AbortError" }),
    Object.assign(new Error("premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" }),
  ];
  let injected = 0;
  for (const failure of failures) {
    for (let failAt = 0; failAt <= 3; failAt += 1) {
      const chunks = [Buffer.from("ab"), Buffer.from("cd"), Buffer.from("ef")];
      const request = fakeBody(chunks, failAt, failure);
      assert.deepEqual(await readRequestBody(request.body, 100), { error: true }, `${failure.message} at ${failAt}`);
      assert.equal(request.state.closed, true);
      const response = fakeBody(chunks, failAt, failure);
      await assert.rejects(readLimitedBody({ body: response.body }, 100), (thrown) => thrown === failure, `${failure.message} at ${failAt}`);
      assert.equal(response.state.closed, true);
      injected += 1;
    }
  }
  assert.equal(injected, 12);
});

test("buffers and Uint8Array views are read without changing them", async () => {
  const backing = Buffer.from("é😀x");
  const requestChunks = [backing.subarray(0, 2), backing.subarray(2, 6), backing.subarray(6), " tail"];
  const snapshot = Buffer.from(backing);
  const result = await readRequestBody(fakeBody(requestChunks).body, 100);
  assert.deepEqual(result, { text: "é😀x tail" });
  assert.deepEqual(backing, snapshot);
});

test("random chunk splits, including inside UTF-8 characters, round trip or report tooLarge", async () => {
  let multiByteSplits = 0;
  let decoded = 0;
  let tooLarge = 0;
  const rounds = await forRounds(DEFAULT_ROUNDS, async (random) => {
    const samples = ["", "abc", "é", "日本", "😀", "a\u2028b", "\ud800", "x".repeat(40)];
    const text = damageText(random, random.pick(samples) + random.pick(samples));
    const bytes = Buffer.from(text, "utf8");
    const chunks = [];
    for (let start = 0; start < bytes.length;) {
      const end = Math.min(bytes.length, start + 1 + random.int(7));
      if (start < end && bytes.subarray(start, end).length && bytes[start] >= 0x80) multiByteSplits += 1;
      const slice = bytes.subarray(start, end);
      chunks.push(random.chance(0.5) ? slice : new Uint8Array(slice));
      start = end;
    }
    const maxBytes = Math.max(0, bytes.length + random.int(5) - 2);
    const request = await readRequestBody(fakeBody(chunks).body, maxBytes);
    if (bytes.length <= maxBytes) {
      assert.deepEqual(request, { text: bytes.toString("utf8") });
      decoded += 1;
    } else {
      assert.deepEqual(request, { tooLarge: true });
      tooLarge += 1;
    }
    const response = fakeBody(chunks);
    if (bytes.length <= maxBytes) {
      assert.deepEqual(await readLimitedBody({ body: response.body }, maxBytes), Buffer.from(bytes));
    } else {
      await assert.rejects(readLimitedBody({ body: response.body }, maxBytes), RangeError);
    }
  });
  if (rounds >= DEFAULT_ROUNDS) {
    assert.ok(multiByteSplits > 0, "some chunks started inside a multi-byte character");
    assert.ok(decoded > 0 && tooLarge > 0, "both accepted and oversized bodies were generated");
  }
});
