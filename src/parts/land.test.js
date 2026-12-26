import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forRounds } from "../../dev/generated-input.js";
import { blobHash } from "../safe-files.js";
import { applyChanges, checkLanding, reverseChanges, skippedProblem } from "./land.js";

const toBuffer = (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value));

function suite(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "hub-land-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function buildTree(folder, files) {
  fs.mkdirSync(folder, { recursive: true });
  for (const [rel, data] of Object.entries(files)) {
    const full = join(folder, ...rel.split("/"));
    fs.mkdirSync(dirname(full), { recursive: true });
    fs.writeFileSync(full, toBuffer(data));
  }
  return folder;
}

function snapshot(folder) {
  const entries = {};
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) entries[rel] = "link";
      else if (stat.isDirectory()) { entries[rel] = "dir"; walk(full, rel); }
      else {
        const hash = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        entries[rel] = `file:${stat.size}:${hash}`;
      }
    }
  };
  walk(folder, "");
  return entries;
}

function copyTree(source, destination) {
  fs.cpSync(source, destination, { recursive: true });
  return destination;
}

function makeSide(data, mode) {
  return data === null ? null : { hash: blobHash(toBuffer(data)), mode };
}

function makeChange(path, oldData, newData, oldMode = "100644", newMode = "100644") {
  return { path, old: makeSide(oldData, oldMode), new: makeSide(newData, newMode) };
}

function diffChanges(oldFiles, newFiles) {
  const changes = [];
  const paths = [...new Set([...Object.keys(oldFiles), ...Object.keys(newFiles)])].sort();
  for (const rel of paths) {
    const oldData = Object.hasOwn(oldFiles, rel) ? oldFiles[rel] : null;
    const newData = Object.hasOwn(newFiles, rel) ? newFiles[rel] : null;
    if (oldData !== null && newData !== null && toBuffer(oldData).equals(toBuffer(newData))) continue;
    changes.push(makeChange(rel, oldData, newData));
  }
  return changes;
}

function contentReader(...sources) {
  const map = new Map();
  for (const source of sources) {
    const values = Array.isArray(source) ? source : Object.values(source);
    for (const value of values) {
      const data = toBuffer(value);
      map.set(blobHash(data), data);
    }
  }
  return async (hash) => {
    if (!map.has(hash)) throw Object.assign(new Error(`Unknown blob ${hash}`), { code: "ENOBLOB" });
    return map.get(hash);
  };
}

test("blobHash matches git, and reverseChanges swaps the sides", () => {
  assert.equal(blobHash(Buffer.from("hello")), "b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0");
  assert.equal(blobHash(Buffer.alloc(0)), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  const original = [{ path: "a", old: { hash: "1", mode: "100644" }, new: null }];
  const reversed = reverseChanges(original);
  assert.deepEqual(reversed, [{ path: "a", old: null, new: { hash: "1", mode: "100644" } }]);
  assert.deepEqual(original[0].old, { hash: "1", mode: "100644" });
});

test("normal: add, change, remove, nested, empty, binary, CRLF, unicode, spaces, many files", async (t) => {
  const root = suite(t);
  const manyOld = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`many/old-${i}.txt`, `old ${i}`]));
  const manyNew = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`many/new-${i}.txt`, `new ${i}`]));
  const oldFiles = {
    "change.txt": "old text\n",
    "remove.txt": "bye",
    "gone/a.txt": "a",
    "gone/b.txt": "b",
    "keep/unchanged.txt": "keep",
    "dir/sub/bin.dat": Buffer.from([0, 1, 2, 255, 10, 13]),
    "lines.txt": "line1\r\nline2\r\n",
    "space dir/name with spaces.txt": "before",
    "unicode/日本 語.txt": "古い",
    ...manyOld,
  };
  const newFiles = {
    "change.txt": "new text\n",
    "keep/unchanged.txt": "keep",
    "added.txt": "hello",
    "empty.txt": "",
    "nested/deep/file.txt": "deep",
    "nested/deep/binary.bin": Buffer.from([0, 0, 255, 128, 13, 10]),
    "dir/sub/bin.dat": Buffer.from([9, 8, 7, 0]),
    "lines.txt": "line1\r\nline3\r\n",
    "space dir/name with spaces.txt": "after",
    "unicode/日本 語.txt": "こんにちは 😀",
    ...manyNew,
  };
  const folder = buildTree(join(root, "work"), oldFiles);
  const newFolder = buildTree(join(root, "expected"), newFiles);
  fs.mkdirSync(join(folder, "empty-existing"));
  fs.mkdirSync(join(newFolder, "empty-existing"));
  const oldSnap = snapshot(folder);
  const newSnap = snapshot(newFolder);
  const changes = diffChanges(oldFiles, newFiles);
  const blobs = contentReader(oldFiles, newFiles);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.newFolders, ["nested", "nested/deep"]);
  const forward = await applyChanges({ folder, changes, id: "normal", readContent: blobs });
  assert.equal(forward.ok, true, JSON.stringify(forward));
  assert.deepEqual(forward.stopped, undefined);
  assert.deepEqual([...forward.changed].sort(), changes.map((change) => change.path).sort());
  assert.deepEqual(forward.already, []);
  assert.deepEqual(forward.foreign, []);
  assert.deepEqual(snapshot(folder), newSnap);
  const back = await applyChanges({
    folder, changes: reverseChanges(changes), id: "normal", readContent: blobs,
    skipForeign: true, newFolders: check.newFolders,
  });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(back.foreign, []);
  assert.deepEqual(snapshot(folder), oldSnap);
});

