// Checkpoints for undo: scan a project folder, copy readable files into a content-addressed blob
// store, then compare the second scan with the first. Nothing here may throw into a call, so every
// failure becomes a state with a reason instead.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createIgnoreChecker, isIgnored, readGitignore } from "../file-index.js";
import { isSensitiveFileName, isWithinRoot, normalizeForCompare } from "../gemini-files.js";
import { isPlainObject, writeJsonFile } from "../harness-hub/protocol.js";
import { canonical } from "../locks.js";
import { historyPaths } from "./settings.js";

export const CHECKPOINT_LIMITS = Object.freeze({
  maxFiles: 20000,
  maxBytes: 500 * 1024 * 1024,
  maxHashBytes: 5 * 1024 * 1024,
});

const CHUNK = 64 * 1024;
const CACHE_TRUST_MS = 2000;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
const BUSY = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);
// What the hub itself writes when its state folder is the project, or a folder above it, as in a checkout.
const STATE_FOLDERS = ["local", "locks", "logs", "run", "temporary"];

function fsWith(override) {
  return override ? { ...fs, ...override } : fs;
}

function errorText(error) {
  return String(error?.message ?? error);
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function blobPath(blobsDir, hash) {
  return join(blobsDir, hash.slice(0, 2), hash);
}

function cleanRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 4096) return undefined;
  if (relPath.startsWith("/")) return undefined;
  // Elsewhere both are ordinary characters of a file name.
  if (process.platform === "win32" && (relPath.includes("\\") || /^[a-zA-Z]:/.test(relPath))) return undefined;
  const segments = relPath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  return segments;
}

function realFolder(fsx, folder) {
  const absolute = resolve(folder);
  try {
    const real = fsx.realpathSync.native ? fsx.realpathSync.native(absolute) : fsx.realpathSync(absolute);
    if (fsx.statSync(real).isDirectory()) return { ok: true, path: real };
  } catch {
    // fall through to the short reason below
  }
  return { ok: false, reason: `Folder is not an accessible folder: ${folder}` };
}

