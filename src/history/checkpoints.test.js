import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync,
  renameSync, writeFileSync, symlinkSync,
} from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forRounds } from "../../dev/generated-input.js";
import { beginCheckpoint, finishCheckpoint, planUndo, applyUndo, scanFolder } from "./checkpoints.js";
import { historyPaths } from "./settings.js";

function tempBase(t) {
  const base = mkdtempSync(join(tmpdir(), "agent-hub-history-checkpoints-"));
  const folder = join(base, "project");
  const stateDir = join(base, "state");
  mkdirSync(folder, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, folder, stateDir };
}

function writeRel(folder, rel, content) {
  const full = join(folder, ...rel.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
  return full;
}

function readRel(folder, rel) {
  return readFileSync(join(folder, ...rel.split("/")), "utf8");
}

function removeLink(path) {
  try { unlinkSync(path); } catch { try { fs.rmdirSync(path); } catch { /* already gone */ } }
}

test("scanFolder honours .gitignore, skips .git, node_modules and state, and lists sensitive and large files without reading them", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "keep.txt", "keep");
  writeRel(folder, "space name.txt", "space");
  writeRel(folder, "ümlaut/日本語.txt", "unicode");
  writeRel(folder, "empty.txt", "");
  writeRel(folder, "ignored.log", "ignored by glob");
  writeRel(folder, "build/out.txt", "ignored folder");
  writeRel(folder, "nested/.gitignore", "secret*.txt\n");
  writeRel(folder, "nested/secret-notes.txt", "ignored nested");
  writeRel(folder, "nested/kept.txt", "kept nested");
  writeRel(folder, ".git/config.txt", "git metadata");
  writeRel(folder, "node_modules/pkg/index.js", "module");
  writeRel(folder, ".env", "TOKEN=super-secret-value");
  writeRel(folder, "big.bin", "0123456789");
  writeRel(folder, ".gitignore", "*.log\nbuild/\n");
  const insideState = join(folder, ".hub-state");
  mkdirSync(insideState, { recursive: true });
  writeFileSync(join(insideState, "run.json"), "{}", "utf8");

  const scan = scanFolder(folder, { limits: { maxHashBytes: 8 }, stateDir: insideState });
  assert.equal(scan.complete, true);
  const paths = [...scan.files.keys()].sort();
  assert.deepEqual(paths, [".env", ".gitignore", "big.bin", "empty.txt", "keep.txt", "nested/.gitignore", "nested/kept.txt", "space name.txt", "ümlaut/日本語.txt"].sort());
  assert.equal(scan.files.get(".env").hash, null);
  assert.equal(scan.files.get(".env").reason, "sensitive");
  assert.equal(scan.files.get("big.bin").hash, null);
  assert.equal(scan.files.get("big.bin").reason, "too_large");
  assert.equal(scan.files.get("empty.txt").hash, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(scan.files.get("ümlaut/日本語.txt").hash.length, 64);
});

test("scanFolder marks a folder over its limits incomplete", (t) => {
  const { folder } = tempBase(t);
  for (let i = 0; i < 5; i += 1) writeRel(folder, `f${i}.txt`, "x".repeat(10));
  const byCount = scanFolder(folder, { limits: { maxFiles: 3 } });
  assert.equal(byCount.complete, false);
  assert.equal(byCount.tooLarge, true);
  assert.match(byCount.reason, /more than 3 files/);
  const bySize = scanFolder(folder, { limits: { maxBytes: 20 } });
  assert.equal(bySize.complete, false);
  assert.equal(bySize.tooLarge, true);
  assert.match(bySize.reason, /larger than/);
});

