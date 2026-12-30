import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isBlockedDirName, isSensitiveFileName, isWithinRoot, normalizeForCompare } from "./gemini-files.js";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 10000;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const BASE_PATTERN = /^[a-zA-Z0-9._/~^@{}-]+$/;
const MAX_COUNTED_BYTES = 1024 * 1024; // of one new file
const MAX_COUNTED_TOTAL = 8 * MAX_COUNTED_BYTES;
/** Git knows the tree without files by these names, also in a repository that never stored it. */
const EMPTY_TREES = Object.freeze({
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
});
const MAX_COPIED_BYTES = 256 * 1024 * 1024; // the index of a repository with about two million files
/** The only settings taken over from the user and the repository, with the values they may have. */
const KEPT_SETTINGS = {
  "core.autocrlf": /^(true|false|input)$/i, "core.eol": /^(lf|crlf|native)$/i, "core.symlinks": /^(true|false)$/i,
};

export function validateBase(rawBase) {
  if (rawBase === undefined || rawBase === null) return "HEAD";
  if (typeof rawBase !== "string") throw new Error("base must be a string.");
  const base = rawBase.trim();
  if (!base || base.startsWith("-") || base.includes("..") || !BASE_PATTERN.test(base)) {
    throw new Error(`Invalid git base "${rawBase}".`);
  }
  return base;
}

function describeGitError(err, base = "") {
  if (err?.code === "ENOENT") return new Error("git executable not found.");
  const stderr = String(err?.stderr || err?.message || "");
  if (/not a git repository/i.test(stderr)) return new Error("Not a git repository.");
  if (base === "HEAD" && /needed a single revision|ambiguous argument|unknown revision|bad default revision/i.test(stderr)) {
    return new Error("Git repository has no commits yet.");
  }
  if (base && /expected commit type|not a commit/i.test(stderr)) return new Error(`Git base "${base}" is not a commit.`);
  if (base && /needed a single revision|not a valid object name|unknown revision/i.test(stderr)) {
    return new Error(`Unknown git base "${base}".`);
  }
  if (err?.killed || /timed out/i.test(stderr)) return new Error("git command timed out after 10s.");
  return new Error(`git failed: ${stderr.trim().split(/\r?\n/)[0] || "unknown error"}`);
}

/** How the hub starts git: no prompts, no network, no settings from GIT_ variables. */
export function gitOptions(extraEnv) {
  const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_"));
  return {
    cwd: path.dirname(process.execPath), // never the project: Windows looks for git.exe in the current folder first
    windowsHide: true,
    env: {
      ...Object.fromEntries(inherited),
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "none", // older git ignores the line above and would fetch missing objects
      LC_ALL: "C",
      ...extraEnv,
    },
  };
}

async function runGit(folder, args, { env = {}, base = "", maxBuffer = MAX_LIST_BYTES, okCodes = [0] } = {}) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", folder, "-c", "core.fsmonitor=false", ...args], {
      ...gitOptions(env), timeout: TIMEOUT_MS, maxBuffer, encoding: "utf8",
    });
    return stdout;
  } catch (err) {
    if (typeof err?.code === "number" && okCodes.includes(err.code)) return "";
    throw describeGitError(err, base);
  }
}

function realPath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function isSamePath(a, b) {
  return normalizeForCompare(realPath(a)) === normalizeForCompare(realPath(b));
}

/** The folder whose .git entry applies to a project: the project itself or the nearest parent. */
export function findWorkTree(rootReal) {
  for (let folder = rootReal; ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, ".git"))) return folder;
    if (path.dirname(folder) === folder) throw new Error("Not a git repository.");
  }
}

/** Whether a git directory outside the work tree names it, as it does for linked worktrees and submodules. */
function namesWorkTree({ gitDir, commonDir, configuredWorkTree }, workTree) {
  if (isSamePath(gitDir, commonDir)) {
    return Boolean(configuredWorkTree) && isSamePath(path.resolve(gitDir, configuredWorkTree), workTree);
  }
  if (!isSamePath(path.dirname(gitDir), path.join(commonDir, "worktrees"))) return false;
  try {
    const named = fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim(); // relative with worktree.useRelativePaths
    return isSamePath(path.resolve(gitDir, named), path.join(workTree, ".git"));
  } catch {
    return false;
  }
}

