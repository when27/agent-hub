import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { buildTar } from "./tar.js";
import {
  installNativeBundle,
  nativeFilesCurrent,
  readNativeBundle,
} from "./native-bundle.js";
import {
  NATIVE_LICENSES_NAME,
  nativeBundleFilename,
  nativeSearchFilename,
  nativeUiFilename,
} from "../native-files.js";

const PLATFORM = "linux";
const ARCH = "x64";
const TARGET = "linux-x64";
const ADDON = nativeSearchFilename(PLATFORM, ARCH);
const WINDOW = nativeUiFilename(PLATFORM);

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function fixture(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "hub native bundle "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function writeVersion(hubRoot, version = "1.0.0") {
  fs.writeFileSync(join(hubRoot, "package.json"), JSON.stringify({ name: "agent-hub", version }));
}

function writePins(hubRoot, value) {
  fs.mkdirSync(join(hubRoot, "packaging"), { recursive: true });
  fs.writeFileSync(
    join(hubRoot, "packaging", "native-bundles.json"),
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

function validPins(version = "1.0.0", bytes = Buffer.from("bundle")) {
  return {
    version,
    bundles: {
      [TARGET]: {
        file: nativeBundleFilename(PLATFORM, ARCH),
        sha256: sha256(bytes),
        size: bytes.length,
      },
    },
  };
}

function file(name, data, mode = 0o644) {
  return { name, mode, type: "0", data: Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8") };
}

function archiveEntries({
  addon = Buffer.from("addon bytes"),
  window = Buffer.from("window bytes"),
  licenses = Buffer.from("license text"),
  omitAddon = false,
  omitWindow = false,
  omitLicenses = false,
  extra = [],
} = {}) {
  const entries = [];
  if (!omitAddon) entries.push(file(ADDON, addon, 0o644));
  if (!omitWindow) entries.push(file(WINDOW, window, 0o755));
  if (!omitLicenses) entries.push(file(NATIVE_LICENSES_NAME, licenses, 0o644));
  return [...entries, ...extra];
}

function pack(entries) {
  return gzipSync(buildTar(entries, 1700000000));
}

function installOptions(hubRoot, bytes, extra = {}) {
  return {
    hubRoot,
    version: "1.0.0",
    bytes,
    sha256: sha256(bytes),
    platform: PLATFORM,
    arch: ARCH,
    probe: async () => true,
    ...extra,
  };
}

test("readNativeBundle validates pins strictly and reports unsupported platforms", (t) => {
  const root = fixture(t);
  writeVersion(root);
  assert.equal(readNativeBundle(root, { platform: PLATFORM, arch: ARCH }), null);

  const bytes = Buffer.from("pinned bundle");
  const pins = validPins("1.0.0", bytes);
  writePins(root, pins);
  assert.deepEqual(readNativeBundle(root, { platform: PLATFORM, arch: ARCH }), {
    version: "1.0.0",
    file: nativeBundleFilename(PLATFORM, ARCH),
    sha256: pins.bundles[TARGET].sha256,
    size: bytes.length,
  });
  assert.deepEqual(readNativeBundle(root, { platform: "darwin", arch: "arm64" }), { unsupported: true });
  assert.deepEqual(readNativeBundle(root, { platform: "freebsd", arch: "x64" }), { unsupported: true });

  const bad = [
    ["not json", /damaged/],
    [JSON.stringify({ version: "1.0.0", bundles: [] }), /damaged/],
    [JSON.stringify({ version: "2.0.0", bundles: pins.bundles }), /version/],
    [JSON.stringify({ version: "1.0.0", bundles: { [TARGET]: { ...pins.bundles[TARGET], file: "other.tar.gz" } } }), /damaged/],
    [JSON.stringify({ version: "1.0.0", bundles: { [TARGET]: { ...pins.bundles[TARGET], sha256: "A".repeat(64) } } }), /damaged/],
    [JSON.stringify({ version: "1.0.0", bundles: { [TARGET]: { ...pins.bundles[TARGET], sha256: "a".repeat(63) } } }), /damaged/],
    [JSON.stringify({ version: "1.0.0", bundles: { [TARGET]: { ...pins.bundles[TARGET], size: 0 } } }), /damaged/],
    [JSON.stringify({ version: "1.0.0", bundles: { [TARGET]: { ...pins.bundles[TARGET], size: 256 * 1024 * 1024 + 1 } } }), /damaged/],
    [JSON.stringify({ version: "1.0.0", bundles: { "plan9-mips": pins.bundles[TARGET] } }), /damaged/],
  ];
  for (const [text, pattern] of bad) {
    writePins(root, text);
    assert.throws(() => readNativeBundle(root, { platform: PLATFORM, arch: ARCH }), pattern);
  }
  writePins(root, JSON.stringify({
    version: "1.0.0",
    bundles: { [TARGET]: { ...pins.bundles[TARGET], size: 256 * 1024 * 1024 } },
  }));
  assert.equal(readNativeBundle(root, { platform: PLATFORM, arch: ARCH }).size, 256 * 1024 * 1024);
});

test("installNativeBundle verifies, installs, records and reports skipped programs", async (t) => {
  const root = fixture(t);
  const bytes = pack(archiveEntries());
  const result = await installNativeBundle(installOptions(root, bytes));
  assert.deepEqual(result, {
    installed: [ADDON, WINDOW, NATIVE_LICENSES_NAME],
    skipped: [],
  });
  const versionDir = join(root, "native", "1.0.0");
  assert.equal(fs.readFileSync(join(versionDir, ADDON), "utf8"), "addon bytes");
  assert.equal(fs.readFileSync(join(versionDir, WINDOW), "utf8"), "window bytes");
  assert.equal(fs.readFileSync(join(versionDir, NATIVE_LICENSES_NAME), "utf8"), "license text");
  const record = JSON.parse(fs.readFileSync(join(versionDir, "bundle.json"), "utf8"));
  assert.equal(record.schema, 1);
  assert.equal(record.version, "1.0.0");
  assert.equal(record.sha256, sha256(bytes));
  assert.deepEqual(record.skipped, []);
  assert.deepEqual(record.files, {
    [ADDON]: { size: 11, sha256: sha256(Buffer.from("addon bytes")) },
    [WINDOW]: { size: 12, sha256: sha256(Buffer.from("window bytes")) },
    [NATIVE_LICENSES_NAME]: { size: 12, sha256: sha256(Buffer.from("license text")) },
  });
  if (process.platform !== "win32") {
    assert.equal(fs.lstatSync(join(versionDir, WINDOW)).mode & 0o111, 0o111, "window is executable");
    assert.equal(fs.lstatSync(join(versionDir, ADDON)).mode & 0o111, 0);
  }
  const bundle = {
    version: "1.0.0",
    file: nativeBundleFilename(PLATFORM, ARCH),
    sha256: sha256(bytes),
    size: bytes.length,
  };
  assert.equal(nativeFilesCurrent(root, bundle), true);
  assert.equal(nativeFilesCurrent(root, { ...bundle, sha256: "b".repeat(64) }), false);
});

test("installNativeBundle skips one broken program and refuses when both fail", async (t) => {
  const root = fixture(t);
  const bytes = pack(archiveEntries());
  const windowFailed = await installNativeBundle(
    installOptions(root, bytes, { probe: async (name) => name !== WINDOW }),
  );
  assert.deepEqual(windowFailed, {
    installed: [ADDON, NATIVE_LICENSES_NAME],
    skipped: [WINDOW],
  });
  const versionDir = join(root, "native", "1.0.0");
  assert.equal(fs.existsSync(join(versionDir, WINDOW)), false);
  assert.equal(fs.existsSync(join(versionDir, ADDON)), true);
  const record = JSON.parse(fs.readFileSync(join(versionDir, "bundle.json"), "utf8"));
  assert.deepEqual(record.skipped, [WINDOW]);
  assert.equal(Object.hasOwn(record.files, WINDOW), false);
  assert.equal(
    nativeFilesCurrent(root, {
      version: "1.0.0",
      file: nativeBundleFilename(PLATFORM, ARCH),
      sha256: sha256(bytes),
      size: bytes.length,
    }),
    true,
    "a skipped program is not required to be current",
  );

  const root2 = fixture(t);
  await assert.rejects(
    installNativeBundle(installOptions(root2, bytes, { probe: async () => false })),
    /Neither the native search addon/,
  );
  assert.equal(fs.existsSync(join(root2, "native", "1.0.0")), false);
  const nativeEntries = fs.readdirSync(join(root2, "native"));
  assert.equal(nativeEntries.some((name) => name.startsWith(".stage-")), false);

  const root3 = fixture(t);
  const addonFailed = await installNativeBundle(
    installOptions(root3, bytes, {
      probe: async (name) => {
        if (name === ADDON) throw new Error("bad addon");
        return true;
      },
    }),
  );
  assert.deepEqual(addonFailed, {
    installed: [WINDOW, NATIVE_LICENSES_NAME],
    skipped: [ADDON],
  });
});

test("installNativeBundle refuses wrong hashes, damaged gzip and unsafe tar entries", async (t) => {
  const root = fixture(t);
  const bytes = pack(archiveEntries());
  await assert.rejects(
    installNativeBundle(installOptions(root, bytes, { sha256: "0".repeat(64) })),
    /integrity check/,
  );
  assert.equal(fs.existsSync(join(root, "native")), false);

  const truncated = bytes.subarray(0, Math.floor(bytes.length / 2));
  await assert.rejects(installNativeBundle(installOptions(root, truncated)), /damaged/);

  const unsafeCases = [
    [
      buildTar(archiveEntries({
        extra: [{ name: "link", mode: 0o777, type: "2", data: Buffer.from("target") }],
      }), 1700000000),
      /unexpected entry/,
    ],
    [
      buildTar(archiveEntries({
        extra: [file("../escape.txt", "nope")],
      }), 1700000000),
      /unexpected entry/,
    ],
    [
      buildTar([
        { name: ADDON, mode: 0o644, type: "5", data: Buffer.alloc(0) },
        file(WINDOW, "window"),
      ], 1700000000),
      /unexpected entry/,
    ],
    [
      buildTar([
        file(ADDON, "one"),
        file(ADDON, "two"),
        file(WINDOW, "window"),
      ], 1700000000),
      /unexpected entry/,
    ],
    [
      buildTar(archiveEntries({ omitWindow: true }), 1700000000),
      /missing a program/,
    ],
    [
      buildTar(archiveEntries({ omitAddon: true }), 1700000000),
      /missing a program/,
    ],
    [
      buildTar(archiveEntries({
        omitAddon: true,
        extra: [{ name: ADDON, mode: 0o777, type: "2", data: Buffer.from("target") }],
      }), 1700000000),
      /unexpected entry/,
    ],
  ];
  for (const [tarBytes, pattern] of unsafeCases) {
    const gz = gzipSync(tarBytes);
    await assert.rejects(installNativeBundle(installOptions(root, gz)), pattern);
  }
  assert.equal(fs.existsSync(join(root, "native", "1.0.0")), false);
  if (fs.existsSync(join(root, "native")))
    assert.equal(
      fs.readdirSync(join(root, "native")).some((name) => name.startsWith(".stage-")),
      false,
    );
});

test("installNativeBundle handles an existing version folder in use", async (t) => {
  const root = fixture(t);
  const versionDir = join(root, "native", "1.0.0");
  fs.mkdirSync(versionDir, { recursive: true });
  fs.writeFileSync(join(versionDir, "old.txt"), "old");
  const bytes = pack(archiveEntries());
  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (from === versionDir) {
      const error = new Error("folder in use");
      error.code = "EPERM";
      throw error;
    }
    return originalRename(from, to);
  };
  t.after(() => {
    fs.renameSync = originalRename;
  });
  try {
    await assert.rejects(
      installNativeBundle(installOptions(root, bytes)),
      (error) => {
        assert.equal(
          error.message,
          "Close the Harness Hub window and agent apps, then run agent-hub repair.",
        );
        return true;
      },
    );
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readFileSync(join(versionDir, "old.txt"), "utf8"), "old");
  const names = fs.readdirSync(join(root, "native"));
  assert.equal(names.some((name) => name.startsWith(".stage-")), false);
  assert.equal(names.some((name) => name.startsWith(".old-")), false);
});

test("installNativeBundle refuses a linked native folder without following it", async (t) => {
  const root = fixture(t);
  const outside = fixture(t);
  fs.writeFileSync(join(outside, "keep.txt"), "keep");
  try {
    fs.symlinkSync(outside, join(root, "native"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "UNKNOWN"].includes(error.code)) {
      t.skip("this system does not allow creating links for the test");
      return;
    }
    throw error;
  }
  try {
    await assert.rejects(
      installNativeBundle(installOptions(root, pack(archiveEntries()))),
      /Refusing a linked or non-folder native path/,
    );
    assert.deepEqual(fs.readdirSync(outside), ["keep.txt"]);
  } finally {
    try {
      fs.unlinkSync(join(root, "native"));
    } catch {
      fs.rmdirSync(join(root, "native"));
    }
  }
});

test("installNativeBundle removes old versions and stale temporary folders", async (t) => {
  const root = fixture(t);
  const nativeDir = join(root, "native");
  for (const name of ["0.1.0", "2.0.0", "2026", ".old-11111111-1111-1111-1111-111111111111", ".old-recent", ".stage-old"]) {
    fs.mkdirSync(join(nativeDir, name), { recursive: true });
    fs.writeFileSync(join(nativeDir, name, "marker"), name);
  }
  // Only version folders with an installation record are the installer's own.
  for (const name of ["0.1.0", "2.0.0"]) fs.writeFileSync(join(nativeDir, name, "bundle.json"), "{}");
  fs.mkdirSync(join(nativeDir, ".stage-new"), { recursive: true });
  fs.mkdirSync(join(nativeDir, "notes"), { recursive: true });
  fs.writeFileSync(join(nativeDir, "readme.txt"), "keep");
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const name of [".stage-old", ".old-11111111-1111-1111-1111-111111111111"])
    fs.utimesSync(join(nativeDir, name), old, old);
  const bytes = pack(archiveEntries());
  const result = await installNativeBundle(installOptions(root, bytes));
  assert.deepEqual(result.skipped, []);
  assert.equal(fs.existsSync(join(nativeDir, "0.1.0")), false);
  assert.equal(fs.existsSync(join(nativeDir, "2.0.0")), false);
  assert.equal(fs.existsSync(join(nativeDir, "2026")), true, "a version-like folder without a record is kept");
  assert.equal(fs.existsSync(join(nativeDir, ".old-11111111-1111-1111-1111-111111111111")), false);
  assert.equal(fs.existsSync(join(nativeDir, ".old-recent")), true, "another installer's recent swap is kept");
  assert.equal(fs.existsSync(join(nativeDir, ".stage-old")), false);
  assert.equal(fs.existsSync(join(nativeDir, ".stage-new")), true, "recent stage folders are kept");
  assert.equal(fs.existsSync(join(nativeDir, "notes")), true, "unrelated folders are kept");
  assert.equal(fs.readFileSync(join(nativeDir, "readme.txt"), "utf8"), "keep");
  // Installing the same version again swaps the folder out and removes it at once.
  await installNativeBundle(installOptions(root, bytes));
  assert.deepEqual(
    fs.readdirSync(nativeDir).filter((name) => name.startsWith(".old-")),
    [".old-recent"],
    "only the other installer's recent folder is left",
  );
  assert.deepEqual(fs.readdirSync(join(nativeDir, "1.0.0")).sort(), [
    NATIVE_LICENSES_NAME,
    "bundle.json",
    ADDON,
    WINDOW,
  ].sort());
});

test("default probes fail safely when the programs cannot run", async (t) => {
  const root = fixture(t);
  const bytes = pack(archiveEntries({
    addon: Buffer.from("not a native addon"),
    window: Buffer.from("not an executable"),
  }));
  await assert.rejects(
    installNativeBundle({
      hubRoot: root,
      version: "1.0.0",
      bytes,
      sha256: sha256(bytes),
      platform: PLATFORM,
      arch: ARCH,
    }),
    /Neither the native search addon/,
  );
  assert.equal(fs.existsSync(join(root, "native", "1.0.0")), false);
});

test("nativeFilesCurrent rejects missing, changed and unexpected files", async (t) => {
  const root = fixture(t);
  const bytes = pack(archiveEntries());
  await installNativeBundle(installOptions(root, bytes));
  const bundle = {
    version: "1.0.0",
    file: nativeBundleFilename(PLATFORM, ARCH),
    sha256: sha256(bytes),
    size: bytes.length,
  };
  assert.equal(nativeFilesCurrent(root, bundle), true);
  assert.equal(
    nativeFilesCurrent(root, { version: "1.0.0", sha256: bundle.sha256, size: bundle.size }),
    false,
    "a bundle without its file name is refused",
  );
  const versionDir = join(root, "native", "1.0.0");
  const addonPath = join(versionDir, ADDON);
  const original = fs.readFileSync(addonPath);
  fs.writeFileSync(addonPath, Buffer.concat([original, Buffer.from("!")]));
  assert.equal(nativeFilesCurrent(root, bundle), false);
  fs.writeFileSync(addonPath, original);
  assert.equal(nativeFilesCurrent(root, bundle), true);

  const recordPath = join(versionDir, "bundle.json");
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  fs.writeFileSync(recordPath, JSON.stringify({ ...record, schema: 2 }));
  assert.equal(nativeFilesCurrent(root, bundle), false);
  fs.writeFileSync(recordPath, JSON.stringify({
    ...record,
    files: { ...record.files, "../escape": { size: 1, sha256: "a".repeat(64) } },
  }));
  assert.equal(nativeFilesCurrent(root, bundle), false);
  fs.writeFileSync(recordPath, JSON.stringify({ ...record, files: {} }));
  assert.equal(nativeFilesCurrent(root, bundle), false);
  // Each program is installed or recorded as unable to run, and the licence texts are always there.
  const without = (name) => Object.fromEntries(Object.entries(record.files).filter(([key]) => key !== name));
  fs.writeFileSync(recordPath, JSON.stringify({ ...record, files: without(WINDOW), skipped: [] }));
  assert.equal(nativeFilesCurrent(root, bundle), false, "a program that is neither installed nor skipped");
  fs.writeFileSync(recordPath, JSON.stringify({ ...record, files: without(NATIVE_LICENSES_NAME) }));
  assert.equal(nativeFilesCurrent(root, bundle), false, "no licence texts");
  fs.rmSync(join(versionDir, WINDOW));
  fs.writeFileSync(recordPath, JSON.stringify({ ...record, files: without(WINDOW), skipped: [WINDOW] }));
  assert.equal(nativeFilesCurrent(root, bundle), true, "a skipped program is current for an update");
  assert.equal(nativeFilesCurrent(root, bundle, { retrySkipped: true }), false, "a repair tries it again");
  fs.rmSync(recordPath);
  assert.equal(nativeFilesCurrent(root, bundle), false);
});