test("scanFolder cache makes a second scan reuse hashes but distrusts a fresh mtime", (t) => {
  const { folder } = tempBase(t);
  const file = writeRel(folder, "a.txt", "cached");
  const first = scanFolder(folder, { now: () => Date.now() + 5000 });
  const hash = first.files.get("a.txt").hash;
  assert.equal(hash.length, 64);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(file, old, old);
  const warmed = scanFolder(folder, { cache: first.cache });
  assert.equal(warmed.files.get("a.txt").hash, hash);
  const reused = scanFolder(folder, { cache: warmed.cache });
  assert.equal(reused.files.get("a.txt").hash, hash);
  // A file whose mtime is within 2 seconds of the scan is hashed again.
  const fresh = writeRel(folder, "fresh.txt", "new");
  const now = Date.now();
  fs.utimesSync(fresh, new Date(now - 500), new Date(now - 500));
  const damagedCache = { v: 1, folder: warmed.cache.folder, files: { ...warmed.cache.files, "fresh.txt": { size: 3, mtimeMs: now - 500, hash: "0".repeat(64) } } };
  const rescanned = scanFolder(folder, { cache: damagedCache, now: () => now });
  assert.notEqual(rescanned.files.get("fresh.txt").hash, "0".repeat(64));
});

test("checkpoint round trip: random folder, random edits, undo restores every covered file", async (t) => {
  const rounds = await forRounds(25, async (random) => {
    const base = mkdtempSync(join(tmpdir(), "agent-hub-history-prop-"));
    try {
      const folder = join(base, "project");
      const stateDir = join(base, "state");
      mkdirSync(folder);
      mkdirSync(stateDir);
      const pool = ["a.txt", "dir/b.txt", "dir/sub/c.txt", "sp ace.txt", "ümlaut.txt", "日本語/メモ.txt", "empty.txt"];
      const expected = new Map();
      for (const name of pool) {
        if (!random.chance(0.7)) continue;
        const content = random.pick(["", "one", "two\nlines", "x".repeat(random.int(40)), "日本語"]);
        writeRel(folder, name, content);
        expected.set(name, content);
      }
      const token = beginCheckpoint({ stateDir, folder });
      assert.equal(token.state, "ready");
      const additions = [];
      for (let step = 0; step < 1 + random.int(6); step += 1) {
        const mode = random.int(3);
        const name = random.pick(pool);
        if (mode === 0) {
          const content = random.pick(["changed", "", "new\ncontent"]);
          writeRel(folder, name, content);
        } else if (mode === 1) {
          const full = join(folder, ...name.split("/"));
          try { unlinkSync(full); } catch { continue; }
        } else {
          const extra = `added-${step}.txt`;
          const content = `extra ${step}`;
          writeRel(folder, extra, content);
          additions.push(extra);
        }
      }
      const checkpoint = finishCheckpoint(token);
      assert.equal(checkpoint.state, "ready");
      assert.deepEqual(checkpoint.notCovered, []);
      const run = { folder, checkpoint };
      const plan = planUndo(run, { folder });
      assert.equal(plan.ok, true);
      for (const item of plan.items) assert.notEqual(item.action, "conflict", `unexpected conflict for ${item.path}`);
      const result = applyUndo(run, plan, { stateDir });
      assert.equal(result.ok, true, JSON.stringify(result));
      for (const name of pool) {
        const full = join(folder, ...name.split("/"));
        if (expected.has(name)) assert.equal(readFileSync(full, "utf8"), expected.get(name), `${name} was not restored`);
        else assert.equal(existsSync(full), false, `${name} should be absent`);
      }
      for (const name of additions) assert.equal(existsSync(join(folder, ...name.split("/"))), false);
      for (const resultItem of result.results) assert.ok(["done", "skipped"].includes(resultItem.status));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  assert.ok(Number.isInteger(rounds) && rounds >= 0);
});

test("a conflict is left alone without force and restored with force", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "a.txt", "before");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, "a.txt", "after");
  const checkpoint = finishCheckpoint(token);
  assert.equal(checkpoint.files[0].kind, "changed");
  const run = { folder, checkpoint };
  writeRel(folder, "a.txt", "someone else");
  const plan = planUndo(run, { folder });
  assert.equal(plan.items[0].action, "conflict");
  const noForce = applyUndo(run, plan, { stateDir });
  assert.equal(noForce.ok, false);
  assert.equal(readRel(folder, "a.txt"), "someone else");
  const forced = applyUndo(run, plan, { stateDir, force: true });
  assert.equal(forced.ok, true);
  assert.equal(readRel(folder, "a.txt"), "before");
  // The overwritten "someone else" content was preserved as a blob, so an undo can be undone.
  const blobs = historyPaths(stateDir).blobs;
  assert.ok(existsSync(join(blobs, checkpoint.files[0].before.slice(0, 2), checkpoint.files[0].before)));
  const overwrittenHash = createHash("sha256").update("someone else").digest("hex");
  assert.ok(existsSync(join(blobs, overwrittenHash.slice(0, 2), overwrittenHash)), "overwritten content must be stored as a blob");
});

