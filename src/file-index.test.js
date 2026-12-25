import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  INDEX_LIMITS,
  WORKSPACE_ROOT_ENV,
  clearFileIndexes,
  createFileIndex,
  findFilesRoot,
  formatFindFilesResult,
  getFileIndex,
  scanWorkspacePaths,
} from "./file-index.js";
import { createProjectIndex } from "./project-index.js";

function writeFixture(root, relPath, content = "fixture\n") {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test("index is lazy and reused per canonical root", (t) => {
  const root = tempDir(t, "hub-index-reuse-");
  writeFixture(root, "src/app.js");
  clearFileIndexes();
  t.after(clearFileIndexes);

  const first = getFileIndex(root);
  assert.equal(first.stats().scans, 0);
  assert.equal(first.stats().indexed, 0);
  assert.deepEqual(first.find({ query: "app" }).matches, ["src/app.js"]);
  assert.equal(first.stats().scans, 1);

  const second = getFileIndex(root);
  assert.equal(second, first);
  assert.equal(getFileIndex(root + path.sep), first);
  assert.deepEqual(first.find({ query: "app" }).matches, ["src/app.js"]);
  assert.equal(first.stats().scans, 1, "a fresh cached index should not rescan");
});

test("partial and fuzzy matches are ranked compactly over relative paths", (t) => {
  const root = tempDir(t, "hub-index-rank-");
  for (const rel of ["src/run.js", "src/runner.js", "src/runner.test.js", "src/deep/module.js", "docs/guide.md"]) {
    writeFixture(root, rel);
  }
  const index = createFileIndex(root);

  assert.equal(index.find({ query: "src/run.js" }).matches[0], "src/run.js");
  assert.deepEqual(index.find({ query: "runner" }).matches, ["src/runner.js", "src/runner.test.js"]);
  assert.deepEqual(index.find({ query: "runn" }).matches, ["src/runner.js", "src/runner.test.js"]);
  assert.deepEqual(index.find({ query: "rnr" }).matches, ["src/runner.js", "src/runner.test.js"]);
  assert.deepEqual(index.find({ query: "src runner" }).matches, ["src/runner.js", "src/runner.test.js"]);
  assert.deepEqual(index.find({ query: "  RUNNER  " }).matches, ["src/runner.js", "src/runner.test.js"]);
  assert.deepEqual(index.find({ query: "guide" }).matches, ["docs/guide.md"]);
  assert.deepEqual(index.find({ query: "dpl" }).matches, ["src/deep/module.js"]);
  assert.match(formatFindFilesResult(index.find({ query: "runner" })), /^src\/runner\.js\nsrc\/runner\.test\.js$/);
});

test("safe source filters, .gitignore rules and links are enforced", (t) => {
  const root = tempDir(t, "hub-index-filter-");
  const outside = tempDir(t, "hub-index-outside-");
  writeFixture(outside, "escape.js");
  const allowed = [
    "Makefile",
    "README.md",
    "src/app.js",
    "src/app.test.js",
    "nested/keep.gen.js",
    "keep-dir/important.js",
    "doc/keep.md",
    "hidden-by-extra-rule.js",
  ];
  for (const rel of allowed) writeFixture(root, rel);
  for (const rel of [
    "root-ignored.txt",
    "src/skip.js",
    "skip.js",
    "ignored-dir/hidden.js",
    "local-dir/hidden.js",
    "keep-dir/drop.js",
    "doc/drop.md",
    "nested/local.js",
    "nested/other.gen.js",
    "node_modules/pkg/index.js",
    "dist/bundle.js",
    "generated/schema.js",
    "private/secret.js",
    "secrets/foo.js",
    ".hidden/secret.js",
    ".env",
    "api_key.txt",
    "image.png",
  ]) {
    writeFixture(root, rel);
  }
  writeFixture(root, ".gitignore", [
    "# comment",
    "ignored-dir/",
    "local-dir/",
    "/root-ignored.txt",
    "**/skip.js",
    "keep-dir/*",
    "!keep-dir/important.js",
    "doc/*.md",
    "!doc/keep.md",
    "*.gen.js",
    "",
  ].join("\n"));
  writeFixture(root, "nested/.gitignore", "local.js\n!keep.gen.js\n");

  let hasLink = false;
  try {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outside, path.join(root, "linked-outside"), linkType);
    fs.symlinkSync(path.join(root, "src"), path.join(root, "linked-inside"), linkType);
    hasLink = true;
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
  }

  let filterClock = 1000;
  const index = createFileIndex(root, { staleMs: 1000, now: () => filterClock });
  assert.deepEqual(index.find({ query: "Makefile" }).matches, ["Makefile"]);
  assert.deepEqual(index.paths(), [...allowed].sort());
  assert.ok(!index.paths().some((rel) => rel.startsWith("linked-")), "links must be skipped");
  if (hasLink) assert.equal(index.paths().includes("linked-outside/escape.js"), false);
  assert.deepEqual(index.find({ query: "escape" }).matches, []);
  assert.deepEqual(index.find({ query: "skip" }).matches, []);
  assert.deepEqual(index.find({ query: "image" }).matches, []);

  // Changing .gitignore invalidates the cache automatically on the next refresh.
  assert.deepEqual(index.find({ query: "hidden-by-extra-rule" }).matches, ["hidden-by-extra-rule.js"]);
  fs.appendFileSync(path.join(root, ".gitignore"), "hidden-by-extra-rule.js\n");
  filterClock += 2000;
  assert.deepEqual(index.find({ query: "hidden-by-extra-rule" }).matches, []);
  assert.ok(index.stats().incrementalRefreshes >= 1);
});

