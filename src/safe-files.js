// Looking at and replacing files in a user's folder without ever following a link or leaving the folder. Used by undo
// (src/history) and by landing (src/parts). `fsx` is node:fs, or a copy with some functions replaced in tests.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { isWithinRoot } from "./gemini-files.js";

const CHUNK = 64 * 1024;
// Windows opens another file under such a name: it drops dots and spaces at the end, and takes the rest for a stream or a device.
const NOT_ON_WINDOWS = /[<>:"|?*\\\u0000-\u001f]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
/** What Windows reports for a file that another program holds open. */
export const BUSY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

export function fsWith(override) {
  return override ? { ...fs, ...override } : fs;
}

export function errorText(error) {
  return String(error?.message ?? error);
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** The name git gives to file content. */
export function blobHash(data) {
  return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}

/** The parts of a relative path with "/", or undefined when it is not one that stays inside its folder. */
export function cleanRelPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 4096) return undefined;
  if (relPath.startsWith("/")) return undefined;
  const segments = relPath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  if (process.platform === "win32" && segments.some((segment) => NOT_ON_WINDOWS.test(segment))) return undefined;
  return segments;
}

export function realFolder(fsx, folder) {
  const absolute = resolve(folder);
  try {
    const real = fsx.realpathSync.native ? fsx.realpathSync.native(absolute) : fsx.realpathSync(absolute);
    if (fsx.statSync(real).isDirectory()) return { ok: true, path: real };
  } catch {
    // fall through to the short reason below
  }
  return { ok: false, reason: `Folder is not an accessible folder: ${folder}` };
}

/** A name as the most forgiving file system reads it: Windows drops dots and spaces at the end, macOS invisible characters. */
const looseName = (segment) => foldName(segment).replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu, "").replace(/[. ]+$/, "");

/** Whether a path leads into git's own folder, in any spelling that some system takes for it. */
export const isGitPath = (segments) => segments.some((segment) => looseName(segment) === ".git");

/** The same for the file in which git keeps the submodules. */
export const isGitModules = (segments) => segments.some((segment) => looseName(segment) === ".gitmodules");

/** One key for all spellings that Windows and macOS take for the same name. */
export function foldName(relPath) {
  return relPath.normalize("NFC").toLowerCase();
}

/**
 * Whether the real path of something that is no link itself is still this path. Its case may differ: Windows and macOS
 * find a file under any, and tell the one on disk.
 */
function isSamePath(real, path) {
  return foldName(real) === foldName(path);
}

/** Read a regular file without following links, up to maxBytes, with the hash of what was read. */
export function readBytes(fsx, fullPath, maxBytes, hashOf = sha256) {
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
    return { ok: true, data, hash: hashOf(data), size: offset };
  } catch (error) {
    return { ok: false, reason: error?.code === "ELOOP" ? "link" : `could not read (${error?.code ?? errorText(error)})` };
  } finally {
    if (fd !== undefined) {
      try { fsx.closeSync(fd); } catch { /* the read result or error already matters more */ }
    }
  }
}

/**
 * What is at a path of a folder: a "file" with its hash, "missing", a "directory", or an "error" with the reason. Every
 * folder on the way must be a plain one, so nothing outside the folder is ever looked at.
 */
export function inspectDisk(fsx, folderReal, segments, { maxBytes, hashOf = sha256 }) {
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
  const hashed = readBytes(fsx, target, maxBytes, hashOf);
  return {
    state: "file",
    target,
    hash: hashed.ok ? hashed.hash : null,
    size: stat.size,
    mode: stat.mode & 0o777,
    reason: hashed.ok ? undefined : "File could not be read or is too large",
  };
}

/** Rename over an existing file, waiting a moment for programs that hold it open. */
export function renameReplacing(fsx, temp, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fsx.renameSync(temp, target);
      return;
    } catch (error) {
      if (!BUSY_CODES.has(error?.code) || attempt >= 10) throw error;
      // Windows reports a file another program holds open as EPERM/EBUSY for a moment.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); } catch { /* best effort */ }
    }
  }
}

/** Create the missing folders above a path. Throws when one of them is a link or no folder. */
export function ensureParents(fsx, folderReal, segments, { mode = 0o700 } = {}) {
  let current = folderReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = join(current, segments[i]);
    let stat;
    try {
      stat = fsx.lstatSync(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      try {
        fsx.mkdirSync(current, { mode });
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
