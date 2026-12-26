// The private git repository of one run of parts. It keeps every version of the parts as raw bytes: files are hashed and
// written here and never by git's checkout, so no filter, line end setting or hook of the project applies. The user's
// own repository is only asked which files there are, and the .git inside a worker's copy is never used at all, because
// the worker can change it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isPrivateDirName, isSecretFileName, isSourceCodeName } from "../gemini-files.js";
import { blobHash, cleanRelPath, ensureParents, foldName, inspectDisk, isGitModules, isGitPath, readBytes, realFolder } from "../safe-files.js";
import { gitOptions, locateRepository, openRepository } from "../safe-git.js";

const MB = 1024 * 1024;
/** Not frozen: a test can lower a limit for a moment. */
export const PART_LIMITS = {
  files: 50_000, fileBytes: 256 * MB, totalBytes: 2048 * MB, untrackedBytes: 200 * MB, excludeBytes: MB,
  diffBytes: 16 * MB, innerDepth: 4, innerCount: 64,
};
const GIT_TIMEOUT_MS = 120_000;
const OLDEST_GIT = [2, 38]; // the first one with `git merge-tree --write-tree`
const LINK = "120000";
const EXECUTABLE = "100755";
const PLAIN = "100644";
const IS_WINDOWS = process.platform === "win32";
const IGNORES_CASE = IS_WINDOWS || process.platform === "darwin";
/** In a copy's .git: the files are raw bytes there too, whatever the project's .gitattributes say. */
const RAW_ATTRIBUTES = "* -text !eol !filter !ident !working-tree-encoding\n";

/** A refusal with a short code for programs, a message for people and, where it helps, the files it is about. */
export class PartsError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "PartsError";
    this.code = code;
    Object.assign(this, details);
  }
}

/** The first names of a list for a message, with the number of those left out. */
export function someOf(names, max = 5) {
  return names.slice(0, max).join(", ") + (names.length > max ? ` and ${names.length - max} more` : "");
}

/** Runs git to its end and gives its output as bytes. Other exit codes than `okCodes` are errors. */
function runGit(args, { env = {}, okCodes = [0], maxBytes = Infinity } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", ...args], { ...gitOptions(env), stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let stderr = "", bytes = 0, problem;
    const stop = (message) => { problem ??= message; child.kill(); };
    const timer = setTimeout(() => stop(`git ${args.at(0)} took longer than ${GIT_TIMEOUT_MS / 1000} seconds.`), GIT_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) stop(`git ${args.at(0)} gave more than ${maxBytes / MB} MB.`);
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
    child.on("error", (error) => { clearTimeout(timer); reject(gitError(error.code === "ENOENT" ? "git was not found." : error.message)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (problem) reject(gitError(problem));
      else if (!okCodes.includes(code)) reject(gitError(stderr.trim().split(/\r?\n/)[0] || `git ended with code ${code}.`));
      else resolve({ code, stdout: Buffer.concat(chunks) });
    });
  });
}

function gitError(message) {
  return new PartsError("git", message);
}

const fieldsOf = (stdout) => stdout.toString("utf8").split("\0").filter(Boolean);

/** Tracked files of `git ls-files -v --stage`: [{ tag, mode, stage, path }]. */
function parseTracked(stdout) {
  return fieldsOf(stdout).map((line) => {
    const [, tag, mode, stage, path] = /^(\S) (\d+) [0-9a-f]+ (\d)\t([^]*)$/.exec(line) ?? [];
    if (!path) throw gitError("The list of files could not be read.");
    return { tag, mode, stage, path };
  });
}

let checkedGit;
/** Refuses a git that cannot merge without a working folder. Asked once per process. */
export function requireGit() {
  checkedGit ??= runGit(["--version"]).then(({ stdout }) => {
    const [major, minor] = (/(\d+)\.(\d+)/.exec(stdout.toString("utf8")) ?? []).slice(1).map(Number);
    if (major > OLDEST_GIT[0] || (major === OLDEST_GIT[0] && minor >= OLDEST_GIT[1])) return;
    throw new PartsError("old_git", `Git ${OLDEST_GIT.join(".")} or newer is needed, and this is ${stdout.toString("utf8").trim()}.`);
  }).catch((error) => { checkedGit = undefined; throw error; });
  return checkedGit;
}