test("ignore rules are not capped at 1000 and handle nested relative overrides and platform case", (t) => {
  const root = tempDir(t, "hub-index-ignore-rules-");
  writeFixture(root, "keep.js");
  writeFixture(root, "sample.js");
  const manyRules = Array.from({ length: 1000 }, (_, i) => `not-present-rule-${i}.js`);
  writeFixture(root, ".gitignore", [...manyRules, "sample.js", ""].join("\n"));
  const index = createFileIndex(root);
  assert.equal(index.find({ query: "sample" }).matches.length, 0, "rule 1001 must still ignore sample.js");
  assert.deepEqual(index.paths(), ["keep.js"]);
  assert.equal(index.stats().truncated, false);

  const nestedRoot = tempDir(t, "hub-index-ignore-nested-");
  for (const rel of [
    "keep.js",
    "root-only.js",
    "other/root-only.js",
    "nested/keep.gen.js",
    "nested/other.gen.js",
    "nested/from-root.js",
    "nested/local-only.js",
    "nested/sub/local-only.js",
  ]) {
    writeFixture(nestedRoot, rel);
  }
  writeFixture(nestedRoot, ".gitignore", "*.gen.js\n/root-only.js\nnested/from-root.js\n");
  writeFixture(nestedRoot, "nested/.gitignore", "!keep.gen.js\n!from-root.js\n/local-only.js\n");
  const nested = createFileIndex(nestedRoot);
  nested.find({ query: "keep" });
  assert.deepEqual(nested.paths(), [
    "keep.js",
    "nested/from-root.js",
    "nested/keep.gen.js",
    "nested/sub/local-only.js",
    "other/root-only.js",
  ]);

  const caseRoot = tempDir(t, "hub-index-ignore-case-");
  writeFixture(caseRoot, "sample.js");
  writeFixture(caseRoot, ".gitignore", "SAMPLE.JS\n");
  const caseIndex = createFileIndex(caseRoot);
  caseIndex.find({ query: "sample" });
  assert.deepEqual(caseIndex.paths(), process.platform === "win32" ? [] : ["sample.js"]);
});

