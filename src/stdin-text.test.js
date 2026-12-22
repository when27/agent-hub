import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readStdinText } from "./stdin-text.js";

test("stdin text joins characters that were cut between two chunks", async () => {
  const bytes = Buffer.from("größe €");
  assert.equal(await readStdinText(Readable.from([bytes.subarray(0, 3), bytes.subarray(3, 9), bytes.subarray(9)])), "größe €");
});

test("a string stands for stdin, and no stdin is empty text", async () => {
  assert.equal(await readStdinText("héllo"), "héllo");
  assert.equal(await readStdinText(""), "");
  assert.equal(await readStdinText(undefined), "");
  assert.equal(await readStdinText(null), "");
});

test("the limit counts bytes, for streams and strings alike", async () => {
  assert.equal(await readStdinText("éé", { maxBytes: 4 }), "éé");
  await assert.rejects(readStdinText("ééa", { maxBytes: 4 }), { message: "Standard input is too large." });
  await assert.rejects(readStdinText(Readable.from(["abc", "de"]), { maxBytes: 4, tooLarge: "Too long." }), { message: "Too long." });
});