/** The environment in which only the run's own settings count. */
function privateEnv(repo, extra = {}) {
  return {
    GIT_DIR: repo, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(repo, "no-global-config"), GIT_ATTR_NOSYSTEM: "1", ...extra,
  };
}

function writeGitFolder(folder, { isBare, settings = [], excludes = "" }) {
  for (const name of ["objects/pack", "objects/info", "refs/heads", "info"]) fs.mkdirSync(join(folder, name), { recursive: true });
  fs.writeFileSync(join(folder, "config"), [
    "[core]", "repositoryformatversion = 0", `bare = ${isBare}`, `filemode = ${!IS_WINDOWS}`, `symlinks = ${!IS_WINDOWS}`,
    "autocrlf = false", "safecrlf = false", "longpaths = true", "quotepath = false", "fsmonitor = false",
    `ignorecase = ${IGNORES_CASE}`, "precomposeunicode = true", ...settings, // the last one is for macOS and means nothing elsewhere
    "[gc]", "auto = 0", "[fastimport]", "unpackLimit = 1", "[merge]", "conflictStyle = diff3",
  ].join("\n") + "\n");
  fs.writeFileSync(join(folder, "info", "exclude"), excludes);
  fs.writeFileSync(join(folder, "HEAD"), "ref: refs/heads/main\n"); // last: without it git sees no repository here
}

/** Makes the empty repository of a run. `excludes` are the user's ignore rules that lie outside the project. */
export function createRepository(repo, { excludes }) {
  fs.mkdirSync(repo, { recursive: true });
  writeGitFolder(repo, { isBare: true, excludes });
}

// ---- The user's project -------------------------------------------------------------------------------------------

function readRules(file) {
  const read = readBytes(fs, file, PART_LIMITS.excludeBytes);
  return read.ok ? read.data.toString("utf8") + "\n" : "";
}

/** The project's own exclude file, unless it is a link: then it could be any file of the user. */
function readProjectRules(commonDir) {
  const { state, target } = inspectDisk(fs, realFolder(fs, commonDir).path, ["info", "exclude"], { maxBytes: PART_LIMITS.excludeBytes });
  return state === "file" ? readRules(target) : "";
}

/**
 * The user's own ignore rules. Git is asked outside of the project, because a project's settings could name any file.
 * Here a link is fine: people keep such files in a folder of their own.
 */
async function readUserRules() {
  const { stdout } = await runGit(["config", "--type=path", "--get", "core.excludesFile"], { okCodes: [0, 1] });
  const configured = stdout.toString("utf8").trim();
  const usual = join(process.env.XDG_CONFIG_HOME || join(os.homedir(), ".config"), "git", "ignore");
  try {
    return readRules(fs.realpathSync.native(isAbsolute(configured) ? configured : usual));
  } catch {
    return ""; // there are none
  }
}

async function projectSwitch(root, name) {
  const { stdout } = await runGit(["-C", root, "config", "--type=bool", "--get", name], { okCodes: [0, 1] });
  return stdout.toString("utf8").trim();
}