test("result and index limits are bounded and validated", (t) => {
  const root = tempDir(t, "hub-index-limits-");
  for (let i = 0; i < 25; i++) writeFixture(root, `items/item-${String(i).padStart(2, "0")}.js`);
  const index = createFileIndex(root);

  const defaults = index.find({ query: "item" });
  assert.equal(defaults.matches.length, INDEX_LIMITS.DEFAULT_RESULT_LIMIT);
  assert.equal(defaults.total, 25);
  assert.equal(defaults.truncated, true);
  assert.match(formatFindFilesResult(defaults), /\[agent-hub: showing 20 of 25 matches\]$/);

  const five = index.find({ query: "item", limit: 5 });
  assert.equal(five.matches.length, 5);
  const all = index.find({ query: "item", limit: INDEX_LIMITS.MAX_RESULT_LIMIT });
  assert.equal(all.matches.length, 25);
  assert.equal(all.truncated, false);

  for (const args of [
    null,
    [],
    {},
    { query: "" },
    { query: "   " },
    { query: "x".repeat(INDEX_LIMITS.MAX_QUERY_LENGTH + 1) },
    { query: "bad\nquery" },
    { query: "item", limit: 0 },
    { query: "item", limit: INDEX_LIMITS.MAX_RESULT_LIMIT + 1 },
    { query: "item", limit: 1.5 },
    { query: "item", refresh: "yes" },
  ]) {
    const result = index.find(args);
    assert.equal(typeof result.error, "string", JSON.stringify(args));
  }
  assert.equal(formatFindFilesResult(index.find({ query: "no-such-path" })),
    'No workspace source paths matched "no-such-path".');

  const filesRoot = tempDir(t, "hub-index-bounds-");
  for (let i = 0; i < 6; i++) writeFixture(filesRoot, `f${i}.js`);
  const fileBound = createFileIndex(filesRoot, { maxFiles: 3 });
  const bounded = fileBound.find({ query: "f" });
  assert.equal(bounded.indexed, 3);
  assert.equal(bounded.indexTruncated, true);
  assert.match(formatFindFilesResult(bounded), /path index truncated at 3 files/);

  const depthRoot = tempDir(t, "hub-index-depth-");
  writeFixture(depthRoot, "root.js");
  writeFixture(depthRoot, "d0/a.js");
  writeFixture(depthRoot, "d0/d1/b.js");
  const depthBound = createFileIndex(depthRoot, { maxDepth: 1 });
  assert.deepEqual(depthBound.find({ query: "root" }).matches, ["root.js"]);
  assert.deepEqual(depthBound.paths(), ["d0/a.js", "root.js"]);
  assert.equal(depthBound.stats().truncated, true);

  const entriesRoot = tempDir(t, "hub-index-entries-");
  for (let i = 0; i < 5; i++) writeFixture(entriesRoot, `e${i}.js`);
  const entryBound = createFileIndex(entriesRoot, { maxEntries: 2 });
  entryBound.find({ query: "e" });
  assert.ok(entryBound.paths().length <= 2);
  assert.equal(entryBound.stats().truncated, true);
});

test("stale refresh is incremental, explicit refresh rescans, and removals are detected", (t) => {
  const root = tempDir(t, "hub-index-stale-");
  writeFixture(root, "a/one.js");
  writeFixture(root, "b/two.js");
  writeFixture(root, "gone.js");
  let clock = 1000;
  const index = createFileIndex(root, { staleMs: 0, now: () => clock });
  assert.deepEqual(index.find({ query: "a/one.js" }).matches, ["a/one.js"]);
  assert.deepEqual(index.paths(), ["a/one.js", "b/two.js", "gone.js"]);
  assert.equal(index.stats().lastRefresh.directoriesScanned, 3);

  writeFixture(root, "a/three.js");
  const changed = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(root, "a"), changed, changed);
  clock += 10;
  assert.deepEqual(index.find({ query: "three" }).matches, ["a/three.js"]);
  assert.equal(index.stats().incrementalRefreshes, 1);
  assert.ok(index.stats().lastRefresh.directoriesReused >= 1, "unchanged folders should be reused");
  assert.ok(index.stats().lastRefresh.directoriesScanned >= 1);

  const forced = index.find({ query: "two", refresh: true });
  assert.deepEqual(forced.matches, ["b/two.js"]);
  assert.equal(index.stats().forcedRefreshes, 1);
  assert.equal(index.stats().lastRefresh.directoriesReused, 0);
  assert.equal(index.stats().lastRefresh.directoriesScanned, 3);

  // A stale automatic refresh detects a root-level removal.
  const cachedRoot = tempDir(t, "hub-index-rootchange-");
  writeFixture(cachedRoot, "keep.js");
  writeFixture(cachedRoot, "remove.js");
  let cachedClock = 1000;
  const cached = createFileIndex(cachedRoot, { staleMs: 1000, now: () => cachedClock });
  assert.deepEqual(cached.find({ query: "remove" }).matches, ["remove.js"]);
  fs.rmSync(path.join(cachedRoot, "remove.js"));
  cachedClock += 2000;
  assert.deepEqual(cached.find({ query: "remove" }).matches, []);
  assert.deepEqual(cached.find({ query: "keep" }).matches, ["keep.js"]);
});

