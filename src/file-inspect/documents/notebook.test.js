import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { notebookParser } from "./notebook.js";

const notebook = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: "python3", language: "python" }, language_info: { name: "python" } },
  cells: [
    { cell_type: "markdown", source: ["# Title\n", "more text"], metadata: {}, outputs: [] },
    {
      cell_type: "code",
      source: "x = 1",
      metadata: {},
      outputs: [
        { output_type: "stream", name: "stdout", text: ["hello\n"] },
        { output_type: "display_data", data: { "image/png": "a".repeat(100), "text/plain": "<image>" } },
      ],
    },
    { cell_type: "code", source: ["bad()"], metadata: {}, outputs: [{ output_type: "error", traceback: ["line1", "line2"] }] },
  ],
};

test("lists kernel, language, cells and output kinds with sizes", () => {
  const bytes = Buffer.from(JSON.stringify(notebook), "utf8");
  const reader = bufferReader(bytes);
  assert.equal(notebookParser.matches(reader, "n.ipynb"), true);
  const report = notebookParser.inspect(reader, { name: "n.ipynb", offset: 0, limit: 10 });
  const facts = Object.fromEntries(report.facts);
  assert.equal(facts.Kernel, "python3");
  assert.equal(facts.Language, "python");
  assert.equal(facts.Cells, "3");
  assert.deepEqual(report.lists[0].rows, [
    "1  markdown  # Title more text",
    "2  code  x = 1  [outputs: stream (6 chars); display_data (107 chars)]",
    "3  code  bad()  [outputs: error (10 chars)]",
  ]);
  const paged = notebookParser.inspect(bufferReader(bytes), { name: "n.ipynb", offset: 1, limit: 1 });
  assert.deepEqual(paged.lists[0].rows, ["2  code  x = 1  [outputs: stream (6 chars); display_data (107 chars)]"]);
});

test("rejects invalid JSON and notebooks without a cells list", () => {
  assert.throws(() => notebookParser.inspect(bufferReader(Buffer.from("{nope")), { name: "x.ipynb", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => notebookParser.inspect(bufferReader(Buffer.from("[]")), { name: "x.ipynb", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => notebookParser.inspect(bufferReader(Buffer.from("{\"metadata\":{}}")), { name: "x.ipynb", offset: 0, limit: 5 }), FormatError);
});
test("deeply nested output data does not overflow the stack", () => {
  const deep = `${'{"a":'.repeat(50_000)}1${"}".repeat(50_000)}`;
  const text = `{"cells":[{"cell_type":"code","source":"x","outputs":[{"output_type":"display_data","data":{"a":${deep}}}]}]}`;
  assert.equal(notebookParser.inspect(bufferReader(Buffer.from(text)), { name: "a.ipynb", offset: 0, limit: 5 }).lists[0].total, 1);
});
