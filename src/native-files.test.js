import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import {
  HUB_ROOT,
  NATIVE_API_VERSION,
  NATIVE_BUNDLES_PATH,
  NATIVE_LICENSES_NAME,
  NATIVE_TARGETS,
  hubVersion,
  nativeBundleFilename,
  nativeSearchFilename,
  nativeTarget,
  nativeUiFilename,
} from "./native-files.js";

function fixture(t) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "hub native files "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("native file names and targets follow the platform table", () => {
  assert.equal(NATIVE_API_VERSION >= 1, true);
  assert.equal(NATIVE_BUNDLES_PATH, "packaging/native-bundles.json");
  assert.equal(NATIVE_LICENSES_NAME, "LICENSES.txt");
  assert.deepEqual(NATIVE_TARGETS, [
    "win32-x64",
    "win32-arm64",
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "linux-arm64",
  ]);
  for (const target of NATIVE_TARGETS) {
    const [platform, arch] = target.split("-");
    assert.equal(nativeTarget(platform, arch), target);
    assert.equal(nativeBundleFilename(platform, arch), `agent-hub-native-${target}.tar.gz`);
    assert.match(nativeSearchFilename(platform, arch), /^agent-hub-search\..+\.node$/);
  }
  assert.equal(nativeTarget("freebsd", "x64"), null);
  assert.equal(nativeBundleFilename("freebsd", "x64"), null);
  assert.equal(nativeSearchFilename("freebsd", "x64"), null);
  assert.equal(nativeUiFilename("win32"), "harness-hub-ui.exe");
  assert.equal(nativeUiFilename("linux"), "harness-hub-ui");
  assert.equal(nativeUiFilename("darwin"), "harness-hub-ui");
});

test("hubVersion reads a safe package version from any folder", (t) => {
  const root = fixture(t);
  assert.equal(hubVersion(root), null, "a missing package.json has no version");
  fs.writeFileSync(join(root, "package.json"), '{"name":"agent-hub","version":"1.2.3"}');
  assert.equal(hubVersion(root), "1.2.3");
  fs.writeFileSync(join(root, "package.json"), '{"version":"2.0.0-rc.1+build.5"}');
  assert.equal(hubVersion(root), "2.0.0-rc.1+build.5");
  fs.writeFileSync(join(root, "package.json"), '{"version":"../evil"}');
  assert.equal(hubVersion(root), null);
  fs.writeFileSync(join(root, "package.json"), "not json");
  assert.equal(hubVersion(root), null);
  assert.equal(typeof hubVersion(HUB_ROOT), "string");
});