test("file becomes a folder and a folder becomes a file, forward and back", async (t) => {
  const root = suite(t);
  const oldFiles = {
    "swap": "old single file",
    "box/only.txt": "only child",
    "deep/x/y/z.txt": "deep",
  };
  const newFiles = {
    "swap/inside.txt": "inside new folder",
    "box": "now a single file",
    "deep/x/y/z.txt": "deep changed",
  };
  const folder = buildTree(join(root, "work"), oldFiles);
  const newFolder = buildTree(join(root, "expected"), newFiles);
  const oldSnap = snapshot(folder);
  const newSnap = snapshot(newFolder);
  const changes = diffChanges(oldFiles, newFiles);
  const blobs = contentReader(oldFiles, newFiles);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.deepEqual(check.newFolders, ["swap"]);
  const forward = await applyChanges({ folder, changes, id: "swap", readContent: blobs });
  assert.equal(forward.ok, true, JSON.stringify(forward));
  assert.deepEqual(snapshot(folder), newSnap);
  const back = await applyChanges({
    folder, changes: reverseChanges(changes), id: "swap", readContent: blobs,
    skipForeign: true, newFolders: check.newFolders,
  });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(snapshot(folder), oldSnap);
});

test("an added file that already exists is refused and nothing changes", async (t) => {
  const root = suite(t);
  const oldFiles = { "existing.txt": "user data", "remove-me.txt": "gone", "keep.txt": "keep" };
  const folder = buildTree(join(root, "work"), oldFiles);
  const before = snapshot(folder);
  const changes = [
    makeChange("remove-me.txt", "gone", null),
    makeChange("existing.txt", null, "ours"),
    makeChange("keep.txt", "keep", "changed"),
  ];
  const blobs = contentReader(["gone", "ours", "keep", "changed"]);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, false);
  const problem = check.problems.find((entry) => entry.path === "existing.txt");
  assert.match(problem?.reason ?? "", /a file already/, JSON.stringify(check.problems));
  assert.deepEqual(snapshot(folder), before);
  const result = await applyChanges({ folder, changes, id: "exists", readContent: blobs });
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "existing.txt");
  assert.match(result.stopped.reason, /a file already/);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(snapshot(folder), before);
});

test("an ignored file in a folder that becomes a file is refused and named", async (t) => {
  const root = suite(t);
  const oldFiles = { "box/only.txt": "only", "box/ignored.log": "user file", "other.txt": "old" };
  const folder = buildTree(join(root, "work"), oldFiles);
  const before = snapshot(folder);
  const changes = [
    makeChange("box/only.txt", "only", null),
    makeChange("box", null, "now file"),
    makeChange("other.txt", "old", "new"),
  ];
  const blobs = contentReader(["only", "now file", "old", "new"]);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, false);
  const problem = check.problems.find((entry) => entry.path === "box");
  assert.ok(problem && problem.reason.includes("box/ignored.log"), JSON.stringify(check.problems));
  assert.deepEqual(snapshot(folder), before);
  const result = await applyChanges({ folder, changes, id: "ignored", readContent: blobs });
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "box");
  assert.ok(result.stopped.reason.includes("box/ignored.log"), result.stopped.reason);
  assert.deepEqual(snapshot(folder), before);
});

test("a user edit before landing is never overwritten; going back leaves it alone", async (t) => {
  const root = suite(t);
  const oldFiles = { "a.txt": "old a", "b.txt": "old b", "c.txt": "old c" };
  const newFiles = { "a.txt": "new a", "b.txt": "new b", "c.txt": "new c" };
  const folder = buildTree(join(root, "work"), oldFiles);
  const expected = buildTree(join(root, "expected"), newFiles);
  const newSnap = snapshot(expected);
  const changes = diffChanges(oldFiles, newFiles);
  const blobs = contentReader(oldFiles, newFiles);
  fs.writeFileSync(join(folder, "b.txt"), "user edit before");
  const editedSnap = snapshot(folder);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, false);
  assert.ok(check.problems.some((entry) => entry.path === "b.txt"));
  const stopped = await applyChanges({ folder, changes, id: "edit", readContent: blobs });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stopped.path, "b.txt");
  assert.deepEqual(stopped.changed, []);
  assert.deepEqual(snapshot(folder), editedSnap);
  fs.writeFileSync(join(folder, "b.txt"), "old b");
  const landed = await applyChanges({ folder, changes, id: "edit", readContent: blobs });
  assert.equal(landed.ok, true, JSON.stringify(landed));
  assert.deepEqual(snapshot(folder), newSnap);
  fs.writeFileSync(join(folder, "b.txt"), "user edit after");
  const back = await applyChanges({
    folder, changes: reverseChanges(changes), id: "edit", readContent: blobs, skipForeign: true,
  });
  assert.equal(back.ok, false);
  assert.equal(back.foreign.length, 1);
  assert.equal(back.foreign[0].path, "b.txt");
  assert.deepEqual([...back.changed].sort(), ["a.txt", "c.txt"]);
  assert.equal(fs.readFileSync(join(folder, "b.txt"), "utf8"), "user edit after");
  assert.equal(fs.readFileSync(join(folder, "a.txt"), "utf8"), "old a");
  assert.equal(fs.readFileSync(join(folder, "c.txt"), "utf8"), "old c");
});