test("a file changed between plan and apply is not overwritten unless forced", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "a.txt", "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, "a.txt", "run result");
  const checkpoint = finishCheckpoint(token);
  const run = { folder, checkpoint };
  const plan = planUndo(run, { folder });
  assert.equal(plan.items[0].action, "restore");
  writeRel(folder, "a.txt", "edited after planning");
  const result = applyUndo(run, plan, { stateDir });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].status, "skipped");
  assert.deepEqual(result.left, ["a.txt"]);
  assert.equal(readRel(folder, "a.txt"), "edited after planning");
});

test("a parent folder replaced by a link is never followed", (t) => {
  const { base, folder, stateDir } = tempBase(t);
  writeRel(folder, "sub/a.txt", "old");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, "sub/a.txt", "run result");
  const checkpoint = finishCheckpoint(token);
  const run = { folder, checkpoint };
  const plan = planUndo(run, { folder });
  const outside = join(base, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "a.txt"), "outside data", "utf8");
  const linkPath = join(folder, "sub");
  rmSync(linkPath, { recursive: true, force: true });
  try {
    symlinkSync(outside, linkPath, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`Creating links is not allowed here: ${error.code ?? error.message}`);
    return;
  }
  try {
    const result = applyUndo(run, plan, { stateDir, force: true });
    assert.equal(result.ok, false);
    assert.equal(readFileSync(join(outside, "a.txt"), "utf8"), "outside data");
    assert.equal(result.results[0].status, "failed");
    assert.match(result.results[0].reason, /link/i);
  } finally {
    removeLink(linkPath);
  }
});

test(".env is never read or copied, and a changed sensitive file is reported as not covered", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, ".env", "SECRET_ONE=alpha");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, ".env", "SECRET_TWO=beta");
  const checkpoint = finishCheckpoint(token);
  assert.equal(checkpoint.state, "ready");
  assert.deepEqual(checkpoint.notCovered, [".env"]);
  assert.deepEqual(checkpoint.files, []);
  const blobs = historyPaths(stateDir).blobs;
  const files = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else files.push(join(dir, entry.name));
    }
  };
  walk(blobs);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes("SECRET_ONE"), false);
    assert.equal(text.includes("SECRET_TWO"), false);
  }
  const plan = planUndo({ folder, checkpoint: { state: "ready", files: checkpoint.files, notCovered: checkpoint.notCovered } }, { folder });
  assert.equal(plan.items.length, 0);
});

test("credential files such as .npmrc, .netrc and server.key are never copied into history", (t) => {
  const { folder, stateDir } = tempBase(t);
  const names = [".npmrc", ".netrc", ".pgpass", ".auth.json", "server.key", "cert.pem", "server.key.gz"];
  for (const name of names) writeRel(folder, name, "SENSITIVE_VALUE");
  const scan = scanFolder(folder);
  for (const name of names) {
    assert.equal(scan.files.get(name).hash, null, name);
    assert.equal(scan.files.get(name).reason, "sensitive", name);
  }
  const token = beginCheckpoint({ stateDir, folder });
  const checkpoint = finishCheckpoint(token);
  assert.equal(checkpoint.state, "ready");
  assert.deepEqual(checkpoint.files, []);
  assert.equal(existsSync(historyPaths(stateDir).blobs), false);
});

