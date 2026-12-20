import test from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  isNativeSearchAvailable,
  loadNativeSearch,
  nativeSearchCandidates,
  nativeSearchFilename,
  resetNativeSearchCache,
} from "./native-search.js";
import { NATIVE_API_VERSION, hubVersion } from "./native-files.js";
import { AstIndex } from "./ast-index.js";
import { createFileIndex, scanWorkspacePaths } from "./file-index.js";
import { Hnsw, vectorGraph } from "./hnsw.js";
import { extractPowerShell } from "./powershell.js";
import { createHelperIndex, createProjectIndex, indexDatabasePath, scoringSearch } from "./project-index.js";
import { passageTokens, passageTokensBatch, searchSchema } from "./search-store.js";
import { runTextSearch } from "./text-search.js";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(SRC_DIR, "..");

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => cleanupDir(dir));
  return dir;
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows keeps a loaded addon DLL locked until the test process exits.
  }
}

function writeFixture(root, relPath, content = "fixture\n") {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function findBuiltAddon() {
  const configured = process.env.AGENT_HUB_NATIVE_SEARCH?.trim();
  if (configured && fs.existsSync(configured)) return configured;
  const filename = nativeSearchFilename();
  if (filename) {
    const version = hubVersion(HUB_ROOT);
    if (version) {
      const packaged = path.join(HUB_ROOT, "native", version, filename);
      if (fs.existsSync(packaged)) return packaged;
    }
  }
  const release = path.join(HUB_ROOT, "rust", "target", "release");
  const names = process.platform === "win32"
    ? ["search_engine.dll", "search_engine.node"]
    : process.platform === "darwin"
      ? ["libsearch_engine.dylib", "search_engine.node"]
      : ["libsearch_engine.so", "search_engine.node"];
  for (const name of names) {
    const candidate = path.join(release, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function prepareAddon(t) {
  const source = findBuiltAddon();
  if (!source) return null;
  const dir = tempDir(t, "hub-native-addon-");
  const target = path.join(dir, "agent-hub-search.node");
  fs.copyFileSync(source, target);
  return target;
}

function setNativeEnv({ enabled, addonPath }) {
  const savedNative = process.env.AGENT_HUB_NATIVE;
  const savedSearch = process.env.AGENT_HUB_NATIVE_SEARCH;
  if (enabled) {
    process.env.AGENT_HUB_NATIVE = "1";
    process.env.AGENT_HUB_NATIVE_SEARCH = addonPath;
  } else {
    process.env.AGENT_HUB_NATIVE = "0";
    delete process.env.AGENT_HUB_NATIVE_SEARCH;
  }
  resetNativeSearchCache();
  return () => {
    if (savedNative === undefined) delete process.env.AGENT_HUB_NATIVE;
    else process.env.AGENT_HUB_NATIVE = savedNative;
    if (savedSearch === undefined) delete process.env.AGENT_HUB_NATIVE_SEARCH;
    else process.env.AGENT_HUB_NATIVE_SEARCH = savedSearch;
    resetNativeSearchCache();
  };
}

async function withNative(options, fn) {
  const restore = setNativeEnv(options);
  try {
    return await fn();
  } finally {
    restore();
  }
}

function skipWithoutAddon(t) {
  const addonPath = prepareAddon(t);
  if (!addonPath) {
    if (process.env.AGENT_HUB_NATIVE === "1")
      assert.fail("native search addon is not built; run cargo build --release --manifest-path rust/Cargo.toml");
    t.skip("native search addon is not built; run cargo build --release --manifest-path rust/Cargo.toml");
    return null;
  }
  return addonPath;
}

async function listIndexedFiles({ trustedRoot, projectPath, stateBase, limits }) {
  const manager = createProjectIndex({
    root: trustedRoot,
    stateBase,
    limits,
    staleMs: 60000,
    now: () => 1000,
  });
  try {
    const activated = await manager.activate(projectPath, { embeddings: false });
    assert.equal(activated.error, undefined, activated.error);
  } finally {
    await manager.close();
  }
  const projectReal = path.resolve(trustedRoot, projectPath);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(indexDatabasePath(projectReal, { stateBase }), { readOnly: true });
  try {
    return db.prepare("SELECT rel_path FROM files ORDER BY rel_path").all().map(row => row.rel_path);
  } finally {
    db.close();
  }
}

async function runTextQueries(manager, queries) {
  const results = [];
  for (const args of queries) {
    try {
      results.push({ ok: true, text: await manager.advanced("text_search", args) });
    } catch (err) {
      results.push({ ok: false, error: err?.message || String(err) });
    }
  }
  return results;
}

function buildSearchFixture(t) {
  const base = tempDir(t, "hub-native-search-");
  const github = path.join(base, "github");
  const project = path.join(github, "proj");
  writeFixture(github, ".gitignore", "parent-skip.js\n");
  writeFixture(project, ".gitignore", [
    "ignored.js",
    "*.log",
    "*.gen.js",
    "/root-only.js",
    "nested/from-root.js",
    "",
  ].join("\n"));
  writeFixture(project, "nested/.gitignore", "!keep.gen.js\n!from-root.js\n/local-only.js\n");
  writeFixture(project, "negated/.gitignore", "*.js\n!keep.js\n!sub/\n");

  for (const [rel, content] of [
    ["keep.js", "export const kept = 1;\n"],
    ["ignored.js", "ignored\n"],
    ["root-only.js", "ignored\n"],
    ["app.log", "ignored\n"],
    ["Makefile", "all:\n"],
    ["package-lock.json", "{}\n"],
    ["PasswordInput.tsx", "export function PasswordInput() { return null; }\n"],
    ["password.txt", "not indexed\n"],
    [".env", "SECRET=1\n"],
    ["id_rsa", "not indexed\n"],
    ["token.json", "{\"token\":\"not indexed\"}\n"],
    ["node_modules/pkg/index.js", "blocked\n"],
    ["secrets/key.js", "blocked\n"],
    ["parent-skip.js", "parent ignored\n"],
    ["nested/keep.gen.js", "export const keepGen = 1;\n"],
    ["nested/other.gen.js", "ignored\n"],
    ["nested/from-root.js", "export const fromRoot = 1;\n"],
    ["nested/local-only.js", "ignored\n"],
    ["nested/plain.js", "export const plain = 1;\n"],
    ["negated/keep.js", "export const negatedKeep = 1;\n"],
    ["negated/drop.js", "ignored\n"],
    ["negated/sub/drop-under-whitelisted-dir.js", "ignored under !sub/\n"],
    ["negated/sub/kept.ts", "export const keptTs = 1;\n"],
    ["deep/a/b/c.js", "export const deep = 1;\n"],
    ["src/app.js", [
      "export function alpha() {",
      "  const marker = \"alpha marker\";",
      "  return marker;",
      "}",
      "export function beta() {",
      "  return \"marker beta marker\";",
      "}",
      "",
    ].join("\n")],
    ["src/crlf.js", "const a = 1;\r\nconst marker = 'crlf';\r\nfunction f() { return marker; }\r\n"],
    ["src/binary.js", "marker\u0000binary\n"],
    ["src/too-large.txt", "marker\n" + "x".repeat(300 * 1024)],
    ["src/long.js", `const longLine = "${"a".repeat(200)}NEEDLE${"b".repeat(200)}";\n`],
    ["src/cjk.txt", `${"漢".repeat(200)}needle${"字".repeat(200)}\n`],
    ["src/zero.txt", "abc\n123\n"],
    ["src/lookahead.js", "foo bar\n"],
    ["src/app.test.js", "export function testMarker() { return \"marker\"; }\n"],
    ["docs/guide.md", "# Guide\n\nmarker docs\n"],
  ]) {
    writeFixture(project, rel, content);
  }
  return { base, github, project };
}

test("native addon filename and candidate lookup follow the platform table", () => {
  assert.equal(nativeSearchFilename("win32", "x64"), "agent-hub-search.win32-x64-msvc.node");
  assert.equal(nativeSearchFilename("win32", "arm64"), "agent-hub-search.win32-arm64-msvc.node");
  assert.equal(nativeSearchFilename("darwin", "arm64"), "agent-hub-search.darwin-arm64.node");
  assert.equal(nativeSearchFilename("darwin", "x64"), "agent-hub-search.darwin-x64.node");
  assert.equal(nativeSearchFilename("linux", "x64"), "agent-hub-search.linux-x64-gnu.node");
  assert.equal(nativeSearchFilename("linux", "arm64"), "agent-hub-search.linux-arm64-gnu.node");
  assert.equal(nativeSearchFilename("freebsd", "x64"), null);
  assert.equal(nativeSearchFilename("linux", "ia32"), null);

  assert.deepEqual(
    nativeSearchCandidates({ platform: "win32", arch: "x64", env: {}, hubRoot: "C:\\hub", version: "1.2.3" }),
    ["C:\\hub\\native\\1.2.3\\agent-hub-search.win32-x64-msvc.node"],
  );
  assert.deepEqual(
    nativeSearchCandidates({ platform: "linux", arch: "x64", env: {}, hubRoot: "/hub", version: "1.2.3" }),
    ["/hub/native/1.2.3/agent-hub-search.linux-x64-gnu.node"],
  );
  assert.deepEqual(
    nativeSearchCandidates({ platform: "darwin", arch: "arm64", env: {}, hubRoot: "/hub", version: "1.2.3" }),
    ["/hub/native/1.2.3/agent-hub-search.darwin-arm64.node"],
  );
  assert.deepEqual(
    nativeSearchCandidates({
      platform: "win32", arch: "x64", env: { AGENT_HUB_NATIVE_SEARCH: "  /custom/addon.node  " }, hubRoot: "/hub",
      version: "1.2.3",
    }),
    ["/custom/addon.node"],
  );
  assert.deepEqual(
    nativeSearchCandidates({ platform: "freebsd", arch: "x64", env: {}, hubRoot: "/hub", version: "1.2.3" }),
    [],
  );
  assert.deepEqual(
    nativeSearchCandidates({
      platform: "freebsd", arch: "x64", env: { AGENT_HUB_NATIVE_SEARCH: "/custom/addon.node" }, hubRoot: "/hub",
      version: "1.2.3",
    }),
    ["/custom/addon.node"],
    "an explicit override works on an unsupported platform",
  );
  assert.deepEqual(
    nativeSearchCandidates({ platform: "linux", arch: "x64", env: {}, hubRoot: "/hub" }),
    [],
    "without a hub version there are no packaged candidates",
  );
  assert.deepEqual(
    nativeSearchCandidates({ platform: "linux", arch: "x64", env: {}, hubRoot: "/hub", version: "../bad" }),
    [],
  );
  const hangar = path.join(os.tmpdir(), "hub-native-version-" + process.pid);
  assert.deepEqual(
    nativeSearchCandidates({ platform: "linux", arch: "x64", env: {}, hubRoot: hangar }),
    [],
  );
});

test("built addon exposes the expected native API version", (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const addon = createRequire(import.meta.url)(addonPath);
  assert.equal(typeof addon.nativeApiVersion, "function");
  assert.equal(addon.nativeApiVersion(), NATIVE_API_VERSION);
});

test("loader disables cleanly and never throws for missing or broken addons", (t) => {
  const dir = tempDir(t, "hub-native-loader-");
  const broken = path.join(dir, "broken.node");
  fs.writeFileSync(broken, "not a native addon");
  const missing = path.join(dir, "missing.node");
  resetNativeSearchCache();
  t.after(resetNativeSearchCache);

  assert.equal(loadNativeSearch({
    platform: "win32", arch: "x64", hubRoot: dir,
    env: { AGENT_HUB_NATIVE: "0", AGENT_HUB_NATIVE_SEARCH: broken },
  }), null);
  assert.equal(isNativeSearchAvailable({
    platform: "win32", arch: "x64", hubRoot: dir,
    env: { AGENT_HUB_NATIVE: "0", AGENT_HUB_NATIVE_SEARCH: broken },
  }), false);
  assert.equal(loadNativeSearch({
    platform: "win32", arch: "x64", hubRoot: dir, env: { AGENT_HUB_NATIVE_SEARCH: missing },
  }), null);
  assert.equal(loadNativeSearch({
    platform: "win32", arch: "x64", hubRoot: dir, env: { AGENT_HUB_NATIVE_SEARCH: broken },
  }), null);
  assert.equal(loadNativeSearch({
    platform: "freebsd", arch: "x64", hubRoot: dir, env: {},
  }), null);
  assert.equal(loadNativeSearch({
    platform: "win32", arch: "x64", hubRoot: dir, env: { AGENT_HUB_NATIVE_SEARCH: dir },
  }), null, "a directory override is not loadable");
});

/** Link a folder: a junction on Windows, which needs no extra rights there. */
function linkFolder(target, link) {
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

test("a packaged addon loads only from folders reached without a link", (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const filename = nativeSearchFilename(process.platform, process.arch);
  const makeHub = (label) => {
    const hub = tempDir(t, `hub-native-${label}-`);
    fs.writeFileSync(path.join(hub, "package.json"), JSON.stringify({ name: "agent-hub", version: "1.2.3" }));
    const real = path.join(hub, "elsewhere", "1.2.3");
    fs.mkdirSync(real, { recursive: true });
    fs.copyFileSync(addonPath, path.join(real, filename));
    return { hub, real };
  };
  resetNativeSearchCache();
  t.after(resetNativeSearchCache);

  const plain = makeHub("plain");
  fs.mkdirSync(path.join(plain.hub, "native"));
  fs.renameSync(plain.real, path.join(plain.hub, "native", "1.2.3"));
  assert.ok(loadNativeSearch({ hubRoot: plain.hub, env: {} }), "a real installed folder loads");

  const linkedVersion = makeHub("linked-version");
  fs.mkdirSync(path.join(linkedVersion.hub, "native"));
  linkFolder(linkedVersion.real, path.join(linkedVersion.hub, "native", "1.2.3"));
  assert.equal(loadNativeSearch({ hubRoot: linkedVersion.hub, env: {} }), null, "a linked version folder is refused");

  const linkedNative = makeHub("linked-native");
  linkFolder(path.dirname(linkedNative.real), path.join(linkedNative.hub, "native"));
  assert.equal(loadNativeSearch({ hubRoot: linkedNative.hub, env: {} }), null, "a linked native folder is refused");

  assert.ok(
    loadNativeSearch({ hubRoot: linkedNative.hub, env: { AGENT_HUB_NATIVE_SEARCH: path.join(linkedNative.real, filename) } }),
    "an explicit override is the developer's choice",
  );
});

test("an addon that fails while walking leaves the work to the JavaScript walker", async (t) => {
  const base = tempDir(t, "hub-native-failing-walker-");
  const project = path.join(base, "project");
  for (const rel of ["a.js", "sub/b.js", "sub/c.py"]) writeFixture(project, rel, `export const file = "${rel}";\n`);
  // An addon whose walker fails the way catch_unwind reports a panic: as a JavaScript error.
  const failing = path.join(base, "failing-addon.cjs");
  fs.writeFileSync(failing, `module.exports = {
  nativeApiVersion: () => ${NATIVE_API_VERSION},
  textSearch() { throw new Error("native text search broke"); },
  scanWorkspace() { throw new Error("native walker broke"); },
};\n`);
  const jsIndexed = await withNative({ enabled: false }, () =>
    listIndexedFiles({ trustedRoot: base, projectPath: "project", stateBase: path.join(base, "state-js") }));
  const jsPaths = await withNative({ enabled: false }, () => scanWorkspacePaths(project));
  const failingIndexed = await withNative({ enabled: true, addonPath: failing }, () => {
    assert.ok(loadNativeSearch(), "the failing addon is loaded");
    return listIndexedFiles({ trustedRoot: base, projectPath: "project", stateBase: path.join(base, "state-native") });
  });
  const failingPaths = await withNative({ enabled: true, addonPath: failing }, () => scanWorkspacePaths(project));
  assert.deepEqual(jsIndexed, ["a.js", "sub/b.js", "sub/c.py"]);
  assert.deepEqual(failingIndexed, jsIndexed);
  assert.deepEqual(failingPaths, jsPaths);
  assert.ok(jsPaths.paths.length === 3, "the JavaScript walker found every file");
});

test("workspace scan results match the pure-JS walker", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const { base, github, project } = buildSearchFixture(t);
  const stateDir = path.join(base, "state");

  const jsFiles = await withNative({ enabled: false }, () => listIndexedFiles({
    trustedRoot: github, projectPath: "proj", stateBase: path.join(stateDir, "js"),
  }));
  const nativeFiles = await withNative({ enabled: true, addonPath }, () => listIndexedFiles({
    trustedRoot: github, projectPath: "proj", stateBase: path.join(stateDir, "native"),
  }));
  assert.deepEqual(nativeFiles, jsFiles);
  assert.ok(jsFiles.includes("keep.js"));
  assert.ok(jsFiles.includes("Makefile"));
  assert.ok(jsFiles.includes("PasswordInput.tsx"));
  assert.ok(jsFiles.includes("nested/keep.gen.js"));
  assert.ok(jsFiles.includes("nested/from-root.js"));
  assert.ok(jsFiles.includes("negated/keep.js"));
  for (const excluded of [
    "ignored.js", "root-only.js", "app.log", "package-lock.json", "password.txt", ".env",
    "id_rsa", "token.json", "node_modules/pkg/index.js", "secrets/key.js", "parent-skip.js",
    "nested/other.gen.js", "nested/local-only.js",
    "negated/drop.js",
  ]) {
    assert.ok(!jsFiles.includes(excluded), excluded);
  }

  const limitsRoot = path.join(base, "limits");
  for (const rel of ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js"]) {
    writeFixture(limitsRoot, rel, `export const value = "${rel}";\n`);
  }
  const scanFixtures = [
    {},
    { maxDepth: 1 },
    { maxFiles: 2 },
    { maxEntries: 2 },
    { maxPathChars: 12 },
  ];
  const jsScans = await withNative({ enabled: false }, () =>
    scanFixtures.map(options => scanWorkspacePaths(limitsRoot, options)));
  const nativeScans = await withNative({ enabled: true, addonPath }, () =>
    scanFixtures.map(options => scanWorkspacePaths(limitsRoot, options)));
  assert.deepEqual(nativeScans, jsScans);
  assert.equal(jsScans[0].truncated, false);
  assert.equal(jsScans[1].truncated, false);
  assert.equal(jsScans[1].capped, false);
  assert.equal(jsScans[2].capped, true);
  assert.equal(jsScans[3].capped, true);

  const nestedLimits = path.join(base, "nested-limits");
  for (const rel of ["a.js", "b.js", "c.js", "d/e.js", "d/f.js", "g/h/i.js"]) {
    writeFixture(nestedLimits, rel, "export const nested = 1;\n");
  }
  const limitCases = [{}, { maxDepth: 1 }, { maxFiles: 2 }, { maxEntries: 2 }, { maxEntries: 4 }];
  const limitJs = await withNative({ enabled: false }, () =>
    Promise.all(limitCases.map((options, index) => listIndexedFiles({
      trustedRoot: base, projectPath: "nested-limits",
      stateBase: path.join(stateDir, `limit-js-${index}`),
      limits: options,
    }))));
  const limitNative = await withNative({ enabled: true, addonPath }, () =>
    Promise.all(limitCases.map((options, index) => listIndexedFiles({
      trustedRoot: base, projectPath: "nested-limits",
      stateBase: path.join(stateDir, `limit-native-${index}`),
      limits: options,
    }))));
  assert.deepEqual(limitNative, limitJs);

  const depthFilesJs = await withNative({ enabled: false }, () => listIndexedFiles({
    trustedRoot: github, projectPath: "proj", stateBase: path.join(stateDir, "depth-js"),
    limits: { maxDepth: 1 },
  }));
  const depthFilesNative = await withNative({ enabled: true, addonPath }, () => listIndexedFiles({
    trustedRoot: github, projectPath: "proj", stateBase: path.join(stateDir, "depth-native"),
    limits: { maxDepth: 1 },
  }));
  assert.deepEqual(depthFilesNative, depthFilesJs);
  assert.ok(depthFilesJs.includes("keep.js"));
  assert.ok(!depthFilesJs.includes("deep/a/b/c.js"));

  const huge = tempDir(t, "hub-native-hugegitignore-");
  writeFixture(huge, "a.js", "export const a = 1;\n");
  writeFixture(huge, ".gitignore", "x".repeat(64 * 1024 + 10));
  const jsError = await withNative({ enabled: false }, () => {
    try {
      scanWorkspacePaths(huge);
      return null;
    } catch (err) {
      return err?.message || String(err);
    }
  });
  const nativeError = await withNative({ enabled: true, addonPath }, () => {
    try {
      scanWorkspacePaths(huge);
      return null;
    } catch (err) {
      return err?.message || String(err);
    }
  });
  assert.match(jsError, /exceeds 65536 bytes/);
  assert.equal(nativeError, jsError);
});

test("text_search outputs match between JS and native, including JS-only regex fallback", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const { base, github, project } = buildSearchFixture(t);
  const stateDir = path.join(base, "text-state");
  const manager = createProjectIndex({
    root: github,
    stateBase: stateDir,
    staleMs: 60000,
    now: () => 1000,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await manager.close();
  });
  try {
    const activated = await manager.activate("proj", { embeddings: false });
    assert.equal(activated.error, undefined, activated.error);

    const queries = [
      { pattern: "marker" },
      { pattern: "MARKER", ignore_case: true },
      { pattern: "marker|NEEDLE", regex: true },
      { pattern: "^", regex: true },
      { pattern: "a*", regex: true },
      { pattern: "(?=foo)", regex: true },
      { pattern: "NEEDLE" },
      { pattern: "marker", limit: 2 },
      { pattern: "marker", path: "src" },
      { pattern: "marker", skip_tests: true },
      { pattern: "crlf" },
      { pattern: "marker", limit: 1 },
      { pattern: "(", regex: true },
      { pattern: "" },
      { pattern: "marker", limit: 0 },
      { pattern: "needle" },
    ];
    const jsResults = await withNative({ enabled: false }, () => runTextQueries(manager, queries));
    const nativeResults = await withNative({ enabled: true, addonPath }, () => runTextQueries(manager, queries));
    assert.deepEqual(nativeResults, jsResults);

    assert.match(jsResults[0].text, /src\/app\.js\n  alpha \(1-4\)\n    2: const marker = "alpha marker";/);
    assert.match(jsResults[0].text, /1 file too large to read/);
    assert.match(jsResults[1].text, /src\/app\.js/);
    assert.match(jsResults[5].text, /src\/lookahead\.js\n  <module>\n    1: foo bar/);
    assert.match(jsResults[6].text, /^src\/long\.js/m);
    assert.match(jsResults[6].text, /…/);
    assert.match(jsResults[7].text, /\[agent-hub: showing/);
    assert.match(jsResults[8].text, /src\/app\.js/);
    assert.doesNotMatch(jsResults[8].text, /docs\/guide\.md/);
    assert.doesNotMatch(jsResults[9].text, /src\/app\.test\.js/);
    assert.match(jsResults[10].text, /src\/crlf\.js\n/);
    assert.equal(jsResults[12].ok, false);
    assert.match(jsResults[12].error, /Invalid regular expression/);
    assert.equal(jsResults[13].ok, false);
    assert.match(jsResults[13].error, /non-empty string/);
    assert.equal(jsResults[14].ok, false);
    assert.match(jsResults[14].error, /positive integer/);
    assert.match(jsResults[15].text, /src\/cjk\.txt/);
    assert.match(jsResults[15].text, /…/);

    await withNative({ enabled: true, addonPath }, () => {
      const native = loadNativeSearch();
      assert.ok(native, "the built addon should load");
      assert.equal(isNativeSearchAvailable(), true);
      const direct = native.textSearch({
        root: fs.realpathSync.native(project),
        relPaths: ["src/lookahead.js"],
        pattern: "(?=foo)",
        isRegex: true,
        ignoreCase: false,
        maxFileBytes: 256 * 1024,
        snippetMaxChars: 160,
      });
      assert.equal(direct.unsupportedRegex, true);
    });

    // Editing the file after indexing leaves symbols attached to the old row, so no declaration label is shown.
    writeFixture(project, "src/app.js", [
      "export function alpha() {",
      "  return 1;",
      "}",
      "export function gamma() {",
      "  return \"gammaMarker\";",
      "}",
      "",
    ].join("\n"));
    const modifiedQueries = [{ pattern: "gammaMarker" }];
    const jsModified = await withNative({ enabled: false }, () => runTextQueries(manager, modifiedQueries));
    const nativeModified = await withNative({ enabled: true, addonPath }, () => runTextQueries(manager, modifiedQueries));
    assert.deepEqual(nativeModified, jsModified);
    assert.match(jsModified[0].text, /src\/app\.js\n  5: return "gammaMarker";/);
    assert.doesNotMatch(jsModified[0].text, /alpha \(1-4\)/);
    assert.doesNotMatch(jsModified[0].text, /files differ from the index/);
  } finally {
    await manager.close();
    closed = true;
  }
});

test("real agent-hub workspace scan and text_search match between JS and native", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  // Someone may add or remove a file in this checkout while the test runs, so try again before failing.
  let jsScan;
  let nativeScan;
  for (let attempt = 1; attempt <= 3; attempt++) {
    jsScan = await withNative({ enabled: false }, () => scanWorkspacePaths(HUB_ROOT));
    nativeScan = await withNative({ enabled: true, addonPath }, () => scanWorkspacePaths(HUB_ROOT));
    if (isDeepStrictEqual(nativeScan, jsScan)) break;
  }
  assert.deepEqual(nativeScan, jsScan);
  assert.ok(jsScan.paths.includes("src/native-search.js"));
  assert.ok(!jsScan.paths.some(rel => rel.startsWith("rust/target/")));
  assert.ok(!jsScan.paths.some(rel => rel.startsWith("node_modules/")));

  // Search a copy, because an edit in the checkout would change the results between the two engines.
  const copy = tempDir(t, "hub-native-repo-");
  for (const relPath of jsScan.paths) {
    const target = path.join(copy, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.copyFileSync(path.join(HUB_ROOT, relPath), target);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const manager = createProjectIndex({
    root: copy,
    stateBase: tempDir(t, "hub-native-repo-state-"),
    staleMs: 60000,
    now: () => 1000,
  });
  try {
    const activated = await manager.activate(".", { embeddings: false });
    assert.equal(activated.error, undefined, activated.error);
    const queries = [
      { pattern: "nativeSearch", path: "src", limit: 5 },
      { pattern: "scanSafeProjectFiles", limit: 10 },
      { pattern: "loadNativeSearch", ignore_case: true, limit: 5 },
      { pattern: "(?=nativeSearch)", regex: true, limit: 5 },
    ];
    const jsResults = await withNative({ enabled: false }, () => runTextQueries(manager, queries));
    const nativeResults = await withNative({ enabled: true, addonPath }, () => runTextQueries(manager, queries));
    assert.deepEqual(nativeResults, jsResults);
    for (const result of jsResults) assert.equal(result.ok, true, result.error);
    assert.match(jsResults[0].text, /src\/native-search\.js/);
  } finally {
    await manager.close();
  }
});

test("text_search regex parity for non-BMP and Unicode case folding fallback files", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const base = tempDir(t, "hub-native-unicode-");
  const project = path.join(base, "project");
  writeFixture(project, "emoji.txt", "😀\n😀\n");
  writeFixture(project, "unicode.txt", "\u212A \u00C9 k \u00E9\n\u212A \u00C9 k \u00E9\n");
  const manager = createProjectIndex({
    root: base,
    stateBase: path.join(base, "state"),
    staleMs: 60000,
    now: () => 1000,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await manager.close();
  });
  try {
    const activated = await manager.activate("project", { embeddings: false });
    assert.equal(activated.error, undefined, activated.error);
    const queries = [
      { pattern: ".", regex: true, path: "emoji.txt", limit: 1 },
      { pattern: "(?:)", regex: true, path: "emoji.txt", limit: 1 },
      { pattern: ".", regex: true, path: "emoji.txt" },
      { pattern: "(?:)", regex: true, path: "emoji.txt" },
      { pattern: "k", regex: true, ignore_case: true, path: "unicode.txt", limit: 1 },
      { pattern: "\u00E9", regex: true, ignore_case: true, path: "unicode.txt", limit: 1 },
      { pattern: "\u212A", regex: true, ignore_case: true, path: "unicode.txt", limit: 1 },
    ];
    const jsResults = await withNative({ enabled: false }, () => runTextQueries(manager, queries));
    const nativeResults = await withNative({ enabled: true, addonPath }, () => runTextQueries(manager, queries));
    assert.deepEqual(nativeResults, jsResults);
    for (const result of jsResults) assert.equal(result.ok, true, result.error);
    // Showing one line at a time makes the footer expose the exact per-file match counts.
    assert.match(jsResults[0].text, /showing 2 of 4 matches \(2 more in 1 file\)/);
    assert.match(jsResults[1].text, /showing 3 of 6 matches \(3 more in 1 file\)/);
    assert.match(jsResults[2].text, /1: 😀/);
    assert.match(jsResults[3].text, /1: 😀/);
    assert.match(jsResults[4].text, /unicode\.txt/);
    assert.match(jsResults[4].text, /1: .*k/);
    assert.match(jsResults[4].text, /showing 1 of 2 matches \(1 more in 1 file\)/);
    assert.match(jsResults[5].text, /unicode\.txt/);
    assert.match(jsResults[5].text, /showing 2 of 4 matches \(2 more in 1 file\)/);
    assert.match(jsResults[6].text, /unicode\.txt/);
    assert.match(jsResults[6].text, /showing 1 of 2 matches \(1 more in 1 file\)/);
  } finally {
    await manager.close();
    closed = true;
  }
});

test("text_search bounded limit footer and body match JS byte-for-byte across 80+ files", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const base = tempDir(t, "hub-native-limit-");
  const project = path.join(base, "project");
  for (let index = 0; index < 90; index++) {
    const rel = `f${String(index).padStart(2, "0")}.txt`;
    writeFixture(project, rel, "needle needle\n");
  }
  const manager = createProjectIndex({
    root: base,
    stateBase: path.join(base, "state"),
    staleMs: 60000,
    now: () => 1000,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await manager.close();
  });
  try {
    const activated = await manager.activate("project", { embeddings: false });
    assert.equal(activated.error, undefined, activated.error);
    const queries = [
      { pattern: "needle", limit: 5 },
      { pattern: "needle", limit: 1 },
    ];
    const jsResults = await withNative({ enabled: false }, () => runTextQueries(manager, queries));
    const nativeResults = await withNative({ enabled: true, addonPath }, () => runTextQueries(manager, queries));
    assert.deepEqual(nativeResults, jsResults);
    for (const result of jsResults) assert.equal(result.ok, true, result.error);
    assert.match(jsResults[0].text, /showing 10 of 180 matches \(170 more in 85 files\)\]$/);
    assert.match(jsResults[1].text, /showing 2 of 180 matches \(178 more in 89 files\)\]$/);
    assert.ok(jsResults[0].text.startsWith("f00.txt\n  <module>\n    1: needle needle\nf01.txt\n"));
  } finally {
    await manager.close();
    closed = true;
  }
});

test("text_search warm trusted literal queries stay in memory and skip native disk I/O", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const root = tempDir(t, "hub-native-warm-");
  const full = writeFixture(root, "src/a.js", "const diskOnly = 1;\n");
  const rootReal = fs.realpathSync.native(root);
  const stat = fs.statSync(full, { bigint: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE files(rel_path TEXT PRIMARY KEY, size INTEGER, mtime_ns TEXT, ctime_ns TEXT, dev TEXT, ino TEXT);
    CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);
  `);
  db.prepare("INSERT INTO files VALUES(?,?,?,?,?,?)").run(
    "src/a.js", Number(stat.size), stat.mtimeNs.toString(), stat.ctimeNs.toString(), stat.dev.toString(), stat.ino.toString(),
  );
  const stamp = `${Number(stat.size)}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.dev}:${stat.ino}`;
  const session = {
    textCache: { map: new Map([["src/a.js", { stamp, text: "const cacheOnly = 1;\n" }]]), chars: 19 },
  };
  let reads = 0;
  const readLive = relPath => {
    reads++;
    return { ok: true, text: session.textCache.map.get(relPath).text, stampMatches: true };
  };
  await withNative({ enabled: true, addonPath }, () => {
    const warm = runTextSearch({
      db, readLive, rootReal, maxSourceBytes: 4096, freshPaths: new Set(), session, trusted: true,
    }, { pattern: "cacheOnly" });
    assert.match(warm, /cacheOnly/);
    assert.equal(reads, 1, "warm trusted query ran the in-memory JS loop");

    const cold = runTextSearch({
      db, readLive, rootReal, maxSourceBytes: 4096, freshPaths: new Set(), session, trusted: false,
    }, { pattern: "diskOnly" });
    assert.match(cold, /diskOnly/);
    assert.equal(reads, 1, "native query did not call readLive");
  });
});

test("passageTokens matches bit-for-bit between pure JS and native", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const longLines = Array.from({ length: 97 }, (_, index) => `w${index + 1}`).join("\n");
  const manyRanges = Array.from({ length: 257 }, (_, index) => ({ startLine: index + 1, endLine: index + 1 }));
  const realSource = name => fs.readFileSync(path.join(SRC_DIR, name), "utf8");
  const cases = [
    {
      label: "camelCase and snake_case",
      name: "refreshWorkerPool.js",
      text: "const refreshWorkerPool = snake_case_name;\nconst HTTPServer = 1;\n",
      sections: undefined,
    },
    {
      label: "Unicode identifiers",
      name: "café.js",
      text: "café 日本語 ÜBER\nnaïve\n",
      sections: undefined,
    },
    {
      label: "15-part identifier capped at 12 parts",
      name: "parts.js",
      text: "aAbAcAdAeAfAgAhAiAjAkAlAmAnAo",
      sections: undefined,
    },
    {
      label: "custom sections",
      name: "sections.js",
      text: "one\ntwo\nthree\nfour",
      sections: [{ startLine: 1, endLine: 2 }, { startLine: 2, endLine: 4 }],
    },
    {
      label: "48-line fallback windows",
      name: "windows.js",
      text: longLines,
      sections: undefined,
    },
    {
      label: "more than 256 ranges",
      name: "many.js",
      text: manyRanges.map((_, index) => `word${index}`).join("\n"),
      sections: manyRanges,
    },
    {
      label: "empty name and text",
      name: "",
      text: "",
      sections: undefined,
    },
    {
      label: "empty text with a name",
      name: "empty.js",
      text: "",
      sections: undefined,
    },
    {
      label: "project-index.js",
      name: "project-index.js",
      text: realSource("project-index.js"),
      sections: [{ startLine: 1, endLine: 120 }, { startLine: 1600, endLine: 1720 }],
    },
    {
      label: "hnsw.js",
      name: "hnsw.js",
      text: realSource("hnsw.js"),
      sections: undefined,
    },
  ];
  const run = () => cases.map(item => passageTokens(item.name, item.text, item.sections));
  const jsPassages = await withNative({ enabled: false }, run);
  const nativePassages = await withNative({ enabled: true, addonPath }, run);
  for (let index = 0; index < cases.length; index++) {
    assert.deepEqual(nativePassages[index], jsPassages[index], cases[index].label);
    assert.equal(nativePassages[index].limited, jsPassages[index].limited, cases[index].label);
  }
  assert.equal(jsPassages[4].length, 3);
  assert.notEqual(jsPassages[3][0].words, "");
  assert.equal(jsPassages[5].limited, true);
  assert.equal(jsPassages[5].length, 256);
  assert.ok(jsPassages[0][0].words.split(" ").length > 4);
});

function makeHnswFixture(count, dim, queryCount) {
  let seed = 842;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const unit = () => {
    const values = new Float32Array(dim);
    let norm = 0;
    for (let index = 0; index < dim; index++) {
      const value = random() - 0.5;
      values[index] = value;
      norm += value * value;
    }
    const length = Math.sqrt(norm);
    for (let index = 0; index < dim; index++) values[index] = values[index] / length;
    return values;
  };
  const items = Array.from({ length: count }, (_, id) => ({ id, vector: unit(), dim }));
  const queries = Array.from({ length: queryCount }, () => unit());
  return { items, queries };
}

function packHnswItems(items) {
  const dim = items[0].vector.length;
  const packed = new Float32Array(items.length * dim);
  for (let index = 0; index < items.length; index++) packed.set(items[index].vector, index * dim);
  return { packed, dim };
}

function dotProduct(left, right) {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += left[index] * right[index];
  return sum;
}

test("HNSW graphs match between JS and native, cross-load, round-trip SQLite and keep recall", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const { items, queries } = makeHnswFixture(200, 32, 20);
  const graphJs = await withNative({ enabled: false }, () => new Hnsw(items));
  const graphNative = await withNative({ enabled: true, addonPath }, () => new Hnsw(items));
  assert.deepEqual(graphNative.links, graphJs.links, "Rust-built adjacency matches pure JS bit-for-bit");
  assert.equal(graphNative.links.length, items.length);
  assert.equal(graphNative.entry, graphJs.entry);
  for (const levels of graphNative.links) {
    assert.ok(Array.isArray(levels) && levels.length >= 1 && levels.length <= 9);
    levels.forEach((neighbors, level) => {
      assert.ok(Array.isArray(neighbors));
      assert.ok(neighbors.length <= (level === 0 ? 20 : 10), `degree cap at level ${level}`);
      for (const id of neighbors) {
        assert.ok(Number.isInteger(id) && id >= 0 && id < items.length);
      }
    });
  }
  assert.ok(graphNative.links.some(levels => levels.length > 1), "graph has multiple levels");

  const nativeLayersJson = JSON.stringify(graphNative.links);
  const jsLayersJson = JSON.stringify(graphJs.links);
  const jsQueried = await withNative({ enabled: false }, () => {
    const loaded = new Hnsw(items, JSON.parse(nativeLayersJson));
    return queries.map(query => loaded.candidates(query, 10).map(item => item.id));
  });
  const rustQueried = await withNative({ enabled: true, addonPath }, () => {
    const native = loadNativeSearch();
    const { packed, dim } = packHnswItems(items);
    return {
      nativeOnNative: queries.map(query =>
        native.queryHnsw(packed, dim, nativeLayersJson, query, 10)),
      nativeOnJs: queries.map(query =>
        native.queryHnsw(packed, dim, jsLayersJson, query, 10)),
      wrapperLazy: (() => {
        const loaded = new Hnsw(items, JSON.parse(nativeLayersJson));
        return queries.map(query => loaded.candidates(query, 10).map(item => item.id));
      })(),
    };
  });
  assert.deepEqual(rustQueried.nativeOnNative, jsQueried);
  assert.deepEqual(rustQueried.nativeOnJs, jsQueried);
  assert.deepEqual(rustQueried.wrapperLazy, jsQueried);

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  searchSchema(db);
  const saved = await withNative({ enabled: true, addonPath }, () => vectorGraph(db, items, "on", true));
  assert.deepEqual(saved.links, graphNative.links);
  const storedRow = db.prepare("SELECT edges FROM vector_graph").get();
  assert.equal(storedRow.edges, saved._native?.layersJson ?? JSON.stringify(saved.links));
  const loadedNative = await withNative({ enabled: true, addonPath }, () => vectorGraph(db, items, "on", false));
  assert.deepEqual(loadedNative.links, saved.links);
  const loadedNativeIds = await withNative({ enabled: true, addonPath }, () =>
    queries.map(query => loadedNative.candidates(query, 10).map(item => item.id)));
  assert.deepEqual(loadedNativeIds, jsQueried);
  const loadedJs = await withNative({ enabled: false }, () => {
    const loaded = vectorGraph(db, items, "on", false);
    assert.deepEqual(loaded.links, saved.links);
    return queries.map(query => loaded.candidates(query, 10).map(item => item.id));
  });
  assert.deepEqual(loadedJs, jsQueried);

  let correct = 0;
  let total = 0;
  for (let index = 0; index < queries.length; index++) {
    const query = queries[index];
    const exact = items.map(item => ({ id: item.id, score: dotProduct(query, item.vector) }))
      .sort((left, right) => right.score - left.score || left.id - right.id)
      .slice(0, 10)
      .map(item => item.id);
    const near = new Set(rustQueried.nativeOnNative[index].slice(0, 10));
    for (const id of exact) {
      if (near.has(id)) correct++;
      total++;
    }
  }
  t.diagnostic(`Native HNSW top-10 recall on 20 seeded queries: ${correct}/${total}`);
  assert.ok(correct / total >= 0.95, `top-10 recall ${correct}/${total}`);
});

test("nullable quantified regex groups fall back to JS and text_search matches byte-for-byte", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const targets = ["src/hnsw.js", "src/native-search.js"];
  const nullablePatterns = [
    "(?:|const)*",
    "(?:a*|b)*",
    "(?:|ab)*",
    String.raw`(?:\x63*|export)*`,
    String.raw`(?:\u0063*|export)*`,
    String.raw`(?:\x63?|a)*`,
    String.raw`(?:\x63{0,2}|a)+`,
    String.raw`(?:\x63*?|a)*`,
  ];
  const ordinaryPattern = "(?:const|let)\\s+\\w+";
  const patterns = [...nullablePatterns, ordinaryPattern];
  const { DatabaseSync } = await import("node:sqlite");
  const rootReal = fs.realpathSync.native(HUB_ROOT);
  const runTarget = async (relPath) => {
    const fullPath = path.join(HUB_ROOT, ...relPath.split("/"));
    const source = fs.readFileSync(fullPath, "utf8");
    const db = new DatabaseSync(":memory:");
    try {
      const stat = fs.statSync(fullPath, { bigint: true });
      db.exec(`
        CREATE TABLE files(rel_path TEXT PRIMARY KEY, size INTEGER, mtime_ns TEXT, ctime_ns TEXT, dev TEXT, ino TEXT);
        CREATE TABLE symbols(rel_path TEXT, name TEXT, kind TEXT, line INTEGER, column INTEGER, end_line INTEGER, container TEXT);
      `);
      db.prepare("INSERT INTO files VALUES(?,?,?,?,?,?)").run(
        relPath, Number(stat.size), stat.mtimeNs.toString(), stat.ctimeNs.toString(),
        stat.dev.toString(), stat.ino.toString(),
      );
      const runMode = () => {
        let reads = 0;
        const outputs = patterns.map(pattern => runTextSearch({
          db,
          readLive: () => {
            reads += 1;
            return { ok: true, text: source, stampMatches: true };
          },
          rootReal,
          maxSourceBytes: 256 * 1024,
          freshPaths: new Set(),
          trusted: false,
        }, { pattern, regex: true, limit: 5 }));
        return { outputs, reads };
      };
      const jsRun = await withNative({ enabled: false }, runMode);
      const nativeRun = await withNative({ enabled: true, addonPath }, runMode);
      for (let index = 0; index < patterns.length; index += 1) {
        assert.equal(nativeRun.outputs[index], jsRun.outputs[index], `${relPath} ${patterns[index]}`);
        assert.ok(jsRun.outputs[index].length > 0, `${relPath} ${patterns[index]}`);
      }
      assert.ok(jsRun.outputs[nullablePatterns.length].includes(relPath), relPath);
      assert.equal(jsRun.reads, patterns.length, `${relPath}: all JS regex queries read the file`);
      assert.equal(
        nativeRun.reads,
        nullablePatterns.length,
        `${relPath}: only the nullable patterns fell back to JS`,
      );
    } finally {
      db.close();
    }
  };
  for (const relPath of targets) await runTarget(relPath);

  await withNative({ enabled: true, addonPath }, () => {
    const native = loadNativeSearch();
    assert.ok(native, "the built addon should load");
    const search = (pattern, relPath) => native.textSearch({
      root: rootReal,
      relPaths: [relPath],
      pattern,
      isRegex: true,
      ignoreCase: false,
      maxFileBytes: 256 * 1024,
      snippetMaxChars: 160,
    });
    for (const relPath of targets) {
      for (const pattern of nullablePatterns) {
        assert.equal(search(pattern, relPath).unsupportedRegex, true, `${relPath} ${pattern}`);
      }
      const ordinary = search(ordinaryPattern, relPath);
      assert.equal(ordinary.unsupportedRegex, false, `${relPath} ${ordinaryPattern}`);
      assert.ok(ordinary.files.some(file => file.relPath === relPath));
    }
  });
});

function scanListing(scan) {
  return {
    paths: scan.paths,
    indexed: scan.paths.length,
    indexTruncated: scan.truncated,
    capped: scan.capped,
  };
}

test("recursive maxEntries charges parent directory reads before recursing", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const base = tempDir(t, "hub-native-max-entries-");
  const twoSubdirs = path.join(base, "two-subdirs");
  for (const rel of ["alpha/a.js", "alpha/b.js", "beta/c.js", "beta/d.js"]) {
    writeFixture(twoSubdirs, rel, `export const file = "${rel}";\n`);
  }
  const parentSiblings = path.join(base, "parent-siblings");
  for (const rel of ["a.js", "b.js", "sub/x.js", "sub/y.js"]) {
    writeFixture(parentSiblings, rel, `export const file = "${rel}";\n`);
  }
  const cases = [
    { label: "two subdirs at maxEntries 2", root: twoSubdirs, options: { maxEntries: 2 } },
    { label: "two subdirs at maxEntries 3", root: twoSubdirs, options: { maxEntries: 3 } },
    { label: "parent siblings at maxEntries 2", root: parentSiblings, options: { maxEntries: 2 } },
    { label: "parent siblings at maxEntries 3", root: parentSiblings, options: { maxEntries: 3 } },
    { label: "parent siblings at maxEntries 4", root: parentSiblings, options: { maxEntries: 4 } },
    { label: "src at maxEntries 64", root: path.join(HUB_ROOT, "src"), options: { maxEntries: 64 } },
    { label: "rust crates at maxEntries 2", root: path.join(HUB_ROOT, "rust", "crates"), options: { maxEntries: 2 } },
    {
      label: "rust search-engine src at maxEntries 2",
      root: path.join(HUB_ROOT, "rust", "crates", "search-engine", "src"),
      options: { maxEntries: 2 },
    },
  ];
  const collect = () => cases.map(item => ({
    label: item.label,
    ...scanListing(scanWorkspacePaths(item.root, item.options)),
  }));
  const jsListings = await withNative({ enabled: false }, collect);
  const nativeListings = await withNative({ enabled: true, addonPath }, collect);
  assert.deepEqual(nativeListings, jsListings);

  for (let index = 0; index < cases.length; index += 1) {
    const item = cases[index];
    const reference = createFileIndex(item.root, { ...item.options, staleMs: 60000, now: () => 1000 });
    reference.ensureFresh(true);
    const found = reference.find({ query: "a" });
    const listing = jsListings[index];
    assert.deepEqual(listing.paths, reference.paths(), `${item.label} paths()`);
    assert.equal(listing.indexed, found.indexed, `${item.label} indexed`);
    assert.equal(listing.indexTruncated, found.indexTruncated, `${item.label} indexTruncated`);
    assert.equal(nativeListings[index].indexed, found.indexed, `${item.label} native indexed`);
    assert.equal(nativeListings[index].indexTruncated, found.indexTruncated, `${item.label} native indexTruncated`);
  }

  assert.deepEqual(jsListings[0].paths, [], "2 entries are fully spent on the two subdirectories");
  assert.equal(jsListings[0].indexTruncated, true);
  assert.equal(jsListings[0].capped, true);
  const parentThree = jsListings.find(listing => listing.label === "parent siblings at maxEntries 3");
  assert.deepEqual(jsListings[3].paths, ["a.js", "b.js"], "parent siblings are charged before entering sub");
  assert.equal(jsListings[3].indexTruncated, true);
  assert.ok(!jsListings[3].paths.some(rel => rel.startsWith("sub/")));
  assert.ok(jsListings[4].paths.some(rel => rel.startsWith("sub/")), "one entry remains for sub at maxEntries 4");
  const src64 = jsListings.find(listing => listing.label === "src at maxEntries 64");
  assert.ok(src64.paths.length > 0);
  assert.equal(src64.indexTruncated, true);
  const rustCrates2 = jsListings.find(listing => listing.label === "rust crates at maxEntries 2");
  assert.equal(rustCrates2.indexTruncated, true);
  assert.ok(parentThree);
});

test("createProjectIndex scanSafeProjectFiles matches native entry budgets", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const base = tempDir(t, "hub-native-project-index-entries-");
  const project = path.join(base, "project");
  for (const rel of ["a.js", "b.js", "sub/x.js", "sub/y.js", "alpha/a.js", "alpha/b.js", "zeta/z.js"]) {
    writeFixture(project, rel, `export const file = "${rel}";\n`);
  }
  const stateDir = path.join(base, "state");
  const cases = [
    { label: "nested MAX_ENTRIES 2", trustedRoot: base, projectPath: "project", limits: { MAX_ENTRIES: 2 } },
    { label: "nested MAX_ENTRIES 4", trustedRoot: base, projectPath: "project", limits: { MAX_ENTRIES: 4 } },
    { label: "rust crates MAX_ENTRIES 2", trustedRoot: HUB_ROOT, projectPath: "rust/crates", limits: { MAX_ENTRIES: 2 } },
    {
      label: "rust search-engine src MAX_ENTRIES 2",
      trustedRoot: HUB_ROOT,
      projectPath: "rust/crates/search-engine/src",
      limits: { MAX_ENTRIES: 2 },
    },
  ];
  const runMode = async mode => {
    const listings = [];
    for (let index = 0; index < cases.length; index += 1) {
      const item = cases[index];
      listings.push(await listIndexedFiles({
        trustedRoot: item.trustedRoot,
        projectPath: item.projectPath,
        stateBase: path.join(stateDir, `${mode}-${index}`),
        limits: item.limits,
      }));
    }
    return listings;
  };
  const jsListings = await withNative({ enabled: false }, () => runMode("js"));
  const nativeListings = await withNative({ enabled: true, addonPath }, () => runMode("native"));
  assert.deepEqual(nativeListings, jsListings);
  // Which entries come first is up to the file system, so only the budget is certain.
  cases.forEach((item, index) => {
    assert.ok(jsListings[index].length <= item.limits.MAX_ENTRIES, item.label + " stays within its entry budget");
  });
  for (const listing of jsListings) {
    assert.ok(listing.every(rel => !rel.startsWith("..") && !rel.includes("..")));
  }
});

function syntheticPowerShellText() {
  const lines = [
    "function Write-Note([string]$Message) { }",
    "function Module.Verb.Dotted {",
    "    $here = @'",
    "function Hidden-HereSingle { }",
    "'@",
    '    $here2 = @"',
    "function Hidden-HereDouble { }",
    '"@',
    '    $sub = "value $(if ($x) { \'}\' }) tail }"',
    "    Write-Note 'dotted'",
    "}",
    "class Dog : Animal {",
    "    Dog([string]$n) : base($n) {",
    "        $this.Name = $n",
    "    }",
    "    [void] Run() {",
    "        Write-Note 'dog'",
    "    }",
    "}",
    "class Big {",
  ];
  for (let methodIndex = 0; methodIndex < 4; methodIndex += 1) {
    lines.push(`    [void] Method${methodIndex}() {`);
    for (let lineIndex = 0; lineIndex < 18; lineIndex += 1) {
      lines.push(`        $value${lineIndex} = ${lineIndex}`);
    }
    lines.push("    }");
  }
  lines.push("}", "");
  return lines.join("\n");
}

test("PowerShell extraction and AstIndex match pure-JS 1:1", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const syntheticText = syntheticPowerShellText();
  const realText = fs.readFileSync(path.join(HUB_ROOT, "packaging", "install.ps1"), "utf8");
  const cases = [
    { label: "synthetic.ps1", relPath: "tools/synthetic.ps1", text: syntheticText },
    { label: "packaging/install.ps1", relPath: "packaging/install.ps1", text: realText },
  ];
  const runIndex = async () => {
    const index = new AstIndex();
    const snapshots = [];
    const snapshot = () => {
      const stats = index.stats();
      snapshots.push({
        languages: stats.languages,
        parses: stats.parses,
        cachedTrees: stats.cachedTrees,
      });
    };
    try {
      const single = [];
      for (const item of cases) {
        single.push(await index.analyze(item.relPath, item.text));
        snapshot();
      }
      const batch = await index.analyzeBatch(cases.map(item => ({ relPath: item.relPath, text: item.text })));
      snapshot();
      return { single, batch, snapshots };
    } finally {
      index.close();
    }
  };
  const runMode = async () => ({
    extracted: cases.map(item => extractPowerShell(item.text)),
    indexed: await runIndex(),
  });
  const js = await withNative({ enabled: false }, runMode);
  const native = await withNative({ enabled: true, addonPath }, runMode);

  for (let index = 0; index < cases.length; index += 1) {
    const label = cases[index].label;
    assert.deepEqual(native.extracted[index].symbols, js.extracted[index].symbols, `${label} symbols`);
    assert.deepEqual(native.extracted[index].relations, js.extracted[index].relations, `${label} relations`);
    assert.deepEqual(
      native.extracted[index].rootBlocks,
      js.extracted[index].rootBlocks,
      `${label} rootBlocks`,
    );
    assert.ok(js.extracted[index].rootBlocks.length > 0, `${label} has root blocks`);
    assert.deepEqual(native.indexed.single[index], js.indexed.single[index], `${label} analyze`);
    assert.deepEqual(native.indexed.batch[index], js.indexed.single[index], `${label} analyzeBatch`);
    assert.deepEqual(js.indexed.batch[index], js.indexed.single[index], `${label} JS batch baseline`);
  }
  assert.deepEqual(native.indexed.snapshots, js.indexed.snapshots);
  for (const snapshot of [...js.indexed.snapshots, ...native.indexed.snapshots]) {
    assert.equal(snapshot.languages, 0);
    assert.equal(snapshot.parses, 0);
    assert.equal(snapshot.cachedTrees, 0);
  }

  const synthetic = js.indexed.single[0];
  const names = synthetic.symbols.map(symbol => symbol.name);
  assert.ok(names.includes("Module.Verb.Dotted"));
  assert.ok(names.includes("Dog"));
  assert.ok(names.includes("Run"));
  assert.ok(names.includes("Big"));
  assert.ok(!names.includes("Hidden-HereSingle"));
  assert.ok(!names.includes("Hidden-HereDouble"));
  assert.ok(!names.includes("base"));
  const constructor = synthetic.symbols.find(symbol => symbol.name === "Dog" && symbol.kind === "method");
  assert.equal(constructor?.container, "Dog");
  const big = synthetic.symbols.find(symbol => symbol.name === "Big" && symbol.kind === "class");
  assert.ok(big && big.endLine - big.startLine + 1 > 60);
  assert.ok(synthetic.chunks.some(chunk => chunk.symbolName === "Method0"));
  assert.ok(synthetic.chunks.every(chunk => chunk.endLine - chunk.startLine + 1 <= 60));
  assert.ok(js.indexed.single[1].symbols.length > 0);
});

test("non-BMP FTS passage tokens and mixed batches match between JS and native", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const code16 = String.fromCodePoint(0x16EA0);
  const code32 = String.fromCodePoint(0x323B0);
  const longRanges = Array.from({ length: 257 }, (_, index) => ({ startLine: index + 1, endLine: index + 1 }));
  const limitedNonBmp = Array.from({ length: 300 }, (_, index) => `line${index} ${code16}`).join("\n");
  const limitedBmp = Array.from({ length: 300 }, (_, index) => `line${index} alphaBeta`).join("\n");
  const cases = [
    { label: "U+16EA0 text", name: "u16.txt", text: `before ${code16} after\n` },
    { label: "U+323B0 text", name: "u32.txt", text: `before ${code32} after\n` },
    { label: "U+16EA0 filename", name: `file${code16}.txt`, text: "plain bmp text\n" },
    { label: "BMP baseline", name: "bmp.js", text: "const alphaBeta = 1;\n" },
    { label: "limited non-BMP", name: "limited.txt", text: limitedNonBmp, sections: longRanges },
    { label: "limited BMP", name: "limited-bmp.txt", text: limitedBmp, sections: longRanges },
  ];
  const batches = [
    { label: "mixed", inputs: [cases[3], cases[0], cases[4], cases[1], cases[2], cases[5]] },
    { label: "non-BMP only", inputs: [cases[0], cases[1]] },
    { label: "BMP only", inputs: [cases[3], cases[5]] },
  ];
  const runMode = () => ({
    singles: cases.map(item => passageTokens(item.name, item.text, item.sections)),
    batches: batches.map(batch => passageTokensBatch(batch.inputs.map(item => ({
      name: item.name,
      text: item.text,
      sections: item.sections,
    })))),
  });
  const js = await withNative({ enabled: false }, runMode);
  const native = await withNative({ enabled: true, addonPath }, runMode);
  const assertSamePassages = (nativePassages, jsPassages, label) => {
    assert.equal(nativePassages.length, jsPassages.length, label);
    assert.equal(nativePassages.limited, jsPassages.limited, `${label} limited`);
    assert.deepEqual(Array.from(nativePassages), Array.from(jsPassages), label);
  };
  for (let index = 0; index < cases.length; index += 1) {
    assertSamePassages(native.singles[index], js.singles[index], cases[index].label);
  }
  for (let index = 0; index < batches.length; index += 1) {
    const nativeBatch = native.batches[index];
    const jsBatch = js.batches[index];
    assert.equal(nativeBatch.length, jsBatch.length, batches[index].label);
    for (let entry = 0; entry < jsBatch.length; entry += 1) {
      assertSamePassages(nativeBatch[entry], jsBatch[entry], `${batches[index].label}[${entry}]`);
    }
  }
  assert.equal(js.singles[4].limited, true);
  assert.equal(js.singles[5].limited, true);
  assert.equal(js.singles[3].limited, false);
});

test("all BMP code points produce identical FTS passage tokens in JS and native", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const unsafe = new Set([0x088F, 0x0C5C, 0x0CDC, 0xA7CE, 0xA7CF, 0xA7D2, 0xA7D4, 0xA7F1]);
  const safeCodePoints = [];
  for (let cp = 0; cp <= 0xFFFF; cp += 1) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue;
    if (unsafe.has(cp)) continue;
    safeCodePoints.push(cp);
  }
  const cases = [];
  for (const cp of unsafe) {
    const ch = String.fromCharCode(cp);
    cases.push({ name: `u${cp.toString(16)}.txt`, text: `a${ch}b` });
    cases.push({ name: `file${ch}.txt`, text: "plain bmp text\n" });
  }
  cases.push({ name: "mixed-unsafe.txt", text: `a${String.fromCharCode(0x088F)}b` });
  cases.push({
    name: "all-unsafe.txt",
    text: [...unsafe].map(cp => `a${String.fromCharCode(cp)}b`).join(" "),
  });
  for (let start = 0; start < safeCodePoints.length; start += 256) {
    const chunk = safeCodePoints.slice(start, start + 256);
    cases.push({
      name: `bmp-${start}.txt`,
      text: chunk.map(cp => String.fromCharCode(cp)).join(" "),
    });
  }
  const batches = [
    cases.slice(0, 16),
    cases.slice(-4),
    [cases[0], cases[10], cases[18], cases[19], cases[cases.length - 1]],
  ];
  const runMode = () => ({
    singles: cases.map(item => passageTokens(item.name, item.text)),
    batches: batches.map(batch => passageTokensBatch(batch.map(item => ({ name: item.name, text: item.text })))),
  });
  const js = await withNative({ enabled: false }, runMode);
  const native = await withNative({ enabled: true, addonPath }, runMode);
  const assertSame = (left, right, label) => {
    assert.equal(left.length, right.length, label);
    assert.equal(left.limited, right.limited, `${label} limited`);
    assert.deepEqual(Array.from(left), Array.from(right), label);
  };
  for (let index = 0; index < cases.length; index += 1) {
    assertSame(native.singles[index], js.singles[index], cases[index].name);
  }
  for (let index = 0; index < batches.length; index += 1) {
    const nativeBatch = native.batches[index];
    const jsBatch = js.batches[index];
    assert.equal(nativeBatch.length, jsBatch.length, `batch ${index}`);
    for (let entry = 0; entry < jsBatch.length; entry += 1) {
      assertSame(nativeBatch[entry], jsBatch[entry], `batch ${index}[${entry}]`);
    }
  }
  assert.ok(cases.length > 200);
});

function deterministicEmbeddings(dim = 16) {
  const vectorFor = (text) => {
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    const vector = new Float32Array(dim);
    let norm = 0;
    for (let index = 0; index < dim; index += 1) {
      hash = Math.imul(hash ^ (hash >>> 15), 2246822507) >>> 0;
      hash = Math.imul(hash ^ (hash >>> 13), 3266489909) >>> 0;
      const value = ((hash % 2001) - 1000) / 1000;
      vector[index] = value;
      norm += value * value;
    }
    if (norm < 1e-9) {
      vector[0] = 1;
      norm = 1;
    }
    const length = Math.sqrt(norm);
    for (let index = 0; index < dim; index += 1) vector[index] /= length;
    return vector;
  };
  return {
    EMBEDDING_MODEL: "native-parity-model",
    async embedTexts(texts) {
      return texts.map(vectorFor);
    },
    async releaseEmbeddings() {},
  };
}

test("native cosineTopK semantic search matches JS for >=64 vectors", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const base = tempDir(t, "hub-native-semantic-");
  const project = path.join(base, "project");
  for (let fileIndex = 0; fileIndex < 24; fileIndex += 1) {
    const lines = [];
    for (let fnIndex = 0; fnIndex < 3; fnIndex += 1) {
      lines.push(`export function file${fileIndex}Fn${fnIndex}(value) { return value + ${fileIndex * 3 + fnIndex}; }`);
    }
    writeFixture(project, `src/f${String(fileIndex).padStart(2, "0")}.js`, `${lines.join("\n")}\n`);
  }
  const query = "file vector semantic query beta";
  const embeddings = deterministicEmbeddings();
  const summary = result => ({
    matches: result.matches,
    total: result.total,
    truncated: result.truncated,
    indexed: result.indexed,
    indexTruncated: result.indexTruncated,
  });
  const runMode = async (stateName) => {
    const stateBase = path.join(base, stateName);
    const manager = createProjectIndex({
      root: project,
      stateBase,
      embeddings,
      staleMs: 60000,
      now: () => 1000,
    });
    try {
      const activated = await manager.activate(".", { embeddings: true });
      assert.equal(activated.error, undefined, activated.error);
      const semantic = await manager.semanticSearch({ query, limit: 10 });
      assert.equal(semantic.error, undefined, semantic.error);
      const hybridText = await manager.advanced("hybrid_search", { query, limit: 10 });
      const helper = createHelperIndex({
        root: project,
        stateBase,
        embeddings,
        staleMs: 60000,
        now: () => 1000,
      });
      try {
        const chunks = await helper.searchVectors({ query, limit: 10 }, { chunkRanges: true });
        assert.equal(chunks.error, undefined, chunks.error);
        return { semantic, chunks, hybridText };
      } finally {
        await helper.close();
      }
    } finally {
      await manager.close();
    }
  };

  const jsRun = await withNative({ enabled: false }, () => runMode("js"));
  let cosineCalls = 0;
  const nativeRun = await withNative({ enabled: true, addonPath }, async () => {
    const native = loadNativeSearch();
    assert.equal(typeof native?.cosineTopK, "function");
    const original = native.cosineTopK;
    native.cosineTopK = (...args) => {
      cosineCalls += 1;
      return original(...args);
    };
    try {
      return await runMode("native");
    } finally {
      native.cosineTopK = original;
    }
  });
  assert.ok(cosineCalls >= 2, `native cosineTopK calls: ${cosineCalls}`);
  assert.deepEqual(summary(nativeRun.semantic), summary(jsRun.semantic));
  assert.deepEqual(summary(nativeRun.chunks), summary(jsRun.chunks));
  assert.equal(nativeRun.hybridText, jsRun.hybridText);
  assert.ok(jsRun.semantic.indexed >= 64);
  assert.ok(jsRun.semantic.total >= 24);
  assert.ok(jsRun.chunks.total >= 64);
  assert.equal(jsRun.semantic.matches.length, 10);
  assert.equal(jsRun.semantic.truncated, true);
  assert.equal(jsRun.chunks.matches.length, 10);
  assert.equal(jsRun.chunks.truncated, true);
  assert.match(jsRun.hybridText, /src\/f\d{2}\.js:\d+/);
});

test("native scoringSearch never serves stale packed vectors after in-place mutation", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const makeItems = () => Array.from({ length: 64 }, (_, index) => {
    const vector = new Float32Array(4);
    if (index === 0) {
      vector[1] = 1;
    } else {
      vector[0] = (63 - index) / 64;
      vector[1] = 1;
    }
    return {
      relPath: `file${String(index).padStart(2, "0")}.js`,
      kind: "file",
      chunkIndex: 0,
      startLine: 1,
      endLine: 1,
      symbolName: null,
      stamp: `stamp${index}`,
      model: "test-model",
      dim: 4,
      vector,
    };
  });
  const queryVector = new Float32Array([1, 0, 0, 0]);
  const embedder = { async embedTexts() { return [queryVector]; } };
  const runMode = async (freezeOuter) => {
    const items = freezeOuter ? Object.freeze(makeItems()) : makeItems();
    const search = () => scoringSearch({
      items,
      graph: null,
      query: "query",
      embedder,
      model: "test-model",
      expectedModel: "test-model",
      rootReal: HUB_ROOT,
      limit: 5,
      truncated: false,
      validateQueryVector: vector => vector,
      allowed: () => true,
    });
    const first = await search();
    items[0].vector[0] = 5;
    items[0].vector[1] = 0;
    const second = await search();
    return { first, second };
  };
  for (const freezeOuter of [false, true]) {
    const js = await withNative({ enabled: false }, () => runMode(freezeOuter));
    const native = await withNative({ enabled: true, addonPath }, () => runMode(freezeOuter));
    assert.deepEqual(native, js, `freezeOuter=${freezeOuter}`);
    assert.equal(js.second.matches[0].path, "file00.js");
    assert.equal(js.second.matches[0].score, 5);
    assert.notEqual(js.first.matches[0].path, "file00.js");
  }
});

test("native HNSW and cosineTopK reject non-finite vectors and queries", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  await withNative({ enabled: true, addonPath }, () => {
    const native = loadNativeSearch();
    assert.ok(native, "the built addon should load");
    const validVectors = new Float32Array([1, 0, 0, 1, 0.5, 0.5]);
    const validQuery = new Float32Array([1, 0]);
    const layersJson = native.buildHnswGraph(validVectors, 2);
    assert.ok(Array.isArray(JSON.parse(layersJson)));
    assert.ok(Array.isArray(native.queryHnsw(validVectors, 2, layersJson, validQuery, 2)));
    const handle = new native.NativeHnsw(validVectors, 2, layersJson);
    assert.ok(Array.isArray(handle.query(validQuery, 2)));
    assert.ok(Array.isArray(native.cosineTopK(validVectors, 2, validQuery, 2)));
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const badVectors = new Float32Array([1, 0, bad, 0]);
      const badQuery = new Float32Array([bad, 0]);
      assert.throws(() => native.buildHnswGraph(badVectors, 2), /finite/i, `buildHnswGraph ${bad}`);
      assert.throws(
        () => native.queryHnsw(badVectors, 2, layersJson, validQuery, 1),
        /finite/i,
        `queryHnsw vectors ${bad}`,
      );
      assert.throws(
        () => native.queryHnsw(validVectors, 2, layersJson, badQuery, 1),
        /finite/i,
        `queryHnsw query ${bad}`,
      );
      assert.throws(() => new native.NativeHnsw(badVectors, 2), /finite/i, `NativeHnsw ${bad}`);
      assert.throws(() => handle.query(badQuery, 1), /finite/i, `handle.query ${bad}`);
      assert.throws(
        () => native.cosineTopK(badVectors, 2, validQuery, 1),
        /finite/i,
        `cosineTopK vectors ${bad}`,
      );
      assert.throws(
        () => native.cosineTopK(validVectors, 2, badQuery, 1),
        /finite/i,
        `cosineTopK query ${bad}`,
      );
    }
    assert.ok(Array.isArray(handle.query(validQuery, 2)), "the handle stays usable after rejected queries");
  });
});

function astFixtures() {
  const jsText = [
    'import { helper } from "./lib.js";',
    "const url = import.meta.url;",
    "const commentedUrl = import /*ok*/ .meta.url;",
    "const splitUrl = import. /*ok*/ meta.url;",
    "const emoji = '😀'; function afterEmoji() { return helper(url); }",
    "export function alpha() { return afterEmoji(); }",
    "",
  ].join("\n");
  const tsText = [
    "interface Box<T> { value: T; }",
    "type Pair<A, B> = [A, B];",
    "const tsUrl = import /*ok*/ .meta.url;",
    "const tsSplitUrl = import. /*ok*/ meta.url;",
    "@sealed",
    "export class Outer<T extends Base = Base> {",
    "  @dec",
    "  async method<U>(arg: U): Promise<Result<U>> {",
    "    return helper<U>(arg);",
    "  }",
    "  arrow: Handler = (x: T) => other(x);",
    "}",
    "",
  ].join("\n");
  const tsxText = [
    'import React from "react";',
    "const tsxUrl = import /*ok*/ .meta.url;",
    "const tsxSplitUrl = import. /*ok*/ meta.url;",
    "export function App<Props extends {}>({ value }: Props) {",
    "  return <Widget label={value}>{format(value)}</Widget>;",
    "}",
    "",
  ].join("\n");
  const pythonText = [
    "import os, sys as system",
    "from .pkg.mod import Thing, other as alias",
    "",
    "@decorator",
    "class Service(Base):",
    "    @property",
    "    def value(self):",
    "        return self._v",
    "    async def run(self, item: Thing) -> Result:",
    "        def inner(x):",
    "            return helper(x)",
    "        return inner(item)",
    "    class Nested:",
    "        def nested_method(self):",
    "            pass",
    "def top():",
    "    return Service()",
    "",
  ].join("\n");
  const realCases = ["src/ast-index.js", "src/hnsw.js", "bin/benchmark-relevance.js"].map(relPath => ({
    relPath,
    text: fs.readFileSync(path.join(HUB_ROOT, ...relPath.split("/")), "utf8"),
  }));
  return [
    { relPath: "src/fixture.js", text: jsText },
    { relPath: "src/fixture.ts", text: tsText },
    { relPath: "src/fixture.tsx", text: tsxText },
    { relPath: "pkg/fixture.py", text: pythonText },
    ...realCases,
  ];
}

test("native AST analyze and analyzeBatch match web-tree-sitter 1:1", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const cases = astFixtures();
  const runSequential = async () => {
    const index = new AstIndex();
    try {
      const results = [];
      for (const item of cases) {
        results.push(await index.analyze(item.relPath, item.text));
      }
      return results;
    } finally {
      index.close();
    }
  };
  const runBatch = async () => {
    const index = new AstIndex();
    try {
      return await index.analyzeBatch(cases.map(item => ({ relPath: item.relPath, text: item.text })));
    } finally {
      index.close();
    }
  };
  const runMode = async () => ({
    single: await runSequential(),
    batch: await runBatch(),
  });
  const js = await withNative({ enabled: false }, runMode);
  const native = await withNative({ enabled: true, addonPath }, runMode);
  for (let index = 0; index < cases.length; index += 1) {
    assert.deepEqual(native.single[index], js.single[index], `analyze ${cases[index].relPath}`);
    assert.deepEqual(native.batch[index], js.single[index], `analyzeBatch ${cases[index].relPath}`);
    assert.deepEqual(js.batch[index], js.single[index], `JS batch baseline ${cases[index].relPath}`);
  }

  const jsSingle = js.single;
  const afterEmoji = jsSingle[0].symbols.find(symbol => symbol.name === "afterEmoji");
  assert.equal(afterEmoji?.column, 30, "JS/native columns use UTF-16 code units");
  assert.ok(jsSingle[0].relations.some(relation => relation.kind === "reference" && relation.target === "meta"));
  assert.ok(jsSingle[0].relations.some(relation => relation.kind === "call" && relation.target === "helper"));
  assert.equal(jsSingle[1].symbols.find(symbol => symbol.name === "Outer")?.kind, "class");
  assert.equal(jsSingle[1].symbols.find(symbol => symbol.name === "method")?.container, "Outer");
  assert.ok(jsSingle[1].relations.some(relation => relation.kind === "call" && relation.target === "helper"));
  assert.ok(jsSingle[2].relations.some(relation => relation.kind === "reference" && relation.target === "Widget"));
  assert.ok(jsSingle[2].relations.some(relation => relation.kind === "call" && relation.target === "format"));
  assert.deepEqual(
    jsSingle[3].relations.filter(relation => relation.kind === "import").map(relation => relation.target),
    ["os", "sys", ".pkg.mod"],
  );
  assert.equal(jsSingle[3].symbols.find(symbol => symbol.name === "nested_method")?.container, "Nested");
  assert.ok(jsSingle[3].relations.some(relation => relation.kind === "call" && relation.target === "helper"));
  for (const index of [4, 5, 6]) {
    assert.ok(jsSingle[index].symbols.length > 0, cases[index].relPath);
    assert.ok(jsSingle[index].chunks.length > 0, cases[index].relPath);
  }
});

test("AST chunk truncation is surrogate-safe and matches native", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const hasUnpairedSurrogate = (text) => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code >= 0xD800 && code <= 0xDBFF) {
        const next = text.charCodeAt(index + 1);
        if (!(next >= 0xDC00 && next <= 0xDFFF)) return true;
        index += 1;
      } else if (code >= 0xDC00 && code <= 0xDFFF) {
        return true;
      }
    }
    return false;
  };
  const cases = [
    { label: "maxChunkChars 14", options: { maxChunkChars: 14 }, relPath: "a.js", text: "ab='😀😀';" },
    { label: "3990 ASCII plus emoji", options: {}, relPath: "a.js", text: "a".repeat(3990) + "😀" },
  ];
  const runMode = async () => {
    const results = [];
    for (const item of cases) {
      const index = new AstIndex(item.options);
      try {
        results.push(await index.analyze(item.relPath, item.text));
      } finally {
        index.close();
      }
    }
    return results;
  };
  const js = await withNative({ enabled: false }, runMode);
  const native = await withNative({ enabled: true, addonPath }, runMode);
  for (let index = 0; index < cases.length; index += 1) {
    assert.deepEqual(native[index], js[index], cases[index].label);
    for (const result of [js[index], native[index]]) {
      for (const chunk of result?.chunks ?? []) {
        assert.equal(hasUnpairedSurrogate(chunk.text), false, `${cases[index].label} unpaired surrogate`);
      }
    }
  }
  assert.equal(js[0].chunks[0].text, "a.js:1-1\nab='");
  assert.equal(js[1].chunks.length, 1);
  assert.equal(js[1].chunks[0].text.length, 3999);
  assert.equal(js[1].chunks[0].text.endsWith("😀"), false);
});

test("deeply nested JS, PowerShell and regex inputs are handled without crashing", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const deepJs = "(".repeat(1500) + "x" + ")".repeat(1500);
  const deepPs = "$(".repeat(200) + "Get-Date" + ")".repeat(200);
  const deepRegex = "(".repeat(120) + "a" + ")".repeat(120);
  const runIndex = async () => {
    const index = new AstIndex();
    try {
      return {
        js: await index.analyze("deep.js", deepJs),
        ps: await index.analyze("deep.ps1", deepPs),
      };
    } finally {
      index.close();
    }
  };
  const runMode = async () => ({
    ast: await runIndex(),
    ps: extractPowerShell(deepPs),
  });
  const js = await withNative({ enabled: false }, runMode);
  const native = await withNative({ enabled: true, addonPath }, runMode);
  assert.deepEqual(native.ast, js.ast);
  assert.deepEqual(native.ps, js.ps);
  assert.ok(js.ast.js?.chunks?.length >= 1);
  assert.ok(js.ast.ps?.chunks?.length >= 1);

  const base = tempDir(t, "hub-native-deep-regex-");
  const project = path.join(base, "project");
  writeFixture(project, "a.js", "a".repeat(10) + "\n");
  const manager = createProjectIndex({
    root: base,
    stateBase: path.join(base, "state"),
    staleMs: 60000,
    now: () => 1000,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) await manager.close();
  });
  try {
    await withNative({ enabled: false }, () => manager.activate("project", { embeddings: false }));
    const queries = [{ pattern: deepRegex, regex: true, limit: 5 }];
    const jsResults = await withNative({ enabled: false }, () => runTextQueries(manager, queries));
    const nativeResults = await withNative({ enabled: true, addonPath }, () => runTextQueries(manager, queries));
    assert.deepEqual(nativeResults, jsResults);
    assert.equal(jsResults[0].ok, true, jsResults[0].error);
    assert.match(jsResults[0].text, /a\.js/);
  } finally {
    await manager.close();
    closed = true;
  }
});

test("native AstIndex analyzeBatch stats match sequential analyze across batches and edits", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const batchEntries = [
    { relPath: "src/a.js", text: "export function alpha() { return 1; }\n" },
    { relPath: "src/b.ts", text: "export const beta: number = 2;\n" },
    { relPath: "src/a.js", text: "export function alpha() { return 1; }\n" },
    { relPath: "src/c.js", text: "export function charlie() { return helper(); }\n" },
  ];
  const followUps = [
    ["src/a.js", "export function alpha() { return 1; }\n"],
    ["src/a.js", "export function alpha() { return 9; }\nexport function gamma() { return helper(); }\n"],
    ["src/b.ts", "export const beta: number = 3;\n"],
  ];
  const statFields = [
    "closed",
    "cachedTrees",
    "cachedChars",
    "languages",
    "parses",
    "fullParses",
    "incrementalParses",
    "unchangedReuses",
    "edits",
    "evictions",
    "disposals",
  ];
  const snapshot = (index) => {
    const stats = index.stats();
    return Object.fromEntries(statFields.map(field => [field, stats[field]]));
  };
  const runFlow = async (useBatch) => {
    const index = new AstIndex({ maxCachedTrees: 2 });
    const initial = [];
    const followUp = [];
    const snapshots = [];
    try {
      if (useBatch) {
        initial.push(...await index.analyzeBatch(batchEntries));
      } else {
        for (const entry of batchEntries) initial.push(await index.analyze(entry.relPath, entry.text));
      }
      snapshots.push(snapshot(index));
      for (const [relPath, text] of followUps) {
        followUp.push(await index.analyze(relPath, text));
        snapshots.push(snapshot(index));
      }
    } finally {
      index.close();
      snapshots.push(snapshot(index));
    }
    return { initial, followUp, snapshots };
  };
  const runAll = async () => ({
    batch: await runFlow(true),
    sequential: await runFlow(false),
  });
  const js = await withNative({ enabled: false }, runAll);
  const native = await withNative({ enabled: true, addonPath }, runAll);
  assert.deepEqual(native.batch.initial, js.batch.initial);
  assert.deepEqual(native.batch.initial, native.sequential.initial);
  assert.deepEqual(native.batch.followUp, js.batch.followUp);
  assert.deepEqual(native.batch.followUp, native.sequential.followUp);
  assert.deepEqual(native.batch.snapshots, native.sequential.snapshots);
  assert.deepEqual(native.batch.snapshots, js.batch.snapshots);
  assert.deepEqual(native.sequential.snapshots, js.sequential.snapshots);
  const afterBatch = native.batch.snapshots[0];
  const afterEdits = native.batch.snapshots[3];
  assert.equal(afterBatch.cachedTrees, 2);
  assert.equal(afterBatch.languages, 2);
  assert.ok(afterBatch.parses > 0);
  assert.ok(afterBatch.fullParses > 0);
  assert.ok(afterBatch.unchangedReuses > 0);
  assert.ok(afterBatch.evictions > 0);
  assert.ok(afterBatch.disposals > 0);
  assert.ok(afterEdits.edits > 0);
  assert.ok(afterEdits.incrementalParses > 0);
  assert.ok(afterEdits.fullParses > afterBatch.fullParses);
});

test("native AST incremental edits and stats match web-tree-sitter", async (t) => {
  const addonPath = skipWithoutAddon(t);
  if (!addonPath) return;
  const sequence = [
    ["a.js", "const emoji = '😀';\nexport function alpha() { return 1; }\n"],
    ["a.js", "const emoji = '😀';\nexport function alpha() { return 1; }\n"],
    ["a.js", "const emoji = '😃';\nexport function alpha() { return 2; }\nexport function gamma() { return helper(); }\n"],
    ["b.js", "export function beta() { return 3; }\n"],
    ["c.js", "export function charlie() { return 4; }\n"],
    ["a.js", "const emoji = '😃';\nexport function alpha() { return 2; }\nexport function gamma() { return helper(); }\n"],
    ["a.js", "const emoji = '😀';\nexport function alpha() { return 9; }\n"],
    ["d.py", "@dec\ndef run():\n    return helper()\n"],
    ["d.py", "@dec\ndef run():\n    return other()\n"],
  ];
  const statFields = [
    "parses",
    "fullParses",
    "incrementalParses",
    "edits",
    "unchangedReuses",
    "evictions",
    "disposals",
    "closed",
  ];
  const pickStats = stats => Object.fromEntries(statFields.map(field => [field, stats[field]]));
  const runSequence = async () => {
    const index = new AstIndex({ maxCachedTrees: 2 });
    const results = [];
    const snapshots = [];
    const snapshot = () => snapshots.push(pickStats(index.stats()));
    try {
      snapshot();
      for (const [relPath, text] of sequence) {
        results.push(await index.analyze(relPath, text));
        snapshot();
      }
    } finally {
      index.close();
      snapshot();
    }
    return { results, snapshots };
  };
  const js = await withNative({ enabled: false }, runSequence);
  const native = await withNative({ enabled: true, addonPath }, runSequence);
  for (let index = 0; index < sequence.length; index += 1) {
    assert.deepEqual(native.results[index], js.results[index], `incremental result ${index}`);
  }
  assert.deepEqual(native.snapshots, js.snapshots);
  const final = js.snapshots[js.snapshots.length - 1];
  assert.equal(final.closed, true);
  for (const field of ["parses", "fullParses", "incrementalParses", "edits", "unchangedReuses", "evictions", "disposals"]) {
    assert.ok(final[field] > 0, `expected non-zero ${field}`);
  }
});