/** The branch and commit a project is on. `branch` is empty when no branch is checked out. */
export async function headOf(root) {
  const [branch, commit] = await Promise.all([
    runGit(["-C", root, "symbolic-ref", "--quiet", "HEAD"], { okCodes: [0, 1] }),
    runGit(["-C", root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { okCodes: [0, 1] }),
  ]);
  return { branch: branch.stdout.toString("utf8").trim(), commit: commit.stdout.toString("utf8").trim() };
}

/** What a run needs to know about a project: its top folder, its branch and the ignore rules from outside of it. */
export async function describeProject(folder) {
  const { workTree, commonDir } = await locateRepository(fs.realpathSync.native(folder));
  const root = fs.realpathSync.native(workTree);
  const [head, fileMode, userRules] = await Promise.all([headOf(root), projectSwitch(root, "core.fileMode"), readUserRules()]);
  if (!head.commit) throw new PartsError("no_commit", "This project has no commit yet. Make the first one, then start again.");
  return {
    root, head, hasFileModes: !IS_WINDOWS && fileMode !== "false",
    // Later rules win, as they do for git: the project's own exclude file comes after the user's.
    excludes: userRules + readProjectRules(commonDir),
  };
}

/** Whether a file stays out of the copies because its name or folder suggests keys. Source code only sounds like it. */
function suggestsKeys(path, { isUntracked }) {
  const segments = path.split("/");
  const name = segments.pop();
  if (!isSecretFileName(name) && !segments.some(isPrivateDirName)) return false;
  return isUntracked || !isSourceCodeName(name);
}

function refuseNestedRepositories(names) {
  const nested = names.filter((name) => name.endsWith("/"));
  if (!nested.length) return;
  throw new PartsError("nested", `There is another git repository inside: ${someOf(nested)}. That is not supported.`, { files: nested });
}

const withPrefix = (prefix, path) => (prefix ? `${prefix}/${path}` : path);

/** Adds a repository inside the project (a checked-out submodule or a nested repository) as ordinary files. */
async function includeInner(root, path, depth, state, isAllUntracked = false) {
  const full = join(root, ...path.split("/"));
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  const gitEntry = stat?.isDirectory() ? fs.lstatSync(join(full, ".git"), { throwIfNoEntry: false }) : undefined;
  if (!stat?.isDirectory() || !gitEntry) {
    state.missing.push(path);
    return;
  }
  if (depth >= PART_LIMITS.innerDepth) {
    throw new PartsError("too_large", `Inner git repositories are nested more than ${PART_LIMITS.innerDepth} levels deep at ${path}.`);
  }
  state.count += 1;
  if (state.count > PART_LIMITS.innerCount) {
    throw new PartsError("too_large", `The project has more than ${PART_LIMITS.innerCount} git repositories inside it.`);
  }
  let repo;
  try {
    state.userRules ??= await readUserRules();
    repo = await openRepository(fs.realpathSync.native(full), { ignoreRules: state.userRules });
    const lists = await repo.listFiles();
    state.heads[path] = lists.head.branch || lists.head.commit;
    await addFiles(root, path, lists, depth + 1, state, isAllUntracked);
  } catch (error) {
    if (error instanceof PartsError) throw error;
    throw new PartsError("inner", `The inner repository ${path} could not be read: ${error?.message ?? error}`);
  } finally {
    repo?.close();
  }
}

/** Adds what git listed in one repository: the project with an empty `prefix`, or one inside it. */
async function addFiles(root, prefix, { tracked, untracked, ignored }, depth, state, isAllUntracked = false) {
  const isInner = prefix !== "";
  const isInnerGit = (name) => isInner && isGitPath(name.split("/"));
  for (const entry of parseTracked(tracked)) {
    const path = withPrefix(prefix, entry.path);
    if (entry.stage !== "0") {
      throw new PartsError("unmerged", `${isInner ? `The inner repository ${prefix}` : "The project"} has an unfinished merge (${path}). Finish it first.`);
    }
    if (entry.tag.toUpperCase() === "S") state.skipped.push(path);
    else if (isInnerGit(entry.path)) continue;
    else if (entry.mode === "160000") await includeInner(root, path, depth, state, isAllUntracked);
    else state.files.push({ path, mode: entry.mode, isUntracked: isAllUntracked });
  }
  for (const name of fieldsOf(untracked)) {
    if (name.endsWith("/")) await includeInner(root, withPrefix(prefix, name.slice(0, -1)), depth, state, true);
    else if (!isInnerGit(name)) state.files.push({ path: withPrefix(prefix, name), mode: PLAIN, isUntracked: true });
  }
  for (const name of fieldsOf(ignored)) if (!isInnerGit(name)) state.ignored.push(withPrefix(prefix, name));
}

/**
 * The files git knows in the project and the new ones it does not ignore, as [{ path, mode, isUntracked }].
 * Inner repositories take part as ordinary files, except for files git keeps out of the working tree (skip-worktree).
 */
async function listProject(root) {
  const [tracked, untracked, ignored] = await Promise.all([
    runGit(["-C", root, "ls-files", "-z", "-v", "--stage"]),
    runGit(["-C", root, "ls-files", "-z", "--others", "--exclude-standard"]),
    runGit(["-C", root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]),
  ]);
  const state = { files: [], ignored: [], skipped: [], missing: [], heads: {}, count: 0 };
  await addFiles(root, "", { tracked: tracked.stdout, untracked: untracked.stdout, ignored: ignored.stdout }, 0, state);
  return state;
}

/**
 * Saves the project as it is on disk now, uncommitted changes included. `leftOut` names the files that did not come
 * along: those that suggest keys, and those that git ignores.
 */
export async function saveProject(repo, { root, parent, hasFileModes, ref, message }) {
  const { files, ignored, skipped, missing, count, heads } = await listProject(root);
  const secret = files.filter((file) => suggestsKeys(file.path, file)).map((file) => file.path);
  const kept = files.filter((file) => !suggestsKeys(file.path, file));
  const untrackedBytes = kept.filter((file) => file.isUntracked)
    .reduce((sum, file) => sum + (fs.lstatSync(join(root, file.path), { throwIfNoEntry: false })?.size ?? 0), 0);
  if (untrackedBytes > PART_LIMITS.untrackedBytes) {
    const limit = `${PART_LIMITS.untrackedBytes / MB} MB`;
    throw new PartsError("too_large", `More than ${limit} of new files are neither tracked nor ignored by git. Commit or ignore them first.`);
  }
  const saved = await saveFiles(repo, { folder: root, files: kept, parent, ref, message, hasFileModes });
  return { ...saved, leftOut: { secret, ignored, sparse: skipped, missing, inner: count }, innerHeads: heads };
}

/** What must not have changed since the start: the heads of the inner repositories, and the files git keeps out of the folder. */
export async function layoutOf(root) {
  const { heads, skipped } = await listProject(root);
  return { innerHeads: heads, sparse: skipped };
}

// ---- Copies -------------------------------------------------------------------------------------------------------

/**
 * Saves a copy as it is on disk now. `base` is the version it was made from, which says what git tracks there and which
 * links are allowed. What cannot be saved is an error, or, with `isTolerant`, named in `leftOut.unsupported`.
 * `leftOut.ignored` names what git ignores: installed packages, but maybe also a new file that somebody misses later.
 */
export async function saveCopy(repo, { folder, base, parents, hasFileModes, ref, message, isTolerant = false }) {
  const index = join(repo, `index-${randomBytes(6).toString("hex")}`);
  const env = privateEnv(repo, { GIT_INDEX_FILE: index, GIT_WORK_TREE: folder });
  const list = async (...args) => {
    const { stdout } = await runGit(["-C", folder, "ls-files", "-z", "--others", "--exclude-standard", ...args], { env });
    return fieldsOf(stdout);
  };
  let names, ignored;
  try {
    await runGit(["read-tree", base], { env });
    [names, ignored] = await Promise.all([list(), list("--ignored", "--directory")]);
  } finally {
    fs.rmSync(index, { force: true });
  }
  if (!isTolerant) refuseNestedRepositories(names);
  const before = await readTree(repo, base);
  const added = names.filter((name) => !name.endsWith("/")).map((path) => ({ path, mode: PLAIN }));
  const files = [...before].map(([path, { mode }]) => ({ path, mode })), secret = [];
  for (const file of added) {
    if (suggestsKeys(file.path, { isUntracked: false })) secret.push(file.path);
    else files.push(file);
  }
  const saved = await saveFiles(repo, { folder, files, before, parents, ref, message, hasFileModes, isTolerant });
  const lostLink = [...before].find(([path, { mode }]) => mode === LINK && !saved.files.has(path))?.[0];
  if (lostLink && !isTolerant) throw new PartsError("link", `The link ${lostLink} was removed, which is not supported.`, { files: [lostLink] });
  saved.leftOut = { secret, ignored, unsupported: [...saved.unsupported, ...names.filter((name) => name.endsWith("/"))] };
  return saved;
}

/** Two names of which a system that ignores case could keep only one, or undefined. Folder names count too. */
export function findCaseClash(paths) {
  const spelling = new Map();
  for (const path of paths) {
    for (let end = path.indexOf("/"); ; end = path.indexOf("/", end + 1)) {
      const name = end < 0 ? path : path.slice(0, end);
      const known = spelling.get(foldName(name));
      if (known !== undefined && known !== name) return [known, name];
      spelling.set(foldName(name), name);
      if (end < 0) break;
    }
  }
  return undefined;
}

function refuseCaseClash(paths) {
  const clash = findCaseClash(paths);
  if (clash) throw new PartsError("case", `${clash.join(" and ")} differ only in upper and lower case, which is not supported.`, { files: clash });
}

/**
 * Refuses a name that is on the disk in another case. Windows and macOS find the file all the same, so a worker's rename
 * from readme.md to README.md would be lost without a word. `names` keeps the listings of folders seen before.
 */
function requireSpelling(parent, name, names) {
  if (!names.has(parent)) names.set(parent, new Set(fs.readdirSync(parent).map((entry) => entry.normalize("NFC"))));
  if (names.get(parent).has(name.normalize("NFC"))) return;
  throw new PartsError("case", `${name} has another upper or lower case now, which is not supported.`, { files: [name] });
}

/** Reads one file or link without ever leaving the folder. Undefined when it is not there. */
function readEntry(folder, { path, mode }, { before, hasFileModes, plainFolders, names }) {
  const segments = cleanRelPath(path);
  // U+FFFD stands for bytes that are no text, so the file would not be found under this name.
  if (!segments || isGitPath(segments) || /[\r\n\ufffd]/.test(path)) {
    throw new PartsError("name", `The name ${JSON.stringify(path)} is not supported.`, { files: [path] });
  }
  for (let depth = 1; depth < segments.length; depth += 1) {
    const parent = join(folder, ...segments.slice(0, depth));
    if (plainFolders.has(parent)) continue;
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new PartsError("link", `${segments.slice(0, depth).join("/")} is a link now, which is not supported.`, { files: [path] });
    }
    if (!stat?.isDirectory()) return undefined;
    if (before) requireSpelling(dirname(parent), segments[depth - 1], names);
    plainFolders.add(parent);
  }
  const full = join(folder, ...segments);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return undefined;
  if (before) requireSpelling(dirname(full), segments.at(-1), names);
  let data, hash;
  if (stat.isSymbolicLink()) {
    data = Buffer.from(IS_WINDOWS ? fs.readlinkSync(full).replaceAll("\\", "/") : fs.readlinkSync(full));
    hash = blobHash(data);
    mode = LINK;
  } else {
    const read = readBytes(fs, full, PART_LIMITS.fileBytes, blobHash);
    if (read.tooLarge) throw new PartsError("too_large", `${path} is larger than ${PART_LIMITS.fileBytes / MB} MB.`, { files: [path] });
    if (!read.ok) throw new PartsError("unreadable", `${path} could not be read: ${read.reason}.`, { files: [path] });
    ({ data, hash } = read);
    // Where links are not available git keeps them as small files with the target inside.
    if (hasFileModes && mode !== LINK) mode = stat.mode & 0o100 ? EXECUTABLE : PLAIN;
  }
  const old = before?.get(path);
  if (before && mode === LINK && (old?.mode !== LINK || old.hash !== hash)) {
    throw new PartsError("link", `${path} is a new or changed link, which is not supported.`, { files: [path] });
  }
  return { mode, hash, data };
}