/**
 * The hub can read more than a sandboxed helper, and a helper may be able to write the project's .git. So refuse a .git
 * that leads to the repository of another project, whether by itself, through links or through borrowed objects.
 */
function checkOwnership(location, workTree) {
  const { gitDir, commonDir } = location;
  const isInside = [gitDir, commonDir].every(dir => isWithinRoot(realPath(workTree), realPath(dir)));
  if (!isInside && !namesWorkTree(location, workTree)) {
    throw new Error("The .git of this project points to a repository that does not belong to it.");
  }
  const objects = path.join(commonDir, "objects");
  if (fs.lstatSync(objects).isSymbolicLink() || fs.existsSync(path.join(objects, "info", "alternates")) ||
      fs.readdirSync(objects, { withFileTypes: true, recursive: true }).some(entry => entry.isSymbolicLink())) {
    throw new Error("This repository uses objects stored outside it, so it is not read.");
  }
}

/** Where the repository of a project lies and the settings that matter. Refuses a .git that belongs to another project. */
export async function locateRepository(rootReal) {
  const workTree = findWorkTree(rootReal);
  const [location, config] = await Promise.all([
    runGit(rootReal, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel", "--show-object-format"]),
    runGit(rootReal, ["config", "-z", "--get-regexp", "^core\\.(autocrlf|eol|symlinks|worktree)$"])
      .catch(() => ""), // git reports "none of these is set" as an error
  ]);
  const [gitDir, commonDir, topLevel, objectFormat] = location.split(/\r?\n/);
  const settings = new Map(config.split("\0").map(entry => {
    const end = entry.indexOf("\n");
    return end < 0 ? [entry, ""] : [entry.slice(0, end), entry.slice(end + 1)];
  }));
  if (!isSamePath(topLevel, workTree)) throw new Error("The work tree of this repository is another folder.");
  checkOwnership({ gitDir, commonDir, configuredWorkTree: settings.get("core.worktree") }, workTree);
  return { workTree, gitDir, commonDir, objectFormat, settings };
}

/** Copy a regular file that really lies in the given folder. Returns its old time, or null if there is no such file. */
function copyOwnFile(folder, name, targetFolder) {
  const source = path.join(realPath(folder), name);
  const stat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_COPIED_BYTES || normalizeForCompare(realPath(source)) !== normalizeForCompare(source)) {
    return null;
  }
  fs.copyFileSync(source, path.join(targetFolder, name));
  return stat.mtimeMs;
}

