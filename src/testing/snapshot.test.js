import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { snapshotChanges, takeSnapshot } from "./snapshot.js";

let base;
before(() => { base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "snapshot test "))); });
after(() => { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });

function fakeRepository(head, entries) {
  return {
    commitBefore: async () => head,
    changedEntries: async (given) => {
      assert.equal(given, head);
      return entries;
    },
  };
}

function writeFile(root, name, text) {
  const full = path.join(root, ...name.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

test("a snapshot names changed, deleted and new files", async () => {
  const root = path.join(base, "changes");
  writeFile(root, "a.txt", "one");
  writeFile(root, "b.txt", "two");
  const entries = [{ oldPath: "a.txt", newPath: "a.txt" }, { oldPath: "b.txt", newPath: "b.txt" }];
  const repository = fakeRepository("head-1", entries);
  const first = await takeSnapshot(repository, root);
  const same = await takeSnapshot(repository, root);
  assert.deepEqual(same, first);
  assert.deepEqual(snapshotChanges(first, same), []);

  writeFile(root, "a.txt", "changed");
  fs.rmSync(path.join(root, "b.txt"));
  writeFile(root, "c.txt", "new");
  const second = await takeSnapshot(fakeRepository("head-1", [
    { oldPath: "a.txt", newPath: "a.txt" },
    { oldPath: "b.txt", newPath: null },
    { oldPath: null, newPath: "c.txt" },
  ]), root);
  assert.deepEqual(snapshotChanges(first, second), ["a.txt", "b.txt", "c.txt"]);
});

test("a snapshot notices another head", async () => {
  const root = path.join(base, "head");
  writeFile(root, "a.txt", "same");
  const entries = [{ oldPath: "a.txt", newPath: "a.txt" }];
  const first = await takeSnapshot(fakeRepository("head-1", entries), root);
  const second = await takeSnapshot(fakeRepository("head-2", entries), root);
  assert.deepEqual(snapshotChanges(first, second), ["HEAD commit"]);
});

test("a changed private file is called a private file", async () => {
  const root = path.join(base, "secret");
  writeFile(root, ".env", "SECRET=one");
  const entries = [{ oldPath: ".env", newPath: ".env" }];
  const first = await takeSnapshot(fakeRepository("head", entries), root);
  writeFile(root, ".env", "SECRET=two");
  const second = await takeSnapshot(fakeRepository("head", entries), root);
  assert.deepEqual(snapshotChanges(first, second), ["a private file"]);
});

test("a change of the execute bit is noticed", { skip: process.platform === "win32" && "Windows has no execute bit" }, async () => {
  const root = path.join(base, "mode");
  const file = path.join(root, "run.sh");
  writeFile(root, "run.sh", "#!/bin/sh\n");
  fs.chmodSync(file, 0o755);
  const repository = fakeRepository("head", [{ oldPath: "run.sh", newPath: "run.sh" }]);
  const first = await takeSnapshot(repository, root);
  fs.chmodSync(file, 0o644);
  const second = await takeSnapshot(repository, root);
  assert.deepEqual(snapshotChanges(first, second), ["run.sh"]);
});