test("an edit that appears in the middle stops landing; restoring it lets landing continue", async (t) => {
  const root = suite(t);
  const oldFiles = { "x.txt": "old x", "y.txt": "old y", "z.txt": "old z" };
  const newFiles = { "x.txt": "new x", "y.txt": "new y", "z.txt": "new z" };
  const folder = buildTree(join(root, "work"), oldFiles);
  const expected = buildTree(join(root, "expected"), newFiles);
  const newSnap = snapshot(expected);
  const changes = diffChanges(oldFiles, newFiles);
  const blobs = contentReader(oldFiles, newFiles);
  let fired = false;
  const injected = {
    writeFileSync(target, data, options) {
      if (!fired && target.includes(".agent-hub-land-")) {
        fired = true;
        fs.writeFileSync(join(folder, "y.txt"), "user mid edit");
      }
      return fs.writeFileSync(target, data, options);
    },
  };
  const stopped = await applyChanges({ folder, changes, id: "mid", readContent: blobs, fs: injected });
  assert.equal(fired, true);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stopped.path, "y.txt");
  assert.deepEqual(stopped.changed, ["x.txt"]);
  assert.equal(fs.readFileSync(join(folder, "x.txt"), "utf8"), "new x");
  assert.equal(fs.readFileSync(join(folder, "y.txt"), "utf8"), "user mid edit");
  assert.equal(fs.readFileSync(join(folder, "z.txt"), "utf8"), "old z");
  assert.equal(fs.readdirSync(folder).some((name) => name.startsWith(".agent-hub-land-")), false);
  fs.writeFileSync(join(folder, "y.txt"), "old y");
  const resumed = await applyChanges({ folder, changes, id: "mid", readContent: blobs });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.deepEqual(snapshot(folder), newSnap);
});

test("a file changed after the temp write is seen again and not overwritten", async (t) => {
  const root = suite(t);
  const folder = buildTree(join(root, "work"), { "a.txt": "old a" });
  const changes = [makeChange("a.txt", "old a", "new a")];
  const blobs = contentReader(["old a", "new a"]);
  let fired = false;
  const injected = {
    writeFileSync(target, data, options) {
      const result = fs.writeFileSync(target, data, options);
      if (!fired && target.includes(".agent-hub-land-")) {
        fired = true;
        fs.writeFileSync(join(folder, "a.txt"), "user raced");
      }
      return result;
    },
  };
  const result = await applyChanges({ folder, changes, id: "race", readContent: blobs, fs: injected });
  assert.equal(fired, true);
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "a.txt");
  assert.equal(fs.readFileSync(join(folder, "a.txt"), "utf8"), "user raced");
  assert.equal(fs.readdirSync(folder).some((name) => name.startsWith(".agent-hub-land-")), false);
  fs.writeFileSync(join(folder, "a.txt"), "old a");
  const resumed = await applyChanges({ folder, changes, id: "race", readContent: blobs });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(fs.readFileSync(join(folder, "a.txt"), "utf8"), "new a");
});

test("junctions as a parent folder or target are refused and outside files stay", async (t) => {
  const root = suite(t);
  const outside = join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, "outside.txt"), "outside");
  fs.writeFileSync(join(outside, "outside-file.txt"), "outside file");
  const project = join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(join(project, "keep.txt"), "keep");
  try {
    fs.symlinkSync(outside, join(project, "link"), "junction");
    fs.symlinkSync(outside, join(project, "box-link"), "junction");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) {
      t.skip("Creating junctions is not allowed here");
      return;
    }
    throw error;
  }
  const outsideBefore = snapshot(outside);
  const projectBefore = snapshot(project);
  const changes = [
    makeChange("link/new.txt", null, "injected"),
    makeChange("link/outside-file.txt", "outside file", null),
    makeChange("box-link", null, "ours"),
    makeChange("keep.txt", "keep", "changed"),
  ];
  const blobs = contentReader(["injected", "outside file", "ours", "keep", "changed"]);
  const check = checkLanding({ folder: project, changes });
  assert.equal(check.ok, false);
  for (const path of ["link/new.txt", "link/outside-file.txt", "box-link"]) {
    const problem = check.problems.find((entry) => entry.path === path);
    assert.ok(problem && problem.reason.includes("link"), JSON.stringify(check.problems));
  }
  const result = await applyChanges({ folder: project, changes, id: "links", readContent: blobs });
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "link/new.txt");
  assert.deepEqual(snapshot(project), projectBefore);
  assert.deepEqual(snapshot(outside), outsideBefore);
  assert.equal(fs.existsSync(join(outside, "new.txt")), false);
  const targetOnly = await applyChanges({
    folder: project, changes: [makeChange("box-link", null, "ours"), makeChange("keep.txt", "keep", "changed")],
    id: "links2", readContent: blobs,
  });
  assert.equal(targetOnly.ok, false);
  assert.equal(targetOnly.stopped.path, "box-link");
  assert.deepEqual(snapshot(project), projectBefore);
  assert.deepEqual(snapshot(outside), outsideBefore);
});

