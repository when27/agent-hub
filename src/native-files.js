// Names and places of the prebuilt native files: the search addon and the Harness Hub window.
// They live in native/<version>/ in the hub folder, so an update never has to replace a file in use
// and native files of another version are never loaded.
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Raise this together with NATIVE_API_VERSION in rust/crates/search-engine/src/lib.rs when an export changes. */
export const NATIVE_API_VERSION = 4;
/** Written into release packages only: the bundle of each platform with its SHA-256. */
export const NATIVE_BUNDLES_PATH = "packaging/native-bundles.json";
export const NATIVE_LICENSES_NAME = "LICENSES.txt";

const ADDON_SUFFIXES = new Map([
  ["win32-x64", "win32-x64-msvc"],
  ["win32-arm64", "win32-arm64-msvc"],
  ["darwin-arm64", "darwin-arm64"],
  ["darwin-x64", "darwin-x64"],
  ["linux-x64", "linux-x64-gnu"],
  ["linux-arm64", "linux-arm64-gnu"],
]);
/** The platforms a release has native files for, such as "win32-x64". */
export const NATIVE_TARGETS = [...ADDON_SUFFIXES.keys()];

/** "win32-x64" and so on, or null when no native files are built for the platform. */
export function nativeTarget(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  return ADDON_SUFFIXES.has(target) ? target : null;
}

export function nativeSearchFilename(platform = process.platform, arch = process.arch) {
  const suffix = ADDON_SUFFIXES.get(`${platform}-${arch}`);
  return suffix ? `agent-hub-search.${suffix}.node` : null;
}

export function nativeUiFilename(platform = process.platform) {
  return platform === "win32" ? "harness-hub-ui.exe" : "harness-hub-ui";
}

/** The release file with the native files of one platform. */
export function nativeBundleFilename(platform = process.platform, arch = process.arch) {
  const target = nativeTarget(platform, arch);
  return target ? `agent-hub-native-${target}.tar.gz` : null;
}

function readVersion(hubRoot) {
  try {
    const { version } = JSON.parse(fs.readFileSync(join(hubRoot, "package.json"), "utf8"));
    return /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.+-]+)?$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

// Read once: after an update in place, a hub that still runs the old code must not load newer native files.
const runningVersion = readVersion(HUB_ROOT);

function isRealEntry(path, kind) {
  try {
    const stat = fs.lstatSync(path);
    return !stat.isSymbolicLink() && (kind === "folder" ? stat.isDirectory() : stat.isFile());
  } catch {
    return false;
  }
}

/**
 * True when native/<version>/<name> in the hub folder is a regular file reached without any link,
 * so that nothing outside the folders the installer checked can be loaded or started.
 */
export function isInstalledNativeFile(hubRoot, version, name) {
  if (typeof version !== "string" || typeof name !== "string") return false;
  const nativeDir = join(hubRoot, "native");
  const versionDir = join(nativeDir, version);
  return isRealEntry(nativeDir, "folder") && isRealEntry(versionDir, "folder") && isRealEntry(join(versionDir, name), "file");
}

/** The version of the hub in a folder, or null when it cannot be read. */
export function hubVersion(hubRoot = HUB_ROOT) {
  return hubRoot === HUB_ROOT ? runningVersion : readVersion(hubRoot);
}