/** Writes files as one commit through `git fast-import`: one process, however many files there are. */
async function saveFiles(repo, { folder, files, before, parent, parents = parent ? [parent] : [], ref, message, hasFileModes, isTolerant }) {
  if (files.length > PART_LIMITS.files) throw new PartsError("too_large", `The project has more than ${PART_LIMITS.files} files.`);
  if (!isTolerant) refuseCaseClash([...files.map((file) => file.path), ...(before?.keys() ?? [])]);
  const known = new Set([...(before?.values() ?? [])].map((entry) => entry.hash));
  const tree = new Map();
  const unsupported = [];
  const plainFolders = new Set(), names = new Map();
  let bytesLeft = PART_LIMITS.totalBytes;
  const importer = startImport(repo);
  try {
    for (const file of files) {
      let entry;
      try {
        entry = readEntry(folder, file, { before, hasFileModes, plainFolders, names });
      } catch (error) {
        if (!isTolerant || !(error instanceof PartsError)) throw error;
        unsupported.push(file.path);
        continue;
      }
      const old = before?.get(file.path);
      if (before && isGitModules(file.path.split("/")) && (entry?.hash !== old?.hash || entry?.mode !== old?.mode)) {
        if (!isTolerant) throw new PartsError("gitmodules", `${file.path} would be changed, which is not supported.`, { files: [file.path] });
        unsupported.push(file.path);
        if (old) tree.set(file.path, old);
        continue;
      }
      if (!entry) continue; // deleted
      bytesLeft -= entry.data.length;
      if (bytesLeft < 0) throw new PartsError("too_large", `The files are larger than ${PART_LIMITS.totalBytes / MB} MB together.`);
      tree.set(file.path, { mode: entry.mode, hash: entry.hash });
      if (known.has(entry.hash)) continue;
      known.add(entry.hash);
      await importer.write(`blob\ndata ${entry.data.length}\n`, entry.data, "\n");
    }
    await importer.write(
      `commit ${ref}\nmark :1\ncommitter agent-hub <agent-hub@localhost> ${Math.floor(Date.now() / 1000)} +0000\n`,
      `data ${Buffer.byteLength(message)}\n${message}\n`,
      ...parents.map((hash, index) => `${index ? "merge" : "from"} ${hash}\n`), "deleteall\n",
    );
    for (const [path, { mode, hash }] of tree) await importer.write(`M ${mode} ${hash} ${quoted(path)}\n`);
    const [commit, treeHash] = await importer.finish();
    return { commit, tree: treeHash, files: tree, unsupported };
  } catch (error) {
    await importer.stop();
    throw error;
  }
}