test("a file link as target is refused and the outside file stays unchanged", async (t) => {
  const root = suite(t);
  const outsideFile = join(root, "outside.txt");
  fs.writeFileSync(outsideFile, "outside content");
  const project = join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(join(project, "keep.txt"), "keep");
  try {
    fs.symlinkSync(outsideFile, join(project, "file-link"), "file");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) {
      t.skip("File links are not allowed here");
      return;
    }
    throw error;
  }
  const before = snapshot(project);
  const changes = [
    makeChange("file-link", null, "ours"),
    makeChange("keep.txt", "keep", "changed"),
  ];
  const blobs = contentReader(["outside content", "ours", "keep", "changed"]);
  const check = checkLanding({ folder: project, changes });
  assert.equal(check.ok, false);
  assert.ok(check.problems.some((entry) => entry.path === "file-link"));
  const result = await applyChanges({ folder: project, changes, id: "flink", readContent: blobs });
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "file-link");
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside content");
  assert.deepEqual(snapshot(project), before);
  assert.equal(fs.lstatSync(join(project, "file-link")).isSymbolicLink(), true);
});

test("invalid changes refuse the whole landing before touching anything", async (t) => {
  const root = suite(t);
  const folder = buildTree(join(root, "work"), { "keep.txt": "old" });
  const before = snapshot(folder);
  const good = makeChange("keep.txt", "old", "new");
  const blobs = contentReader(["old", "new", "a", "b", "x"]);
  const cases = [
    [[good, { path: "../outside", old: null, new: { hash: blobHash("x"), mode: "100644" } }], "../outside"],
    [[good, { path: ".git/hooks/pre-commit", old: null, new: { hash: blobHash("x"), mode: "100755" } }], ".git/hooks/pre-commit"],
    [[good, { path: "sub/.GIT/config", old: null, new: { hash: blobHash("x"), mode: "100644" } }], "sub/.GIT/config"],
    // Windows opens the real folder under the first names, and another file or a device under the last ones.
    ...["sub/.gitmodules", "sub/.git./config", "sub/.git /config", ".gitmodules.", "sub/.GitModules ", "sub/.g\u200cit/config",
      ...(process.platform === "win32" ? ["keep.txt:hidden", "sub/new.", "sub /new.txt", "NUL", "sub/com1", "what?.txt", "a\\b.txt", "C:/x.txt"] : []),
    ].map((path) => [[good, { path, old: null, new: { hash: blobHash("x"), mode: "100644" } }], path]),
    [[good, { path: "bad-mode.txt", old: null, new: { hash: blobHash("x"), mode: "100600" } }], "bad-mode.txt"],
    [[good, makeChange("dup.txt", null, "a"), makeChange("dup.txt", null, "b")], "dup.txt"],
    [[good, makeChange("Case.txt", null, "a"), makeChange("case.txt", null, "b")], "case.txt"],
  ];
  for (const [changes, badPath] of cases) {
    const check = checkLanding({ folder, changes });
    assert.equal(check.ok, false, badPath);
    assert.ok(check.problems.some((entry) => entry.path === badPath), JSON.stringify(check.problems));
    const result = await applyChanges({ folder, changes, id: "invalid", readContent: blobs });
    assert.equal(result.ok, false, badPath);
    assert.equal(result.stopped.path, badPath);
    assert.deepEqual(result.changed, []);
    assert.deepEqual(snapshot(folder), before);
  }
});

test("wrong content hash or a failing reader stops without touching the file", async (t) => {
  const root = suite(t);
  const folder = buildTree(join(root, "work"), { "a.txt": "old a" });
  const before = snapshot(folder);
  const changes = [makeChange("a.txt", "old a", "new a")];
  const wrong = await applyChanges({ folder, changes, id: "hash", readContent: async () => Buffer.from("wrong") });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.stopped.path, "a.txt");
  assert.match(wrong.stopped.reason, /damaged/);
  assert.deepEqual(snapshot(folder), before);
  const failing = async () => { throw Object.assign(new Error("read failed"), { code: "EIO" }); };
  const failed = await applyChanges({ folder, changes, id: "hash", readContent: failing });
  assert.equal(failed.ok, false);
  assert.equal(failed.stopped.path, "a.txt");
  assert.ok(failed.stopped.reason.includes("EIO"), failed.stopped.reason);
  assert.deepEqual(snapshot(folder), before);
});

test("leftover temporary files for this id are removed; other ids stay", async (t) => {
  const root = suite(t);
  const oldFiles = { "a.txt": "old a", "b.txt": "old b" };
  const newFiles = { "a.txt": "new a", "b.txt": "new b" };
  const folder = buildTree(join(root, "work"), oldFiles);
  const expected = buildTree(join(root, "expected"), newFiles);
  const newSnap = snapshot(expected);
  const changes = diffChanges(oldFiles, newFiles);
  const blobs = contentReader(oldFiles, newFiles);
  const leftover = join(folder, ".agent-hub-land-land-0.tmp");
  const other = join(folder, ".agent-hub-land-other-0.tmp");
  fs.writeFileSync(leftover, "junk");
  fs.writeFileSync(other, "other landing");
  const result = await applyChanges({ folder, changes, id: "land", readContent: blobs });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.existsSync(leftover), false);
  assert.equal(fs.existsSync(other), true);
  fs.rmSync(other);
  assert.deepEqual(snapshot(folder), newSnap);
});

const MUTATING = ["writeFileSync", "renameSync", "unlinkSync", "mkdirSync", "rmdirSync", "rmSync", "chmodSync"];

function countingFs() {
  let calls = 0;
  const override = {};
  for (const name of MUTATING) {
    if (typeof fs[name] !== "function") continue;
    override[name] = (...args) => { calls += 1; return fs[name](...args); };
  }
  return { fs: override, calls: () => calls };
}

function crashError() {
  const error = new Error("simulated crash");
  error.code = "ECRASH";
  return error;
}