/** A temporary git directory with a copy of the index and only the settings written here. */
function createPrivateGitDir({ gitDir, commonDir, objectFormat, settings }, ignoreRules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-git-"));
  try {
    fs.mkdirSync(path.join(dir, "refs"));
    fs.mkdirSync(path.join(dir, "info"));
    fs.writeFileSync(path.join(dir, "HEAD"), "ref: refs/heads/none\n");
    const isWindowsOrMac = process.platform === "win32" || process.platform === "darwin";
    const isSha256 = objectFormat === "sha256";
    const keptSettings = Object.entries(KEPT_SETTINGS)
      .filter(([key, pattern]) => pattern.test(settings.get(key) ?? ""))
      .map(([key]) => `${key.slice("core.".length)} = ${settings.get(key)}`);
    fs.writeFileSync(path.join(dir, "config"), [
      "[core]", `repositoryformatversion = ${isSha256 ? 1 : 0}`, "bare = false", "filemode = false",
      "untrackedcache = false", "quotepath = false", `ignorecase = ${isWindowsOrMac}`, ...keptSettings,
      ...(isSha256 ? ["[extensions]", "objectformat = sha256"] : []),
    ].join("\n") + "\n");
    const exclude = path.join("info", "exclude");
    copyOwnFile(commonDir, exclude, dir);
    if (ignoreRules) { // before the project's own, because later rules win
      const file = path.join(dir, exclude);
      fs.writeFileSync(file, `${ignoreRules}\n${fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""}`);
    }
    const indexTime = copyOwnFile(gitDir, "index", dir);
    if (indexTime !== null) {
      // git rechecks files changed at or after the time of the index, so the copy must not look newer.
      const modified = Math.floor(indexTime) / 1000;
      fs.utimesSync(path.join(dir, "index"), modified, modified);
    }
    for (const name of fs.readdirSync(gitDir)) {
      if (name.startsWith("sharedindex.")) copyOwnFile(gitDir, name, dir);
    }
    return dir;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function parseNameStatus(stdout) {
  const fields = stdout.split("\0");
  const entries = [];
  for (let i = 0; fields[i];) {
    const code = fields[i++][0];
    const oldPath = fields[i++];
    const newPath = code === "R" || code === "C" ? fields[i++] : oldPath;
    if (code === "R") entries.push({ status: "renamed", oldPath, newPath });
    else if (code === "D") entries.push({ status: "deleted", oldPath, newPath: null });
    else if (code === "A" || code === "C") entries.push({ status: "added", oldPath: null, newPath });
    else entries.push({ status: "modified", oldPath, newPath });
  }
  return entries;
}

/** Read `<ref>:./<path>` for every path in one `git cat-file --batch`. Missing files are left out of the map. */
function readBlobs(rootReal, env, ref, paths) {
  const names = [...new Set(paths)].filter(name => name && !/[\r\n\0]/.test(name));
  if (!names.length) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", rootReal, "cat-file", "--batch"], { ...gitOptions(env), stdio: ["pipe", "pipe", "pipe"] });
    const texts = new Map();
    let stderr = "";
    let pending = Buffer.alloc(0);
    let chunks = [];
    let chunkBytes = 0;
    let neededBytes = 0; // joining the chunks before the current file is complete would copy it again and again
    let receivedBytes = 0;
    let index = 0;
    let failure = null;
    const stop = message => {
      failure ??= new Error(message);
      child.kill(); // "close" then rejects, once git has let go of its files
    };
    const timer = setTimeout(() => stop("git command timed out after 10s."), TIMEOUT_MS);
    const takeCompleteBlobs = () => {
      pending = Buffer.concat([pending, ...chunks]);
      chunks = [];
      chunkBytes = 0;
      neededBytes = 0;
      let position = 0;
      while (index < names.length) {
        const lineEnd = pending.indexOf(0x0a, position);
        if (lineEnd < 0) break;
        const header = pending.subarray(position, lineEnd).toString("utf8").match(/^[0-9a-f]+ (\S+) (\d+)\r?$/);
        let next = lineEnd + 1; // a missing path has no content after its line
        if (header) {
          const contentEnd = next + Number(header[2]);
          if (contentEnd + 1 > pending.length) {
            neededBytes = contentEnd + 1 - position;
            break;
          }
          if (header[1] === "blob") texts.set(names[index], pending.subarray(next, contentEnd).toString("utf8"));
          next = contentEnd + 1;
        }
        position = next;
        index++;
      }
      pending = pending.subarray(position);
    };
    child.stdout.on("data", chunk => {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_CONTENT_BYTES) {
        stop("The old versions of the changed files exceed 16 MB. Narrow the comparison with path.");
        return;
      }
      chunks.push(chunk);
      chunkBytes += chunk.length;
      if (pending.length + chunkBytes >= neededBytes) takeCompleteBlobs();
    });
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(0, 4096); });
    child.stdin.on("error", () => {}); // git ended early: its exit code or "error" event says why
    child.on("error", err => {
      clearTimeout(timer);
      reject(describeGitError(err));
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (code === 0 && !failure) resolve(texts);
      else reject(failure ?? describeGitError({ stderr }));
    });
    child.stdin.end(names.map(name => `${ref}:./${name}\n`).join(""));
  });
}