// Linux gives a new folder the number of one just deleted, so the replacement must exist first.
function replaceFolder(root, relativePath) {
  const replacement = root + "-replacement";
  fs.mkdirSync(replacement);
  writeFixture(replacement, relativePath);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  fs.renameSync(replacement, root);
}

test("root identity uses dev/ino so same-name replacement fails closed", (t) => {
  const root = tempDir(t, "hub-index-identity-");
  writeFixture(root, "old.js");
  const index = createFileIndex(root, { staleMs: 60_000 });
  assert.deepEqual(index.find({ query: "old" }).matches, ["old.js"]);
  replaceFolder(root, "new.js");
  const result = index.find({ query: "old" });
  assert.equal(typeof result.error, "string");
  assert.match(result.error, /identity changed/);
  assert.equal(result.matches, undefined);
});

test("a root folder recreated with the same number never returns its old files", (t) => {
  const root = tempDir(t, "hub-index-recreated-");
  writeFixture(root, "old.js");
  const index = createFileIndex(root, { staleMs: 60_000 });
  assert.deepEqual(index.find({ query: "old" }).matches, ["old.js"]);
  // Linux file times can advance in steps of several milliseconds.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  fs.mkdirSync(root);
  writeFixture(root, "new.js");
  for (const [query, expected] of [["old", []], ["new", ["new.js"]]]) {
    const result = index.find({ query });
    if (result.error) assert.match(result.error, /identity changed/);
    else assert.deepEqual(result.matches, expected);
  }
});

test("truncated directory cache accounting does not expand bounds on incremental refresh", (t) => {
  const root = tempDir(t, "hub-index-cache-accounting-");
  for (let i = 0; i < 3; i++) writeFixture(root, `a/.hidden-${i}`);
  writeFixture(root, "a/visible.js");
  writeFixture(root, "b/late.js");
  let clock = 1000;
  const index = createFileIndex(root, { maxEntries: 6, staleMs: 0, now: () => clock });
  assert.deepEqual(index.find({ query: "visible" }).matches, ["a/visible.js"]);
  assert.deepEqual(index.paths(), ["a/visible.js"]);
  assert.equal(index.stats().truncated, true);
  clock += 10;
  assert.deepEqual(index.find({ query: "late" }).matches, []);
  assert.equal(index.stats().incrementalRefreshes, 1);
  assert.ok(index.stats().lastRefresh.directoriesReused >= 1);
  assert.deepEqual(index.paths(), ["a/visible.js"]);
  assert.equal(index.stats().truncated, true);
});