function crashingFs(nth, mode) {
  const state = { mutating: 0, dead: false };
  const override = {};
  const names = [
    "lstatSync", "statSync", "realpathSync", "openSync", "fstatSync", "readSync", "closeSync", "readdirSync",
    ...MUTATING,
  ];
  for (const name of names) {
    if (typeof fs[name] !== "function") continue;
    const mutating = MUTATING.includes(name);
    override[name] = (...args) => {
      if (state.dead) throw crashError();
      if (mutating) {
        state.mutating += 1;
        if (state.mutating === nth) {
          if (mode === "before") { state.dead = true; throw crashError(); }
          const result = fs[name](...args);
          state.dead = true;
          throw crashError();
        }
      }
      return fs[name](...args);
    };
  }
  return override;
}

test("fault injection: stopping at every mutating call still recovers forward and back", async (t) => {
  const root = suite(t);
  const oldFiles = {
    "keep.txt": "keep",
    "change.txt": "old change",
    "remove.txt": "remove me",
    "gone/a.txt": "a",
    "gone/b.txt": "b",
    "swap": "old single file",
    "box/only.txt": "only",
  };
  const newFiles = {
    "keep.txt": "keep",
    "change.txt": "new change",
    "added.txt": "new file",
    "nested/deep/new.txt": "deep",
    "swap/inside.txt": "inside",
    "box": "now a file",
  };
  const template = buildTree(join(root, "template"), oldFiles);
  const oldSnap = snapshot(template);
  const newFolder = buildTree(join(root, "expected"), newFiles);
  const newSnap = snapshot(newFolder);
  const changes = diffChanges(oldFiles, newFiles);
  const reversed = reverseChanges(changes);
  const blobs = contentReader(oldFiles, newFiles);
  const check = checkLanding({ folder: template, changes });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const countDir = copyTree(template, join(root, "counting"));
  const counter = countingFs();
  const counted = await applyChanges({ folder: countDir, changes, id: "flt", readContent: blobs, fs: counter.fs });
  assert.equal(counted.ok, true, JSON.stringify(counted));
  assert.deepEqual(snapshot(countDir), newSnap);
  const total = counter.calls();
  t.diagnostic(`fault injection points: ${total}`);
  assert.ok(total > 10, `expected more than 10 mutating calls, got ${total}`);
  for (let n = 1; n <= total; n += 1) {
    for (const mode of ["before", "after"]) {
      const crashDir = copyTree(template, join(root, `c-${n}-${mode}`));
      const crashed = await applyChanges({
        folder: crashDir, changes, id: "flt", readContent: blobs, fs: crashingFs(n, mode),
      });
      assert.equal(crashed.ok, false, `crash ${n} ${mode}`);
      const forwardDir = copyTree(crashDir, join(root, `f-${n}-${mode}`));
      const resumed = await applyChanges({ folder: forwardDir, changes, id: "flt", readContent: blobs });
      assert.equal(resumed.ok, true, `resume forward ${n} ${mode}: ${JSON.stringify(resumed)}`);
      assert.deepEqual(snapshot(forwardDir), newSnap, `forward snapshot ${n} ${mode}`);
      const backDir = copyTree(crashDir, join(root, `b-${n}-${mode}`));
      const back = await applyChanges({
        folder: backDir, changes: reversed, id: "flt", readContent: blobs,
        skipForeign: true, newFolders: check.newFolders,
      });
      assert.equal(back.ok, true, `reverse ${n} ${mode}: ${JSON.stringify(back)}`);
      assert.deepEqual(snapshot(backDir), oldSnap, `back snapshot ${n} ${mode}`);
    }
  }
});

test("property: random old and new trees land and go back exactly", async (t) => {
  const root = suite(t);
  const paths = [
    "a", "a/b", "a/b/c.txt", "dir/x y.txt", "ü/ß.bin", "z.bin", "d/e/f",
    "deep/one/two.txt", "q", "q/r", "空 白/n.txt",
  ];
  const contents = ["", "alpha", "beta\r\n", Buffer.from([0, 1, 255, 13, 10]), "日本 😀", "line\nline2"];
  const randomTree = (random) => {
    const files = {};
    for (const rel of paths) {
      if (!random.chance(0.45)) continue;
      const parts = rel.split("/");
      const prefixes = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
      if (prefixes.some((prefix) => Object.hasOwn(files, prefix))) continue;
      if (Object.keys(files).some((existing) => existing.startsWith(`${rel}/`))) continue;
      files[rel] = random.pick(contents);
    }
    return files;
  };
  const rounds = await forRounds(25, async (random, round) => {
    const roundDir = join(root, `round-${round}`);
    const oldFiles = randomTree(random);
    const newFiles = randomTree(random);
    const folder = buildTree(join(roundDir, "old"), oldFiles);
    const expected = buildTree(join(roundDir, "new"), newFiles);
    const oldSnap = snapshot(folder);
    const newSnap = snapshot(expected);
    const changes = diffChanges(oldFiles, newFiles);
    const blobs = contentReader(oldFiles, newFiles);
    const check = checkLanding({ folder, changes });
    assert.equal(check.ok, true, `round ${round} check: ${JSON.stringify(check.problems)}`);
    const forward = await applyChanges({ folder, changes, id: "prop", readContent: blobs });
    assert.equal(forward.ok, true, `round ${round} forward: ${JSON.stringify(forward)}`);
    assert.deepEqual(snapshot(folder), newSnap, `round ${round} forward snapshot`);
    const back = await applyChanges({
      folder, changes: reverseChanges(changes), id: "prop", readContent: blobs,
      skipForeign: true, newFolders: check.newFolders,
    });
    assert.equal(back.ok, true, `round ${round} back: ${JSON.stringify(back)}`);
    assert.deepEqual(snapshot(folder), oldSnap, `round ${round} back snapshot`);
  });
  assert.ok(rounds >= 1);
});