/** A path as fast-import reads it: as it is, or in quotes when it starts with one. */
function quoted(path) {
  return path.startsWith('"') ? `"${path.replace(/["\\]/g, "\\$&")}"` : path;
}

function startImport(repo) {
  const child = spawn("git", ["fast-import", "--quiet", "--done", "--force"], { ...gitOptions(privateEnv(repo)), stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "", failure;
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4096); });
  child.stdin.on("error", () => { /* git ended early: its exit code and stderr say why */ });
  child.on("error", (error) => { failure = error; });
  const ended = new Promise((resolve) => { child.on("close", resolve); child.on("error", () => resolve(-1)); });
  const timer = setTimeout(() => child.kill(), 10 * GIT_TIMEOUT_MS);
  ended.then(() => clearTimeout(timer));
  const problem = () => gitError(failure?.message ?? (/^fatal: (.*)$/m.exec(stderr)?.[1] || "git could not save the files."));
  return {
    async write(...pieces) {
      let isRoom = true;
      for (const piece of pieces) isRoom = child.stdin.write(piece);
      if (isRoom) return;
      const isOver = await Promise.race([new Promise((resolve) => { child.stdin.once("drain", () => resolve(false)); }), ended.then(() => true)]);
      if (isOver) throw problem();
    },
    /** The commit and its tree, once git has written everything. */
    async finish() {
      child.stdin.end('\nget-mark :1\nls :1 ""\ndone\n');
      if (await ended !== 0) throw problem();
      const [, commit, tree] = /^([0-9a-f]{40})\n040000 tree ([0-9a-f]{40})\t/.exec(stdout) ?? [];
      if (!tree) throw problem();
      return [commit, tree];
    },
    async stop() {
      child.kill();
      await ended;
    },
  };
}