/**
 * Read-only access to a project's repository for the hub, which is not sandboxed while the helpers that can write the
 * project are. Only commit names are resolved in the repository itself. Comparing files makes git run commands that
 * the configuration names, so that happens in a private git directory: no filter, hook or path setting of the
 * repository or the user applies there, and the repository is never written. Call close() when done.
 */
export function isSensitivePath(relPath) {
  const segments = String(relPath || "").replaceAll("\\", "/").split("/").filter(Boolean);
  if (!segments.length) return false;
  const base = segments[segments.length - 1];
  if (isSensitiveFileName(base)) return true;
  return segments.slice(0, -1).some((seg) => isBlockedDirName(seg));
}

/** Lines of a text file; 0 for a binary one, as Git counts it, and for one that cannot be read right now. */
function lineCount(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return 0;
  }
  if (!bytes.length || bytes.includes(0)) return 0;
  const text = bytes.toString("latin1");
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** `ignoreRules` count like the user's own ignore file, which the private directory does not know. */
export async function openRepository(rootReal, { ignoreRules = "" } = {}) {
  const location = await locateRepository(rootReal);
  let privateDir = null;
  const privateEnv = () => {
    privateDir ??= createPrivateGitDir(location, ignoreRules);
    return {
      GIT_DIR: privateDir,
      GIT_WORK_TREE: location.workTree,
      GIT_OBJECT_DIRECTORY: path.join(location.commonDir, "objects"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(privateDir, "no-global-config"),
      GIT_ATTR_NOSYSTEM: "1",
    };
  };
  const emptyTree = EMPTY_TREES[location.objectFormat] ?? EMPTY_TREES.sha1;
  const commitHash = async base =>
    (await runGit(rootReal, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], { base })).trim();

  return {
    /** Tracked and untracked files of the working tree with git's modes, and the head of this repository. */
    async listFiles() {
      const env = privateEnv();
      const [tracked, untracked, ignored, branch, commit] = await Promise.all([
        runGit(rootReal, ["ls-files", "-z", "-v", "--stage"], { env }),
        runGit(rootReal, ["ls-files", "-z", "--others", "--exclude-standard"], { env }),
        runGit(rootReal, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { env }),
        // The private directory has its own HEAD, so these read the repository itself. Neither command runs anything.
        runGit(rootReal, ["symbolic-ref", "--quiet", "HEAD"], { okCodes: [0, 1] }),
        runGit(rootReal, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { okCodes: [0, 1] }),
      ]);
      return { tracked, untracked, ignored, head: { branch: branch.trim(), commit: commit.trim() } };
    },

    /** The commit to compare with: where the current branch left `base`, or `base` itself without a common commit. */
    async resolveBase(base) {
      const hash = await commitHash(base);
      if (base === "HEAD") return hash;
      try {
        return (await runGit(rootReal, ["merge-base", hash, await commitHash("HEAD")])).trim() || hash;
      } catch {
        return hash;
      }
    },

    /** The commit of a local branch, a remote-tracking branch or HEAD, or undefined. */
    async branchCommit(branch) {
      for (const ref of branch === "HEAD" ? ["HEAD"] : [`refs/heads/${branch}`, `refs/remotes/${branch}`]) {
        try {
          return await commitHash(ref);
        } catch (error) {
          if (!/^Unknown git base|has no commits yet/.test(error.message)) throw error;
        }
      }
      return undefined;
    },

    /** The newest commit of this branch, or the newest one made before a moment. Without any, the tree without files. */
    async commitBefore(timeMs) {
      let head;
      try {
        head = await commitHash("HEAD");
      } catch (error) {
        if (/has no commits yet/.test(error.message)) return emptyTree;
        throw error;
      }
      if (timeMs === undefined) return head;
      const args = ["rev-list", "--max-count=1", `--min-age=${Math.floor(timeMs / 1000)}`, head, "--"];
      return (await runGit(rootReal, args, { env: privateEnv() })).trim() || emptyTree;
    },

    /**
     * Files under the project that differ from a commit, untracked ones included, with the number of changed lines.
     * Like the diff it leaves out sensitive files. `isWanted` is asked before a file is read.
     */
    async changedLines(ref, isWanted = () => true) {
      const env = privateEnv();
      const [numbers, untracked] = await Promise.all([
        runGit(rootReal, ["diff", "--numstat", "-z", "--no-renames", "--relative", "--ignore-submodules=all",
          "--no-ext-diff", "--no-textconv", ref, "--"], { env }),
        runGit(rootReal, ["ls-files", "--others", "--exclude-standard", "-z"], { env }),
      ]);
      const changed = numbers.split("\0").filter(Boolean).map(entry => {
        const [added, removed, ...name] = entry.split("\t");
        return { path: name.join("\t"), lines: (Number(added) || 0) + (Number(removed) || 0) }; // "-" for a binary file
      }).filter(file => !isSensitivePath(file.path) && isWanted(file.path));
      let bytesLeft = MAX_COUNTED_TOTAL;
      for (const name of untracked.split("\0")) {
        if (!name || name.endsWith("/") || isSensitivePath(name) || !isWanted(name)) continue; // a folder here is another repository
        const stat = fs.lstatSync(path.join(rootReal, name), { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const isCounted = stat.size <= Math.min(MAX_COUNTED_BYTES, bytesLeft);
        if (isCounted) bytesLeft -= stat.size;
        changed.push({ path: name, lines: isCounted ? lineCount(path.join(rootReal, name)) : 0 });
      }
      return changed;
    },

    /** Files under the project that differ between two commits. Both are full names. */
    async changedPaths(from, to) {
      for (const hash of [from, to]) if (!/^[0-9a-f]{40,64}$/.test(hash)) throw new Error("Expected a full commit name.");
      const text = await runGit(rootReal, ["diff", "--name-only", "-z", "--no-renames", "--relative", "--ignore-submodules=all",
        "--no-ext-diff", "--no-textconv", from, to, "--"], { env: privateEnv() });
      return text.split("\0").filter(Boolean);
    },

    /** First lines of the newest commits that `to` has and `from` has not. Both are full commit names. */
    async commitSubjects(from, to, limit) {
      for (const hash of [from, to]) if (!/^[0-9a-f]{40,64}$/.test(hash)) throw new Error("Expected a full commit name.");
      const text = await runGit(rootReal, ["log", "--format=%s", `--max-count=${limit}`, `${from}..${to}`, "--"], { env: privateEnv() });
      return text.split("\n").filter(Boolean);
    },

    /** Files under the project that differ between a commit and the working tree, untracked ones included. */
    async changedEntries(ref) {
      const env = privateEnv();
      const [diff, untracked] = await Promise.all([
        runGit(rootReal, ["diff", "--name-status", "-z", "-M", "--relative", "--ignore-submodules=all",
          "--no-ext-diff", "--no-textconv", ref, "--"], { env }),
        runGit(rootReal, ["ls-files", "--others", "--exclude-standard", "-z"], { env }),
      ]);
      const entries = parseNameStatus(diff);
      const deleted = new Map(entries.filter(entry => entry.status === "deleted").map(entry => [entry.oldPath, entry]));
      for (const name of untracked.split("\0")) {
        if (!name || name.endsWith("/")) continue; // a folder here is another repository
        if (deleted.has(name)) Object.assign(deleted.get(name), { status: "modified", newPath: name }); // no longer tracked, but still there
        else entries.push({ status: "added", oldPath: null, newPath: name });
      }
      return entries;
    },

    readFiles(ref, paths) {
      return readBlobs(rootReal, privateEnv(), ref, paths);
    },

    /** Unified diff between a commit and the working tree (tracked + untracked), excluding named folders. */
    async unifiedDiff(rawRef = "HEAD", { exclude = [] } = {}) {
      const ref = validateBase(rawRef);
      const resolvedRef = ref === emptyTree ? ref : await commitHash(ref);
      const env = privateEnv();
      const cleanExcludes = [];
      for (const raw of Array.isArray(exclude) ? exclude : []) {
        if (typeof raw !== "string") continue;
        const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "").trim();
        if (!normalized || normalized.startsWith("-") || normalized.includes("..") || /[:\r\n\0]/.test(normalized)) {
          throw new Error(`Invalid exclude path "${raw}".`);
        }
        cleanExcludes.push(normalized);
      }
      const pathspecs = [".", ...cleanExcludes.map((dir) => `:(exclude)${dir}`)];
      const isWin = process.platform === "win32";
      const cmp = (value) => (isWin ? value.toLowerCase() : value);
      const excludeKeys = cleanExcludes.map(cmp);
      const isExcluded = (relPath) => {
        const key = cmp(String(relPath || "").replaceAll("\\", "/"));
        return excludeKeys.some((dir) => key === dir || key.startsWith(`${dir}/`));
      };

      const changed = await runGit(rootReal, [
        "diff", "--name-status", "-z", "-M", "--relative", "--ignore-submodules=all",
        "--no-ext-diff", "--no-textconv", resolvedRef, "--", ...pathspecs,
      ], { env });
      const sensitiveTracked = new Set();
      for (const entry of parseNameStatus(changed)) {
        const paths = [entry.oldPath, entry.newPath].filter(Boolean);
        const isHidden = paths.some((p) => isSensitivePath(p));
        for (const p of paths) if (isHidden || isExcluded(p)) sensitiveTracked.add(p);
      }
      const diffPathspecs = [
        ...pathspecs,
        ...[...sensitiveTracked].map((p) => `:(exclude,literal)${p}`),
      ];
      const [trackedDiff, untracked] = await Promise.all([
        runGit(rootReal, [
          "diff", "-M", "--relative", "--ignore-submodules=all", "--no-ext-diff", "--no-textconv",
          resolvedRef, "--", ...diffPathspecs,
        ], { env, maxBuffer: MAX_CONTENT_BYTES }),
        runGit(rootReal, ["ls-files", "--others", "--exclude-standard", "-z"], { env }),
      ]);

      const parts = [];
      let totalBytes = 0;
      if (trackedDiff) {
        parts.push(trackedDiff.endsWith("\n") ? trackedDiff : trackedDiff + "\n");
        totalBytes += Buffer.byteLength(parts[0], "utf8");
      }

      for (const name of untracked.split("\0")) {
        if (!name || name.endsWith("/") || isExcluded(name) || isSensitivePath(name)) continue;
        if (/[\r\n]/.test(name)) continue;
        const full = path.join(rootReal, name);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.isSymbolicLink() || !isWithinRoot(realPath(rootReal), realPath(full))) continue;
        if (stat.size > MAX_CONTENT_BYTES) {
          throw new Error("The combined diff exceeds 16 MB.");
        }
        const buf = fs.readFileSync(full);
        let block;
        if (buf.includes(0)) {
          block = `diff --git a/${name} b/${name}\nnew file mode 100644\nBinary files /dev/null and b/${name} differ\n`;
        } else {
          const text = buf.toString("utf8").replace(/\r\n/g, "\n");
          const lines = text.length === 0 ? [] : (text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n"));
          const header = `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n`;
          const body = lines.length
            ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n` +
              (text.endsWith("\n") ? "" : "\\ No newline at end of file\n")
            : "";
          block = header + body;
        }
        const blockBytes = Buffer.byteLength(block, "utf8");
        if (totalBytes + blockBytes > MAX_CONTENT_BYTES) {
          throw new Error("The combined diff exceeds 16 MB.");
        }
        parts.push(block);
        totalBytes += blockBytes;
      }

      return parts.join("");
    },

    close() {
      try {
        if (privateDir) fs.rmSync(privateDir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A folder left in the temp directory must not cost a good answer.
      }
    },
  };
}
