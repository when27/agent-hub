import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";

const markerFileName = ".agent-hub-package.json";
const supportedSchema = 1;

class InstallError extends Error {}

function fail(message) {
  throw new InstallError(message);
}

function hashBytes(data) {
  return createHash("sha256").update(data).digest("hex");
}

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b2\u00b3\u00b9]|lpt[0-9\u00b2\u00b3\u00b9])(?:\.|$)/i;

function safeRelativePath(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0 || relativePath.length > 1024)
    return false;
  if (/[\u0000-\u001f\u007f\\<>:"|?*]/.test(relativePath)) return false;
  if (relativePath.startsWith("/") || /^[A-Za-z]:/.test(relativePath)) return false;
  const parts = relativePath.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return false;
    if (part.endsWith(" ") || part.endsWith(".")) return false;
    if (WINDOWS_RESERVED_NAME.test(part)) return false;
  }
  if (relativePath === markerFileName) return false;
  if (parts[0] === "local" && relativePath !== "local/.env.example") return false;
  const name = parts[parts.length - 1];
  if ((name === ".env" || name.startsWith(".env.")) && name !== ".env.example") return false;
  return true;
}

function computePayloadId(files) {
  const lines = files.map((file) => file.path + "\0" + file.sha256).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function parseArguments(argv) {
  let payloadPath = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--payload") {
      if (index + 1 >= argv.length)
        fail("The installer payload path is missing. Run the launcher again.");
      if (payloadPath !== null)
        fail("The installer payload was given twice. Run the launcher again.");
      payloadPath = argv[++index];
    } else if (argument.startsWith("--payload=")) {
      if (payloadPath !== null)
        fail("The installer payload was given twice. Run the launcher again.");
      payloadPath = argument.slice("--payload=".length);
      if (!payloadPath) fail("The installer payload path is missing. Run the launcher again.");
    } else {
      fail("The installer received an unexpected argument. Run the launcher again.");
    }
  }
  if (payloadPath === null) fail("The installer payload path is missing. Run the launcher again.");
  return { payloadPath };
}