test("a fresh find does not enumerate folders or reread .gitignore files", (t) => {
  const root = tempDir(t, "hub-index-hotpath-");
  writeFixture(root, "a.js");
  writeFixture(root, ".gitignore", "ignored.js\n");
  const index = createFileIndex(root, { staleMs: 60_000 });
  assert.deepEqual(index.find({ query: "a" }).matches, ["a.js"]);
  const originalOpen = fs.opendirSync;
  const originalRead = fs.readFileSync;
  let opens = 0;
  let reads = 0;
  fs.opendirSync = (...args) => { opens += 1; return originalOpen(...args); };
  fs.readFileSync = (...args) => { reads += 1; return originalRead(...args); };
  try {
    assert.deepEqual(index.find({ query: "a" }).matches, ["a.js"]);
    assert.deepEqual(index.find({ query: "a" }).matches, ["a.js"]);
  } finally {
    fs.opendirSync = originalOpen;
    fs.readFileSync = originalRead;
  }
  assert.equal(opens, 0);
  assert.equal(reads, 0);
});

test("invalid or missing roots and unreadable .gitignore fail closed", (t) => {
  const root = tempDir(t, "hub-index-fail-");
  writeFixture(root, "a.js");
  assert.throws(() => createFileIndex(""), /non-empty directory/);
  assert.throws(() => createFileIndex(path.join(root, "missing")), /does not exist/);
  assert.throws(() => createFileIndex(path.join(root, "a.js")), /not a directory/);

  const index = createFileIndex(root, { staleMs: 60_000 });
  assert.deepEqual(index.find({ query: "a" }).matches, ["a.js"]);
  fs.rmSync(root, { recursive: true, force: true });
  const missing = index.find({ query: "a" });
  assert.equal(typeof missing.error, "string");
  assert.match(missing.error, /no longer available/);
  assert.equal(formatFindFilesResult(missing), missing.error);

  const broken = tempDir(t, "hub-index-badignore-");
  writeFixture(broken, "b.js");
  fs.mkdirSync(path.join(broken, ".gitignore"));
  const badIgnore = createFileIndex(broken);
  const result = badIgnore.find({ query: "b" });
  assert.match(result.error, /non-regular \.gitignore/);

  const huge = tempDir(t, "hub-index-hugeignore-");
  writeFixture(huge, "c.js");
  writeFixture(huge, ".gitignore", "x".repeat(INDEX_LIMITS.MAX_GITIGNORE_BYTES + 10));
  const hugeIgnore = createFileIndex(huge);
  const over = hugeIgnore.find({ query: "c" });
  assert.equal(typeof over.error, "string");
  assert.match(over.error, /exceeds .* bytes/);
});

test("trusted root policy separates primary clients, helpers and explicit skills-only connections", (t) => {
  const primary = tempDir(t, "hub-index-primary-");
  const assigned = tempDir(t, "hub-index-assigned-");
  const invalid = path.join(assigned, "missing");
  const depth = process.env.AGENT_HUB_DEPTH;

  assert.equal(findFilesRoot({ mode: "full", depth: 0, cwd: primary, env: {} }), fs.realpathSync.native(primary));
  assert.equal(findFilesRoot({ mode: "skills-only", depth: 0, cwd: primary, env: { [WORKSPACE_ROOT_ENV]: assigned } }), undefined);
  assert.equal(findFilesRoot({ mode: "unknown-mode", depth: 0, cwd: primary, env: {} }), undefined);
  assert.equal(findFilesRoot({ mode: "skills-only", depth: 1, cwd: primary, env: { [WORKSPACE_ROOT_ENV]: assigned } }),
    fs.realpathSync.native(assigned));
  assert.equal(findFilesRoot({ mode: "full", depth: 1, cwd: primary, env: { [WORKSPACE_ROOT_ENV]: assigned } }),
    fs.realpathSync.native(assigned));
  assert.equal(findFilesRoot({ mode: "skills-only", depth: 1, cwd: primary, env: {} }), undefined);
  assert.equal(findFilesRoot({ mode: "skills-only", depth: 1, cwd: primary, env: { [WORKSPACE_ROOT_ENV]: invalid } }), undefined);
  // Explicit env drives mode and depth without leaking ambient process.env.
  assert.equal(findFilesRoot({ cwd: primary, env: { AGENT_HUB_MODE: "skills-only", AGENT_HUB_DEPTH: "0", [WORKSPACE_ROOT_ENV]: assigned } }), undefined);
  assert.equal(findFilesRoot({ cwd: primary, env: { AGENT_HUB_MODE: "full", AGENT_HUB_DEPTH: "1", [WORKSPACE_ROOT_ENV]: assigned } }),
    fs.realpathSync.native(assigned));
  assert.equal(findFilesRoot({ cwd: primary, env: { AGENT_HUB_MODE: "full", AGENT_HUB_DEPTH: "1" } }), undefined);
  assert.equal(depth, process.env.AGENT_HUB_DEPTH);
});

