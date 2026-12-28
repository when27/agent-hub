import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "./platform.js";
import { Transaction } from "./transaction.js";

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "hub-transaction-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("a damaged backup key is refused while a saved rollback snapshot needs it", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "config.txt");
  fs.writeFileSync(file, "old");
  const tx = new Transaction(state);
  tx.write(file, "old", "new");
  const keyPath = join(state, "backup.key");
  fs.writeFileSync(keyPath, "0123456789abcdef");
  await assert.rejects(async () => new Transaction(state).load(), /^Error: Rollback paused: the key .* damaged/);
  await assert.rejects(async () => new Transaction(state).write(file, "new", "newer"), /^Error: Rollback paused: the key .* damaged/);
  assert.equal(fs.readFileSync(keyPath, "utf8"), "0123456789abcdef");
  assert.equal(fs.readFileSync(file, "utf8"), "new");
});

test("only looking at the saved backups never makes a new key", (t) => {
  const state = join(fixture(t), "state");
  fs.mkdirSync(state, { recursive: true });
  const keyPath = join(state, "backup.key");
  const other = join(state, "other");
  fs.writeFileSync(keyPath, "");
  fs.writeFileSync(other, "{}");
  assert.throws(() => new Transaction(state).load(other));
  assert.equal(fs.readFileSync(keyPath, "utf8"), "");
});

test("a damaged backup key with no saved snapshot is replaced and rollback still works", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "config.txt");
  fs.writeFileSync(file, "old");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(join(state, "backup.key"), "");
  const tx = new Transaction(state);
  tx.write(file, "old", "new");
  assert.match(fs.readFileSync(join(state, "backup.key"), "utf8"), /^[0-9a-f]{64}$/);
  new Transaction(state).load();
  await tx.rollback();
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(state).filter((name) => name.includes(".tmp")), []);
});

test("a failure while creating the backup key leaves no partial key", (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "config.txt");
  fs.writeFileSync(file, "old");
  const fsync = fs.fsyncSync;
  let first = true;
  t.mock.method(fs, "fsyncSync", (fd) => {
    if (first) {
      first = false;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return fsync(fd);
  });
  const tx = new Transaction(state);
  assert.throws(() => tx.write(file, "old", "new"), /disk full/);
  assert.equal(fs.existsSync(join(state, "backup.key")), false);
  assert.deepEqual(fs.readdirSync(state), []);
  assert.equal(fs.readFileSync(file, "utf8"), "old");
});

test("commit tries again when the rollback snapshot is briefly in use", (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "created.txt");
  const tx = new Transaction(state);
  tx.write(file, null, "hello");
  const rename = fs.renameSync;
  let busy = 1;
  const last = join(state, "last");
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === last && busy-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(from, to);
  });
  tx.commit();
  assert.equal(fs.existsSync(last), true);
  assert.equal(fs.existsSync(join(state, "pending")), false);
});

test("rollback tries again when a file or model backup is briefly in use", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const created = join(dir, "created.txt");
  const tx = new Transaction(state);
  tx.write(created, null, "hello");
  const unlink = fs.unlinkSync;
  let busy = 1;
  t.mock.method(fs, "unlinkSync", (target) => {
    if (target === created && busy-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return unlink(target);
  });
  await tx.rollback();
  assert.equal(fs.existsSync(created), false);

  const model = join(dir, "model.onnx");
  const backup = model + ".bak";
  fs.writeFileSync(model, "new model");
  fs.writeFileSync(backup, "old model");
  const modelTx = new Transaction(join(dir, "model-state"));
  modelTx.entries = [{ kind: "model", path: model, backup, after: hash(fs.readFileSync(model)) }];
  const rename = fs.renameSync;
  let modelBusy = 1;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === backup && to === model && modelBusy-- > 0)
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(from, to);
  });
  await modelTx.rollback();
  assert.equal(fs.readFileSync(model, "utf8"), "old model");
});
