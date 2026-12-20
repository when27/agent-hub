import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { NATIVE_BUNDLES_PATH, NATIVE_TARGETS, nativeBundleFilename } from "../src/native-files.js";
import { payloadFileName } from "../src/updater/payload.js";

const SCRIPT = fileURLToPath(new URL("./check-release.js", import.meta.url));

function bundleFile(target) {
  const [platform, arch] = target.split("-");
  return nativeBundleFilename(platform, arch);
}

/** A release folder with one bundle per platform and an update package that pins them. */
function makeRelease(t, change = (pins) => pins) {
  const folder = fs.mkdtempSync(join(os.tmpdir(), "hub-check-release-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const bundles = {};
  for (const target of NATIVE_TARGETS) {
    const bytes = Buffer.from("bundle " + target);
    fs.writeFileSync(join(folder, bundleFile(target)), bytes);
    bundles[target] = { file: bundleFile(target), sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  }
  const pins = change({ version: "1.2.3", bundles });
  const payload = {
    version: "1.2.3",
    files: [{ path: NATIVE_BUNDLES_PATH, data: Buffer.from(JSON.stringify(pins)).toString("base64") }],
  };
  fs.writeFileSync(join(folder, payloadFileName), gzipSync(JSON.stringify(payload)));
  return folder;
}

function check(folder) {
  return spawnSync(process.execPath, [SCRIPT, folder], { encoding: "utf8", windowsHide: true });
}

test("check-release accepts exactly one matching bundle for every platform", (t) => {
  const result = check(makeRelease(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`all ${NATIVE_TARGETS.length} native bundles of 1\\.2\\.3`));
});

test("check-release refuses missing, extra, renamed and changed pins", (t) => {
  const [first, second] = NATIVE_TARGETS;
  const cases = [
    ["a missing platform", (pins) => { delete pins.bundles[first]; return pins; }, /must pin exactly/],
    ["an extra platform", (pins) => { pins.bundles["freebsd-x64"] = pins.bundles[first]; return pins; }, /must pin exactly/],
    ["two platforms on one file", (pins) => { pins.bundles[second] = pins.bundles[first]; return pins; }, /Wrong native file name/],
    ["a changed hash", (pins) => { pins.bundles[first].sha256 = "0".repeat(64); return pins; }, /does not match/],
    ["another version", (pins) => ({ ...pins, version: "1.2.4" }), /are for 1\.2\.4/],
  ];
  for (const [label, change, pattern] of cases) {
    const result = check(makeRelease(t, change));
    assert.notEqual(result.status, 0, label);
    assert.match(result.stderr, pattern, label);
  }
  const stray = makeRelease(t);
  fs.writeFileSync(join(stray, "agent-hub-native-extra.tar.gz"), "stray");
  const result = check(stray);
  assert.notEqual(result.status, 0, "a stray bundle");
  assert.match(result.stderr, /Unexpected native files: agent-hub-native-extra\.tar\.gz/);
});