function readPayload(payloadPath) {
  let raw;
  try {
    raw = fs.readFileSync(payloadPath);
  } catch {
    fail("Cannot read the Agent Hub payload. Download the launcher again.");
  }
  let payload;
  try {
    payload = JSON.parse(gunzipSync(raw).toString("utf8"));
  } catch {
    fail("The Agent Hub payload is damaged. Download the launcher again.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    fail("The Agent Hub payload is damaged. Download the launcher again.");
  if (payload.schema !== supportedSchema || payload.name !== "agent-hub")
    fail("The Agent Hub payload is not supported. Download the latest launcher.");
  for (const key of ["version", "commit", "builtAt", "id"]) {
    if (typeof payload[key] !== "string" || payload[key].length === 0)
      fail("The Agent Hub payload is damaged. Download the launcher again.");
  }
  if (!Array.isArray(payload.files))
    fail("The Agent Hub payload is damaged. Download the launcher again.");
  const seen = new Set();
  const files = [];
  for (const item of payload.files) {
    if (!item || typeof item !== "object" || Array.isArray(item))
      fail("The Agent Hub payload is damaged. Download the launcher again.");
    if (!safeRelativePath(item.path))
      fail("The Agent Hub payload contains an unsafe file path. Download the launcher again.");
    const lowerPath = item.path.toLowerCase();
    if (seen.has(lowerPath))
      fail("The Agent Hub payload contains duplicate file paths. Download the launcher again.");
    seen.add(lowerPath);
    if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(item.sha256))
      fail("The Agent Hub payload is damaged. Download the launcher again.");
    if (typeof item.data !== "string")
      fail("The Agent Hub payload is damaged. Download the launcher again.");
    let bytes;
    try {
      bytes = Buffer.from(item.data, "base64");
    } catch {
      fail("The Agent Hub payload is damaged. Download the launcher again.");
    }
    if (hashBytes(bytes) !== item.sha256)
      fail("The Agent Hub payload failed its checksum test. Download the launcher again.");
    files.push({ path: item.path, sha256: item.sha256, bytes });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!/^[a-f0-9]{64}$/.test(payload.id) || computePayloadId(files) !== payload.id)
    fail("The Agent Hub payload failed its checksum test. Download the launcher again.");
  return {
    schema: payload.schema,
    name: payload.name,
    version: payload.version,
    commit: payload.commit,
    builtAt: payload.builtAt,
    id: payload.id,
    files,
    fileMap: new Map(files.map((file) => [file.path, file])),
  };
}

function resolveHome() {
  let home;
  try {
    home = fs.realpathSync.native(os.homedir());
  } catch {
    fail("Cannot find your home folder. Check that it exists and run the launcher again.");
  }
  return home;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function isCustomizablePath(relativePath) {
  return relativePath === "agents.config.json" || relativePath.startsWith("skills/");
}

function isLink(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink()) return true;
  try {
    for (const entry of fs.readdirSync(path.dirname(target), { withFileTypes: true })) {
      const name = path.basename(target);
      const sameName =
        process.platform === "win32"
          ? entry.name.toLowerCase() === name.toLowerCase()
          : entry.name === name;
      if (sameName && entry.isSymbolicLink()) return true;
    }
  } catch {}
  return false;
}

function assertSafePath(home, target, directory) {
  const relativePath = path.relative(home, target);
  if (relativePath === "") return;
  if (relativePath.startsWith("..") || path.isAbsolute(relativePath))
    fail("The Agent Hub folder is outside your home folder. Remove any links and run the launcher again.");
  const parts = relativePath.split(path.sep).filter(Boolean);
  let current = home;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const stat = lstatOrNull(current);
    if (!stat) continue;
    if (isLink(current))
      fail("The Agent Hub folder contains a link. Remove the link and run the launcher again.");
    const last = index === parts.length - 1;
    if (!last || directory) {
      if (!stat.isDirectory())
        fail("The Agent Hub folder has an unexpected file. Move it aside and run the launcher again.");
    } else if (!stat.isFile()) {
      fail("The Agent Hub folder has an unexpected entry. Move it aside and run the launcher again.");
    }
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Windows refuses access for a moment while a file is being deleted or scanned. Waits a little and
// returns true when it is worth another try; 5 tries take 750 ms.
function waitWhileBusy(error, attempt) {
  if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) return false;
  sleep(50 * (attempt + 1));
  return true;
}

function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!waitWhileBusy(error, attempt)) throw error;
    }
  }
}

function unlinkWithRetry(target) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.unlinkSync(target);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (!waitWhileBusy(error, attempt)) throw error;
    }
  }
}

function translateWriteError(error, target) {
  if (error instanceof InstallError) return error;
  const name = path.basename(target);
  if (error.code === "ENOSPC")
    return new InstallError("The disk is full. Free space and run the launcher again.");
  if (["EPERM", "EACCES", "EBUSY", "EROFS"].includes(error.code))
    return new InstallError(
      "Cannot update " +
        name +
        ". Close running Agent Hub apps, check permissions and free disk space, then run the launcher again.",
    );
  return new InstallError(
    "Cannot install Agent Hub. Close running Agent Hub apps, check permissions and free disk space, then run the launcher again.",
  );
}

const markerTempPattern = new RegExp(
  "^" +
    markerFileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
    "\\.\\d+\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$",
);

function atomicWrite(home, target, data, mode) {
  assertSafePath(home, path.dirname(target), true);
  assertSafePath(home, target, false);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
  } catch (error) {
    throw translateWriteError(error, target);
  }
  const temporary = target + "." + process.pid + "." + randomUUID() + ".tmp";
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", mode);
    try {
      fs.writeFileSync(descriptor, data);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
      descriptor = undefined;
    }
    renameWithRetry(temporary, target);
  } catch (error) {
    throw translateWriteError(error, target);
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {}
    }
    try {
      fs.rmSync(temporary, { force: true });
    } catch {}
  }
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Copying the app takes a second or two, so a launcher that was started twice waits for its twin.
const lockWaitMs = 5 * 60 * 1000;

