import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { LOCK_MAX_AGE_MS, isAlive } from "../locks.js";
import { isDeepStrictEqual } from "node:util";
import { git, packageIdentity } from "./source.js";
import { root, hash } from "./platform.js";

const UNFINISHED_LOCK_MS = 5000;

export function checkPath(file) {
  let path = resolve(file);
  while (true) {
    try {
      const st = fs.lstatSync(path);
      if (
        st.isSymbolicLink() ||
        (path === resolve(file) ? !st.isFile() || st.nlink !== 1 : !st.isDirectory())
      )
        throw new Error("Refusing linked or non-regular path: " + basename(path));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    if (dirname(path) === path) break;
    path = dirname(path);
  }
}
export function read(file) {
  checkPath(file);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
export function isUtf8File(file) {
  checkPath(file);
  return isUtf8(fs.readFileSync(file));
}
/** Writes a file in one step. When this throws, the file is as it was. */
export function atomic(file, data, expected = undefined) {
  checkPath(file);
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    const fd = fs.openSync(tmp, "wx", fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (expected !== undefined && read(file) !== expected)
      throw new Error("File changed during update: " + basename(file));
    retryWhileInUse(() => fs.renameSync(tmp, file));
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // In use right now. The first error says more than this one.
    }
    throw error;
  }
}
/** Windows refuses to replace or remove a file while another program, such as a virus scanner, has it open. */
function retryWhileInUse(change) {
  for (let n = 0; ; n++) {
    try {
      return change();
    } catch (e) {
      if (n >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (n + 1));
    }
  }
}
/** The program that holds the lock is still at work. A crash or a full disk can leave an empty lock, or a number that is in use again. */
function isLockHeld(path, owner) {
  const ageMs = Date.now() - (fs.statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  try {
    return isAlive(JSON.parse(owner).pid) && ageMs < LOCK_MAX_AGE_MS;
  } catch {
    return ageMs < UNFINISHED_LOCK_MS; // just being written
  }
}
function validateLockFile(file) {
  if (typeof file !== "string" || !/^[a-z0-9._-]+\.lock$/i.test(file)) {
    throw new Error("Invalid manager lock file name.");
  }
}
export function isLocked(dir, file = "manager.lock") {
  validateLockFile(file);
  const path = join(dir, file);
  checkPath(path);
  const owner = read(path);
  return owner !== null && isLockHeld(path, owner);
}
export function lock(dir, file = "manager.lock") {
  validateLockFile(file);
  const path = join(dir, file);
  checkPath(path);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const value = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  for (let n = 0; n < 2; n++) {
    try {
      fs.writeFileSync(path, value, { flag: "wx", mode: 0o600 });
      return () => {
        if (read(path) === value) retryWhileInUse(() => fs.unlinkSync(path));
      };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const owner = read(path);
      if (owner === null) continue; // released since
      if (isLockHeld(path, owner)) break;
      if (read(path) === owner) retryWhileInUse(() => fs.unlinkSync(path));
    }
  }
  throw new Error(file === "clients.lock" ? "Another agent app update is running." : "Another update is running.");
}
function digest(text) {
  return text === null ? null : hash(text);
}
/** The key of the saved backups. Whoever makes a new one holds the manager lock. */
function getKey(dir, create) {
  const path = join(dir, "backup.key");
  const existing = read(path);
  if (existing !== null && /^[0-9a-f]{64}$/i.test(existing)) return Buffer.from(existing, "hex");
  // An older version could leave a half-written key. It is only replaced while no saved backup needs it.
  if (existing !== null && ["pending", "last"].some((name) => fs.existsSync(join(dir, name))))
    throw new Error(
      "Rollback paused: the key of the saved backup is damaged. To go on without that backup, delete backup.key, pending and last in " + dir,
    );
  if (!create) throw new Error("Backup key is unavailable.");
  const key = randomBytes(32);
  atomic(path, key.toString("hex"), existing);
  return key;
}
function missingDirectories(file) {
  const missing = [];
  let current = dirname(resolve(file));
  while (!fs.existsSync(current)) {
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return missing;
}
function removeEmptyDirs(dirs) {
  if (!Array.isArray(dirs)) return;
  for (const dir of dirs) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // Leave non-empty or already-removed directories alone.
    }
  }
}
/** Like the editors of this file, accept one that is empty or starts with a byte order mark (trim removes it). */
function parseClaude(text) {
  return JSON.parse(text?.trim() || "{}");
}
function claudeEntry(text) {
  return parseClaude(text).mcpServers?.["agent-hub"] ?? null;
}
/** Whether someone worked on the code since the update from Git that this entry describes. */
function isSourceNewer(entry) {
  const head = git(["rev-parse", "HEAD"]);
  if (head === entry.before) return false;
  return head !== entry.after || git(["status", "--porcelain"]) !== "" || git(["branch", "--show-current"]) !== "main";
}
// Backups can contain client configuration. Never print them or store them in the checkout.
export class Transaction {
  constructor(dir) {
    this.dir = dir;
    this.path = join(dir, "pending");
    this.id = randomUUID();
    this.entries = [];
  }
  save() {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", getKey(this.dir, true), nonce);
    const bytes = cipher.update(JSON.stringify({ id: this.id, entries: this.entries }), "utf8");
    const end = cipher.final();
    atomic(this.path, Buffer.concat([nonce, cipher.getAuthTag(), bytes, end]).toString("base64"));
  }
  load(file = this.path) {
    const data = read(file);
    if (!data) throw new Error("No rollback snapshot available.");
    const bytes = Buffer.from(data, "base64");
    const cipher = createDecipheriv("aes-256-gcm", getKey(this.dir, false), bytes.subarray(0, 12));
    cipher.setAuthTag(bytes.subarray(12, 28));
    const obj = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
    this.id = obj.id;
    this.entries = obj.entries;
    return this;
  }
  record(entry) {
    this.entries.push(entry);
    this.save();
  }
  /** `after` null removes the file. */
  write(file, before, after) {
    if (before === after) return;
    // Read as text, other bytes became question marks: they would be lost now, and again on a rollback.
    if (before !== null && !isUtf8File(file)) throw new Error("Refusing to change a file that is not UTF-8 text: " + basename(file));
    const claude = basename(file) === ".claude.json";
    const snapshot = claude ? claudeEntry(before) : before;
    const createdDirs = before === null ? missingDirectories(file) : [];
    const entry = {
      kind: "file",
      file,
      claude,
      before: snapshot,
      original: digest(before),
      after: digest(after),
      installed: claude ? claudeEntry(after) : undefined,
      ...(createdDirs.length ? { createdDirs } : {}),
    };
    this.record(entry);
    try {
      if (after !== null) return atomic(file, after, before);
      if (read(file) !== before) throw new Error("File changed during update: " + basename(file));
      retryWhileInUse(() => fs.unlinkSync(file));
    } catch (error) {
      // Nothing was written, and a record of it would make the recovery undo what another program wrote.
      removeEmptyDirs(createdDirs);
      this.entries = this.entries.filter((item) => item !== entry);
      try {
        this.save();
      } catch {
        // The first error says more. The recovery sees by itself that this file was not changed.
      }
      throw error;
    }
  }
  commit() {
    if (!this.entries.length) {
      retryWhileInUse(() => fs.rmSync(this.path, { force: true }));
      return;
    }
    const last = join(this.dir, "last");
    const prior = fs.existsSync(last) ? new Transaction(this.dir).load(last) : null;
    retryWhileInUse(() => fs.renameSync(this.path, last));
    prior?.discardArtifacts();
  }
  discardArtifacts() {
    try {
      if (this.entries.some((item) => item.kind === "dependencies")) {
        const folder = join(root, ".agent-hub-stage", this.id);
        if (/^[a-f0-9-]{36}$/.test(this.id) && fs.existsSync(folder)) {
          checkPath(join(folder, "package.json"));
          fs.rmSync(folder, { recursive: true, force: true });
        }
      }
      for (const item of this.entries)
        if (item.kind === "model" && item.backup === item.path + "." + this.id + ".bak") {
          checkPath(item.backup);
          fs.rmSync(item.backup, { force: true });
        }
    } catch {
      /* A native package can remain locked until the client exits. */
    }
  }
  /**
   * Puts back what this transaction changed and returns how many changes that were. Something that changed again since then
   * stops it before the first step. With `keepNewer`, a list, that part stays as it is and its name goes into the list.
   */
  async rollback(preview = false, keepNewer = null) {
    const actions = [];
    const keep = (name, message) => {
      if (!keepNewer) throw new Error(message);
      keepNewer.push(name);
    };
    // Packages belong to the code: only an update from Git takes the code back, and then its packages, too.
    const source = this.entries.find((item) => item.kind === "source");
    const keepsCode = !source || isSourceNewer(source);
    for (const item of this.entries.slice().reverse()) {
      if (item.kind === "file") {
        const current = read(item.file);
        if (digest(current) === item.original) continue;
        if (current !== null && !isUtf8File(item.file)) {
          keep(basename(item.file), "Rollback paused, because this file is no longer UTF-8 text: " + basename(item.file));
          continue;
        }
        if (item.claude) {
          let entry;
          try {
            entry = claudeEntry(current);
          } catch {
            keep(basename(item.file), "Rollback paused, because this file is not valid JSON: " + basename(item.file));
            continue;
          }
          if (isDeepStrictEqual(entry, item.before)) continue;
          if (!isDeepStrictEqual(entry, item.installed)) {
            keep(basename(item.file), "Rollback paused to preserve newer Claude registration.");
            continue;
          }
        } else if (digest(current) !== item.after) {
          keep(basename(item.file), "Rollback paused to preserve newer changes in " + basename(item.file));
          continue;
        }
        actions.push(() => {
          if (item.claude) {
            const cfg = parseClaude(current);
            if (item.before === null) delete cfg.mcpServers?.["agent-hub"];
            else (cfg.mcpServers ??= {})["agent-hub"] = item.before;
            if (item.original === null && digest(current) === item.after) {
              if (read(item.file) !== current) throw new Error("Rollback conflict.");
              retryWhileInUse(() => fs.unlinkSync(item.file));
              removeEmptyDirs(item.createdDirs);
            } else atomic(item.file, JSON.stringify(cfg, null, 2) + "\n", current);
          } else if (item.before === null) {
            if (read(item.file) !== current) throw new Error("Rollback conflict.");
            retryWhileInUse(() => fs.unlinkSync(item.file));
            removeEmptyDirs(item.createdDirs);
          } else atomic(item.file, item.before, current);
        });
      } else if (item.kind === "dependencies") {
        // Unless the swap was interrupted, they are there and checked.
        if (keepsCode && fs.existsSync(join(root, "node_modules"))) continue;
        const stage = join(root, ".agent-hub-stage", this.id);
        const target = join(root, "node_modules"),
          previous = join(stage, "previous");
        checkPath(join(stage, "package.json"));
        if (item.existed && !fs.existsSync(previous)) continue;
        const isNewer = () => {
          checkPath(join(target, ".package-lock.json"));
          return fs.existsSync(target) && packageIdentity(target) !== item.installed;
        };
        const paused = "Rollback paused to preserve newer dependencies.";
        if (isNewer()) {
          keep("node_modules", paused);
          continue;
        }
        actions.push(() => {
          if (isNewer()) throw new Error(paused);
          if (fs.existsSync(target))
            retryWhileInUse(() => fs.renameSync(target, join(stage, "replaced")));
          if (item.existed) retryWhileInUse(() => fs.renameSync(previous, target));
        });
      } else if (item.kind === "source") {
        if (git(["rev-parse", "HEAD"]) === item.before) continue;
        if (isSourceNewer(item)) {
          keep("the source code", "Source changed since update. Resolve local edits before rollback.");
          continue;
        }
        actions.push(() => {
          if (git(["reset", "--keep", item.before]) === null)
            throw new Error("Source rollback needs attention.");
        });
      } else if (item.kind === "package") {
        // bootstrap.mjs installs release files incrementally and never deletes user data.
        // Keep the new release in place; rollback still restores integration files.
        continue;
      } else if (item.kind === "index") {
        const { undoIndex } = await import("./indexes.js");
        try {
          undoIndex(item, true);
        } catch (error) {
          keep("a search index", error.message);
          continue;
        }
        actions.push(() => undoIndex(item, false));
      } else if (item.kind === "model") {
        actions.push(() => {
          checkPath(item.path);
          if (fs.existsSync(item.path) && hash(fs.readFileSync(item.path)) === item.after) {
            if (item.backup) retryWhileInUse(() => fs.renameSync(item.backup, item.path));
            else retryWhileInUse(() => fs.unlinkSync(item.path));
          }
        });
      }
    }
    if (!preview) for (const action of actions) action();
    return actions.length;
  }
}
