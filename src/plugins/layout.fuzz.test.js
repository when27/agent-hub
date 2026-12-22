import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../file-inspect/reader.js";
import { damageJson, forRounds, randomJson } from "../../dev/generated-input.js";
import { createLayoutParser, layoutError } from "./layout.js";

const DEFAULT_ROUNDS = 300;

const samples = () => [
  {
    version: 1, id: "numbers", title: "Numbers", extensions: [".num"], endian: "little",
    magic: [{ offset: 0, hex: "4e554d" }],
    fields: [
      { name: "Version", type: "u8" },
      { name: "Kind", type: "u8", values: { "1": "Player", "2": "World" } },
      { name: "Flags", type: "u32", format: "hex" },
      { name: "Size", type: "u32", format: "size" },
      { name: "When", type: "u32", format: "time" },
      { name: "Title length", type: "u16", hidden: true },
      { name: "Title", type: "text", length: "Title length", encoding: "utf8" },
      { name: "Path", type: "cstring", maxLength: 64, encoding: "latin1" },
      { name: "Id", type: "bytes", length: 4 },
      { type: "skip", length: 2 },
      { name: "Only", type: "u16", when: { field: "Version", atLeast: 2 } },
    ],
  },
  {
    version: 1, id: "items", title: "Items", extensions: [".items"],
    fields: [
      { name: "Count", type: "u8" },
      { name: "Items", type: "list", count: "Count", row: "{Name}  {Size}",
        fields: [
          { name: "Name", type: "cstring", maxLength: 32 },
          { name: "Size", type: "u16" },
          { name: "Flags", type: "u8", hidden: true },
        ] },
      { type: "seek", offset: 0 },
      { name: "First", type: "u8" },
    ],
  },
  {
    version: 1, id: "nested", title: "Nested", extensions: [".nested"], endian: "big",
    fields: [
      { name: "Groups count", type: "u8" },
      { name: "Groups", type: "list", count: "Groups count", row: "{Name}", fields: [
        { name: "Name", type: "cstring" },
        { name: "Tags", type: "list", count: 2, row: "Tag={Tag}", fields: [
          { name: "Tag", type: "u16" },
          { name: "Extra", type: "u16", when: { field: "Tag", atLeast: 5 } },
        ] },
      ] },
    ],
  },
];

function randomBytes(random, maxLength = 256) {
  const length = random.int(maxLength + 1);
  const buffer = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) buffer[index] = random.int(256);
  return buffer;
}

function preview(value) {
  try {
    return JSON.stringify(value).slice(0, 200);
  } catch {
    return String(value);
  }
}

function assertReportShape(report, label) {
  assert.ok(report !== null && typeof report === "object", label);
  assert.ok(Array.isArray(report.facts) && report.facts.length <= 40, `${label}: facts`);
  for (const fact of report.facts) {
    assert.ok(Array.isArray(fact) && fact.length === 2, `${label}: fact shape`);
    assert.equal(typeof fact[0], "string", `${label}: fact name`);
    assert.equal(typeof fact[1], "string", `${label}: fact value`);
  }
  assert.ok(Array.isArray(report.lists), `${label}: lists`);
  for (const list of report.lists) {
    assert.ok(list !== null && typeof list === "object", `${label}: list entry`);
    assert.equal(typeof list.heading, "string", `${label}: list heading`);
    assert.ok(Number.isSafeInteger(list.total) && list.total >= 0, `${label}: list total`);
    assert.ok(Array.isArray(list.rows) && list.rows.length <= 200, `${label}: list rows`);
    for (const row of list.rows) assert.equal(typeof row, "string", `${label}: row`);
  }
  assert.ok(Array.isArray(report.notes), `${label}: notes`);
  for (const note of report.notes) assert.equal(typeof note, "string", `${label}: note`);
}

test("fuzzed layouts never make layoutError throw, and accepted layouts only throw FormatError", async () => {
  const validSamples = samples();
  for (const sample of validSamples) assert.equal(layoutError(sample), undefined, sample.id);
  // Clone once so a failed round cannot leak a mutation into later rounds.
  let accepted = 0;
  let inspected = 0;
  let formatErrors = 0;
  await forRounds(DEFAULT_ROUNDS, (random) => {
    let candidate;
    const mode = random.int(4);
    if (mode === 0) {
      candidate = structuredClone(random.pick(validSamples));
    } else if (mode === 1) {
      candidate = randomJson(random, 3);
    } else {
      candidate = structuredClone(random.pick(validSamples));
      const steps = 1 + random.int(2);
      for (let step = 0; step < steps; step += 1) candidate = damageJson(random, candidate);
    }
    const label = `candidate=${preview(candidate)}`;
    let problem;
    try {
      problem = layoutError(candidate);
    } catch (error) {
      assert.fail(`${label}: layoutError threw ${error?.name}: ${error?.message}`);
    }
    assert.ok(problem === undefined || typeof problem === "string", `${label}: layoutError result`);
    if (problem !== undefined) return;
    accepted += 1;

    let parser;
    try {
      parser = createLayoutParser(candidate);
    } catch (error) {
      assert.fail(`${label}: createLayoutParser threw ${error?.name}: ${error?.message}`);
    }
    const buffer = randomBytes(random);
    const name = random.pick(["x.sav", "x.num", "x.items", "x.nested", "", "UPPER.SAV"]);
    let matched;
    try {
      matched = parser.matches(bufferReader(buffer), name);
    } catch (error) {
      assert.fail(`${label}: matches threw ${error?.name}: ${error?.message}`);
    }
    assert.equal(typeof matched, "boolean", `${label}: matches result`);

    const options = {
      offset: random.chance(0.1) ? random.int(1e9) : random.int(4),
      limit: random.int(250),
    };
    const started = performance.now();
    try {
      const report = parser.inspect(bufferReader(buffer), options);
      assertReportShape(report, label);
      inspected += 1;
    } catch (error) {
      if (!(error instanceof FormatError)) {
        assert.fail(`${label}: inspect threw ${error?.name}: ${error?.message}`);
      }
      formatErrors += 1;
    } finally {
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 3000, `${label}: inspect took ${Math.round(elapsed)} ms`);
    }
  });
  assert.ok(accepted > 0, `expected damaged layouts to stay valid (accepted=${accepted})`);
  assert.equal(inspected + formatErrors, accepted, "every accepted layout reached inspect");
});