// A slow disk can make one install take minutes; a script may shorten the wait, but malformed values are ignored.
function configuredLockWaitMs() {
  const value = process.env.AGENT_HUB_INSTALL_LOCK_WAIT_MS ?? "";
  return /^\d+$/.test(value) ? Math.min(Number(value), lockWaitMs) : lockWaitMs;
}

/** Whether a launcher that is gone left this lock. */
function isOldLock(lockPath) {
  const raw = fs.readFileSync(lockPath, "utf8");
  const ageMs = Date.now() - fs.lstatSync(lockPath).mtimeMs;
  let owner = 0;
  try {
    const saved = JSON.parse(raw); // older launchers wrote the bare number
    owner = Number.isSafeInteger(saved) ? saved : saved?.pid;
  } catch {}
  // A lock without an owner was just created and is still being written.
  const isGone = Number.isSafeInteger(owner) && owner !== 0 ? !isAlive(owner) : ageMs >= 5000;
  // The owner can finish during these checks, and the next launcher's lock is here then. That one is not old.
  return (isGone || ageMs > 15 * 60 * 1000) && fs.readFileSync(lockPath, "utf8") === raw;
}

/**
 * Remove the lock of a launcher that is gone. Only the holder of a second file may do that, after another look at the lock. Two
 * launchers could otherwise see the same old lock, and the slower one would remove the new lock of the faster one.
 */