function insidePath(rootAbs, candidate) {
  const rel = relative(normalizeForCompare(rootAbs), normalizeForCompare(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** One key for all spellings that Windows and macOS take for the same name. */
function foldName(relPath) {
  return relPath.normalize("NFC").toLowerCase();
}

/**
 * Whether the real path of something that is no link itself is still this path. Its case may differ: Windows and macOS
 * find a file under any, and tell the one on disk.
 */
function isSamePath(real, path) {
  return foldName(real) === foldName(path);
}

// Read a regular file without following links, up to maxBytes, hashing what was read.
function readBytes(fsx, fullPath, maxBytes) {
  let fd;
  try {
    fd = fsx.openSync(fullPath, READ_FLAGS);
    const stat = fsx.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
    if (stat.size > maxBytes) return { ok: false, reason: "file is too large", tooLarge: true };
    const chunks = [];
    const buf = Buffer.allocUnsafe(CHUNK);
    let offset = 0;
    for (;;) {
      const n = fsx.readSync(fd, buf, 0, CHUNK, offset);
      if (n <= 0) break;
      offset += n;
      if (offset > maxBytes) return { ok: false, reason: "file is too large", tooLarge: true };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const data = Buffer.concat(chunks, offset);
    return { ok: true, data, hash: sha256(data), size: offset };
  } catch (error) {
    return { ok: false, reason: error?.code === "ELOOP" ? "link" : `could not read (${error?.code ?? errorText(error)})` };
  } finally {
    if (fd !== undefined) {
      try { fsx.closeSync(fd); } catch { /* the read result or error already matters more */ }
    }
  }
}

function hashFile(fsx, fullPath, maxBytes) {
  const read = readBytes(fsx, fullPath, maxBytes);
  if (!read.ok) return read;
  return { ok: true, hash: read.hash, size: read.size };
}

function cacheFileFor(paths, folderKey) {
  return join(paths.cache, `${sha256(folderKey)}.json`);
}

function folderKeyFor(folder) {
  return process.platform === "win32" ? normalizeForCompare(folder) : resolve(folder);
}

function readCache(paths, folderKey) {
  const file = cacheFileFor(paths, folderKey);
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isPlainObject(saved) && saved.v === 1 && saved.folder === folderKey && isPlainObject(saved.files)) {
      return { v: 1, folder: folderKey, files: saved.files };
    }
  } catch {
    // A missing or damaged cache only costs time.
  }
  return { v: 1, folder: folderKey, files: {} };
}

function saveCache(paths, cache) {
  try {
    writeJsonFile(cacheFileFor(paths, cache.folder), cache);
  } catch {
    // The cache is an optimization; a failed write must never break a call.
  }
}

/**
 * Walk `folder` without following links or junctions, honouring .gitignore and skipping .git,
 * node_modules and the hub state folder. Files with sensitive names or above the hash limit are
 * listed with a reason but never read. `skipped` names what is there but was left out, `folders` what was visited.
 */
export function scanFolder(folder, options = {}) {
  const { limits = {}, cache, stateDir, fs: fsOverride, now = Date.now } = options;
  const fsx = fsWith(fsOverride);
  const maxFiles = Number.isInteger(limits.maxFiles) && limits.maxFiles >= 0 ? limits.maxFiles : CHECKPOINT_LIMITS.maxFiles;
  const maxBytes = Number.isFinite(limits.maxBytes) && limits.maxBytes >= 0 ? limits.maxBytes : CHECKPOINT_LIMITS.maxBytes;
  const maxHashBytes = Number.isFinite(limits.maxHashBytes) && limits.maxHashBytes >= 0
    ? limits.maxHashBytes : CHECKPOINT_LIMITS.maxHashBytes;
  const root = realFolder(fsx, folder);
  if (!root.ok) return { files: new Map(), complete: false, reason: root.reason, tooLarge: false, skipped: new Set() };
  const scanStart = now();
  // canonical() resolves a short 8.3 name of the state folder to the same long form as root.path.
  const stateAbs = typeof stateDir === "string" && stateDir ? canonical(stateDir) : undefined;
  const ownFolders = new Set((!stateAbs ? [] : insidePath(stateAbs, root.path) ? STATE_FOLDERS.map((name) => join(stateAbs, name)) : [stateAbs])
    .map(normalizeForCompare));
  const files = new Map();
  const skipped = new Set();
  const folders = new Set();
  const cacheFiles = {};
  const previous = isPlainObject(cache?.files) ? cache.files : {};
  let complete = true;
  let tooLarge = false;
  let reason;
  let stop = false;
  let totalBytes = 0;

  function noteIgnoreError(relDir) {
    if (complete) {
      complete = false;
      reason = `Could not read .gitignore in ${relDir || "."}`;
    }
    return undefined;
  }

  function loadChecker(dirFull, relDir) {
    let content;
    try {
      content = readGitignore(dirFull, relDir);
    } catch (error) {
      return { error: errorText(error) };
    }
    if (content === null) return {};
    try {
      return { checker: createIgnoreChecker(content, relDir) };
    } catch (error) {
      return { error: errorText(error) };
    }
  }

  function visit(dirFull, relDir, checkers) {
    if (stop) return;
    let names;
    try {
      names = fsx.readdirSync(dirFull).sort();
    } catch (error) {
      complete = false;
      reason = `Could not read folder ${relDir || "."}: ${error?.code ?? errorText(error)}`;
      stop = true;
      return;
    }
    let active = checkers;
    const loaded = loadChecker(dirFull, relDir);
    if (loaded.error) {
      noteIgnoreError(relDir);
    } else if (loaded.checker) {
      active = [...checkers, { base: relDir, checker: loaded.checker }];
    }
    for (const name of names) {
      if (stop) return;
      if (name === ".git" || name === "node_modules") continue;
      const full = join(dirFull, name);
      let stat;
      const relPath = relDir ? `${relDir}/${name}` : name;
      try {
        stat = fsx.lstatSync(full);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        // Left out silently, the file would look new in the second scan, and undo would remove it.
        complete = false;
        reason = `Could not look at ${relPath}: ${error?.code ?? errorText(error)}`;
        stop = true;
        return;
      }
      const isDir = stat.isDirectory();
      const isFile = stat.isFile();
      if (stat.isSymbolicLink() || (!isDir && !isFile)) {
        skipped.add(relPath);
        continue;
      }
      if (isDir && ownFolders.has(normalizeForCompare(full))) continue;
      let ignored = false;
      try {
        ignored = isIgnored(relPath, isDir, active);
      } catch (error) {
        complete = false;
        reason = `Could not match .gitignore for ${relPath}: ${errorText(error)}`;
        stop = true;
        return;
      }
      if (ignored) {
        skipped.add(relPath);
        continue;
      }
      if (isDir) {
        folders.add(relPath);
        visit(full, relPath, active);
        continue;
      }
      if (files.size >= maxFiles) {
        complete = false;
        tooLarge = true;
        reason = `Folder has more than ${maxFiles} files`;
        stop = true;
        return;
      }
      totalBytes += stat.size;
      if (totalBytes > maxBytes) {
        complete = false;
        tooLarge = true;
        reason = `Folder is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`;
        stop = true;
        return;
      }
      const entry = { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777, hash: null };
      if (isSensitiveFileName(name)) {
        entry.reason = "sensitive";
      } else if (stat.size > maxHashBytes) {
        entry.reason = "too_large";
      } else {
        const cached = previous[relPath];
        const trusted = isPlainObject(cached) && typeof cached.hash === "string"
          && cached.size === stat.size && Math.abs(cached.mtimeMs - stat.mtimeMs) < 1
          && scanStart - stat.mtimeMs >= CACHE_TRUST_MS;
        if (trusted) {
          entry.hash = cached.hash;
        } else {
          const hashed = hashFile(fsx, full, maxHashBytes);
          if (hashed.ok) entry.hash = hashed.hash;
          else entry.reason = hashed.reason;
        }
      }
      files.set(relPath, entry);
      if (entry.hash) cacheFiles[relPath] = { size: entry.size, mtimeMs: entry.mtimeMs, hash: entry.hash };
    }
  }

  try {
    visit(root.path, "", []);
  } catch (error) {
    return { files: new Map(), complete: false, reason: `Could not scan folder: ${errorText(error)}`, tooLarge: false, skipped };
  }
  const folderKey = folderKeyFor(root.path);
  return {
    files,
    complete,
    reason,
    tooLarge,
    skipped,
    folders,
    cache: { v: 1, folder: folderKey, files: cacheFiles },
  };
}

/** A copy that is already there. Its time is renewed, because clean-up removes old copies that no run uses yet. */
function hasBlob(fsx, target) {
  try {
    const time = new Date();
    fsx.utimesSync(target, time, time);
    return true;
  } catch {
    return false; // the copy that follows reports what is wrong
  }
}

/** The same names in the form that wasSkipped and the search for new folders compare. */
function foldedNames(names) {
  return new Set([...(names ?? [])].map(foldName));
}

function wasSkipped(foldedSkipped, name) {
  if (!foldedSkipped.size) return false;
  const relPath = foldName(name);
  for (let end = relPath.indexOf("/"); end !== -1; end = relPath.indexOf("/", end + 1)) {
    if (foldedSkipped.has(relPath.slice(0, end))) return true;
  }
  return foldedSkipped.has(relPath);
}

function sameFile(fsx, first, second) {
  try {
    const a = fsx.lstatSync(first, { bigint: true });
    const b = fsx.lstatSync(second, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false; // the old name is really gone
  }
}

/**
 * New name -> old name of each file that differs only in upper and lower case, in its own name or in a folder's. Where
 * the disk ignores case both are one file: seen as one removed and one added file, undo would delete it.
 */
function caseRenames(fsx, folder, before, after) {
  const gone = new Map();
  for (const relPath of before.keys()) if (!after.has(relPath)) gone.set(foldName(relPath), relPath);
  const renames = new Map();
  if (!gone.size) return renames;
  for (const relPath of after.keys()) {
    const from = before.has(relPath) ? undefined : gone.get(foldName(relPath));
    if (from !== undefined && sameFile(fsx, join(folder, ...from.split("/")), join(folder, ...relPath.split("/")))) renames.set(relPath, from);
  }
  return renames;
}

function storeBlobData(fsx, blobsDir, hash, data, maxHashBytes) {
  const target = blobPath(blobsDir, hash);
  if (hasBlob(fsx, target)) return { ok: true };
  const dir = dirname(target);
  const temp = join(dir, `.${hash}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fsx.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fsx.writeFileSync(temp, data, { mode: 0o600 });
    const copied = readBytes(fsx, temp, maxHashBytes);
    if (!copied.ok || copied.hash !== hash) return { ok: false, reason: "copied content does not match its hash" };
    try {
      fsx.renameSync(temp, target);
    } catch (error) {
      if (BUSY.has(error?.code) && hasBlob(fsx, target)) return { ok: true };
      throw error;
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `could not store copy (${error?.code ?? errorText(error)})` };
  } finally {
    try { fsx.rmSync(temp, { force: true }); } catch { /* best effort, target may already exist */ }
  }
}

function copyFileToBlob(fsx, blobsDir, fullPath, expectedHash, maxHashBytes) {
  if (hasBlob(fsx, blobPath(blobsDir, expectedHash))) return { ok: true };
  const read = readBytes(fsx, fullPath, maxHashBytes);
  if (!read.ok) return { ok: false, reason: read.reason };
  if (read.hash !== expectedHash) return { ok: false, reason: "file changed while checkpointing" };
  return storeBlobData(fsx, blobsDir, expectedHash, read.data, maxHashBytes);
}

/**
 * Scan the folder and copy every readable file into the blob store. Returns a token for
 * finishCheckpoint. Never throws.
 */
export function beginCheckpoint({ stateDir, folder, limits, fs: fsOverride, now = Date.now } = {}) {
  const fsx = fsWith(fsOverride);
  const token = {
    stateDir, folder: resolve(folder ?? "."), state: "failed", reason: undefined, before: null, skipped: null, folders: null, cache: null,
    failedBlobs: new Map(),
  };
  try {
    const paths = historyPaths(stateDir);
    const root = realFolder(fsx, token.folder);
    if (!root.ok) {
      token.reason = root.reason;
      return token;
    }
    token.folder = root.path;
    const folderKey = folderKeyFor(root.path);
    const cache = readCache(paths, folderKey);
    const scan = scanFolder(root.path, { limits, cache, stateDir, fs: fsOverride, now });
    token.cache = scan.cache;
    if (scan.cache) saveCache(paths, scan.cache);
    if (!scan.complete) {
      token.state = scan.tooLarge ? "too_large" : "failed";
      token.reason = scan.reason ?? "Folder could not be scanned completely";
      return token;
    }
    token.before = scan.files;
    token.skipped = foldedNames(scan.skipped);
    token.folders = foldedNames(scan.folders);
    const maxHashBytes = Number.isFinite(limits?.maxHashBytes) ? limits.maxHashBytes : CHECKPOINT_LIMITS.maxHashBytes;
    for (const [relPath, entry] of scan.files) {
      if (!entry.hash) continue;
      const segments = relPath.split("/");
      const full = join(root.path, ...segments);
      const stored = copyFileToBlob(fsx, paths.blobs, full, entry.hash, maxHashBytes);
      if (!stored.ok) token.failedBlobs.set(relPath, stored.reason);
    }
    token.state = "ready";
    token.reason = token.failedBlobs.size ? `${token.failedBlobs.size} file(s) could not be copied for the checkpoint` : undefined;
    return token;
  } catch (error) {
    token.state = "failed";
    token.reason = `Checkpoint could not start: ${errorText(error)}`;
    return token;
  }
}

/**
 * Scan again, store the new content of changed files and return the changes covered by this
 * checkpoint. Never throws.
 */
export function finishCheckpoint(token, options = {}) {
  const failed = (state, reason) => ({ state, files: [], notCovered: [], reason });
  try {
    if (!isPlainObject(token)) return failed("failed", "Checkpoint token is missing.");
    if (token.state === "failed" || token.state === "too_large") {
      return failed(token.state, token.reason ?? "Checkpoint is not usable.");
    }
    if (!(token.before instanceof Map)) return failed("failed", "Checkpoint has no starting scan.");
    const fsx = fsWith(options.fs);
    const paths = historyPaths(token.stateDir);
    const now = options.now ?? Date.now;
    const folderKey = folderKeyFor(token.folder);
    const cache = isPlainObject(token.cache) ? token.cache : readCache(paths, folderKey);
    const scan = scanFolder(token.folder, { cache, stateDir: token.stateDir, fs: options.fs, now });
    if (scan.cache) saveCache(paths, scan.cache);
    if (!scan.complete) {
      return failed(scan.tooLarge ? "too_large" : "failed", scan.reason ?? "Folder could not be scanned completely");
    }
    const maxHashBytes = CHECKPOINT_LIMITS.maxHashBytes;
    const files = [];
    const notCovered = [];
    const newFolders = new Set();
    const skippedNow = foldedNames(scan.skipped);
    const renames = caseRenames(fsx, token.folder, token.before, scan.files);
    const pathsUnion = new Set([...token.before.keys(), ...scan.files.keys()]);
    for (const oldName of renames.values()) pathsUnion.delete(oldName);
    for (const relPath of [...pathsUnion].sort()) {
      const from = renames.get(relPath);
      const nameBefore = from ?? relPath;
      const before = token.before.get(nameBefore);
      let after = scan.files.get(relPath);
      const segments = relPath.split("/");
      // The run can change .gitignore. A file that was there before is not new because it is no longer ignored,
      // and one that is ignored now is not gone.
      if (!before && wasSkipped(token.skipped, relPath)) {
        notCovered.push(relPath);
        continue;
      }
      if (before && !after && wasSkipped(skippedNow, relPath)) {
        const disk = inspectDisk(fsx, token.folder, segments);
        if (disk.state !== "missing") {
          if (disk.state !== "file" || !disk.hash || !before.hash) {
            notCovered.push(relPath);
            continue;
          }
          after = disk;
        }
      }
      let kind;
      if (before && !after) kind = "deleted";
      else if (!before && after) kind = "added";
      else if (before && after) {
        if (before.hash && after.hash) {
          if (before.hash === after.hash && from === undefined) continue;
          kind = "changed";
        } else if (!before.hash && !after.hash) {
          const same = from === undefined && before.size === after.size && Math.abs(before.mtimeMs - after.mtimeMs) < 1
            && (before.reason ?? "") === (after.reason ?? "");
          if (same) continue;
          notCovered.push(relPath);
          continue;
        } else {
          notCovered.push(relPath);
          continue;
        }
      } else {
        continue;
      }
      const full = join(token.folder, ...segments);
      if (kind === "added") {
        if (!after.hash) {
          notCovered.push(relPath);
          continue;
        }
        const stored = copyFileToBlob(fsx, paths.blobs, full, after.hash, maxHashBytes);
        if (!stored.ok) {
          notCovered.push(relPath);
          continue;
        }
        files.push({ path: relPath, kind, before: null, after: after.hash, sizeBefore: 0, sizeAfter: after.size, mode: after.mode });
        for (let end = relPath.indexOf("/"); end !== -1; end = relPath.indexOf("/", end + 1)) {
          if (!token.folders?.has(foldName(relPath.slice(0, end)))) newFolders.add(relPath.slice(0, end));
        }
      } else if (kind === "deleted") {
        if (!before.hash || token.failedBlobs?.has(relPath) || !fsx.existsSync(blobPath(paths.blobs, before.hash))) {
          notCovered.push(relPath);
          continue;
        }
        files.push({ path: relPath, kind, before: before.hash, after: null, sizeBefore: before.size, sizeAfter: 0, mode: before.mode });
      } else {
        if (!before.hash || !after.hash || token.failedBlobs?.has(nameBefore)
          || !fsx.existsSync(blobPath(paths.blobs, before.hash))) {
          notCovered.push(relPath);
          continue;
        }
        const stored = copyFileToBlob(fsx, paths.blobs, full, after.hash, maxHashBytes);
        if (!stored.ok) {
          notCovered.push(relPath);
          continue;
        }
        files.push({
          path: relPath, ...(from === undefined ? {} : { from }), kind, before: before.hash, after: after.hash,
          sizeBefore: before.size, sizeAfter: after.size, mode: after.mode,
        });
      }
    }
    return {
      state: "ready",
      files,
      notCovered,
      newFolders: [...newFolders],
      reason: notCovered.length ? `${notCovered.length} changed file(s) could not be copied` : undefined,
    };
  } catch (error) {
    return failed("failed", `Checkpoint could not finish: ${errorText(error)}`);
  }
}

function inspectDisk(fsx, folderReal, segments) {
  let current = folderReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]);
    let stat;
    try {
      stat = fsx.lstatSync(current);
    } catch (error) {
      if (error?.code === "ENOENT") return { state: "missing" };
      return { state: "error", reason: `Could not inspect ${segments.slice(0, i + 1).join("/")}` };
    }
    if (stat.isSymbolicLink()) return { state: "error", reason: "A parent folder is a link" };
    if (!stat.isDirectory()) return { state: "error", reason: "A parent path is not a folder" };
    try {
      const real = fsx.realpathSync.native ? fsx.realpathSync.native(current) : fsx.realpathSync(current);
      if (!isWithinRoot(folderReal, real) || !isSamePath(real, current)) {
        return { state: "error", reason: "A parent folder is a link or leaves the folder" };
      }
    } catch {
      return { state: "error", reason: "Could not resolve a parent folder" };
    }
  }
  const target = join(current, segments[segments.length - 1]);
  let stat;
  try {
    stat = fsx.lstatSync(target);
  } catch (error) {
    if (error?.code === "ENOENT") return { state: "missing", target };
    return { state: "error", target, reason: "Could not inspect file" };
  }
  if (stat.isSymbolicLink()) return { state: "error", target, reason: "Path is now a link" };
  if (stat.isDirectory()) return { state: "directory", target, reason: "Path is now a folder" };
  if (!stat.isFile()) return { state: "error", target, reason: "Path is not a regular file" };
  try {
    const real = fsx.realpathSync.native ? fsx.realpathSync.native(target) : fsx.realpathSync(target);
    if (!isWithinRoot(folderReal, real) || !isSamePath(real, target)) {
      return { state: "error", target, reason: "Path is a link or leaves the folder" };
    }
  } catch {
    return { state: "error", target, reason: "Could not resolve the file" };
  }
  const hashed = hashFile(fsx, target, CHECKPOINT_LIMITS.maxHashBytes);
  return {
    state: "file",
    target,
    hash: hashed.ok ? hashed.hash : null,
    size: stat.size,
    mode: stat.mode & 0o777,
    reason: hashed.ok ? undefined : "File could not be read or is too large",
  };
}

/** Whether every part of the path is written on disk exactly like this. */
function hasExactName(fsx, folderReal, segments) {
  try {
    return segments.every((segment, index) => fsx.readdirSync(join(folderReal, ...segments.slice(0, index))).includes(segment));
  } catch {
    return false;
  }
}

/** The name before the run, when only its upper and lower case changed. */
function nameToRestore(change) {
  const segments = change?.from === undefined ? undefined : cleanRelPath(change.from);
  return segments && change.kind === "changed" && foldName(change.from) === foldName(change.path) ? segments : undefined;
}

function planItem(fsx, folderReal, change) {
  const segments = cleanRelPath(change?.path);
  const oldName = nameToRestore(change);
  if (!segments || (change?.from !== undefined && !oldName)) return { ...change, action: "conflict", reason: "Path is not a safe relative path" };
  const disk = inspectDisk(fsx, folderReal, segments);
  const conflict = (reason) => ({ ...change, action: "conflict", reason });
  if (disk.state === "error") return conflict(disk.reason);
  if (disk.state === "directory") return conflict("Path is now a folder");
  if (change.kind === "added") {
    if (disk.state === "missing") return { ...change, action: "nothing" };
    if (disk.state === "file" && disk.hash && disk.hash === change.after) return { ...change, action: "remove" };
    return conflict("The added file changed since the run");
  }
  if (change.kind === "deleted") {
    if (disk.state === "missing") return { ...change, action: "recreate" };
    if (disk.state === "file" && disk.hash && disk.hash === change.before) return { ...change, action: "nothing" };
    return conflict("The deleted file changed since the run");
  }
  if (change.kind === "changed") {
    if (oldName && disk.state === "file" && disk.hash && disk.hash === change.before) {
      return { ...change, action: hasExactName(fsx, folderReal, oldName) ? "nothing" : "restore" };
    }
    if (disk.state === "file" && disk.hash && disk.hash === change.after) return { ...change, action: "restore" };
    if (disk.state === "file" && disk.hash && disk.hash === change.before) return { ...change, action: "nothing" };
    return conflict("The file changed since the run");
  }
  return conflict("Unknown change kind");
}

/** What undoing each file of a run would do, computed from what is on disk now. */
export function planUndo(run, { folder } = {}) {
  const checkpoint = run?.checkpoint;
  if (!isPlainObject(checkpoint) || checkpoint.state !== "ready") {
    const state = checkpoint?.state;
    return {
      ok: false,
      folder: folder ?? run?.folder,
      items: [],
      reason: state ? `Checkpoint is ${state}, so it cannot be undone.` : "This run has no checkpoint.",
    };
  }
  const folderPath = folder ?? run?.folder;
  if (typeof folderPath !== "string" || !folderPath) {
    return { ok: false, folder: folderPath, items: [], reason: "The run has no folder." };
  }
  if (!Array.isArray(checkpoint.files)) return { ok: false, folder: folderPath, items: [], reason: "Checkpoint has no file list." };
  const fsx = fsWith(undefined);
  const root = realFolder(fsx, folderPath);
  const folderReal = root.ok ? root.path : resolve(folderPath);
  const items = checkpoint.files.map((change) => planItem(fsx, folderReal, change));
  return { ok: true, folder: folderPath, folderReal, items };
}

function renameReplacing(fsx, temp, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fsx.renameSync(temp, target);
      return;
    } catch (error) {
      if (!BUSY.has(error?.code) || attempt >= 10) throw error;
      // Windows reports a file another program holds open as EPERM/EBUSY for a moment.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch { /* best effort */ }
    }
  }
}

function ensureParents(fsx, folderReal, segments) {
  let current = folderReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]);
    let stat;
    try {
      stat = fsx.lstatSync(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      try {
        fsx.mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (mkdirError?.code !== "EEXIST") throw mkdirError;
      }
      stat = fsx.lstatSync(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("A parent path is not a plain folder");
    const real = fsx.realpathSync.native ? fsx.realpathSync.native(current) : fsx.realpathSync(current);
    if (!isWithinRoot(folderReal, real) || !isSamePath(real, current)) {
      throw new Error("Path leaves the folder");
    }
  }
}

function readBlob(fsx, blobsDir, hash) {
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: "Stored copy hash is invalid" };
  const read = readBytes(fsx, blobPath(blobsDir, hash), CHECKPOINT_LIMITS.maxHashBytes);
  if (!read.ok) return { ok: false, reason: "Stored copy is missing or unreadable" };
  if (read.hash !== hash) return { ok: false, reason: "Stored copy does not match its hash" };
  return read;
}

function preservePresent(fsx, blobsDir, disk) {
  if (disk.state !== "file") return { ok: true };
  if (!disk.hash) return { ok: false, reason: disk.reason ?? "The present file could not be preserved" };
  const read = readBytes(fsx, disk.target, CHECKPOINT_LIMITS.maxHashBytes);
  if (!read.ok) return { ok: false, reason: `The present file could not be preserved: ${read.reason}` };
  if (read.hash !== disk.hash) return { ok: false, reason: "The file changed while it was being preserved" };
  return storeBlobData(fsx, blobsDir, disk.hash, read.data, CHECKPOINT_LIMITS.maxHashBytes);
}

/** The hash of content that was on disk and belongs to no run: it exists only as a stored copy now. */
function replacedContent(disk, item) {
  return disk.state === "file" && disk.hash !== item.after ? { replaced: disk.hash } : {};
}

function removeEmptyCreatedFolders(fsx, folderReal, relPaths, newFolders) {
  // Only folders that the run made and that held a removed file; one that still holds anything is left alone.
  const made = new Set(Array.isArray(newFolders) ? newFolders : []);
  const candidates = new Set();
  for (const relPath of relPaths) {
    const segments = cleanRelPath(relPath);
    if (!segments) continue;
    for (let i = 1; i < segments.length; i += 1) {
      const folder = segments.slice(0, i).join("/");
      if (made.has(folder)) candidates.add(folder);
    }
  }
  const ordered = [...candidates].sort((a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a));
  for (const rel of ordered) {
    const full = join(folderReal, ...rel.split("/"));
    try {
      const stat = fsx.lstatSync(full);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (fsx.readdirSync(full).length === 0) {
        try { fsx.rmdirSync(full); } catch { /* not empty or already gone */ }
      }
    } catch {
      // missing folders need no cleanup
    }
  }
}

/** Rename the parts of a path whose case changed, from the outermost folder to the file. */
function renameBack(fsx, folderReal, segments, oldName) {
  for (const [index, name] of oldName.entries()) {
    if (segments[index] === name) continue;
    const parent = join(folderReal, ...oldName.slice(0, index));
    renameReplacing(fsx, join(parent, segments[index]), join(parent, name));
  }
}

/**
 * Undo the changes in `plan`. Every file is re-checked right before it is written, the present
 * content is stored as a blob first, and nothing outside the folder is touched. Never throws.
 */
export function applyUndo(run, plan, { stateDir, force = false, fs: fsOverride } = {}) {
  const results = [];
  const done = [];
  const left = [];
  const finish = (reason) => ({
    ok: left.length === 0 && !reason,
    results,
    done,
    left: [...left],
    reason,
  });
  try {
    if (!isPlainObject(plan) || !plan.ok) {
      return { ok: false, results: [], done: [], left: [], reason: plan?.reason ?? "Nothing to undo." };
    }
    const fsx = fsWith(fsOverride);
    const paths = historyPaths(stateDir);
    const folderPath = plan.folder ?? run?.folder;
    const root = realFolder(fsx, folderPath);
    if (!root.ok) return { ok: false, results: [], done: [], left: [], reason: root.reason };
    const folderReal = root.path;
    const items = Array.isArray(plan.items) ? plan.items : [];
    // Done last: the files of one folder are looked up under the name that the folder has now.
    const renames = [];
    let stopped = false;
    let failureReason;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const relPath = item?.path;
      if (stopped) {
        left.push(relPath);
        continue;
      }
      const segments = cleanRelPath(relPath);
      const oldName = nameToRestore(item);
      if (!segments || (item.from !== undefined && !oldName)) {
        results.push({ path: relPath, action: item.action, status: "skipped", reason: "Path is not a safe relative path" });
        left.push(relPath);
        continue;
      }
      if (item.action === "nothing") {
        results.push({ path: relPath, action: item.action, status: "skipped", reason: "Already as before" });
        continue;
      }
      const conflictSkip = (why) => {
        results.push({ path: relPath, action: item.action, status: "skipped", reason: why });
        left.push(relPath);
      };
      const fail = (why) => {
        results.push({ path: relPath, action: item.action, status: "failed", reason: why });
        left.push(relPath);
        stopped = true;
        failureReason = `Could not undo ${relPath}: ${why}`;
      };
      if (item.action === "conflict" && !force) {
        conflictSkip(item.reason ?? "File changed since the run");
        continue;
      }
      // With force, a conflict is resolved by performing the action the change kind asks for.
      const action = item.action === "conflict"
        ? (item.kind === "added" ? "remove" : item.kind === "deleted" ? "recreate" : "restore")
        : item.action;
      const conflictSkipForAction = (why) => {
        results.push({ path: relPath, action, status: "skipped", reason: why });
        left.push(relPath);
      };
      const disk = inspectDisk(fsx, folderReal, segments);
      if (disk.state === "directory" || disk.state === "error") {
        results.push({ path: relPath, action, status: "failed", reason: disk.reason ?? "Path cannot be replaced safely" });
        left.push(relPath);
        stopped = true;
        failureReason = `Could not undo ${relPath}: ${disk.reason ?? "Path cannot be replaced safely"}`;
        continue;
      }
      const target = join(folderReal, ...segments);
      if (action === "remove") {
        if (disk.state === "missing") {
          results.push({ path: relPath, action, status: "skipped", reason: "Already removed" });
          continue;
        }
        const matchesAfter = disk.hash && disk.hash === item.after;
        if (!matchesAfter && !force) {
          conflictSkipForAction("File changed between plan and apply");
          continue;
        }
        const preserved = preservePresent(fsx, paths.blobs, disk);
        if (!preserved.ok) {
          fail(preserved.reason);
          continue;
        }
        try {
          fsx.unlinkSync(target);
        } catch (error) {
          fail(`Could not remove file (${error?.code ?? errorText(error)})`);
          continue;
        }
        results.push({ path: relPath, action, status: "done", ...replacedContent(disk, item) });
        done.push(relPath);
        continue;
      }
      if (action === "restore" || action === "recreate") {
        const expected = action === "recreate" ? "missing" : "after";
        if (expected === "missing" && disk.state !== "missing" && !force) {
          conflictSkipForAction("A file appeared between plan and apply");
          continue;
        }
        if (expected === "after" && disk.state === "file" && disk.hash === item.before) {
          if (oldName) {
            const result = { path: relPath, action, status: "done" };
            results.push(result);
            renames.push({ segments, oldName, result });
          } else results.push({ path: relPath, action, status: "skipped", reason: "Already as before" });
          continue;
        }
        if (expected === "after" && disk.state !== "file" && !force) {
          conflictSkipForAction(disk.state === "missing" ? "File disappeared between plan and apply" : "File changed between plan and apply");
          continue;
        }
        if (expected === "after" && disk.state === "file" && disk.hash !== item.after && !force) {
          conflictSkipForAction("File changed between plan and apply");
          continue;
        }
        const preserved = preservePresent(fsx, paths.blobs, disk);
        if (!preserved.ok) {
          fail(preserved.reason);
          continue;
        }
        const old = readBlob(fsx, paths.blobs, item.before);
        if (!old.ok) {
          fail(old.reason);
          continue;
        }
        const temp = join(dirname(target), `.agent-hub-history.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
        try {
          ensureParents(fsx, folderReal, segments);
          fsx.writeFileSync(temp, old.data, { mode: item.mode ? item.mode & 0o777 : 0o600 });
          if (Number.isInteger(item.mode)) {
            try { fsx.chmodSync(temp, item.mode & 0o777); } catch { /* Windows ignores modes */ }
          }
          renameReplacing(fsx, temp, target);
        } catch (error) {
          try { fsx.rmSync(temp, { force: true }); } catch { /* keep the original failure */ }
          fail(`Could not write file (${error?.code ?? errorText(error)})`);
          continue;
        }
        const result = { path: relPath, action, status: "done", ...replacedContent(disk, item) };
        results.push(result);
        if (oldName) renames.push({ segments, oldName, result });
        else done.push(relPath);
        continue;
      }
      fail(`Unknown undo action: ${String(action)}`);
    }
    const removed = results.filter((result) => result.action === "remove" && result.status === "done").map((result) => result.path);
    removeEmptyCreatedFolders(fsx, folderReal, removed, run?.checkpoint?.newFolders);
    for (const { segments, oldName, result } of renames) {
      try {
        renameBack(fsx, folderReal, segments, oldName);
        done.push(result.path);
      } catch (error) {
        Object.assign(result, { status: "failed", reason: `Could not restore the name ${oldName.join("/")} (${error?.code ?? errorText(error)})` });
        left.push(result.path);
        failureReason ??= `Could not undo ${result.path}: ${result.reason}`;
      }
    }
    return finish(failureReason);
  } catch (error) {
    return {
      ok: false,
      results,
      done,
      left,
      reason: `Undo stopped: ${errorText(error)}`,
    };
  }
}