test("a file replaced by a folder, and a folder replaced by a file, is a conflict even with force", (t) => {
  { // file -> folder
    const { folder, stateDir } = tempBase(t);
    writeRel(folder, "a.txt", "old");
    const token = beginCheckpoint({ stateDir, folder });
    writeRel(folder, "a.txt", "run result");
    const checkpoint = finishCheckpoint(token);
    const run = { folder, checkpoint };
    const plan = planUndo(run, { folder });
    assert.equal(plan.items[0].action, "restore");
    unlinkSync(join(folder, "a.txt"));
    mkdirSync(join(folder, "a.txt"));
    writeFileSync(join(folder, "a.txt", "inner.txt"), "inner", "utf8");
    const replanned = planUndo(run, { folder });
    assert.equal(replanned.items[0].action, "conflict");
    const result = applyUndo(run, replanned, { stateDir, force: true });
    assert.equal(result.ok, false);
    assert.equal(result.results[0].status, "failed");
    assert.equal(readFileSync(join(folder, "a.txt", "inner.txt"), "utf8"), "inner");
  }
  { // folder -> file
    const { folder, stateDir } = tempBase(t);
    writeRel(folder, "b.txt", "old");
    const token = beginCheckpoint({ stateDir, folder });
    unlinkSync(join(folder, "b.txt"));
    mkdirSync(join(folder, "b.txt"));
    writeFileSync(join(folder, "b.txt", "inner.txt"), "inner", "utf8");
    const checkpoint = finishCheckpoint(token);
    assert.equal(checkpoint.files[0].kind, "deleted");
    const run = { folder, checkpoint };
    let plan = planUndo(run, { folder });
    assert.equal(plan.items[0].action, "conflict");
    // Remove the folder, replace it with a plain file again: now the plan is recreate.
    rmSync(join(folder, "b.txt"), { recursive: true, force: true });
    plan = planUndo(run, { folder });
    assert.equal(plan.items[0].action, "recreate");
    const result = applyUndo(run, plan, { stateDir });
    assert.equal(result.ok, true);
    assert.equal(readRel(folder, "b.txt"), "old");
  }
});

test("empty files are checkpointed and restored", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "empty.txt", "");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, "empty.txt", "filled");
  const checkpoint = finishCheckpoint(token);
  assert.equal(checkpoint.files[0].kind, "changed");
  assert.equal(checkpoint.files[0].sizeBefore, 0);
  const run = { folder, checkpoint };
  const result = applyUndo(run, planUndo(run, { folder }), { stateDir });
  assert.equal(result.ok, true);
  assert.equal(readRel(folder, "empty.txt"), "");
  assert.equal(lstatSync(join(folder, "empty.txt")).isFile(), true);
});

test("folders created by added files are removed only when empty", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "new/kept.txt", "kept from before the run");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, "new/deep/added.txt", "added");
  const checkpoint = finishCheckpoint(token);
  const run = { folder, checkpoint };
  const plan = planUndo(run, { folder });
  const result = applyUndo(run, plan, { stateDir });
  assert.equal(result.ok, true);
  assert.equal(existsSync(join(folder, "new/deep")), false);
  assert.equal(existsSync(join(folder, "new")), true);
  assert.equal(readRel(folder, "new/kept.txt"), "kept from before the run");
});

