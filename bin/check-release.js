#!/usr/bin/env node
// Last check before a release is drafted: the update package must pin exactly the native bundles beside it,
// one for every platform. The installer refuses a bundle that does not match its pin.
//   node bin/check-release.js <folder with the release files>
import fs from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { NATIVE_BUNDLES_PATH, NATIVE_TARGETS, nativeBundleFilename } from "../src/native-files.js";
import { payloadFileName } from "../src/updater/payload.js";
import { hash } from "../src/updater/platform.js";

const [folder] = process.argv.slice(2);
if (!folder) throw new Error("Usage: node bin/check-release.js <folder>");
const payload = JSON.parse(gunzipSync(fs.readFileSync(join(folder, payloadFileName))).toString("utf8"));
const entry = payload.files.find((file) => file.path === NATIVE_BUNDLES_PATH);
if (!entry) throw new Error("The update package does not name any native files.");
const pins = JSON.parse(Buffer.from(entry.data, "base64").toString("utf8"));
if (pins.version !== payload.version) throw new Error(`The native files are for ${pins.version}, the package is ${payload.version}.`);
const pinnedTargets = Object.keys(pins.bundles ?? {}).sort();
if (pinnedTargets.join() !== [...NATIVE_TARGETS].sort().join())
  throw new Error("The update package must pin exactly " + NATIVE_TARGETS.join(", ") + ", not " + pinnedTargets.join(", ") + ".");
for (const target of NATIVE_TARGETS) {
  const pin = pins.bundles[target];
  const [platform, arch] = target.split("-");
  if (pin.file !== nativeBundleFilename(platform, arch)) throw new Error("Wrong native file name for " + target + ": " + pin.file);
  const bytes = fs.readFileSync(join(folder, pin.file));
  if (bytes.length !== pin.size || hash(bytes) !== pin.sha256) throw new Error(pin.file + " does not match the update package.");
}
const pinned = new Set(Object.values(pins.bundles).map((pin) => pin.file));
const extra = fs.readdirSync(folder).filter((name) => name.startsWith("agent-hub-native-") && !pinned.has(name));
if (extra.length) throw new Error("Unexpected native files: " + extra.join(", "));
console.log(`The update package names all ${pinned.size} native bundles of ${pins.version}.`);
