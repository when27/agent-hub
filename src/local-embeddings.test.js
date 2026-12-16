import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { files, modelDir, verifyModelFile } from "./embedding-model.js";
import { embedTexts, nativeFailureMessage, releaseEmbeddings, vcRedistUrl } from "./local-embeddings.js";

test("bad model bytes and invalid text input are rejected before inference", async () => {
  assert.throws(() => verifyModelFile("tokenizer.json", Buffer.from("{}")), /checksum/);
  await assert.rejects(embedTexts([null]), TypeError);
  assert.deepEqual(await embedTexts([]), []);
  assert.equal(vcRedistUrl("arm64"), "https://aka.ms/vc14/vc_redist.arm64.exe");
  assert.equal(vcRedistUrl("x64"), "https://aka.ms/vc14/vc_redist.x64.exe");
  assert.match(nativeFailureMessage("onnxruntime-node", "win32", "x64"), /Visual C\+\+ Redistributable/);
  assert(nativeFailureMessage("onnxruntime-node", "linux", "x64").includes("onnxruntime-node"));
});

const installed = Object.keys(files).every(name => existsSync(modelDir + name));
test("offline MiniLM ranks related text and safely releases and reopens", {
  skip: installed ? false : "Run npm run setup:embeddings for local model tests",
}, async t => {
  t.after(releaseEmbeddings);
  const query = "look up a file";
  const result = embedTexts([query, "search for files by name", "bake chocolate cake"]);
  const released = releaseEmbeddings();
  const [q, related, unrelated] = await result;
  await released;
  const dot = v => v.reduce((score, n, i) => score + q[i] * n, 0);
  assert.equal(q.length, 384);
  assert.ok(Math.abs(dot(q) - 1) < 1e-5);
  assert.ok(dot(related) > dot(unrelated) + 0.2);
  const [reopened] = await embedTexts([query]);
  assert.ok(dot(reopened) > 0.98);
});