function clearOldLock(lockPath) {
  const clearPath = `${lockPath}.clear`;
  try {
    fs.writeFileSync(clearPath, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // One that is over a minute old was left by a launcher that was stopped right here.
    if (Date.now() - fs.lstatSync(clearPath).mtimeMs > 60_000) fs.unlinkSync(clearPath);
    sleep(20);
    return;
  }
  try {
    // No retry for a busy file: the caller looks at the lock again first.
    if (isOldLock(lockPath)) fs.unlinkSync(lockPath);
  } finally {
    unlinkWithRetry(clearPath);
  }
}

function acquireLock(home, base) {
  const lockPath = path.join(base, "install.lock");
  assertSafePath(home, lockPath, false);
  const value = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  const waitStartedAt = Date.now();
  const deadline = waitStartedAt + configuredLockWaitMs();
  let announcedWait = false;
  let busyAttempts = 0;
  while (true) {
    try {
      fs.writeFileSync(lockPath, value, { flag: "wx", mode: 0o600 });
      return () => {
        for (let attempt = 0; ; attempt++) {
          try {
            // Checked before every try: a lock that replaced this one belongs to another launcher.
            if (fs.readFileSync(lockPath, "utf8") === value) fs.unlinkSync(lockPath);
            return;
          } catch (error) {
            // A lock left behind is harmless: the next launcher sees that its owner is gone.
            if (!waitWhileBusy(error, attempt)) return;
          }
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") {
        if (waitWhileBusy(error, busyAttempts++)) continue;
        throw translateWriteError(error, lockPath);
      }
      if (Date.now() >= deadline)
        fail(
          "Another Agent Hub install is running. Wait for it to finish and run the launcher again. If no other launcher is open, delete " +
            lockPath +
            " first.",
        );
      if (!announcedWait && Date.now() - waitStartedAt >= 2000) {
        process.stdout.write("Another Agent Hub install is running. Waiting for it to finish...\n");
        announcedWait = true;
      }
      let isOld;
      try {
        if (isLink(lockPath))
          fail("The Agent Hub folder contains a link. Remove the link and run the launcher again.");
        isOld = isOldLock(lockPath);
      } catch (readError) {
        // The lock was just released. Start over: the next one here belongs to another launcher.
        if (readError.code === "ENOENT" || waitWhileBusy(readError, busyAttempts++)) continue;
        // Never clear a lock that cannot be read: its owner may still be running.
        throw translateWriteError(readError, lockPath);
      }
      if (!isOld) {
        sleep(100);
        continue;
      }
      try {
        clearOldLock(lockPath);
      } catch (clearError) {
        if (clearError.code !== "ENOENT" && !waitWhileBusy(clearError, busyAttempts++))
          fail("Cannot clear an old install lock. Remove the .agent-hub install.lock file and run the launcher again.");
      }
    }
  }
}

function damagedMarker() {
  process.stdout.write(
    "The installation record was damaged and is written again. Files that differ from this version are kept in local/replaced.\n",
  );
  return { version: "unknown", status: "installing", files: {} };
}

function readMarker(markerPath) {
  let raw;
  try {
    const stat = lstatOrNull(markerPath);
    if (stat && isLink(markerPath))
      fail("The Agent Hub folder contains a link. Remove the link and run the launcher again.");
    raw = fs.readFileSync(markerPath, "utf8");
  } catch (error) {
    if (error instanceof InstallError) throw error;
    fail("Cannot read the Agent Hub installation record. Check folder permissions and run the launcher again.");
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    return damagedMarker();
  }
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return damagedMarker();
  if (Number.isSafeInteger(marker.schema) && marker.schema > supportedSchema)
    fail("This Agent Hub installation was made by a newer launcher. Download the latest launcher.");
  if (
    marker.schema !== supportedSchema ||
    !["installing", "complete"].includes(marker.status) ||
    typeof marker.id !== "string" ||
    typeof marker.version !== "string" ||
    typeof marker.builtAt !== "string" ||
    !marker.files ||
    typeof marker.files !== "object" ||
    Array.isArray(marker.files)
  )
    return damagedMarker();
  const files = {};
  for (const [relativePath, sha256] of Object.entries(marker.files)) {
    if (
      !safeRelativePath(relativePath) ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      return damagedMarker();
    files[relativePath] = sha256;
  }
  return { ...marker, files };
}

function writeMarker(home, markerPath, marker) {
  const data = Buffer.from(JSON.stringify(marker, null, 2) + "\n", "utf8");
  atomicWrite(home, markerPath, data, 0o644);
}

function parseVersion(version) {
  const match = /^(\d+(?:\.\d+)*)/.exec(String(version));
  return match ? match[1].split(".").map((part) => Number(part)) : null;
}

function compareVersions(left, right) {
  const leftParts = parseVersion(left);
  const rightParts = parseVersion(right);
  if (leftParts && rightParts) {
    const length = Math.max(leftParts.length, rightParts.length);
    for (let index = 0; index < length; index++) {
      const a = leftParts[index] ?? 0;
      const b = rightParts[index] ?? 0;
      if (a !== b) return a < b ? -1 : 1;
    }
    return 0;
  }
  const leftText = String(left);
  const rightText = String(right);
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

function installedIsNewer(marker, payload) {
  const comparison = compareVersions(marker.version, payload.version);
  if (comparison !== 0) return comparison > 0;
  return String(marker.builtAt) > String(payload.builtAt);
}

function filesMap(payload) {
  const map = {};
  for (const file of payload.files) map[file.path] = file.sha256;
  return map;
}

function sameCompleteFiles(marker, payload) {
  const keys = Object.keys(marker.files);
  if (keys.length !== payload.files.length) return false;
  for (const file of payload.files) {
    if (!Object.hasOwn(marker.files, file.path) || marker.files[file.path] !== file.sha256)
      return false;
  }
  return true;
}

function fileTarget(appDir, relativePath) {
  return path.join(appDir, ...relativePath.split("/"));
}

function filesIntact(home, appDir, payload) {
  for (const file of payload.files) {
    const target = fileTarget(appDir, file.path);
    try {
      assertSafePath(home, path.dirname(target), true);
      assertSafePath(home, target, false);
    } catch {
      return false;
    }
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch {
      return false;
    }
    if (isLink(target) || !stat.isFile()) return false;
    let bytes;
    try {
      bytes = fs.readFileSync(target);
    } catch {
      return false;
    }
    if (hashBytes(bytes) !== file.sha256 && !isCustomizablePath(file.path)) return false;
  }
  return true;
}

function isWithin(parent, target) {
  const relative = path.relative(parent, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function configuredNodeOutsideRuntime(runtimeRoot) {
  const configured = process.env.AGENT_HUB_NODE;
  if (typeof configured !== "string" || configured.trim() === "") return null;
  const running = path.resolve(process.execPath);
  const value = configured.trim();
  if (/[\\/]/.test(value)) {
    let candidate = running;
    try {
      candidate = path.resolve(value);
    } catch {
      candidate = running;
    }
    return isWithin(runtimeRoot, candidate) ? null : candidate;
  }
  return isWithin(runtimeRoot, running) ? null : running;
}

function runtimeNodeRelative(home, base, payload) {
  const runtimeRoot = path.join(base, "runtime");
  const configured = configuredNodeOutsideRuntime(runtimeRoot);
  if (configured) return configured;
  // In-place updates ship app files only. The new launcher's runtime may not exist here.
  if (isWithin(path.join(base, "app"), import.meta.filename)) {
    return isWithin(runtimeRoot, process.execPath)
      ? path.relative(path.join(base, "bin"), process.execPath)
      : process.execPath;
  }
  let relative = null;
  const manifestFile = payload.fileMap.get("packaging/node-runtime.json");
  if (manifestFile) {
    try {
      const manifest = JSON.parse(manifestFile.bytes.toString("utf8"));
      const platformKey = process.platform === "win32" ? "win" : process.platform;
      const key = platformKey + "-" + process.arch;
      const entry = manifest.archives && manifest.archives[key];
      if (entry && typeof entry.file === "string") {
        const directory = entry.file.replace(/\.(?:tar\.gz|zip)$/, "");
        if (/^[A-Za-z0-9._-]+$/.test(directory)) {
          const nodeRelative = process.platform === "win32" ? "node.exe" : path.join("bin", "node");
          relative = path.join("..", "runtime", directory, nodeRelative);
        }
      }
    } catch {}
  }
  if (!relative) {
    const executableRelative = path.relative(runtimeRoot, process.execPath);
    if (
      executableRelative.length > 0 &&
      !executableRelative.startsWith("..") &&
      !path.isAbsolute(executableRelative)
    )
      relative = path.join("..", "runtime", executableRelative);
  }
  if (!relative) relative = path.resolve(process.execPath);
  return relative;
}

function shellQuoteSingle(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function binWrapperContent(home, base, payload) {
  const relative = runtimeNodeRelative(home, base, payload);
  const absolute = path.isAbsolute(relative);
  if (process.platform === "win32") {
    const windowsRelative = relative.split(/[\\/]/).join("\\");
    if (absolute && /["\r\n]/.test(windowsRelative)) {
      fail("The Node path in AGENT_HUB_NODE contains unsupported characters. Choose a different path and run the launcher again.");
    }
    const nodeCommand = absolute
      ? windowsRelative.replaceAll("%", "%%")
      : "%~dp0" + windowsRelative;
    return (
      "@echo off\r\n" +
      '"' +
      nodeCommand +
      '" "%~dp0..\\app\\bin\\agent-hub.js" %*\r\n'
    );
  }
  const posixRelative = relative.split(/[\\/]/).join("/");
  const nodeCommand = absolute ? shellQuoteSingle(posixRelative) : '"$here/' + posixRelative + '"';
  return (
    "#!/bin/sh\n" +
    "set -eu\n" +
    'here=$(CDPATH= cd -P "$(dirname "$0")" && pwd)\n' +
    'exec ' +
    nodeCommand +
    ' "$here/../app/bin/agent-hub.js" "$@"\n'
  );
}

function writeBinWrapper(home, base, payload) {
  const binDir = path.join(base, "bin");
  const wrapperPath = path.join(binDir, process.platform === "win32" ? "agent-hub.cmd" : "agent-hub");
  assertSafePath(home, binDir, true);
  assertSafePath(home, wrapperPath, false);
  const content = Buffer.from(binWrapperContent(home, base, payload), "utf8");
  const existing = lstatOrNull(wrapperPath);
  if (existing && existing.isFile()) {
    let same = false;
    try {
      same = fs.readFileSync(wrapperPath).equals(content);
    } catch {}
    const executable = process.platform === "win32" || (existing.mode & 0o111) !== 0;
    if (same && executable) return false;
  }
  try {
    fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
  } catch (error) {
    throw translateWriteError(error, wrapperPath);
  }
  atomicWrite(home, wrapperPath, content, 0o755);
  return true;
}

function safeVersion(version) {
  return /^[A-Za-z0-9._+-]{1,64}$/.test(String(version)) ? String(version) : "unknown";
}

function sameFileOnDisk(firstPath, secondPath) {
  try {
    const first = fs.lstatSync(firstPath, { bigint: true });
    const second = fs.lstatSync(secondPath, { bigint: true });
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

function findPreviousFileHash(appDir, oldMarker, filePath) {
  if (!oldMarker) return undefined;
  if (Object.hasOwn(oldMarker.files, filePath)) return oldMarker.files[filePath];
  const lower = filePath.toLowerCase();
  const target = fileTarget(appDir, filePath);
  for (const [oldPath, sha] of Object.entries(oldMarker.files)) {
    if (oldPath.toLowerCase() === lower && sameFileOnDisk(target, fileTarget(appDir, oldPath))) {
      return sha;
    }
  }
  return undefined;
}

function processPayloadFile(home, appDir, payload, oldMarker, file) {
  const target = fileTarget(appDir, file.path);
  assertSafePath(home, path.dirname(target), true);
  assertSafePath(home, target, false);
  const stat = lstatOrNull(target);
  if (!stat) {
    atomicWrite(home, target, file.bytes, 0o644);
    return null;
  }
  if (isLink(target))
    fail("The Agent Hub folder contains a link. Remove the link and run the launcher again.");
  if (!stat.isFile())
    fail("The Agent Hub folder has an unexpected entry. Move it aside and run the launcher again.");
  let current;
  try {
    current = fs.readFileSync(target);
  } catch (error) {
    throw translateWriteError(error, target);
  }
  const currentSha = hashBytes(current);
  if (currentSha === file.sha256) return null;
  const oldSha = findPreviousFileHash(appDir, oldMarker, file.path);
  const userModified = oldSha === undefined ? true : currentSha !== oldSha;
  if (isCustomizablePath(file.path)) {
    if (userModified) {
      if (oldSha === file.sha256) return null;
      const newTarget = target + ".new";
      assertSafePath(home, newTarget, false);
      const newStat = lstatOrNull(newTarget);
      if (newStat && (isLink(newTarget) || !newStat.isFile()))
        fail("The Agent Hub folder has an unexpected entry. Move it aside and run the launcher again.");
      atomicWrite(home, newTarget, file.bytes, 0o644);
      return `Kept your modified ${file.path} and saved the new version as ${file.path}.new.`;
    }
  }
  let backupMessage = null;
  if (userModified && oldMarker) {
    const oldVersion = safeVersion(oldMarker.previousVersion ?? oldMarker.version);
    const relativeBackup = "local/replaced/" + oldVersion + "/" + file.path;
    const backupTarget = fileTarget(appDir, relativeBackup);
    assertSafePath(home, path.dirname(backupTarget), true);
    assertSafePath(home, backupTarget, false);
    const backupStat = lstatOrNull(backupTarget);
    if (backupStat && (isLink(backupTarget) || !backupStat.isFile()))
      fail("The Agent Hub folder has an unexpected entry. Move it aside and run the launcher again.");
    atomicWrite(home, backupTarget, current, 0o644);
    backupMessage = `Saved your modified ${file.path} to ${relativeBackup} before updating it.`;
  }
  const mode = stat.mode & 0o777;
  atomicWrite(home, target, file.bytes, mode || 0o644);
  return backupMessage;
}

function deleteOldFile(home, appDir, oldMarker, relativePath) {
  const target = fileTarget(appDir, relativePath);
  assertSafePath(home, path.dirname(target), true);
  assertSafePath(home, target, false);
  const stat = lstatOrNull(target);
  if (!stat) return null;
  if (isLink(target))
    fail("The Agent Hub folder contains a link. Remove the link and run the launcher again.");
  if (!stat.isFile())
    fail("The Agent Hub folder has an unexpected entry. Move it aside and run the launcher again.");
  let backupMessage = null;
  const oldSha = Object.hasOwn(oldMarker.files, relativePath) ? oldMarker.files[relativePath] : undefined;
  if (oldSha !== undefined) {
    let current;
    try {
      current = fs.readFileSync(target);
    } catch (error) {
      throw translateWriteError(error, target);
    }
    if (hashBytes(current) !== oldSha) {
      const oldVersion = safeVersion(oldMarker.previousVersion ?? oldMarker.version);
      const relativeBackup = "local/replaced/" + oldVersion + "/" + relativePath;
      const backupTarget = fileTarget(appDir, relativeBackup);
      assertSafePath(home, path.dirname(backupTarget), true);
      assertSafePath(home, backupTarget, false);
      const backupStat = lstatOrNull(backupTarget);
      if (backupStat && (isLink(backupTarget) || !backupStat.isFile()))
        fail("The Agent Hub folder has an unexpected entry. Move it aside and run the launcher again.");
      atomicWrite(home, backupTarget, current, 0o644);
      backupMessage = `Saved your modified ${relativePath} to ${relativeBackup} before removing it.`;
    }
  }
  try {
    unlinkWithRetry(target);
  } catch (error) {
    throw translateWriteError(error, target);
  }
  return backupMessage;
}

function installPayload(home, base, payload, oldMarker) {
  const appDir = path.join(base, "app");
  const markerPath = path.join(appDir, markerFileName);
  assertSafePath(home, appDir, true);
  assertSafePath(home, markerPath, false);
  try {
    fs.mkdirSync(appDir, { recursive: true, mode: 0o755 });
  } catch (error) {
    throw translateWriteError(error, markerPath);
  }
  if (
    oldMarker &&
    oldMarker.status === "complete" &&
    oldMarker.id === payload.id &&
    sameCompleteFiles(oldMarker, payload) &&
    filesIntact(home, appDir, payload)
  ) {
    writeBinWrapper(home, base, payload);
    return;
  }
  if (oldMarker && oldMarker.status === "complete" && installedIsNewer(oldMarker, payload)) {
    process.stdout.write(
      "Agent Hub " +
        oldMarker.version +
        " is already installed and newer than this launcher; keeping it.\n",
    );
    return;
  }
  for (const file of payload.files) {
    const target = fileTarget(appDir, file.path);
    assertSafePath(home, path.dirname(target), true);
    assertSafePath(home, target, false);
  }
  if (oldMarker) {
    for (const relativePath of Object.keys(oldMarker.files)) {
      if (payload.fileMap.has(relativePath)) continue;
      const target = fileTarget(appDir, relativePath);
      assertSafePath(home, path.dirname(target), true);
      assertSafePath(home, target, false);
    }
  }
  assertSafePath(home, path.join(appDir, "local"), true);
  assertSafePath(home, path.join(base, "bin"), true);
  assertSafePath(
    home,
    path.join(base, "bin", process.platform === "win32" ? "agent-hub.cmd" : "agent-hub"),
    false,
  );
  const installingFiles = {};
  if (oldMarker) Object.assign(installingFiles, oldMarker.files);
  for (const file of payload.files) {
    if (!Object.hasOwn(installingFiles, file.path)) installingFiles[file.path] = file.sha256;
  }
  writeMarker(home, markerPath, {
    schema: supportedSchema,
    id: payload.id,
    version: payload.version,
    ...(oldMarker ? { previousVersion: oldMarker.previousVersion ?? oldMarker.version } : {}),
    commit: payload.commit,
    builtAt: payload.builtAt,
    status: "installing",
    files: installingFiles,
  });
  for (const file of payload.files) {
    const message = processPayloadFile(home, appDir, payload, oldMarker, file);
    if (message) process.stdout.write(message + "\n");
  }
  if (oldMarker) {
    // Only skip removing an old path when a case-only rename points to the same file on disk.
    const currentByLower = new Map(payload.files.map((file) => [file.path.toLowerCase(), file.path]));
    for (const relativePath of Object.keys(oldMarker.files)) {
      if (payload.fileMap.has(relativePath)) continue;
      const renamed = currentByLower.get(relativePath.toLowerCase());
      if (renamed && sameFileOnDisk(fileTarget(appDir, relativePath), fileTarget(appDir, renamed))) {
        continue;
      }
      const message = deleteOldFile(home, appDir, oldMarker, relativePath);
      if (message) process.stdout.write(message + "\n");
    }
  }
  writeBinWrapper(home, base, payload);
  writeMarker(home, markerPath, {
    schema: supportedSchema,
    id: payload.id,
    version: payload.version,
    commit: payload.commit,
    builtAt: payload.builtAt,
    status: "complete",
    files: filesMap(payload),
  });
}

function readAppState(home, appDir) {
  const markerPath = path.join(appDir, markerFileName);
  const stat = lstatOrNull(appDir);
  if (!stat) return null;
  if (isLink(appDir))
    fail("The Agent Hub app folder is a link. Remove the link and run the launcher again.");
  if (!stat.isDirectory())
    fail("The Agent Hub app path is a file. Move it aside and run the launcher again.");
  let entries;
  try {
    entries = fs.readdirSync(appDir);
  } catch (error) {
    throw translateWriteError(error, appDir);
  }
  if (entries.length === 0) return null;
  // A first marker write that stopped before its rename leaves only its own temporary file.
  const isOwnTemp = (name) => markerTempPattern.test(name) && lstatOrNull(path.join(appDir, name))?.isFile();
  if (entries.every(isOwnTemp)) {
    for (const name of entries) {
      try {
        unlinkWithRetry(path.join(appDir, name));
      } catch {} // It does no harm there.
    }
    return null;
  }
  const markerStat = lstatOrNull(markerPath);
  if (!markerStat)
    fail(
      "The Agent Hub app folder has files but no installation record. Move the app folder aside and run the launcher again.",
    );
  return readMarker(markerPath);
}

async function main() {
  const { payloadPath } = parseArguments(process.argv.slice(2));
  const payload = readPayload(payloadPath);
  const home = resolveHome();
  const base = path.join(home, ".agent-hub");
  const appDir = path.join(base, "app");
  assertSafePath(home, base, true);
  assertSafePath(home, appDir, true);
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw translateWriteError(error, base);
  }
  assertSafePath(home, base, true);
  const release = acquireLock(home, base);
  try {
    const oldMarker = readAppState(home, appDir);
    installPayload(home, base, payload, oldMarker);
  } finally {
    release();
  }
}

try {
  await main();
} catch (error) {
  const message =
    error instanceof InstallError
      ? error.message
      : "Agent Hub could not be installed. Check folder permissions and free disk space, then run the launcher again.";
  process.stderr.write(message.replace(/\s+/g, " ").trim() + "\n");
  process.exitCode = 1;
}
