import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  buildNativeBundle,
  cargoReleaseDir,
  checkVersions,
  clearOldBuilds,
  collectExternalCrates,
  collectLicensesText,
  findCrateLicenseFiles,
  nativeBundleEntries,
  parseBuildNativeArgs,
  parseHostTriple,
  parseWorkspaceVersion,
  searchLibraryName,
} from "./build-native.js";
import { readFlatTar } from "../src/updater/tar.js";

function makeTemp(t, name) {
  const base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  return base;
}

function writeFile(file, content) {
  fs.mkdirSync(join(file, ".."), { recursive: true });
  fs.writeFileSync(file, content);
}

test("version check compares package.json with rust/Cargo.toml [workspace.package]", () => {
  const toml = '[workspace]\nmembers = ["crates/a"]\n\n[workspace.package]\nversion = "0.6.0"\nedition = "2024"\n';
  assert.equal(parseWorkspaceVersion(toml), "0.6.0");
  assert.equal(checkVersions("0.6.0", toml.replaceAll("\n", "\r\n")), "0.6.0");
  assert.throws(() => checkVersions("0.7.0", toml), /Version mismatch: package\.json has 0\.7\.0.*0\.6\.0/);
  assert.throws(() => parseWorkspaceVersion("[workspace]\nmembers = []\n"), /no \[workspace\.package\] version/);
  assert.throws(() => parseWorkspaceVersion("[workspace\n"), /Cannot parse rust\/Cargo\.toml/);
  assert.throws(() => checkVersions("", toml), /package\.json has no valid version/);
});

test("host triple, search library names and build arguments", () => {
  assert.equal(
    parseHostTriple("rustc 1.100.1\nbinary: rustc\nhost: x86_64-pc-windows-msvc\nrelease: 1.100.1\n"),
    "x86_64-pc-windows-msvc",
  );
  assert.throws(() => parseHostTriple("rustc 1.100.1\n"), /host triple/);
  assert.equal(searchLibraryName("win32"), "search_engine.dll");
  assert.equal(searchLibraryName("darwin"), "libsearch_engine.dylib");
  assert.equal(searchLibraryName("linux"), "libsearch_engine.so");
  assert.throws(() => searchLibraryName("freebsd"), /No native search library/);
  assert.deepEqual(parseBuildNativeArgs(["--install", "--no-build"]), {
    out: null,
    noBuild: true,
    install: true,
  });
  assert.match(parseBuildNativeArgs(["--out", "relative"]).out, /relative$/);
  for (const args of [["--out"], ["--out", ""], ["--out=other"], ["--unknown"], ["--install", "--install"], ["--out", "a", "--out", "b"]]) {
    assert.throws(() => parseBuildNativeArgs(args), /Usage: node bin\/build-native\.js/);
  }
  const configured = cargoReleaseDir({
    root: join("root"),
    env: { CARGO_TARGET_DIR: "custom-target" },
    cwd: join(process.cwd(), "work"),
  });
  assert.equal(configured, join(process.cwd(), "work", "custom-target", "release"));
  assert.equal(cargoReleaseDir({ root: join("root"), env: {} }), join("root", "rust", "target", "release"));
});

test("old Rust builds are cleared only when they fill the checkout's own build folder", (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const root = makeTemp(t, "hub-old-builds-");
  const calls = [];
  let status = 0;
  const run = (command, args) => { calls.push([command, ...args]); return { status }; };
  const clear = (limit, env = {}) => clearOldBuilds({ root, env, limit, run });
  assert.equal(clear(0), false, "there is no build folder yet");
  writeFile(join(root, "rust", "target", "debug", "build", "a.rlib"), "x".repeat(600));
  writeFile(join(root, "rust", "target", "release", "b.dll"), "x".repeat(600));
  assert.equal(clear(1200), false);
  assert.equal(clear(1199, { CARGO_TARGET_DIR: "elsewhere" }), false);
  assert.deepEqual(calls, []);
  assert.equal(clear(1199), true);
  assert.deepEqual(calls, [["cargo", "clean", "--manifest-path", join(root, "rust", "Cargo.toml"), "--target-dir", join(root, "rust", "target")]]);
  status = 101;
  assert.equal(clear(1199), false, "a build in use does not stop the work");
});

