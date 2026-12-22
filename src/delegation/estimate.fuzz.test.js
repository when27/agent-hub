import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { damageText, forRounds } from "../../dev/generated-input.js";
import { estimateTokens, namedFiles } from "./estimate.js";

const base = mkdtempSync(join(tmpdir(), "hub-estimate-fuzz-"));
test.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const root = join(base, "project");
const outside = join(base, "outside");
const fileSizes = { "src/a.js": 400, "docs/guide.md": 8, "pkg/package.json": 40, "deep/x/b.test.js": 5 };
for (const [path, size] of Object.entries(fileSizes)) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), "x".repeat(size));
}
// A directory whose name looks like an allowed file must never be reported as a file.
mkdirSync(join(root, "folder.js"), { recursive: true });
writeFileSync(join(root, "folder.js", "inside.js"), "x");
for (const path of [".env", "local/.env", "secrets/x.json", "id_rsa.pem", ".git/config.js"]) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), "x");
}
mkdirSync(outside, { recursive: true });
writeFileSync(join(outside, "secret.md"), "x".repeat(4));
writeFileSync(join(outside, "notes.js"), "x".repeat(8));
let hasLink = false;
try {
  symlinkSync(outside, join(root, "link"), "junction");
  hasLink = true;
} catch {
  // Link creation may be refused by the platform (for example inside a sandbox); the link names
  // still exercise the rejection path, and the suite does not depend on links being available.
}

const realRoot = realpathSync.native(root);
const realOutside = realpathSync.native(outside);
const allowedTokens = new Map(Object.entries(fileSizes).map(([path, size]) => [path, estimateTokens(size)]));
const allowedPaths = [...allowedTokens.keys()];
const win = process.platform === "win32";
const normalize = (path) => (win ? resolve(path).toLowerCase() : resolve(path));