// ---- Versions -----------------------------------------------------------------------------------------------------

/** The files of a version: a Map from the path to { mode, hash }. */
export async function readTree(repo, version) {
  const { stdout } = await runGit(["ls-tree", "-r", "-z", "--full-tree", version], { env: privateEnv(repo) });
  return new Map(fieldsOf(stdout).map((line) => {
    const [, mode, hash, path] = /^(\d+) \w+ ([0-9a-f]+)\t([^]*)$/.exec(line);
    return [path, { mode, hash }];
  }));
}

/**
 * The changes from one version to another as text, only those in the subfolder `inside`. The repository has no work tree
 * and no version called HEAD, so a `.gitattributes` that a worker wrote cannot hide a file from the reader.
 */
export async function diffVersions(repo, { from, to, inside = "" }) {
  const args = ["diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", ...(inside ? [`--relative=${inside}/`] : []), from, to, "--"];
  const { stdout } = await runGit(args, { env: privateEnv(repo), maxBytes: PART_LIMITS.diffBytes });
  return stdout.toString("utf8");
}

/** What differs between two trees of readTree(), as landing wants it: [{ path, old, new }] with null for no file. */
export function compareTrees(before, after) {
  const changes = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path) ?? null, now = after.get(path) ?? null;
    if (old?.hash !== now?.hash || old?.mode !== now?.mode) changes.push({ path, old, new: now });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Git's own text merge of two versions, without a working folder. The result can hold conflict markers; `conflicts`
 * names every file that git could not merge alone. `ours` and `theirs` are refs, because their names go into the markers.
 */