test("licence collection follows only normal dependencies and reads crate folders", (t) => {
  const base = makeTemp(t, "hub-build-native-licenses-");
  const root = join(base, "hub");
  writeFile(join(root, "package.json"), JSON.stringify({ name: "agent-hub", version: "0.6.0", license: "MIT" }));
  writeFile(join(root, "LICENSE"), "MIT License\n\nHub copyright\n");
  const crateA = join(base, "crates", "a");
  writeFile(join(crateA, "LICENSE-MIT"), "MIT text\n");
  writeFile(join(crateA, "LICENSE-APACHE"), "Apache text\n");
  const crateB = join(base, "crates", "b");
  writeFile(join(crateB, "COPYING.LESSER"), "MIT text\n");
  const crateFont = join(base, "crates", "font");
  writeFile(join(crateFont, "fonts", "OFL.txt"), "OFL text\n");
  writeFile(join(crateFont, "fonts", "Hack.txt"), "Hack licence\n");
  fs.mkdirSync(join(crateFont, "fonts"), { recursive: true });
  fs.writeFileSync(join(crateFont, "fonts", "Font.ttf"), Buffer.from([0, 1, 0, 0, 65, 66]));
  writeFile(join(crateFont, "licenses", "LICENSE-MIT"), "Another licence\n");
  writeFile(join(crateFont, "README.md"), "Not a licence file\n");
  writeFile(join(crateFont, "custom-license.txt"), "Custom file\n");
  const crateExpr = join(base, "crates", "expr");
  writeFile(join(crateExpr, "Cargo.toml"), "[package]\nname = \"expr\"\n");
  const crateNoLicense = join(base, "crates", "nolicense");
  writeFile(join(crateNoLicense, "README.md"), "No licence here\n");
  const devCrate = join(base, "crates", "dev");
  writeFile(join(devCrate, "LICENSE"), "Dev text\n");
  const buildCrate = join(base, "crates", "build");
  writeFile(join(buildCrate, "LICENSE"), "Build text\n");
  const workspaceUi = join(base, "rust", "crates", "ui");
  const workspaceSearch = join(base, "rust", "crates", "search");

  assert.deepEqual(findCrateLicenseFiles(crateFont, "custom-license.txt"), [
    "custom-license.txt",
    "fonts/Hack.txt",
    "fonts/OFL.txt",
    "licenses/LICENSE-MIT",
  ]);
  assert.throws(() => findCrateLicenseFiles(crateA, "../outside"), /Invalid license file path/);

  const metadata = {
    packages: [
      { id: "ws-ui", name: "harness-hub-ui", version: "0.6.0", manifest_path: join(workspaceUi, "Cargo.toml") },
      { id: "ws-search", name: "search-engine", version: "0.6.0", manifest_path: join(workspaceSearch, "Cargo.toml") },
      {
        id: "crate-a",
        name: "crate-a",
        version: "1.2.0",
        license: "MIT OR Apache-2.0",
        repository: "https://example.test/a",
        manifest_path: join(crateA, "Cargo.toml"),
      },
      {
        id: "crate-b",
        name: "crate-b",
        version: "2.0.0",
        license: "MIT",
        manifest_path: join(crateB, "Cargo.toml"),
      },
      {
        id: "crate-font",
        name: "epaint_default_fonts",
        version: "0.38.1",
        license: "",
        repository: "https://example.test/fonts",
        manifest_path: join(crateFont, "Cargo.toml"),
      },
      {
        id: "crate-expr",
        name: "crate-expr",
        version: "3.0.0",
        license: "BSD-3-Clause",
        manifest_path: join(crateExpr, "Cargo.toml"),
      },
      {
        id: "crate-no-license",
        name: "crate-no-license",
        version: "4.0.0",
        license: null,
        manifest_path: join(crateNoLicense, "Cargo.toml"),
      },
      { id: "crate-dev", name: "crate-dev", version: "5.0.0", license: "MIT", manifest_path: join(devCrate, "Cargo.toml") },
      { id: "crate-build", name: "crate-build", version: "6.0.0", license: "MIT", manifest_path: join(buildCrate, "Cargo.toml") },
    ],
    workspace_members: ["ws-ui", "ws-search"],
    resolve: {
      nodes: [
        {
          id: "ws-ui",
          deps: [
            { pkg: "crate-a", dep_kinds: [{ kind: null, target: null }] },
            { pkg: "crate-dev", dep_kinds: [{ kind: "dev", target: null }] },
            { pkg: "crate-build", dep_kinds: [{ kind: "build", target: null }] },
          ],
        },
        {
          id: "ws-search",
          deps: [
            { pkg: "crate-font", dep_kinds: [{ kind: "normal", target: null }] },
            { pkg: "crate-expr", dep_kinds: [{ kind: null, target: null }] },
            { pkg: "crate-no-license", dep_kinds: [{ kind: null, target: null }] },
          ],
        },
        { id: "crate-a", deps: [{ pkg: "crate-b", dep_kinds: [{ kind: null, target: null }] }] },
        { id: "crate-b", deps: [] },
        { id: "crate-font", deps: [] },
        { id: "crate-expr", deps: [] },
        { id: "crate-no-license", deps: [] },
        { id: "crate-dev", deps: [] },
        { id: "crate-build", deps: [] },
      ],
    },
  };

  assert.deepEqual(
    collectExternalCrates(metadata).map((pkg) => pkg.name),
    ["crate-a", "crate-b", "crate-expr", "crate-no-license", "epaint_default_fonts"],
  );
  assert.throws(() => collectLicensesText(root, metadata), /crate-no-license 4\.0\.0 has neither a license expression nor a license file/);

  const filtered = structuredClone(metadata);
  filtered.packages = filtered.packages.filter((pkg) => pkg.id !== "crate-no-license");
  filtered.resolve.nodes = filtered.resolve.nodes.map((node) => ({
    ...node,
    deps: node.deps.filter((dep) => dep.pkg !== "crate-no-license"),
  }));
  const text = collectLicensesText(root, filtered);
  assert.ok(text.startsWith("Agent Hub 0.6.0\nLicense: MIT\nRepository: (none)\n\nLicense text 1 (LICENSE):\nMIT License\n\nHub copyright\n"));
  assert.ok(text.indexOf("crate-a 1.2.0") < text.indexOf("crate-b 2.0.0"));
  assert.ok(text.indexOf("crate-b 2.0.0") < text.indexOf("crate-expr 3.0.0"));
  assert.ok(text.indexOf("crate-expr 3.0.0") < text.indexOf("epaint_default_fonts 0.38.1"));
  assert.ok(!text.includes("crate-dev") && !text.includes("crate-build"), "dev and build crates must not be included");
  assert.match(text, /License text 2 \(LICENSE-APACHE\):\nApache text/);
  assert.match(text, /License text 3 \(LICENSE-MIT\):\nMIT text/);
  assert.match(text, /License text 3 \(COPYING\.LESSER\): same as above/);
  assert.match(text, /epaint_default_fonts 0\.38\.1\nLicense: \(none\)\nRepository: https:\/\/example\.test\/fonts/);
  assert.match(text, /License text 4 \(fonts\/Hack\.txt\):\nHack licence/);
  assert.match(text, /License text 5 \(fonts\/OFL\.txt\):\nOFL text/);
  assert.match(text, /License text 6 \(licenses\/LICENSE-MIT\):\nAnother licence/);
  assert.ok(!text.includes("Not a licence file") && !text.includes("Font.ttf"));
  assert.equal(text.split("MIT text").length - 1, 1, "identical licence text is printed once");
  assert.ok(!text.includes("\r"));
  assert.ok(text.endsWith("\n"));
  assert.ok(text.includes("crate-expr 3.0.0\nLicense: BSD-3-Clause"));
  assert.equal(text, collectLicensesText(root, filtered), "licence text must be deterministic");
});

