import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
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

test("a failed write leaves no journal entry and removes folders it made", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "changed.txt");
  fs.writeFileSync(file, "changed");
  const tx = new Transaction(state);
  assert.throws(() => tx.write(file, "stale", "new"), /File changed during update/);
  assert.equal(fs.readFileSync(file, "utf8"), "changed");
  assert.equal(tx.entries.length, 0);
  assert.equal(await tx.rollback(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), "changed");

  const newFile = join(dir, "made", "deeper", "note.txt");
  const openSync = fs.openSync;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    if (String(target).startsWith(newFile)) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return openSync(target, ...rest);
  });
  assert.throws(() => tx.write(newFile, null, "hello"), /disk full/);
  assert.equal(fs.existsSync(join(dir, "made")), false);
  assert.equal(tx.entries.length, 0);
  assert.equal(await tx.rollback(), 0);
});

test("rollback with a list keeps newer files, and without one stops before changing anything", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const first = join(dir, "first.txt");
  const second = join(dir, "second.txt");
  const restored = join(dir, "restored.txt");
  for (const file of [first, second, restored]) fs.writeFileSync(file, "old");
  const tx = new Transaction(state);
  tx.write(first, "old", "new");
  tx.write(second, "old", "new");
  tx.write(restored, "old", "new");
  fs.writeFileSync(first, "newer first");
  fs.writeFileSync(second, "newer second");
  const kept = [];
  assert.equal(await tx.rollback(false, kept), 1);
  assert.deepEqual(kept.sort(), ["first.txt", "second.txt"]);
  assert.equal(fs.readFileSync(first, "utf8"), "newer first");
  assert.equal(fs.readFileSync(second, "utf8"), "newer second");
  assert.equal(fs.readFileSync(restored, "utf8"), "old");

  const strict = fixture(t);
  const strictState = join(strict, "state");
  const newer = join(strict, "newer.txt");
  const other = join(strict, "other.txt");
  fs.writeFileSync(newer, "old");
  fs.writeFileSync(other, "old");
  const strictTx = new Transaction(strictState);
  strictTx.write(newer, "old", "new");
  strictTx.write(other, "old", "new");
  fs.writeFileSync(newer, "newer");
  await assert.rejects(strictTx.rollback(), /Rollback paused to preserve newer changes in newer\.txt/);
  assert.equal(fs.readFileSync(other, "utf8"), "new");
  assert.equal(fs.readFileSync(newer, "utf8"), "newer");
});

test("a failed write reports its first error even when removing the temporary file also fails", (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "config.txt");
  fs.writeFileSync(file, "old");
  const renameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === file) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return renameSync(from, to);
  });
  const rmSync = fs.rmSync;
  let removalAttempts = 0;
  t.mock.method(fs, "rmSync", (target, options) => {
    if (String(target).startsWith(file + ".")) {
      removalAttempts++;
      throw Object.assign(new Error("temp in use"), { code: "EACCES" });
    }
    return rmSync(target, options);
  });
  const tx = new Transaction(state);
  assert.throws(() => tx.write(file, "old", "new"), { code: "ENOSPC" });
  assert.ok(removalAttempts > 0, "temporary file removal was attempted");
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.equal(tx.entries.length, 0);
  const loaded = new Transaction(state).load();
  assert.equal(loaded.entries.length, 0);
});

test("a write of text another program already wrote leaves no journal entry", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const file = join(dir, "config.txt");
  fs.writeFileSync(file, "new");
  const tx = new Transaction(state);
  assert.throws(() => tx.write(file, "old", "new"), /File changed during update/);
  assert.equal(tx.entries.length, 0);
  assert.equal(await tx.rollback(), 0);
  assert.equal(fs.readFileSync(file, "utf8"), "new");

  const folder = join(dir, "made");
  const created = join(folder, "note.txt");
  fs.mkdirSync(folder);
  fs.writeFileSync(created, "new");
  assert.throws(() => tx.write(created, null, "new"), /File changed during update/);
  assert.equal(tx.entries.length, 0);
  const loaded = new Transaction(state).load();
  assert.equal(loaded.entries.length, 0);
  assert.equal(await loaded.rollback(), 0);
  assert.equal(fs.readFileSync(created, "utf8"), "new");
});

test("rollback keeps a broken Claude file and restores others, and without a list stops first", async (t) => {
  const before = JSON.stringify({ unrelated: "old" });
  const after = JSON.stringify({ unrelated: "old", mcpServers: { "agent-hub": { command: "hub" } } }) + "\n";
  const broken = '{"secret": "private-claude-content",';

  const dir = fixture(t);
  const state = join(dir, "state");
  const claude = join(dir, ".claude.json");
  const other = join(dir, "other.txt");
  fs.writeFileSync(claude, before);
  fs.writeFileSync(other, "old");
  const tx = new Transaction(state);
  tx.write(claude, before, after);
  tx.write(other, "old", "new");
  fs.writeFileSync(claude, broken);
  const kept = [];
  assert.equal(await tx.rollback(false, kept), 1);
  assert.deepEqual(kept, [".claude.json"]);
  assert.equal(fs.readFileSync(claude, "utf8"), broken);
  assert.equal(fs.readFileSync(other, "utf8"), "old");

  const strict = fixture(t);
  const strictState = join(strict, "state");
  const strictClaude = join(strict, ".claude.json");
  const strictOther = join(strict, "other.txt");
  fs.writeFileSync(strictClaude, before);
  fs.writeFileSync(strictOther, "old");
  const strictTx = new Transaction(strictState);
  strictTx.write(strictClaude, before, after);
  strictTx.write(strictOther, "old", "new");
  fs.writeFileSync(strictClaude, broken);
  await assert.rejects(strictTx.rollback(), (error) => {
    assert.match(error.message, /not valid JSON/);
    assert.equal(error.message.includes("private-claude-content"), false);
    assert.equal(error.message.includes("unrelated"), false);
    return true;
  });
  assert.equal(fs.readFileSync(strictOther, "utf8"), "new");
  assert.equal(fs.readFileSync(strictClaude, "utf8"), broken);
});

test("rollback keeps changed or missing search indexes and restores other entries", async (t) => {
  const dir = fixture(t);
  const state = join(dir, "state");
  const other = join(dir, "other.txt");
  const index = join(dir, "index.sqlite");
  const missing = join(dir, "missing.sqlite");
  fs.writeFileSync(other, "old");
  const db = new DatabaseSync(index);
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run("allow_large", "1");
  db.close();
  const tx = new Transaction(state);
  tx.write(other, "old", "new");
  tx.record({ kind: "index", file: index, add: { allow_large: "0" } });
  tx.record({ kind: "index", file: missing, add: { allow_large: "0" } });
  const kept = [];
  assert.equal(await tx.rollback(false, kept), 1);
  assert.deepEqual(kept, ["a search index", "a search index"]);
  assert.equal(fs.readFileSync(other, "utf8"), "old");
  const check = new DatabaseSync(index, { readOnly: true });
  assert.equal(check.prepare("SELECT value FROM meta WHERE key=?").get("allow_large").value, "1");
  check.close();
  assert.equal(fs.existsSync(missing), false);
});