export async function mergeVersions(repo, { ours, theirs, ref, message }) {
  const env = privateEnv(repo);
  const { stdout } = await runGit(["merge-tree", "--write-tree", "-z", "--no-messages", ours, theirs], { env, okCodes: [0, 1] });
  const [tree, ...entries] = fieldsOf(stdout);
  if (!/^[0-9a-f]{40}$/.test(tree ?? "")) throw gitError("The merge gave no result.");
  const conflicts = [...new Set(entries.map((entry) => entry.slice(entry.indexOf("\t") + 1)))];
  const [name, email] = ["agent-hub", "agent-hub@localhost"];
  const made = await runGit(["commit-tree", tree, "-p", ours, "-p", theirs, "-m", message], {
    env: { ...env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email },
  });
  const commit = made.stdout.toString("utf8").trim();
  await setRef(repo, ref, commit);
  const files = await readTree(repo, commit);
  refuseCaseClash(files.keys());
  return { commit, tree, files, conflicts };
}

/** Gives a version a name. A version without one could be cleaned up by git. */
export async function setRef(repo, ref, commit) {
  await runGit(["update-ref", ref, commit], { env: privateEnv(repo) });
}

/** Reads file contents from the repository, one after another, with a single git process. Call close() when done. */
export function openContents(repo) {
  const child = spawn("git", ["cat-file", "--batch"], { ...gitOptions(privateEnv(repo)), stdio: ["pipe", "pipe", "ignore"] });
  let chunks = [], size = 0, waiting, isOver = false;
  const take = () => {
    if (!waiting) return;
    const { hash, resolve, reject } = waiting;
    const settle = (action, value) => { waiting = undefined; action(value); };
    if (waiting.needed === undefined) {
      const all = Buffer.concat(chunks);
      chunks = [all];
      const lineEnd = all.indexOf(0x0a);
      if (lineEnd < 0) return isOver ? settle(reject, gitError("git ended before the file was read.")) : undefined;
      const bytes = /^[0-9a-f]+ blob (\d+)$/.exec(all.subarray(0, lineEnd).toString("utf8"))?.[1];
      if (bytes === undefined) {
        chunks = [all.subarray(lineEnd + 1)];
        size = chunks[0].length;
        return settle(reject, new PartsError("missing", `The saved content ${hash} is missing.`));
      }
      Object.assign(waiting, { start: lineEnd + 1, needed: lineEnd + 1 + Number(bytes) + 1 });
    }
    if (size < waiting.needed) return isOver ? settle(reject, gitError("git ended before the file was read.")) : undefined;
    const all = Buffer.concat(chunks);
    const data = Buffer.from(all.subarray(waiting.start, waiting.needed - 1));
    chunks = [all.subarray(waiting.needed)];
    size = chunks[0].length;
    settle(resolve, data);
  };
  child.stdin.on("error", () => { /* "close" tells the reader */ });
  child.stdout.on("data", (chunk) => { chunks.push(chunk); size += chunk.length; take(); });
  child.on("error", () => { isOver = true; take(); });
  const ended = new Promise((resolve) => { child.on("close", () => { isOver = true; take(); resolve(); }); child.on("error", resolve); });
  return {
    read(hash) {
      if (waiting) return Promise.reject(new Error("Read one file after the other."));
      return new Promise((resolve, reject) => { waiting = { hash, resolve, reject }; child.stdin.write(`${hash}\n`); take(); });
    },
    async close() {
      child.stdin.end();
      await ended;
    },
  };
}