test("native bundle has the right three files, modes and deterministic gzip", () => {
  const entries = nativeBundleEntries({
    platform: "linux",
    arch: "x64",
    uiBytes: Buffer.from("window bytes"),
    searchBytes: Buffer.from("addon bytes"),
    licensesText: "Line one\r\nLine two\r\n",
  });
  assert.deepEqual(
    entries.map((entry) => [entry.name, entry.mode, entry.type]),
    [
      ["agent-hub-search.linux-x64-gnu.node", 0o644, "0"],
      ["harness-hub-ui", 0o755, "0"],
      ["LICENSES.txt", 0o644, "0"],
    ],
  );
  assert.equal(entries[2].data.toString("utf8"), "Line one\nLine two\n");
  const bundle = buildNativeBundle({
    platform: "linux",
    arch: "x64",
    uiBytes: Buffer.from("window bytes"),
    searchBytes: Buffer.from("addon bytes"),
    licensesText: "Line one\r\nLine two\r\n",
  });
  assert.equal(bundle.filename, "agent-hub-native-linux-x64.tar.gz");
  assert.equal(bundle.size, bundle.bytes.length);
  assert.equal(bundle.sha256, createHash("sha256").update(bundle.bytes).digest("hex"));
  const archive = gunzipSync(bundle.bytes);
  const files = readFlatTar(archive, entries.map((entry) => entry.name));
  assert.equal(files.get("agent-hub-search.linux-x64-gnu.node").toString("utf8"), "addon bytes");
  assert.equal(files.get("harness-hub-ui").toString("utf8"), "window bytes");
  assert.equal(files.get("LICENSES.txt").toString("utf8"), "Line one\nLine two\n");
  const modes = new Map();
  for (let offset = 0; offset < archive.length; offset += 512) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const mode = parseInt(header.subarray(100, 108).toString("ascii").trim(), 8);
    const size = parseInt(header.subarray(124, 136).toString("ascii").trim(), 8);
    modes.set(name, mode);
    offset += Math.ceil(size / 512) * 512;
  }
  assert.equal(modes.get("agent-hub-search.linux-x64-gnu.node"), 0o644);
  assert.equal(modes.get("harness-hub-ui"), 0o755);
  assert.equal(modes.get("LICENSES.txt"), 0o644);
  const again = buildNativeBundle({
    platform: "linux",
    arch: "x64",
    uiBytes: Buffer.from("window bytes"),
    searchBytes: Buffer.from("addon bytes"),
    licensesText: "Line one\nLine two\n",
  });
  assert.equal(again.sha256, bundle.sha256, "the same inputs must make the same bundle");
  assert.throws(
    () => buildNativeBundle({ platform: "freebsd", arch: "x64", uiBytes: Buffer.alloc(1), searchBytes: Buffer.alloc(1), licensesText: "" }),
    /No native files are built/,
  );
});
