import fs from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  NATIVE_API_VERSION,
  NATIVE_BUNDLES_PATH,
  NATIVE_LICENSES_NAME,
  NATIVE_TARGETS,
  hubVersion,
  nativeBundleFilename,
  nativeSearchFilename,
  nativeUiFilename,
  nativeTarget,
} from "../native-files.js";
import { isLinkedPath } from "./payload.js";
import { hash } from "./platform.js";
import { readFlatTar } from "./tar.js";

const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 20000;
const VERSION_PATTERN = /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.+-]+)?$/;
const LOCKED_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const CLOSE_GUIDANCE = "Close the Harness Hub window and agent apps, then run agent-hub repair.";
const ALLOWED_NATIVE_NAMES = new Set([
  NATIVE_LICENSES_NAME,
  ...NATIVE_TARGETS.flatMap((target) => {
    const [platform, arch] = target.split("-");
    return [nativeSearchFilename(platform, arch), nativeUiFilename(platform)];
  }),
]);

function damagedPins() {
  return new Error("packaging/native-bundles.json is damaged.");
}

/** True for a real folder, not a link to one. */
export function isRealDirectory(path) {
  try {
    const stat = fs.lstatSync(path);
    return stat.isDirectory() && !isLinkedPath(path);
  } catch {
    return false;
  }
}

function isRegularFile(path) {
  try {
    const stat = fs.lstatSync(path);
    return stat.isFile() && !isLinkedPath(path);
  } catch {
    return false;
  }
}

/**
 * Read the native bundle pins from the payload. Returns null when the release has no pins,
 * { unsupported: true } when this platform has no bundle, or the validated pin.
 */
export function readNativeBundle(hubRoot, { platform = process.platform, arch = process.arch } = {}) {
  const manifestPath = join(hubRoot, ...NATIVE_BUNDLES_PATH.split("/"));
  let stat;
  try {
    stat = fs.lstatSync(manifestPath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Cannot read packaging/native-bundles.json.");
  }
  if (stat.isSymbolicLink() || !stat.isFile() || isLinkedPath(manifestPath))
    throw new Error("packaging/native-bundles.json is not a regular file.");
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, "utf8");
  } catch {
    throw new Error("Cannot read packaging/native-bundles.json.");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw damagedPins();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw damagedPins();
  const version = hubVersion(hubRoot);
  if (typeof version !== "string" || parsed.version !== version)
    throw new Error("packaging/native-bundles.json does not match this Agent Hub version.");
  if (!parsed.bundles || typeof parsed.bundles !== "object" || Array.isArray(parsed.bundles))
    throw damagedPins();
  for (const [target, entry] of Object.entries(parsed.bundles)) {
    if (!NATIVE_TARGETS.includes(target)) throw damagedPins();
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw damagedPins();
    const [targetPlatform, targetArch] = target.split("-");
    if (entry.file !== nativeBundleFilename(targetPlatform, targetArch)) throw damagedPins();
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw damagedPins();
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > MAX_BUNDLE_BYTES)
      throw damagedPins();
  }
  const target = nativeTarget(platform, arch);
  if (!target || !Object.hasOwn(parsed.bundles, target)) return { unsupported: true };
  const entry = parsed.bundles[target];
  return { version, file: entry.file, sha256: entry.sha256, size: entry.size };
}

function allowedNamesForBundle(bundle) {
  if (bundle?.file === undefined) return [...ALLOWED_NATIVE_NAMES];
  if (typeof bundle.file !== "string") return null;
  const match = /^agent-hub-native-(.+)\.tar\.gz$/.exec(bundle.file);
  if (!match || !NATIVE_TARGETS.includes(match[1])) return null;
  const [platform, arch] = match[1].split("-");
  const addon = nativeSearchFilename(platform, arch);
  if (!addon) return null;
  return [addon, nativeUiFilename(platform), NATIVE_LICENSES_NAME];
}

/**
 * True when native/<version>/bundle.json and every file it lists match the pinned bundle, with the licence
 * texts and each program either installed or recorded as unable to run here. With retrySkipped, a
 * program recorded as unable to run makes the files out of date, so that a repair tries it again.
 */