test("a failing copy at every step never throws and the call still ends normally", (t) => {
  const wrapped = ["openSync", "fstatSync", "readSync", "closeSync", "existsSync", "mkdirSync", "writeFileSync", "renameSync", "rmSync"];
  let sawReady = false;
  let sawFailure = false;
  for (let failingAt = 1; failingAt <= 40; failingAt += 1) {
    const { folder, stateDir } = tempBase(t);
    writeRel(folder, "a.txt", "old");
    let count = 0;
    let injected = false;
    const override = {};
    for (const name of wrapped) {
      override[name] = (...args) => {
        count += 1;
        if (count === failingAt) {
          injected = true;
          const error = new Error(`injected failure at ${name}`);
          error.code = "EIO";
          throw error;
        }
        return fs[name](...args);
      };
    }
    let token;
    let checkpoint;
    assert.doesNotThrow(() => { token = beginCheckpoint({ stateDir, folder, fs: override }); });
    assert.ok(["ready", "too_large", "failed"].includes(token.state));
    if (token.state === "ready") {
      writeRel(folder, "a.txt", "new");
      writeRel(folder, "b.txt", "added");
    }
    assert.doesNotThrow(() => { checkpoint = finishCheckpoint(token, { fs: override }); });
    assert.ok(["ready", "too_large", "failed"].includes(checkpoint.state));
    assert.ok(Array.isArray(checkpoint.files));
    assert.ok(Array.isArray(checkpoint.notCovered));
    if (injected) sawFailure = true;
    if (checkpoint.state === "ready") {
      sawReady = true;
      const run = { folder, checkpoint };
      const plan = planUndo(run, { folder });
      assert.doesNotThrow(() => applyUndo(run, plan, { stateDir }));
    }
  }
  assert.equal(sawFailure, true, "the injection must actually have fired");
  assert.equal(sawReady, true, "some later step without an injected failure must still checkpoint");
});

test("limits and missing checkpoint produce clear non-undoable results", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "a.txt", "one");
  writeRel(folder, "b.txt", "two");
  const token = beginCheckpoint({ stateDir, folder, limits: { maxFiles: 1 } });
  assert.equal(token.state, "too_large");
  const checkpoint = finishCheckpoint(token);
  assert.equal(checkpoint.state, "too_large");
  assert.match(checkpoint.reason, /more than 1 files/);
  const plan = planUndo({ folder, checkpoint }, { folder });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /too_large/);
  const none = planUndo({ folder, checkpoint: null }, { folder });
  assert.equal(none.ok, false);
  assert.match(none.reason, /no checkpoint/i);
});

test("beginCheckpoint limits are kept in the token and used again when finishing", (t) => {
  {
    const { folder, stateDir } = tempBase(t);
    writeRel(folder, "one.txt", "one");
    const token = beginCheckpoint({ stateDir, folder, limits: { maxFiles: 2 } });
    assert.equal(token.state, "ready");
    writeRel(folder, "two.txt", "two");
    writeRel(folder, "three.txt", "three");
    const checkpoint = finishCheckpoint(token);
    assert.equal(checkpoint.state, "too_large");
    assert.match(checkpoint.reason, /more than 2 files/);
  }
  {
    const { folder, stateDir } = tempBase(t);
    writeRel(folder, "a.txt", "small");
    const token = beginCheckpoint({ stateDir, folder, limits: { maxHashBytes: 20 } });
    assert.equal(token.state, "ready");
    writeRel(folder, "a.txt", "x".repeat(100));
    const checkpoint = finishCheckpoint(token);
    assert.equal(checkpoint.state, "ready");
    assert.deepEqual(checkpoint.files, []);
    assert.deepEqual(checkpoint.notCovered, ["a.txt"]);
  }
});

test("a run that edits .gitignore never turns files that were already there into files to delete", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, ".gitignore", "notes/\n*.save\n");
  writeRel(folder, "notes/mine.txt", "written by the user, never by the run");
  writeRel(folder, "slot1.save", "a game save");
  writeRel(folder, "old.txt", "kept");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, ".gitignore", "old.txt\n");
  writeRel(folder, "new.txt", "from the run");
  const checkpoint = finishCheckpoint(token);
  assert.equal(checkpoint.state, "ready");
  assert.deepEqual(checkpoint.files.map((file) => [file.kind, file.path]), [["changed", ".gitignore"], ["added", "new.txt"]]);
  assert.deepEqual([...checkpoint.notCovered].sort(), ["notes/mine.txt", "slot1.save"]);
  const run = { folder, checkpoint };
  const result = applyUndo(run, planUndo(run), { stateDir, force: true });
  assert.equal(result.ok, true);
  assert.equal(readRel(folder, "notes/mine.txt"), "written by the user, never by the run");
  assert.equal(readRel(folder, "slot1.save"), "a game save");
  assert.equal(readRel(folder, "old.txt"), "kept");
  assert.equal(existsSync(join(folder, "new.txt")), false);
});