test("what the user has at the place of a new file is found first, in every form", async (t) => {
  const root = suite(t);
  const cases = [
    ["the same content", { "n.txt": "ours" }, [makeChange("n.txt", null, "ours")], /a file already/],
    ["a file where a folder is needed", { "n": "user" }, [makeChange("n/x.txt", null, "ours")], /not a folder/],
    ["a folder with a file", { "n/deep/user.log": "user" }, [makeChange("n", null, "ours")], /n\/deep\/user\.log is in the way/],
    ["a removed file that changed", { "n": "user" }, [makeChange("n", "old", null), makeChange("n/x.txt", null, "ours")], /changed meanwhile/],
    ["a file that is gone", {}, [makeChange("n.txt", "old", "ours")], /gone/],
  ];
  for (const [index, [name, files, changes, reason]] of cases.entries()) {
    const folder = buildTree(join(root, `case-${index}`), files);
    const before = snapshot(folder);
    const { ok, problems } = checkLanding({ folder, changes });
    assert.equal(ok, false, name);
    assert.match(problems[0].reason, reason, name);
    if (index > 0) assert.ok((await applyChanges({ folder, changes, id: "way", readContent: contentReader(["ours"]) })).stopped, name);
    assert.deepEqual(snapshot(folder), before, name);
  }
  const folder = buildTree(join(root, "empty folder"), { "n/ours.txt": "old" });
  fs.mkdirSync(join(folder, "n", "an empty one"));
  const changes = [makeChange("n/ours.txt", "old", null), makeChange("n", null, "ours")];
  assert.match(checkLanding({ folder, changes }).problems[0].reason, /n\/an empty one is in the way/);
});

test("going back leaves what the user made in the meantime, and folders that landing did not make", async (t) => {
  const root = suite(t);
  const folder = buildTree(join(root, "work"), { "box/old.txt": "old", "a.txt": "old a" });
  fs.mkdirSync(join(folder, "was empty"));
  const changes = [
    makeChange("a.txt", "old a", null), makeChange("box", null, "a file now"), makeChange("box/old.txt", "old", null),
    makeChange("made/one.txt", null, "one"), makeChange("made/two.txt", null, "two"), makeChange("was empty/x.txt", null, "x"),
  ];
  const readContent = contentReader(["old", "old a", "a file now", "one", "two", "x"]);
  const { newFolders } = checkLanding({ folder, changes });
  assert.deepEqual(newFolders, ["made"]);
  assert.equal((await applyChanges({ folder, changes, id: "go", readContent })).ok, true);
  buildTree(folder, { "made/one.txt": "changed by the user", "a.txt": "a new file of the user" });
  fs.rmSync(join(folder, "box"));
  buildTree(folder, { "box/user.txt": "the user made a folder of it" });
  const back = await applyChanges({ folder, changes: reverseChanges(changes), id: "go", readContent, skipForeign: true, newFolders });
  assert.equal(back.ok, false);
  assert.deepEqual(back.foreign.map((entry) => entry.path), ["made/one.txt", "a.txt"]);
  assert.deepEqual(Object.keys(snapshot(folder)), ["a.txt", "box", "box/old.txt", "box/user.txt", "made", "made/one.txt", "was empty"]);
  assert.equal(fs.readFileSync(join(folder, "a.txt"), "utf8"), "a new file of the user");
});

test("a file saved while the last one lands is noticed at the end", async (t) => {
  const folder = buildTree(join(suite(t), "work"), { "a.txt": "old", "b.txt": "old b" });
  const changes = [makeChange("a.txt", "old", "new"), makeChange("b.txt", "old b", "new b")];
  const renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (to.endsWith("b.txt")) fs.writeFileSync(join(folder, "a.txt"), "the user saved this");
  };
  const result = await applyChanges({ folder, changes, id: "end", readContent: contentReader(["new", "new b"]), fs: { renameSync } });
  assert.equal(result.ok, false);
  assert.deepEqual(result.stopped, { path: "a.txt", reason: "It was changed meanwhile" });
  assert.equal(fs.readFileSync(join(folder, "a.txt"), "utf8"), "the user saved this");
});

test("on Windows a change of only the executable bit is nothing to do", { skip: process.platform !== "win32" }, async (t) => {
  const folder = buildTree(join(suite(t), "work"), { "a.sh": "x" });
  const changes = [makeChange("a.sh", "x", "x", "100644", "100755")];
  assert.deepEqual(checkLanding({ folder, changes }).problems, []);
  const result = await applyChanges({ folder, changes, id: "bit", readContent: contentReader([]) });
  assert.deepEqual([result.ok, result.already], [true, ["a.sh"]]);
});

