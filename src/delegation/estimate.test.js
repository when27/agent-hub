import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens, namedFiles, textTokens } from "./estimate.js";

const base = mkdtempSync(join(tmpdir(), "hub-estimate-"));
test.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function project(name, files) {
  const root = join(base, name);
  for (const [path, size] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "x".repeat(size));
  }
  return root;
}

test("tokens are counted from bytes and rounded up", () => {
  assert.deepEqual([0, 1, 4, 5].map(estimateTokens), [0, 1, 1, 2]);
  assert.equal(textTokens("é".repeat(4)), 2, "two bytes each");
});

test("files are found in the ways a task names them, once each", () => {
  const root = project("names", { "src/a.js": 400, "docs/guide.md": 8, "package.json": 40, "LICENSE": 4, "src/deep/b.test.js": 5 });
  const task = "Fix src/a.js:20-30 (see `docs/guide.md`, \"package.json\"), then .\\src\\a.js again and src\\deep\\b.test.js. Not v1.2.3, e.g. nothing.js or a license.";
  assert.deepEqual(namedFiles(task, root), [
    { path: "src/a.js", tokens: 100 }, { path: "docs/guide.md", tokens: 2 }, { path: "package.json", tokens: 10 }, { path: "src/deep/b.test.js", tokens: 2 },
  ]);
  assert.deepEqual(namedFiles("", root), []);
  assert.deepEqual(namedFiles("look at src/ and docs", root), [], "folders are not files");
});

test("nothing outside the folder and no private file is named", (t) => {
  const root = project("private", { "src/a.js": 4, ".env": 4, "local/.env": 4, "secrets/x.json": 4, "id_rsa.pem": 4 });
  const outside = project("outside", { "secret.md": 4 });
  const task = `../outside/secret.md ${join(outside, "secret.md")} .env local/.env secrets/x.json id_rsa.pem src/../src/a.js`;
  assert.deepEqual(namedFiles(task, root), [{ path: "src/a.js", tokens: 1 }]);
  try {
    symlinkSync(outside, join(root, "link"), "junction");
  } catch {
    return t.skip("links are not allowed here");
  }
  assert.deepEqual(namedFiles("link/secret.md", root), []);
});

test("a computer that the task names is never contacted", () => {
  const root = project("network", { "src/a.js": 4 });
  const started = performance.now();
  // Addresses that are reserved for examples: asking them takes about 20 seconds.
  assert.deepEqual(namedFiles("\\\\192.0.2.1\\share\\a.txt //192.0.2.2/lib/x.js src/a.js", root), [{ path: "src/a.js", tokens: 1 }]);
  assert.ok(performance.now() - started < 2000, `${performance.now() - started} ms`);
});

test("a file is found by its full path, also through a link to the project", (t) => {
  const root = project("real", { "src/a.js": 4 });
  assert.deepEqual(namedFiles(join(root, "src", "a.js"), root), [{ path: "src/a.js", tokens: 1 }]);
  const link = join(base, "linked");
  try {
    symlinkSync(root, link, "junction");
  } catch {
    return t.skip("links are not allowed here");
  }
  assert.deepEqual(namedFiles(join(link, "src", "a.js"), link), [{ path: "src/a.js", tokens: 1 }]);
});

test("a huge task stays fast and names at most 20 files", () => {
  const root = project("many", Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`f${index}.js`, 4])));
  assert.equal(namedFiles(Array.from({ length: 25 }, (_, index) => `f${index}.js`).join(" "), root).length, 20);
  const started = performance.now();
  for (const text of ["a/".repeat(100_000), "a.b ".repeat(100_000), "x".repeat(400_000), ".".repeat(200_000), "/\\".repeat(100_000)]) namedFiles(text, root);
  assert.ok(performance.now() - started < 5000, `${performance.now() - started} ms`);
});

test("candidate names stop at 200 and paths stop at 500 characters", () => {
  const root = project("limits", { "f.js": 4 });
  const missing = (count) => Array.from({ length: count }, (_, index) => `missing${index}.js`);
  assert.deepEqual(namedFiles([...missing(199), "f.js"].join(" "), root), [{ path: "f.js", tokens: 1 }], "the 200th candidate is still checked");
  assert.deepEqual(namedFiles([...missing(200), "f.js"].join(" "), root), [], "the 201st candidate is ignored");

  const atLimit = `${"./".repeat(248)}f.js`;
  const overLimit = `${"./".repeat(247)}.//f.js`;
  assert.equal(atLimit.length, 500);
  assert.equal(overLimit.length, 501);
  assert.deepEqual(namedFiles(atLimit, root), [{ path: "f.js", tokens: 1 }], "a 500-character word is checked");
  assert.deepEqual(namedFiles(overLimit, root), [], "a 501-character word is ignored");
});

test("a directory with an allowed file extension is not reported as a file", () => {
  const root = project("directory", { "folder.js/inside.txt": 4, "real.js": 4 });
  assert.deepEqual(namedFiles("folder.js real.js", root), [{ path: "real.js", tokens: 1 }]);
});