test("failed refresh invalidates stale cache and unreadable root fails closed", (t) => {
  const root = tempDir(t, "hub-index-failclosed-");
  writeFixture(root, "sub/a.js");
  let clock = 1000;
  const index = createFileIndex(root, { staleMs: 60_000, now: () => clock });
  assert.deepEqual(index.find({ query: "a" }).matches, ["sub/a.js"]);

  // A broken nested .gitignore discovered on explicit refresh must clear stale paths too.
  fs.mkdirSync(path.join(root, "sub", ".gitignore"));
  clock += 10;
  const forced = index.find({ query: "a", refresh: true });
  assert.match(forced.error, /non-regular \.gitignore/);
  const followUp = index.find({ query: "a" });
  assert.match(followUp.error, /non-regular \.gitignore/);
  assert.equal(followUp.matches, undefined);

  // Removing the bad .gitignore lets the next lookup recover cleanly.
  fs.rmSync(path.join(root, "sub", ".gitignore"), { recursive: true, force: true });
  assert.deepEqual(index.find({ query: "a" }).matches, ["sub/a.js"]);

  // An unreadable root directory must fail closed rather than returning zero matches.
  const originalOpen = fs.opendirSync;
  fs.opendirSync = (target, ...rest) => {
    if (path.resolve(String(target)) === fs.realpathSync.native(root)) {
      const err = new Error("EACCES: permission denied");
      err.code = "EACCES";
      throw err;
    }
    return originalOpen(target, ...rest);
  };
  try {
    const unreadable = index.find({ query: "a", refresh: true });
    assert.match(unreadable.error, /not readable/);
    assert.equal(unreadable.matches, undefined);
  } finally {
    fs.opendirSync = originalOpen;
  }
});

/**
 * Makes a folder unreadable during `action`, or returns false where this account may read everything. Windows gets a stand-in for
 * the refusal, which only the JavaScript walkers meet.
 */