test("permissions: existing bits stay, executable bits follow the mode, new files use umask", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = suite(t);
  const oldFiles = {
    "keep-mode.txt": "old keep",
    "to-exec.txt": "old exec off",
    "from-exec.txt": "old exec on",
    "mode-only.txt": "same",
  };
  const folder = buildTree(join(root, "work"), oldFiles);
  fs.chmodSync(join(folder, "keep-mode.txt"), 0o600);
  fs.chmodSync(join(folder, "to-exec.txt"), 0o640);
  fs.chmodSync(join(folder, "from-exec.txt"), 0o750);
  fs.chmodSync(join(folder, "mode-only.txt"), 0o640);
  const changes = [
    makeChange("keep-mode.txt", "old keep", "new keep", "100644", "100644"),
    makeChange("to-exec.txt", "old exec off", "new exec on", "100644", "100755"),
    makeChange("from-exec.txt", "old exec on", "new exec off", "100755", "100644"),
    makeChange("mode-only.txt", "same", "same", "100644", "100755"),
    makeChange("new-644.txt", null, "plain", "100644", "100644"),
    makeChange("new-755.txt", null, "tool", "100644", "100755"),
  ];
  const blobs = contentReader([
    "old keep", "new keep", "old exec off", "new exec on", "old exec on", "new exec off", "same", "plain", "tool",
  ]);
  const umask = process.umask();
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const forward = await applyChanges({ folder, changes, id: "perm", readContent: blobs });
  assert.equal(forward.ok, true, JSON.stringify(forward));
  const modeOf = (name) => fs.statSync(join(folder, name)).mode & 0o777;
  assert.equal(modeOf("keep-mode.txt"), 0o600);
  assert.equal(modeOf("to-exec.txt"), 0o750);
  assert.equal(modeOf("from-exec.txt"), 0o640);
  assert.equal(modeOf("mode-only.txt"), 0o750);
  assert.equal(modeOf("new-644.txt"), 0o666 & ~umask);
  assert.equal(modeOf("new-755.txt"), 0o777 & ~umask);
  const back = await applyChanges({
    folder, changes: reverseChanges(changes), id: "perm", readContent: blobs,
    skipForeign: true, newFolders: check.newFolders,
  });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(modeOf("keep-mode.txt"), 0o600);
  assert.equal(modeOf("to-exec.txt"), 0o640);
  assert.equal(modeOf("from-exec.txt"), 0o750);
  assert.equal(modeOf("mode-only.txt"), 0o640);
  assert.equal(fs.existsSync(join(folder, "new-644.txt")), false);
  assert.equal(fs.existsSync(join(folder, "new-755.txt")), false);
});

test("going back after the user turned a landed file back into a folder restores the old file and keeps theirs", async (t) => {
  const folder = buildTree(join(suite(t), "work"), { "box/old.txt": "old", "other.txt": "old other" });
  const changes = [
    makeChange("box", null, "a file now"),
    makeChange("box/old.txt", "old", null),
    makeChange("other.txt", "old other", "new other"),
  ];
  const readContent = contentReader(["old", "a file now", "old other", "new other"]);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.equal((await applyChanges({ folder, changes, id: "foldback", readContent })).ok, true);
  fs.rmSync(join(folder, "box"));
  buildTree(folder, { "box/user.txt": "the user made a folder" });
  const back = await applyChanges({
    folder, changes: reverseChanges(changes), id: "foldback", readContent,
    skipForeign: true, newFolders: check.newFolders,
  });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(back.foreign, []);
  assert.deepEqual(Object.keys(snapshot(folder)), ["box", "box/old.txt", "box/user.txt", "other.txt"]);
  assert.equal(fs.readFileSync(join(folder, "box", "old.txt"), "utf8"), "old");
  assert.equal(fs.readFileSync(join(folder, "box", "user.txt"), "utf8"), "the user made a folder");
  assert.equal(fs.readFileSync(join(folder, "other.txt"), "utf8"), "old other");
});

test("going back from a folder back to a file keeps the user's file and names it as foreign", async (t) => {
  const folder = buildTree(join(suite(t), "work"), { "n": "old single", "other.txt": "old other" });
  const changes = [
    makeChange("n", "old single", null),
    makeChange("n/ours.txt", null, "ours"),
    makeChange("other.txt", "old other", "new other"),
  ];
  const readContent = contentReader(["old single", "ours", "old other", "new other"]);
  const check = checkLanding({ folder, changes });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.deepEqual(check.newFolders, ["n"]);
  assert.equal((await applyChanges({ folder, changes, id: "fileback", readContent })).ok, true);
  buildTree(folder, { "n/user.txt": "their file" });
  const back = await applyChanges({
    folder, changes: reverseChanges(changes), id: "fileback", readContent,
    skipForeign: true, newFolders: check.newFolders,
  });
  assert.equal(back.ok, false);
  assert.equal(back.stopped, undefined);
  assert.deepEqual(back.foreign, [{ path: "n", reason: "n/user.txt is in the way" }]);
  assert.deepEqual([...back.changed].sort(), ["n/ours.txt", "other.txt"]);
  assert.deepEqual(back.already, []);
  assert.deepEqual(Object.keys(snapshot(folder)), ["n", "n/user.txt", "other.txt"]);
  assert.equal(fs.readFileSync(join(folder, "n", "user.txt"), "utf8"), "their file");
  assert.equal(fs.readFileSync(join(folder, "other.txt"), "utf8"), "old other");
  assert.equal(fs.existsSync(join(folder, "n", "ours.txt")), false);
});