// ---- Writing a copy -----------------------------------------------------------------------------------------------

function removeFile(folder, path) {
  const segments = path.split("/");
  fs.rmSync(join(folder, ...segments), { force: true, maxRetries: 5, retryDelay: 100 });
  for (let depth = segments.length - 1; depth > 0; depth -= 1) {
    try { fs.rmdirSync(join(folder, ...segments.slice(0, depth))); } catch { return; /* not empty, or gone already */ }
  }
}

/** Brings a copy from the files in `from` to those in `to`. Files that are in neither stay, such as installed packages. */
export async function writeCopy(repo, { folder, from = new Map(), to }) {
  const changes = compareTrees(from, to);
  for (const change of changes) if (!change.new) removeFile(folder, change.path);
  const contents = openContents(repo);
  const madeFolders = new Set();
  try {
    for (const { path, new: file } of changes) {
      if (!file) continue;
      const segments = path.split("/");
      const target = join(folder, ...segments);
      const parent = dirname(target);
      if (!madeFolders.has(parent)) ensureParents(fs, folder, segments, { mode: 0o777 });
      madeFolders.add(parent);
      const data = await contents.read(file.hash);
      fs.rmSync(target, { force: true, maxRetries: 5, retryDelay: 100 }); // never write through a link that lies there
      if (file.mode === LINK && !IS_WINDOWS) fs.symlinkSync(data.toString("utf8"), target);
      else fs.writeFileSync(target, data, { flag: "wx", mode: file.mode === EXECUTABLE ? 0o777 : 0o666 });
    }
  } finally {
    await contents.close();
  }
}

/** Removes everything in a folder but not the folder itself, which a running helper may have open. */
export function emptyFolder(folder) {
  for (const name of fs.readdirSync(folder)) {
    fs.rmSync(join(folder, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Gives a copy a .git of its own, so that `git diff` and `git status` work for the helper in it. Its history is only
 * `commit`. The hub does not read it again.
 */
export async function giveRepository(repo, { folder, commit }) {
  const own = join(folder, ".git");
  fs.rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  fs.mkdirSync(own);
  fs.cpSync(join(repo, "objects"), join(own, "objects"), { recursive: true });
  const excludes = fs.readFileSync(join(repo, "info", "exclude"), "utf8");
  // A hook or a signing key from the user's own settings has no place in here.
  writeGitFolder(own, { isBare: false, excludes, settings: ["hooksPath = no-hooks", "[commit]", "gpgSign = false"] });
  fs.writeFileSync(join(own, "info", "attributes"), RAW_ATTRIBUTES);
  fs.writeFileSync(join(own, "refs", "heads", "main"), `${commit}\n`);
  const env = privateEnv(own, { GIT_WORK_TREE: folder });
  await runGit(["-C", folder, "read-tree", commit], { env });
  await runGit(["-C", folder, "update-index", "-q", "--refresh"], { env, okCodes: [0, 1] }); // 1: a file differs already
}
