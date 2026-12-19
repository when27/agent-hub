import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readModel } from "./model-probe.js";

const NOTHING = { model: null, effort: null };

function tempFile(t, name = "transcript.jsonl") {
  const dir = mkdtempSync(join(tmpdir(), "harness-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, name) };
}

test("reads model and effort from Claude assistant lines and skips sidechains and synthetic models", (t) => {
  const { file } = tempFile(t);
  const lines = [
    JSON.stringify({ type: "user", message: { content: "hi" } }),
    JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4" }, effort: { level: "low" } }),
    JSON.stringify({ type: "assistant", isSidechain: true, message: { model: "side-model" }, effort: "max" }),
    JSON.stringify({ type: "assistant", message: { model: "<synthetic>" }, effort: "high" }),
    JSON.stringify({ type: "assistant", message: { model: "claude-opus-4" }, effort: "high" }),
  ];
  writeFileSync(file, lines.join("\n") + "\n");
  assert.deepEqual(readModel(file), { model: "claude-opus-4", effort: "high" });

  // A later sidechain line is skipped, so the previous real line still wins.
  appendFileSync(file, JSON.stringify({ type: "assistant", isSidechain: true, message: { model: "x" }, effort: "max" }) + "\n");
  assert.deepEqual(readModel(file), { model: "claude-opus-4", effort: "high" });
});

test("reads model and effort from Codex turn_context lines", (t) => {
  const { file } = tempFile(t);
  writeFileSync(file, [
    JSON.stringify({ type: "response_item", payload: {} }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-5-codex", effort: "medium" } }),
    JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.1", effort: "high" } }),
  ].join("\n"));
  assert.deepEqual(readModel(file), { model: "gpt-5.1", effort: "high" });

  // One field only.
  writeFileSync(file, JSON.stringify({ type: "turn_context", payload: { model: "gpt-5" } }));
  assert.deepEqual(readModel(file), { model: "gpt-5", effort: null });
});

test("only the last 256 KB is read", (t) => {
  const { file } = tempFile(t);
  const old = JSON.stringify({ type: "assistant", message: { model: "old-model" }, effort: "low" });
  writeFileSync(file, old + "\n" + "x".repeat(300 * 1024));
  assert.deepEqual(readModel(file), NOTHING, "the old line is outside the tail");

  appendFileSync(file, "\n" + JSON.stringify({ type: "assistant", message: { model: "new-model" }, effort: "high" }));
  assert.deepEqual(readModel(file), { model: "new-model", effort: "high" });
});

test("a cut first line is ignored instead of being parsed", (t) => {
  const { file } = tempFile(t);
  const line = JSON.stringify({ type: "assistant", message: { model: "cut-model" }, effort: "high" });
  const prefixLength = 100;
  const max = 256 * 1024;
  // The tail starts exactly at the valid line, but it is the cut first line of the read window.
  writeFileSync(file, "p".repeat(prefixLength) + line + "\n" + "z".repeat(max - line.length - 1));
  assert.deepEqual(readModel(file), NOTHING);
});

test("huge lines, malformed JSON, other formats, missing files, folders and links give nothing", (t) => {
  const { dir, file } = tempFile(t);
  assert.deepEqual(readModel(join(dir, "missing.jsonl")), NOTHING);
  assert.deepEqual(readModel(dir), NOTHING, "a folder");
  assert.deepEqual(readModel("relative/file.jsonl"), NOTHING);
  assert.deepEqual(readModel(join(dir, "notes.txt")), NOTHING);
  assert.deepEqual(readModel(null), NOTHING);
  assert.doesNotThrow(() => readModel(undefined));

  writeFileSync(file, "{" + "x".repeat(400 * 1024));
  assert.deepEqual(readModel(file), NOTHING, "a huge line without a complete tail");

  writeFileSync(file, "{\nnot json\n[]\nnull\n" + JSON.stringify({ type: "other", model: "nope" }) + "\n");
  assert.deepEqual(readModel(file), NOTHING);

  let linked = false;
  try {
    symlinkSync(file, join(dir, "link.jsonl"));
    linked = true;
  } catch { /* Windows without link rights */ }
  if (linked) assert.deepEqual(readModel(join(dir, "link.jsonl")), NOTHING, "a link is not followed");
});

test("model and effort are limited to 120 and 40 characters", (t) => {
  const { file } = tempFile(t);
  writeFileSync(file, JSON.stringify({
    type: "assistant",
    message: { model: "m".repeat(300) },
    effort: "e".repeat(100),
  }));
  const result = readModel(file);
  assert.equal(result.model.length, 120);
  assert.equal(result.effort.length, 40);
});