async function withLockedFolder(folder, action) {
  if (process.platform !== "win32") {
    fs.chmodSync(folder, 0o000);
    try {
      let isLocked = false;
      try { fs.readdirSync(folder); } catch { isLocked = true; }
      if (isLocked) await action();
      return isLocked;
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  }
  const original = { opendirSync: fs.opendirSync, lstatSync: fs.lstatSync, native: fs.realpathSync.native };
  const refuse = (name, isLocked) => (target, ...rest) => {
    if (isLocked(String(target))) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    return original[name](target, ...rest);
  };
  try {
    fs.opendirSync = refuse("opendirSync", (target) => target === folder);
    await action();
    fs.lstatSync = refuse("lstatSync", (target) => target.startsWith(folder + path.sep));
    await action();
    fs.realpathSync.native = refuse("native", (target) => target === folder);
    await action();
  } finally {
    const { native, ...others } = original;
    Object.assign(fs, others);
    fs.realpathSync.native = native;
  }
  return true;
}

for (const native of process.platform === "win32" ? ["0"] : ["0", "1"])
test(`one locked folder is counted and does not end a search, with AGENT_HUB_NATIVE=${native}`, async (t) => {
  const base = fs.realpathSync.native(tempDir(t, "hub-index-locked-"));
  const root = path.join(base, "project");
  writeFixture(root, "src/open.js", "export const open = 1;\n");
  writeFixture(root, "src/shut/hidden.js", "export const hidden = 1;\n");
  const before = process.env.AGENT_HUB_NATIVE;
  process.env.AGENT_HUB_NATIVE = native;
  t.after(() => { if (before === undefined) delete process.env.AGENT_HUB_NATIVE; else process.env.AGENT_HUB_NATIVE = before; });

  let round = 0;
  const isLocked = await withLockedFolder(path.join(root, "src", "shut"), async () => {
    const scan = scanWorkspacePaths(root);
    assert.deepEqual([scan.paths, scan.unreadable], [["src/open.js"], 1]);
    const index = createFileIndex(root);
    // The second and third time, unchanged folders come from the cache.
    for (const refresh of [false, true, false]) {
      assert.equal(formatFindFilesResult(index.find({ query: "open", refresh })), "src/open.js\n[agent-hub: 1 folder could not be read]");
    }
    assert.equal(formatFindFilesResult(index.find({ query: "hidden" })),
      'No workspace source paths matched "hidden".\n[agent-hub: 1 folder could not be read]');

    const project = createProjectIndex({ root, stateBase: path.join(base, `state-${round += 1}`) });
    try {
      await project.activate(".");
      assert.match(project.formatStatus(await project.projectStatusObject()), /Truncated: yes: 1 folder could not be read/);
      assert.match(await project.advanced("keyword_search", { query: "open" }), /1 folder could not be read/);
    } finally {
      await project.close();
    }
  });
  if (!isLocked) t.skip("this account may read every folder");
});

test("a locked folder that .gitignore leaves out is not counted as unreadable", async (t) => {
  const before = process.env.AGENT_HUB_NATIVE;
  t.after(() => { if (before === undefined) delete process.env.AGENT_HUB_NATIVE; else process.env.AGENT_HUB_NATIVE = before; });
  let lockedAny = false;
  for (const native of ["0", undefined]) {
    if (native === undefined) delete process.env.AGENT_HUB_NATIVE;
    else process.env.AGENT_HUB_NATIVE = native;
    const label = native ?? "default";
    const base = fs.realpathSync.native(tempDir(t, "hub-index-ignored-lock-"));
    const root = path.join(base, "project");
    writeFixture(root, "src/open.js", "export const open = 1;\n");
    writeFixture(root, "src/shut/hidden.js", "export const hidden = 1;\n");
    writeFixture(root, ".gitignore", "src/shut/\n");
    const isLocked = await withLockedFolder(path.join(root, "src", "shut"), async () => {
      const scan = scanWorkspacePaths(root);
      assert.deepEqual([scan.paths, scan.unreadable], [["src/open.js"], 0], label);
      const index = createFileIndex(root);
      const found = index.find({ query: "open" });
      assert.deepEqual([found.matches, found.unreadable, index.stats().unreadable], [["src/open.js"], 0, 0], label);
      assert.equal(formatFindFilesResult(found), "src/open.js", label);
      assert.deepEqual(index.find({ query: "hidden" }).matches, [], label);
    });
    lockedAny ||= isLocked;
  }
  if (!lockedAny) t.skip("this account may read every folder");
});

test("a folder locked after the first scan is counted on a refresh that reuses its cached parent", async (t) => {
  const base = fs.realpathSync.native(tempDir(t, "hub-index-later-lock-"));
  const root = path.join(base, "project");
  writeFixture(root, "src/open.js", "export const open = 1;\n");
  writeFixture(root, "src/shut/hidden.js", "export const hidden = 1;\n");
  let clock = 1000;
  const index = createFileIndex(root, { staleMs: 0, now: () => clock });
  assert.deepEqual(index.find({ query: "open" }).matches, ["src/open.js"]);
  assert.equal(index.stats().unreadable, 0);
  const isLocked = await withLockedFolder(path.join(root, "src", "shut"), async () => {
    clock += 10;
    const found = index.find({ query: "open" });
    assert.deepEqual(found.matches, ["src/open.js"]);
    assert.equal(found.unreadable, 1);
    assert.equal(formatFindFilesResult(found), "src/open.js\n[agent-hub: 1 folder could not be read]");
    assert.ok(index.stats().lastRefresh.directoriesReused >= 1, "the cached parent folder was reused");
  });
  if (!isLocked) t.skip("this account may read every folder");
});

test("cache reuse respects remaining entry budget, dirent kind swaps, zero clock and getFileIndex identity", (t) => {
  // 1. Cached directory whose entryCount exceeds remaining budget falls back to bounded scan.
  const budgetRoot = tempDir(t, "hub-index-budget-fallback-");
  writeFixture(budgetRoot, "a/one.js");
  writeFixture(budgetRoot, "a/two.js");
  writeFixture(budgetRoot, "b/one.js");
  writeFixture(budgetRoot, "b/two.js");
  let clock = 1000;
  const budgetIndex = createFileIndex(budgetRoot, { maxEntries: 6, staleMs: 0, now: () => clock });
  assert.deepEqual(budgetIndex.find({ query: "one" }).matches, ["a/one.js", "b/one.js"]);
  assert.equal(budgetIndex.stats().truncated, false);
  // Grow a/ by one entry so b/ (cached with 2 entries) only has 1 remaining entry of budget.
  writeFixture(budgetRoot, "a/three.js");
  const bumped = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(budgetRoot, "a"), bumped, bumped);
  clock += 10;
  budgetIndex.find({ query: "one" });
  assert.equal(budgetIndex.stats().truncated, true);
  assert.equal(budgetIndex.paths().filter((p) => p.startsWith("b/")).length, 1,
    "remaining budget in b/ should still be scanned instead of dropping b/ wholesale");

  // 2. Swapping a file for a directory of the same name invalidates cached entries even with equal timestamps.
  const swapRoot = tempDir(t, "hub-index-swap-");
  writeFixture(swapRoot, "sub/item.js");
  const subDir = path.join(swapRoot, "sub");
  const beforeStat = fs.statSync(subDir);
  let swapClock = 1000;
  const swapIndex = createFileIndex(swapRoot, { staleMs: 0, now: () => swapClock });
  assert.deepEqual(swapIndex.find({ query: "item" }).matches, ["sub/item.js"]);
  fs.rmSync(path.join(subDir, "item.js"));
  fs.mkdirSync(path.join(subDir, "item.js"));
  fs.utimesSync(subDir, beforeStat.atime, beforeStat.mtime);
  swapClock += 10;
  assert.deepEqual(swapIndex.find({ query: "item" }).matches, []);

  // 3. A clock starting at 0 does not trigger a full rescan on every fresh find.
  const zeroRoot = tempDir(t, "hub-index-zero-");
  writeFixture(zeroRoot, "zero.js");
  const zeroIndex = createFileIndex(zeroRoot, { staleMs: 1000, now: () => 0 });
  assert.deepEqual(zeroIndex.find({ query: "zero" }).matches, ["zero.js"]);
  assert.deepEqual(zeroIndex.find({ query: "zero" }).matches, ["zero.js"]);
  assert.equal(zeroIndex.stats().scans, 1);

  // 4. Custom options do not overwrite the shared default index, and same-path folder replacement
  // yields a working index for new callers while the old index continues to fail closed.
  const sharedRoot = tempDir(t, "hub-index-shared-");
  writeFixture(sharedRoot, "a.js");
  writeFixture(sharedRoot, "b.js");
  clearFileIndexes();
  t.after(clearFileIndexes);
  const shared = getFileIndex(sharedRoot);
  const bounded = getFileIndex(sharedRoot, { maxFiles: 1 });
  assert.notEqual(bounded, shared);
  assert.equal(getFileIndex(sharedRoot), shared);
  assert.equal(shared.find({ query: ".js" }).matches.length, 2);

  replaceFolder(sharedRoot, "recreated.js");
  assert.match(shared.find({ query: "a" }).error, /identity changed/);
  const refreshed = getFileIndex(sharedRoot);
  assert.notEqual(refreshed, shared);
  assert.deepEqual(refreshed.find({ query: "recreated" }).matches, ["recreated.js"]);
});