test("a file that is still on disk but newly ignored is compared, not reported as deleted", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "a.txt", "one");
  writeRel(folder, "b.txt", "same");
  const token = beginCheckpoint({ stateDir, folder });
  writeRel(folder, ".gitignore", "*.txt\n");
  writeRel(folder, "a.txt", "two");
  const checkpoint = finishCheckpoint(token);
  assert.deepEqual(checkpoint.files.map((file) => [file.kind, file.path]), [["added", ".gitignore"], ["changed", "a.txt"]]);
  const run = { folder, checkpoint };
  assert.equal(applyUndo(run, planUndo(run), { stateDir }).ok, true);
  assert.equal(readRel(folder, "a.txt"), "one");
});

test("a file that cannot be looked at makes the checkpoint fail instead of looking new later", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "locked.txt", "user content");
  const lstatSync = (path, ...rest) => {
    if (String(path).endsWith("locked.txt")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return fs.lstatSync(path, ...rest);
  };
  assert.equal(beginCheckpoint({ stateDir, folder, fs: { lstatSync } }).state, "failed");
});

test("a copy that is used again counts as new, so it is not cleaned up during the call", (t) => {
  const { folder, stateDir } = tempBase(t);
  writeRel(folder, "a.txt", "content");
  beginCheckpoint({ stateDir, folder });
  const hash = createHash("sha256").update("content").digest("hex");
  const blob = join(historyPaths(stateDir).blobs, hash.slice(0, 2), hash);
  const old = new Date(Date.now() - 48 * 3600000);
  fs.utimesSync(blob, old, old);
  beginCheckpoint({ stateDir, folder });
  assert.ok(Date.now() - fs.statSync(blob).mtimeMs < 3600000);
});

/** Runs `change` between two scans and returns the run, the way the recorder saves it. */
function runWith({ folder, stateDir }, change) {
  const token = beginCheckpoint({ stateDir, folder });
  change();
  return { folder, checkpoint: finishCheckpoint(token) };
}

for (const force of [false, true]) {
  test(`a run that only changed the case of a name is undone as a rename${force ? ", also with force" : ""}`, (t) => {
    const place = tempBase(t);
    const { folder, stateDir } = place;
    if (!existsSync(place.base.toUpperCase())) return t.skip("this disk tells upper and lower case apart");
    writeRel(folder, "Readme.md", "readme");
    writeRel(folder, "Edited.md", "before");
    writeRel(folder, "Src/a.js", "a");
    writeRel(folder, "Src/b.js", "b");
    const run = runWith(place, () => {
      renameSync(join(folder, "Readme.md"), join(folder, "readme.md"));
      renameSync(join(folder, "Edited.md"), join(folder, "edited.md"));
      writeRel(folder, "edited.md", "after");
      renameSync(join(folder, "Src"), join(folder, "src"));
      writeRel(folder, "src/b.js", "b changed");
    });
    assert.deepEqual(run.checkpoint.files.map(({ path, from, kind }) => [path, from, kind]), [
      ["edited.md", "Edited.md", "changed"], ["readme.md", "Readme.md", "changed"],
      ["src/a.js", "Src/a.js", "changed"], ["src/b.js", "Src/b.js", "changed"],
    ]);

    const result = applyUndo(run, planUndo(run), { stateDir, force });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(readdirSync(folder).sort(), ["Edited.md", "Readme.md", "Src"]);
    assert.deepEqual(readdirSync(join(folder, "Src")).sort(), ["a.js", "b.js"]);
    assert.deepEqual(["Readme.md", "Edited.md", "Src/a.js", "Src/b.js"].map((path) => readRel(folder, path)), ["readme", "before", "a", "b"]);
    assert.deepEqual(planUndo(run).items.map((item) => item.action), ["nothing", "nothing", "nothing", "nothing"]);
  });
}

