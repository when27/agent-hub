import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { utf16beText, utf16leText } from "./utf16.js";

test("text in both byte orders, and half a character at the end is left out", () => {
  const text = "Grüße 王 😀";
  const little = Buffer.from(text, "utf16le");
  const big = Buffer.from(little).swap16();
  assert.deepEqual([utf16leText(little), utf16beText(big)], [text, text]);
  assert.deepEqual([utf16leText(little.subarray(0, 5)), utf16beText(big.subarray(0, 5))], ["Gr", "Gr"]);
  assert.deepEqual([utf16leText(Buffer.alloc(0)), utf16leText(Buffer.alloc(1)), utf16beText(Buffer.alloc(1))], ["", "", ""]);
});

test("an odd number of bytes at an odd address does not end the program, as it does in Node.js 24.18", () => {
  // In a program of its own, because Node.js would take this test down without a word.
  const script = `import { utf16leText } from ${JSON.stringify(new URL("./utf16.js", import.meta.url).href)};
    for (const size of [511, 513, 1001, 5001, 100001]) for (const offset of [0, 1, 2, 3]) {
      const text = utf16leText(Buffer.alloc(size + offset, 65).subarray(offset));
      if (text.length !== size >> 1) throw new Error(String(size));
    }
    console.log("alive");`;
  assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }).trim(), "alive");
});