export function nativeFilesCurrent(hubRoot, bundle, { retrySkipped = false } = {}) {
  if (!bundle || typeof bundle !== "object" || bundle.unsupported) return false;
  if (typeof bundle.version !== "string" || !VERSION_PATTERN.test(bundle.version)) return false;
  if (typeof bundle.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(bundle.sha256)) return false;
  const allowed = allowedNamesForBundle(bundle);
  if (!allowed) return false;
  const nativeDir = join(hubRoot, "native");
  if (!isRealDirectory(nativeDir)) return false;
  const versionDir = join(nativeDir, bundle.version);
  if (!isRealDirectory(versionDir)) return false;
  const recordPath = join(versionDir, "bundle.json");
  if (!isRegularFile(recordPath)) return false;
  let record;
  try {
    record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  } catch {
    return false;
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  if (record.schema !== 1 || record.version !== bundle.version || record.sha256 !== bundle.sha256)
    return false;
  if (!record.files || typeof record.files !== "object" || Array.isArray(record.files)) return false;
  const names = Object.keys(record.files);
  const skipped = Array.isArray(record.skipped) ? record.skipped : [];
  if (retrySkipped && skipped.length > 0) return false;
  const [addonName, windowName, licensesName] = allowed;
  if (!names.includes(licensesName)) return false;
  for (const program of [addonName, windowName]) {
    if (!names.includes(program) && !skipped.includes(program)) return false;
  }
  for (const name of names) {
    if (!allowed.includes(name)) return false;
    const entry = record.files[name];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) return false;
    if (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)) return false;
    const filePath = join(versionDir, name);
    if (!isRegularFile(filePath)) return false;
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.size !== entry.size) return false;
      if (hash(fs.readFileSync(filePath)) !== entry.sha256) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function ensureNativeFolder(hubRoot) {
  const nativeDir = join(hubRoot, "native");
  let stat = null;
  try {
    stat = fs.lstatSync(nativeDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory() || isLinkedPath(nativeDir))
      throw new Error("Refusing a linked or non-folder native path.");
    return nativeDir;
  }
  try {
    fs.mkdirSync(nativeDir, { mode: 0o755 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const again = fs.lstatSync(nativeDir);
    if (again.isSymbolicLink() || !again.isDirectory() || isLinkedPath(nativeDir))
      throw new Error("Refusing a linked or non-folder native path.");
  }
  return nativeDir;
}

function checkVersionFolder(versionDir) {
  let stat = null;
  try {
    stat = fs.lstatSync(versionDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory() || isLinkedPath(versionDir)))
    throw new Error("Refusing a linked or non-folder native version path.");
  return Boolean(stat);
}

function withoutNativeEnvironment() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^AGENT_HUB_NATIVE/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function runProbeProcess(command, args) {
  return new Promise((resolveResult) => {
    let child = null;
    let settled = false;
    let output = "";
    let timer = null;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveResult({ code, output });
    };
    timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // The child already exited.
      }
      finish(null);
    }, PROBE_TIMEOUT_MS);
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: withoutNativeEnvironment(),
        timeout: PROBE_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    } catch {
      finish(null);
      return;
    }
    const append = (chunk) => {
      if (output.length < 200000) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
}

async function probeProgram(name, filePath, { kind, version } = {}) {
  if (kind === "window") {
    const result = await runProbeProcess(filePath, ["--version"]);
    return result.code === 0 && result.output.includes(version);
  }
  const code =
    "const mod = require(" +
    JSON.stringify(filePath) +
    ");" +
    "if (!mod || typeof mod.nativeApiVersion !== 'function' || mod.nativeApiVersion() !== " +
    NATIVE_API_VERSION +
    ") process.exit(1);";
  const result = await runProbeProcess(process.execPath, ["-e", code]);
  return result.code === 0;
}

