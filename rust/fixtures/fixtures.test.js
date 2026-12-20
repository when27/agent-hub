import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { FIXTURES, toText } from "./generate.mjs";

for (const [name, build] of Object.entries(FIXTURES)) {
  test(`${name} still matches the page's JavaScript`, () => {
    const saved = readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n");
    assert.ok(saved === toText(build()), `${name} is out of date: run "node rust/fixtures/generate.mjs" and update the Rust port`);
  });
}