test("a file that was ignored before under another case is not taken for a new one", (t) => {
  const place = tempBase(t);
  writeRel(place.folder, ".gitignore", "Notes.txt\n");
  writeRel(place.folder, "Notes.txt", "mine");
  if (!existsSync(join(place.folder, "notes.txt"))) return t.skip("this disk tells upper and lower case apart");
  const run = runWith(place, () => {
    rmSync(join(place.folder, ".gitignore"));
    renameSync(join(place.folder, "Notes.txt"), join(place.folder, "notes.txt"));
  });
  assert.deepEqual(run.checkpoint.notCovered, ["notes.txt"]);
  applyUndo(run, planUndo(run), { stateDir: place.stateDir, force: true });
  assert.equal(readRel(place.folder, "notes.txt"), "mine");
});

test("a project that is the hub's own folder, or lies in it, is covered except for the hub's files", (t) => {
  const { base, folder } = tempBase(t);
  for (const stateDir of [folder, base]) {
    writeRel(folder, "src/a.js", "before");
    writeRel(stateDir, "local/settings.json", "{}");
    const run = runWith({ folder, stateDir }, () => {
      writeRel(folder, "src/a.js", "after");
      writeRel(stateDir, "local/settings.json", "{ }");
    });
    assert.deepEqual(run.checkpoint.files.map((file) => file.path), ["src/a.js"], stateDir);
    assert.equal(applyUndo(run, planUndo(run), { stateDir }).ok, true);
    assert.equal(readRel(folder, "src/a.js"), "before");
  }
});

test("a name that this system cannot handle is left out and does not stop the other files", (t) => {
  const place = tempBase(t);
  writeRel(place.folder, "z.txt", "before");
  const run = runWith(place, () => writeRel(place.folder, "z.txt", "after"));
  run.checkpoint.files.unshift({ ...run.checkpoint.files[0], path: "../outside.txt" });
  const result = applyUndo(run, planUndo(run), { stateDir: place.stateDir, force: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.left, ["../outside.txt"]);
  assert.equal(readRel(place.folder, "z.txt"), "before");
});

test("a backslash or a colon in a file name is an ordinary character outside Windows", { skip: process.platform === "win32" }, (t) => {
  const place = tempBase(t);
  for (const name of ["a\\b.txt", "c:d.txt"]) writeFileSync(join(place.folder, name), "before");
  const run = runWith(place, () => {
    for (const name of ["a\\b.txt", "c:d.txt"]) writeFileSync(join(place.folder, name), "after");
  });
  assert.equal(applyUndo(run, planUndo(run), { stateDir: place.stateDir }).ok, true);
  for (const name of ["a\\b.txt", "c:d.txt"]) assert.equal(readFileSync(join(place.folder, name), "utf8"), "before");
});

test("undo keeps an empty folder that was there before the run", (t) => {
  const place = tempBase(t);
  mkdirSync(join(place.folder, "uploads", "inbox"), { recursive: true });
  const run = runWith(place, () => {
    writeRel(place.folder, "uploads/inbox/new.txt", "new");
    writeRel(place.folder, "uploads/made/deep/new.txt", "new");
  });
  assert.equal(applyUndo(run, planUndo(run), { stateDir: place.stateDir }).ok, true);
  assert.deepEqual(readdirSync(join(place.folder, "uploads")), ["inbox"]);
  assert.deepEqual(readdirSync(join(place.folder, "uploads", "inbox")), []);
});