function removeStage(stageDir) {
  try {
    fs.rmSync(stageDir, { recursive: true, force: true });
  } catch {
    // A failed write can leave a locked file; a later cleanup removes the stage folder.
  }
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Folders in native/ that the installer made and no longer needs: other versions with an installation
 * record, swapped-out folders older than an hour and unfinished stage folders older than a day. Other
 * names, links and recent work of another installer are left alone.
 */
export function staleNativeFolders(hubRoot, version, now = Date.now()) {
  const nativeDir = join(hubRoot, "native");
  if (!isRealDirectory(nativeDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(nativeDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const root = resolve(nativeDir);
  const stale = [];
  for (const entry of entries) {
    const name = entry.name;
    const isOld = /^\.old-[A-Za-z0-9-]+$/.test(name);
    const isStage = /^\.stage-[A-Za-z0-9-]+$/.test(name);
    const isVersion = VERSION_PATTERN.test(name) && name !== version;
    if (!isOld && !isStage && !isVersion) continue;
    const full = resolve(nativeDir, name);
    if (dirname(full) !== root || entry.isSymbolicLink() || !isRealDirectory(full)) continue;
    try {
      const age = now - fs.lstatSync(full).mtimeMs;
      if (isVersion ? isRegularFile(join(full, "bundle.json")) : age > (isOld ? HOUR_MS : 24 * HOUR_MS))
        stale.push(full);
    } catch {
      // A folder that went away needs no cleanup.
    }
  }
  return stale;
}

/** Remove the folders staleNativeFolders lists. A folder still in use is left for a later run. */
export function removeStaleNativeFolders(hubRoot, version) {
  for (const folder of staleNativeFolders(hubRoot, version)) {
    try {
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      // A program of that version is still running.
    }
  }
}

/**
 * Verify, unpack, probe and install one native bundle into native/<version>/.
 * Throws on any failure; a program that fails its probe is skipped when the other works.
 */
export async function installNativeBundle({
  hubRoot,
  version,
  bytes,
  sha256,
  platform = process.platform,
  arch = process.arch,
  probe,
} = {}) {
  if (typeof hubRoot !== "string" || hubRoot.length === 0)
    throw new Error("The Agent Hub folder is unavailable.");
  if (typeof version !== "string" || !VERSION_PATTERN.test(version))
    throw new Error("The native files have an invalid version.");
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("The native bundle cannot be verified.");
  if (!(bytes instanceof Uint8Array)) throw new Error("The native bundle cannot be verified.");
  const addonName = nativeSearchFilename(platform, arch);
  if (!addonName) throw new Error("There are no native files for this system.");
  const windowName = nativeUiFilename(platform);
  const licensesName = NATIVE_LICENSES_NAME;
  const archiveBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (archiveBytes.length > MAX_BUNDLE_BYTES)
    throw new Error("The native bundle is unreasonably large.");
  if (hash(archiveBytes) !== sha256)
    throw new Error("The native bundle failed its integrity check.");
  let unpacked;
  try {
    unpacked = gunzipSync(archiveBytes, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    throw new Error("The native bundle archive is damaged.");
  }
  const files = readFlatTar(unpacked, [addonName, windowName, licensesName]);
  if (!files.has(addonName) || !files.has(windowName))
    throw new Error("The native bundle is missing a program.");

  const nativeDir = ensureNativeFolder(hubRoot);
  const versionDir = join(nativeDir, version);
  checkVersionFolder(versionDir);
  const stageDir = join(nativeDir, ".stage-" + randomUUID());
  fs.mkdirSync(stageDir, { mode: 0o755 });
  try {
    for (const name of [addonName, windowName, licensesName]) {
      if (!files.has(name)) continue;
      fs.writeFileSync(join(stageDir, name), files.get(name), {
        mode: name === windowName ? 0o755 : 0o644,
        flag: "wx",
      });
    }
    const probeFn = typeof probe === "function" ? probe : probeProgram;
    const skipped = [];
    const kept = [];
    for (const [name, kind] of [
      [addonName, "addon"],
      [windowName, "window"],
    ]) {
      const filePath = join(stageDir, name);
      let ok = false;
      try {
        ok = Boolean(await probeFn(name, filePath, { kind, version, platform, arch }));
      } catch {
        ok = false;
      }
      if (ok) kept.push(name);
      else {
        skipped.push(name);
        fs.rmSync(filePath, { force: true });
      }
    }
    if (kept.length === 0)
      throw new Error("Neither the native search addon nor the Harness Hub window can run on this system.");
    const installed = [addonName, windowName, licensesName].filter(
      (name) => kept.includes(name) || (name === licensesName && files.has(licensesName)),
    );
    const recordFiles = {};
    for (const name of installed) {
      const data = files.get(name);
      recordFiles[name] = { size: data.length, sha256: hash(data) };
    }
    const record = { schema: 1, version, sha256, files: recordFiles, skipped };
    fs.writeFileSync(join(stageDir, "bundle.json"), JSON.stringify(record, null, 2) + "\n", {
      mode: 0o644,
      flag: "wx",
    });
    let oldDir = null;
    if (checkVersionFolder(versionDir)) {
      oldDir = join(nativeDir, ".old-" + randomUUID());
      try {
        fs.renameSync(versionDir, oldDir);
      } catch (error) {
        if (LOCKED_CODES.has(error.code)) {
          removeStage(stageDir);
          throw new Error(CLOSE_GUIDANCE);
        }
        throw error;
      }
    }
    try {
      fs.renameSync(stageDir, versionDir);
    } catch (error) {
      if (oldDir) {
        try {
          fs.renameSync(oldDir, versionDir);
        } catch {
          // The older folder stays as .old- and is removed by a later run.
        }
      }
      removeStage(stageDir);
      if (LOCKED_CODES.has(error.code)) throw new Error(CLOSE_GUIDANCE);
      throw error;
    }
    if (oldDir) {
      try {
        fs.rmSync(oldDir, { recursive: true, force: true });
      } catch {
        // A program in it is still running; a later run removes it after an hour.
      }
    }
    removeStaleNativeFolders(hubRoot, version);
    return { installed, skipped };
  } catch (error) {
    removeStage(stageDir);
    throw error;
  }
}