function isInside(parent, candidate) {
  const rel = relative(normalize(parent), normalize(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const rootDrive = /^([A-Za-z]):/.exec(root)?.[1]?.toUpperCase() ?? "C";
const otherDrive = String.fromCharCode(((rootDrive.charCodeAt(0) - 65 + 5) % 26) + 65);

const insideNames = [...allowedPaths, "src/a.js:20-30", ".\\src\\a.js", join(root, "src", "a.js")];
const traversalPieces = [
  "../outside/secret.md", "..\\outside\\secret.md", "src/../../outside/secret.md", "../outside/../outside/notes.js",
  "....//outside/secret.md", "..%2foutside/secret.md", "%2e%2e/outside/secret.md", "src/../src/a.js",
];
const absolutePieces = [
  join(outside, "secret.md"), join(outside, "notes.js"),
  win ? `${otherDrive}:\\hub-estimate-outside\\secret.md` : "/hub-estimate-outside/secret.md",
];
const uncPieces = [
  "\\\\192.0.2.1\\share\\secret.md", "//192.0.2.2/lib/x.js", "\\\\198.51.100.1\\share\\notes.js",
  "\\\\192.0.2.3\\C$\\x.js",
];
const linkPieces = ["link/secret.md", "link\\secret.md", "link/../outside/secret.md", "link/notes.js"];
const oddPieces = [
  "\0", "\ud800", "😀/a.js", "__proto__", "\"src/a.js\"", "`src/a.js`", "{src/a.js}", "[src/a.js]",
  "src/a.js;rm", "src/a.js\0.txt", "folder.js", "src/", "./", ".", "..", "C:\\Windows\\System32\\drivers\\etc\\hosts",
];
const allPieces = [...insideNames, ...traversalPieces, ...absolutePieces, ...linkPieces, ...oddPieces];
const separators = [" ", "\r\n", ",", ";", "(", ")", "\"", "`", "]", "}", "\t"];

function spyFileSystem() {
  const saved = {
    statSync: fs.statSync,
    realpathNative: fs.realpathSync.native,
    readFileSync: fs.readFileSync,
    readdirSync: fs.readdirSync,
    readlinkSync: fs.readlinkSync,
    openSync: fs.openSync,
  };
  const calls = { stat: [], realpath: [], reads: [], lists: [] };
  fs.statSync = function statSyncSpy(path, ...rest) {
    calls.stat.push(String(path));
    return saved.statSync.call(this, path, ...rest);
  };
  fs.realpathSync.native = function realpathNativeSpy(path, ...rest) {
    calls.realpath.push(String(path));
    return saved.realpathNative.call(fs.realpathSync, path, ...rest);
  };
  fs.readFileSync = (...args) => { calls.reads.push(args); throw new Error("readFileSync must not be called"); };
  fs.readdirSync = (...args) => { calls.lists.push(args); throw new Error("readdirSync must not be called"); };
  fs.readlinkSync = (...args) => { calls.lists.push(args); throw new Error("readlinkSync must not be called"); };
  fs.openSync = (...args) => { calls.reads.push(args); throw new Error("openSync must not be called"); };
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      fs.statSync = saved.statSync;
      fs.realpathSync.native = saved.realpathNative;
      fs.readFileSync = saved.readFileSync;
      fs.readdirSync = saved.readdirSync;
      fs.readlinkSync = saved.readlinkSync;
      fs.openSync = saved.openSync;
      syncBuiltinESMExports();
    },
  };
}

test("damaged task texts never escape the folder or touch another computer", async (t) => {
  const rounds = 300;
  const spy = spyFileSystem();
  let foundRounds = 0;
  let candidateRounds = 0;
  let statRounds = 0;
  let uncRounds = 0;
  let maxRoundMs = 0;
  let effectiveRounds;
  try {
    effectiveRounds = await forRounds(rounds, (random, round) => {
      let text = "";
      if (round % 2 === 0) text += `${random.pick(allowedPaths)} `;
      if (round % 5 === 0) text += `${random.pick(traversalPieces)} `;
      if (round % 7 === 0) text += `${random.pick(absolutePieces)} `;
      if (round % 10 === 0) {
        text += `${random.pick(uncPieces)} `;
        uncRounds += 1;
      }
      if (round % 11 === 0) text += `${random.pick(linkPieces)} `;
      for (let left = 1 + random.int(4); left > 0; left -= 1) text += `${random.pick(separators)}${random.pick(allPieces)}`;
      if (random.chance(0.75)) text = damageText(random, text);
      if (random.chance(0.25)) text = damageText(random, text);
      // Keep one intact valid name in half the inputs so every damaged text still reaches real path checks.
      if (round % 2 === 0) text += ` ${random.pick(allowedPaths)}`;

      const before = {
        realpath: spy.calls.realpath.length,
        stat: spy.calls.stat.length,
      };
      const started = performance.now();
      const result = namedFiles(text, root);
      const elapsed = performance.now() - started;
      maxRoundMs = Math.max(maxRoundMs, elapsed);
      assert.ok(elapsed < 2000, `${elapsed.toFixed(0)} ms for ${JSON.stringify(text.slice(0, 120))}`);
      assert.ok(Array.isArray(result));
      const seen = new Set();
      for (const entry of result) {
        assert.deepEqual(Object.keys(entry).sort(), ["path", "tokens"], JSON.stringify(text.slice(0, 120)));
        assert.ok(allowedTokens.has(entry.path), `${JSON.stringify(entry.path)} escaped for ${JSON.stringify(text.slice(0, 120))}`);
        assert.equal(entry.tokens, allowedTokens.get(entry.path));
        assert.equal(seen.has(entry.path), false, "no duplicate file");
        seen.add(entry.path);
      }
      const newRealpath = spy.calls.realpath.slice(before.realpath);
      for (const path of newRealpath) {
        assert.ok(isInside(root, path) || isInside(realRoot, path),
          `realpath reached ${JSON.stringify(path)} for ${JSON.stringify(text.slice(0, 160))}`);
        assert.equal(/^[\\/]{2}/.test(path), false, `UNC path reached realpath: ${path}`);
      }
      const newStat = spy.calls.stat.slice(before.stat);
      for (const path of newStat) {
        assert.ok(isInside(realRoot, path),
          `stat reached ${JSON.stringify(path)} outside ${realRoot} for ${JSON.stringify(text.slice(0, 160))}`);
        assert.equal(isInside(realOutside, path), false, `stat reached outside file ${path}`);
      }
      if (result.length > 0) foundRounds += 1;
      if (newRealpath.length > 1) candidateRounds += 1;
      if (newStat.length > 0) statRounds += 1;
    });
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls.reads.length, 0, "namedFiles must not read file contents");
  assert.equal(spy.calls.lists.length, 0, "namedFiles must not list folders or follow links");
  assert.ok(foundRounds >= Math.floor(effectiveRounds / 2), `only ${foundRounds} of ${effectiveRounds} inputs reached an existing file`);
  assert.ok(candidateRounds >= Math.floor(effectiveRounds / 2), `only ${candidateRounds} of ${effectiveRounds} inputs reached realpath on a candidate`);
  assert.ok(statRounds >= Math.floor(effectiveRounds / 2), `only ${statRounds} of ${effectiveRounds} inputs reached stat`);
  assert.ok(uncRounds >= Math.floor(effectiveRounds / 10), `only ${uncRounds} of ${effectiveRounds} inputs named a UNC address`);
  assert.ok(maxRoundMs < 2000, `slowest round took ${maxRoundMs.toFixed(0)} ms`);
  t.diagnostic(`estimate fuzz: ${foundRounds} found rounds, ${candidateRounds} candidates, ${statRounds} stat, ${uncRounds} UNC, links=${hasLink}`);
});

test("a 1 MB task text is scanned in bounded time", (t) => {
  const megabyte = 1024 * 1024;
  const uniqueWords = Array.from({ length: 2200 }, (_, index) => `${"a".repeat(480)}${String(index).padStart(6, "0")}.js`).join(" ");
  const texts = [
    `src/a.js ${"a.b ".repeat(Math.ceil(megabyte / 4))}`,
    `src/a.js ${uniqueWords}`,
    `src/a.js ${"x".repeat(megabyte)}`,
    `src/a.js ${"a/".repeat(Math.ceil(megabyte / 2))}`,
    `src/a.js ${"1:2-3 ".repeat(Math.ceil(megabyte / 6))}`,
  ];
  const started = performance.now();
  for (const text of texts) {
    assert.ok(Buffer.byteLength(text, "utf8") >= megabyte, `${Buffer.byteLength(text, "utf8")} bytes is 1 MB`);
    const found = namedFiles(text, root);
    assert.deepEqual(found, [{ path: "src/a.js", tokens: 100 }], "the valid name at the start is found");
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `1 MB texts took ${elapsed.toFixed(0)} ms`);
  t.diagnostic(`1 MB estimate texts: ${elapsed.toFixed(0)} ms`);
});