test("going back stops at a locked file, reports it, and finishes when called again", async (t) => {
  const root = suite(t);
  const oldFiles = { "change.txt": "old change", "gone.txt": "old gone" };
  const newFiles = { "change.txt": "new change", "added.txt": "new added" };
  const template = buildTree(join(root, "template"), oldFiles);
  const oldSnap = snapshot(template);
  const newSnap = snapshot(buildTree(join(root, "expected"), newFiles));
  const changes = diffChanges(oldFiles, newFiles);
  const readContent = contentReader(oldFiles, newFiles);
  const cases = [
    ["unlinkSync", "added.txt", (target) => target.endsWith("added.txt")],
    ["renameSync", "gone.txt", (_from, to) => to.endsWith("gone.txt")],
  ];
  for (const [index, [method, lockedPath, isLocked]] of cases.entries()) {
    const folder = copyTree(template, join(root, `case-${index}`));
    assert.equal((await applyChanges({ folder, changes, id: "lock", readContent })).ok, true, method);
    assert.deepEqual(snapshot(folder), newSnap, method);
    const injected = {
      [method](...args) {
        if (isLocked(...args)) throw Object.assign(new Error("locked"), { code: "EPERM" });
        return fs[method](...args);
      },
    };
    const stopped = await applyChanges({
      folder, changes: reverseChanges(changes), id: "lock", readContent, skipForeign: true, fs: injected,
    });
    assert.equal(stopped.ok, false, method);
    assert.equal(stopped.stopped.path, lockedPath, method);
    assert.match(stopped.stopped.reason, /EPERM/, method);
    assert.notDeepEqual(snapshot(folder), oldSnap, method);
    const resumed = await applyChanges({
      folder, changes: reverseChanges(changes), id: "lock", readContent, skipForeign: true,
    });
    assert.equal(resumed.ok, true, `${method}: ${JSON.stringify(resumed)}`);
    assert.deepEqual(snapshot(folder), oldSnap, method);
  }
});

test("a leftover temporary name that is a folder or a junction is left alone", async (t) => {
  const root = suite(t);
  const outside = buildTree(join(root, "outside"), { "outside.txt": "outside" });
  const outsideSnap = snapshot(outside);
  const changes = [makeChange("remove.txt", "old", null), makeChange("keep.txt", "keep", "changed")];
  const readContent = contentReader(["old", "keep", "changed"]);
  for (const kind of ["folder", "junction"]) {
    const folder = buildTree(join(root, kind), { "remove.txt": "old", "keep.txt": "keep" });
    const temp = join(folder, ".agent-hub-land-left-0.tmp");
    if (kind === "folder") buildTree(temp, { "inside.txt": "not ours to remove" });
    else {
      try {
        fs.symlinkSync(outside, temp, "junction");
      } catch (error) {
        if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) {
          t.skip("Creating junctions is not allowed here");
          return;
        }
        throw error;
      }
    }
    const result = await applyChanges({ folder, changes, id: "left", readContent });
    assert.equal(result.ok, true, `${kind}: ${JSON.stringify(result)}`);
    assert.deepEqual([...result.changed].sort(), ["keep.txt", "remove.txt"], kind);
    assert.equal(fs.existsSync(temp), true, kind);
    if (kind === "folder") assert.equal(fs.readFileSync(join(temp, "inside.txt"), "utf8"), "not ours to remove");
    else {
      assert.equal(fs.realpathSync.native(temp), fs.realpathSync.native(outside), kind);
      assert.equal(fs.existsSync(join(temp, "outside.txt")), true, kind);
    }
    assert.deepEqual(snapshot(outside), outsideSnap, kind);
  }
});

test("a file that appears at the temporary name is not overwritten; landing stops", async (t) => {
  const folder = buildTree(join(suite(t), "work"), { "a.txt": "old a" });
  const temp = join(folder, ".agent-hub-land-wx-0.tmp");
  let created = false;
  const readContent = async () => {
    if (!created) {
      created = true;
      fs.writeFileSync(temp, "somebody else");
    }
    return Buffer.from("new a");
  };
  const result = await applyChanges({ folder, changes: [makeChange("a.txt", "old a", "new a")], id: "wx", readContent });
  assert.equal(created, true);
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "a.txt");
  assert.match(result.stopped.reason, /EEXIST/);
  assert.equal(fs.readFileSync(join(folder, "a.txt"), "utf8"), "old a");
  assert.equal(fs.existsSync(temp), false);
});

test("a path that a sparse checkout keeps out of the working tree stops landing and is never written", async (t) => {
  const folder = buildTree(join(suite(t), "work"), { "a.txt": "old a", "b/c.txt": "old c" });
  fs.rmSync(join(folder, "b"), { recursive: true, force: true });
  const before = snapshot(folder);
  const changes = [makeChange("b/c.txt", null, "worker"), makeChange("a.txt", "old a", "new a")];
  const blobs = contentReader(["worker", "new a"]);
  assert.deepEqual(skippedProblem(changes, ["b/c.txt"]).path, "b/c.txt");
  assert.match(skippedProblem(changes, ["b/c.txt"]).reason, /skip-worktree|sparse/i);
  assert.equal(skippedProblem(changes, []), undefined);
  const check = checkLanding({ folder, changes, skipped: ["b/c.txt"] });
  assert.equal(check.ok, false);
  assert.ok(check.problems.some((entry) => entry.path === "b/c.txt"));
  const result = await applyChanges({ folder, changes, id: "sparse", readContent: blobs, skipped: ["b/c.txt"] });
  assert.equal(result.ok, false);
  assert.equal(result.stopped.path, "b/c.txt");
  assert.match(result.stopped.reason, /skip-worktree|sparse/i);
  assert.deepEqual(snapshot(folder), before);
  assert.equal(fs.existsSync(join(folder, "b/c.txt")), false);
});
