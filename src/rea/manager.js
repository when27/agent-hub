// Lifecycle of the optional Reverse Engineer Anything (REA) integration: status, staged install,
// verification, updates, rollback, removal and client registrations. No npm package imports.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { programFile } from "../executable-lookup.js";
import { findNpm, isTestRun, reaDryRunMessage } from "../updater/platform.js";
import {
  REA_CLIENT_IDS, REA_CREDIT, REA_DAILY_MS, REA_DEFAULT_VERSION, REA_MAX_MCP_OUTPUT_BYTES, REA_MAX_OUTPUT_BYTES,
  REA_PACKAGE, REA_SUPPORTED_MAJOR,
} from "./constants.js";
import {
  backupsDir, checkNodeCompatibility, compareSemver, parseSemver, readReaState, reaRoot,
  tryAcquireReaLock, validateReaVersion, versionsDir, withReaLock, writeAtomicFile, writeReaState,
} from "./state.js";

const REA_BLOCK_START = "# agent-hub:rea";
const REA_BLOCK_END = "# /agent-hub:rea";
const CLIENTS_DEFAULT = ["dsh"];
const MAX_PROFILE_BYTES = 4 * 1024 * 1024;
const OFFLINE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "REA_OFFLINE"]);
const MAX_NPM_OUTPUT_BYTES = 2 * 1024 * 1024;
const REA_PENDING_SPAWN_MS = 60 * 1000;
const REA_READ_ONLY_ACTIONS = new Set(["status", "check", "identify"]);

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => typeof value === "string" && value))];
}

function readTextFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { error: "not a regular file" };
    if (stat.size > MAX_PROFILE_BYTES) return { error: "larger than 4 MiB" };
    return { text: fs.readFileSync(file, "utf8") };
  } catch (error) {
    if (error?.code === "ENOENT") return { text: null };
    return { error: "could not be read" };
  }
}

function isDirectory(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function isFile(target) {
  try { return fs.statSync(target).isFile(); } catch { return false; }
}

function lstatOrNull(target) {
  try { return fs.lstatSync(target); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function comparePathText(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isStrictlyWithin(parent, child) {
  const rel = path.relative(comparePathText(parent), comparePathText(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function canonicalExistingPath(target) {
  const absolute = path.resolve(target);
  const rest = [];
  let current = absolute;
  for (let guard = 0; guard < 64; guard += 1) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
  return absolute;
}

function assertSafeReaTree(stateDir, { requireVersions = false, createRoots = false } = {}) {
  const local = path.join(path.resolve(stateDir), "local");
  const root = reaRoot(stateDir);
  const versions = versionsDir(stateDir);
  const checkDir = (dir, label, { required = false, create = false } = {}) => {
    const stat = lstatOrNull(dir);
    if (!stat) {
      if (required) throw new Error(`The REA ${label} folder is missing.`);
      if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return null;
    }
    if (stat.isSymbolicLink()) throw new Error(`The REA ${label} folder is a symbolic link.`);
    if (!stat.isDirectory()) throw new Error(`The REA ${label} path is not a folder.`);
    return dir;
  };
  checkDir(local, "local", { required: false });
  const rootFound = checkDir(root, "state", { required: requireVersions, create: createRoots });
  const versionsFound = checkDir(versions, "versions", { required: requireVersions, create: createRoots && Boolean(rootFound || createRoots) });
  if (rootFound && versionsFound) {
    const rootReal = fs.realpathSync.native(rootFound);
    const versionsReal = fs.realpathSync.native(versionsFound);
    if (!isStrictlyWithin(rootReal, versionsReal)) {
      throw new Error("The REA versions folder is outside the REA state folder.");
    }
  }
  return { root: rootFound, versions: versionsFound };
}

function assertSafeReaDirectory(stateDir, target, { requireExists = true, label = "REA folder" } = {}) {
  assertSafeReaTree(stateDir, { requireVersions: false });
  const rootPath = path.resolve(reaRoot(stateDir));
  const absolute = path.resolve(target);
  const rel = path.relative(rootPath, absolute);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`The ${label} is outside the REA state folder.`);
  }
  let current = rootPath;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) {
      if (requireExists) throw new Error(`The ${label} is missing.`);
      return;
    }
    if (stat.isSymbolicLink()) throw new Error(`The ${label} uses a symbolic link.`);
    if (!stat.isDirectory()) throw new Error(`The ${label} is not a folder.`);
  }
  const rootReal = fs.existsSync(rootPath) ? fs.realpathSync.native(rootPath) : null;
  if (rootReal) {
    const targetReal = fs.realpathSync.native(absolute);
    if (!isStrictlyWithin(rootReal, targetReal)) {
      throw new Error(`The ${label} is outside the REA state folder.`);
    }
  }
}

function assertSafeVersionDir(stateDir, version, { mustExist = true, kind = "version" } = {}) {
  const exact = validateReaVersion(version);
  const tree = assertSafeReaTree(stateDir, { requireVersions: mustExist });
  if (!tree.versions) {
    if (mustExist) throw new Error(`The REA versions folder is missing.`);
    return null;
  }
  const dir = path.join(tree.versions, exact);
  const stat = lstatOrNull(dir);
  if (!stat) {
    if (mustExist) throw new Error(`The REA ${kind} folder for ${exact} is missing.`);
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`The REA ${kind} folder for ${exact} is not a safe folder.`);
  }
  assertSafeReaDirectory(stateDir, dir, { requireExists: true, label: `REA ${kind} folder for ${exact}` });
  return { dir, real: fs.realpathSync.native(dir), versions: tree.versions };
}

function isReaRepositoryUrl(value) {
  if (typeof value !== "string") return false;
  let text = value.trim();
  if (!text) return false;
  if (text.startsWith("git+")) text = text.slice(4);
  text = text.replace(/^git:\/\//i, "https://").replace(/^ssh:\/\/git@/i, "https://").replace(/^git@github\.com:/i, "https://github.com/");
  text = text.replace(/\.git$/i, "").replace(/\/+$/, "");
  try {
    const url = new URL(text);
    if (url.hostname.toLowerCase() !== "github.com") return false;
    return url.pathname.toLowerCase().replace(/\/+$/, "") === "/morluto/rea";
  } catch {
    return false;
  }
}

function repositoryUrlOf(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  if (typeof meta.repositoryUrl === "string") return meta.repositoryUrl;
  if (typeof meta["repository.url"] === "string") return meta["repository.url"];
  if (typeof meta.repository === "string") return meta.repository;
  if (meta.repository && typeof meta.repository === "object" && typeof meta.repository.url === "string") {
    return meta.repository.url;
  }
  return undefined;
}

function integrityOf(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  if (typeof meta.dist?.integrity === "string" && meta.dist.integrity) return meta.dist.integrity;
  if (typeof meta["dist.integrity"] === "string" && meta["dist.integrity"]) return meta["dist.integrity"];
  if (typeof meta.integrity === "string" && meta.integrity) return meta.integrity;
  return undefined;
}

function engineNodeOf(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  for (const value of [meta.engines?.node, meta["engines.node"], meta.engineNode, meta.minNode]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function listFieldOf(value) {
  if (Array.isArray(value)) {
    return uniqueStrings(value.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        if (typeof item.id === "string") return item.id;
        if (typeof item.name === "string") return item.name;
      }
      return undefined;
    }));
  }
  if (value && typeof value === "object") return uniqueStrings(Object.keys(value));
  return undefined;
}

function runtimeFieldOf(meta) {
  if (!meta || typeof meta !== "object") return undefined;
  const value = meta.runtime ?? meta.reaRuntime;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object") {
    for (const key of ["name", "id", "runtime", "version"]) {
      if (typeof value[key] === "string" && value[key].trim()) return value[key].trim();
    }
  }
  return undefined;
}

/** Normalizes dotted npm `view --json` keys and nested package metadata into one shape. */
export function normalizeRegistryMetadata(raw, exact) {
  const data = Array.isArray(raw) ? raw[0] : raw;
  if (!data || typeof data !== "object") throw new Error("The npm registry returned no package details.");
  const engineNode = engineNodeOf(data);
  const providers = listFieldOf(data.providers ?? data.reaProviders);
  const permissions = listFieldOf(data.permissions ?? data.reaPermissions);
  const runtime = runtimeFieldOf(data);
  const out = {
    version: typeof data.version === "string" && data.version ? data.version : exact,
    repositoryUrl: repositoryUrlOf(data),
    integrity: integrityOf(data),
  };
  if (engineNode !== undefined) {
    out.engineNode = engineNode;
    out.minNode = engineNode;
  }
  if (providers !== undefined) out.providers = providers;
  if (permissions !== undefined) out.permissions = permissions;
  if (runtime !== undefined) out.runtime = runtime;
  return out;
}

function isOfflineError(error) {
  const code = String(error?.code ?? "").toUpperCase();
  if (OFFLINE_CODES.has(code)) return true;
  return /offline|network|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH/i.test(String(error?.message ?? ""));
}

export function parseJsonOutput(stdout, options = {}) {
  const truncated = typeof options === "boolean" ? options : Boolean(options?.truncated);
  if (truncated) {
    const error = new Error("REA returned more output than the allowed limit.");
    error.truncated = true;
    throw error;
  }
  const text = String(stdout ?? "").trim();
  if (!text) throw new Error("REA returned no output.");
  try { return JSON.parse(text); } catch { /* search for the last JSON value below */ }
  let start = text.lastIndexOf("{");
  while (start >= 0) {
    try { return JSON.parse(text.slice(start)); } catch { /* keep looking */ }
    if (start === 0) break;
    start = text.lastIndexOf("{", start - 1);
  }
  throw new Error("REA returned output that is not JSON.");
}

function collectBoundedStream(stream, limit) {
  const chunks = [];
  let size = 0;
  let truncated = false;
  const onData = (chunk) => {
    if (size >= limit) { truncated = true; return; }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const kept = buf.subarray(0, limit - size);
    size += kept.length;
    if (kept.length) chunks.push(kept);
    if (kept.length < buf.length) truncated = true;
  };
  stream?.on("data", onData);
  return () => ({ text: Buffer.concat(chunks).toString("utf8"), truncated });
}

function runProcess(command, args, {
  cwd, env = process.env, timeoutMs = 120000, maxOutputBytes = MAX_NPM_OUTPUT_BYTES, input,
} = {}) {
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        shell: false,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const readStdout = collectBoundedStream(child.stdout, maxOutputBytes);
    const readStderr = collectBoundedStream(child.stderr, maxOutputBytes);
    let settled = false;
    let timedOut = false;
    let timer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
    }, Math.max(100, Number(timeoutMs) || 120000));
    timer.unref?.();
    child.once("error", (error) => finish(reject, error));
    child.once("close", (code) => {
      const stdout = readStdout();
      const stderr = readStderr();
      if (timedOut) {
        const error = new Error("REA did not answer before the time limit.");
        error.code = "REA_TIMEOUT";
        finish(reject, error);
        return;
      }
      finish(resolvePromise, {
        code: code ?? 1,
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        truncated: stdout.truncated || stderr.truncated,
      });
    });
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => { /* the child may exit before reading it */ });
      child.stdin.end(input);
    }
  });
}

async function runNpm(args, { env = process.env, platform = process.platform, cwd, timeoutMs = 120000 } = {}) {
  const npmCli = findNpm();
  let command;
  let fullArgs;
  if (npmCli) {
    command = process.execPath;
    fullArgs = [npmCli, ...args];
  } else {
    command = programFile("npm", env, platform);
    fullArgs = args;
  }
  let result;
  try {
    result = await runProcess(command, fullArgs, {
      cwd, env, timeoutMs, maxOutputBytes: MAX_NPM_OUTPUT_BYTES,
    });
  } catch (error) {
    if (error?.code === "REA_TIMEOUT") throw error;
    const wrapped = new Error(`npm could not run: ${error?.message || "unknown error"}`);
    wrapped.code = error?.code === "ENOENT" ? "REA_OFFLINE" : error?.code;
    throw wrapped;
  }
  if (result.code !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim().split(/\r?\n/).slice(-2).join(" ");
    const error = new Error(`npm failed: ${detail.slice(0, 300) || `exit code ${result.code}`}`);
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|offline/i.test(detail)) {
      error.code = "REA_OFFLINE";
    }
    throw error;
  }
  return result;
}

function findLicenseFile(packageDir) {
  for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt", "license", "license.md"]) {
    const file = path.join(packageDir, name);
    if (isFile(file)) return file;
  }
  return null;
}

/** Default registry adapter: npm view and a staged npm install, never a floating tag. */
export function createDefaultRegistry({
  env = process.env, platform = process.platform, runNpm: npmRunner = runNpm,
} = {}) {
  const run = async (args, options) => {
    const result = await npmRunner(args, options);
    if (typeof result === "string") return { stdout: result, truncated: false };
    const truncated = typeof result?.stdoutTruncated === "boolean"
      ? result.stdoutTruncated
      : Boolean(result?.truncated);
    return {
      stdout: String(result?.stdout ?? ""),
      truncated,
    };
  };
  return {
    async view(version) {
      const exact = validateReaVersion(version);
      const { stdout, truncated } = await run(
        ["view", `${REA_PACKAGE}@${exact}`, "version", "engines", "repository", "dist", "--json"],
        { env, platform },
      );
      const parsed = parseJsonOutput(stdout, { truncated });
      return normalizeRegistryMetadata(parsed, exact);
    },
    async install(version, stageDir) {
      const exact = validateReaVersion(version);
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      writeAtomicFile(path.join(stageDir, "package.json"), JSON.stringify({
        name: "agent-hub-rea-stage",
        private: true,
        version: "1.0.0",
      }, null, 2) + "\n");
      await run(
        ["install", "--prefix", stageDir, "--ignore-scripts", "--no-audit", "--no-fund", `${REA_PACKAGE}@${exact}`],
        { env, platform, cwd: stageDir, timeoutMs: 15 * 60 * 1000 },
      );
      const packageDir = path.join(stageDir, "node_modules", REA_PACKAGE);
      const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
      if (pkg.version !== exact) throw new Error(`The downloaded REA version is ${pkg.version}, expected ${exact}.`);
      if (!isReaRepositoryUrl(repositoryUrlOf(pkg))) {
        throw new Error("The downloaded REA package does not point to morluto/rea.");
      }
      const licenseFile = findLicenseFile(packageDir);
      let integrity;
      try {
        const lock = JSON.parse(fs.readFileSync(path.join(stageDir, "package-lock.json"), "utf8"));
        integrity = lock.packages?.[`node_modules/${REA_PACKAGE}`]?.integrity;
      } catch { /* npm may not write a lockfile; view still supplies integrity */ }
      return {
        version: pkg.version,
        repositoryUrl: repositoryUrlOf(pkg),
        integrity,
        licensePresent: Boolean(licenseFile),
        licenseText: licenseFile ? fs.readFileSync(licenseFile, "utf8") : undefined,
        providers: listFieldOf(pkg.reaProviders ?? pkg.providers),
        permissions: listFieldOf(pkg.reaPermissions ?? pkg.permissions),
        runtime: runtimeFieldOf(pkg),
        engineNode: engineNodeOf(pkg),
        minNode: engineNodeOf(pkg),
      };
    },
    async latestStable({ major = REA_SUPPORTED_MAJOR } = {}) {
      const { stdout, truncated } = await run(["view", `${REA_PACKAGE}@^${major}`, "version", "--json"], { env, platform });
      const parsed = parseJsonOutput(stdout, { truncated });
      const list = (Array.isArray(parsed) ? parsed : [parsed])
        .map((item) => (typeof item === "string" ? item : item?.version))
        .filter((item) => typeof item === "string" && parseSemver(item) && parseSemver(item).major === major)
        .sort((a, b) => compareSemver(b, a));
      if (!list.length) throw new Error(`No stable ${REA_PACKAGE} ${major}.x release was found.`);
      return { version: list[0] };
    },
  };
}

function launcherTarget(stateDir, version, stageDir) {
  let root;
  let rootReal;
  if (stageDir !== undefined && stageDir !== null) {
    assertSafeReaDirectory(stateDir, stageDir, { requireExists: true, label: "REA staged version folder" });
    root = path.resolve(String(stageDir));
    rootReal = fs.realpathSync.native(root);
  } else {
    const info = assertSafeVersionDir(stateDir, version, { mustExist: true, kind: "version" });
    root = info.dir;
    rootReal = info.real;
  }
  const packageDir = path.join(root, "node_modules", REA_PACKAGE);
  for (const dir of [path.join(root, "node_modules"), packageDir]) {
    const stat = lstatOrNull(dir);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("The REA package folder is not a safe folder.");
    }
  }
  const packageReal = fs.realpathSync.native(packageDir);
  if (!isStrictlyWithin(rootReal, packageReal)) {
    throw new Error("The REA package folder is outside its version folder.");
  }
  const packageJson = path.join(packageDir, "package.json");
  const packageJsonStat = lstatOrNull(packageJson);
  if (!packageJsonStat || packageJsonStat.isSymbolicLink() || !packageJsonStat.isFile()) {
    throw new Error("The REA package.json is not a regular file.");
  }
  const packageJsonReal = fs.realpathSync.native(packageJson);
  if (!isStrictlyWithin(rootReal, packageJsonReal)) {
    throw new Error("The REA package.json leaves its version folder.");
  }
  const pkg = JSON.parse(fs.readFileSync(packageJson, "utf8"));
  const bin = pkg.bin;
  let entry;
  if (typeof bin === "string") entry = bin;
  else if (bin && typeof bin === "object") entry = bin.rea ?? bin["rea-agents"] ?? Object.values(bin).find((value) => typeof value === "string");
  if (typeof entry !== "string" || !entry) throw new Error("The REA package has no executable entrypoint.");
  const resolved = path.resolve(packageDir, entry);
  if (!isStrictlyWithin(packageDir, resolved)) {
    throw new Error("The REA package entrypoint leaves its package folder.");
  }
  let current = packageDir;
  for (const part of path.relative(packageDir, resolved).split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat || stat.isSymbolicLink()) throw new Error("The REA executable entrypoint uses a symbolic link.");
    if (current === resolved && !stat.isFile()) throw new Error("The REA executable entrypoint is not a regular file.");
    if (current !== resolved && !stat.isDirectory()) throw new Error("The REA executable entrypoint is not in a safe folder.");
  }
  const realEntry = fs.realpathSync.native(resolved);
  if (!isStrictlyWithin(rootReal, realEntry)) {
    throw new Error("The REA executable entrypoint leaves its version folder.");
  }
  let entryStat;
  try { entryStat = fs.statSync(realEntry); } catch { entryStat = null; }
  if (!entryStat || !entryStat.isFile()) throw new Error("The REA executable entrypoint is not a regular file.");
  return { command: process.execPath, args: [realEntry] };
}

/** Default launcher adapter: starts the staged JS entrypoint with Node, arguments as an array. */
export function createDefaultLauncher(stateDir, { env = process.env } = {}) {
  async function runRaw(version, args, {
    stageDir, timeoutMs = 30000, maxOutputBytes = REA_MAX_OUTPUT_BYTES, cwd = os.tmpdir(), input,
  } = {}) {
    const target = launcherTarget(stateDir, version, stageDir);
    return runProcess(target.command, [...target.args, ...args], {
      cwd,
      env,
      timeoutMs: timeoutMs || 30000,
      maxOutputBytes: maxOutputBytes || REA_MAX_OUTPUT_BYTES,
      input,
    });
  }

  async function run(version, args, options = {}) {
    const result = await runRaw(version, args, options);
    if (result.code !== 0) {
      const detail = String(result.stderr || result.stdout || "").trim().slice(0, 300);
      throw new Error(`REA exited with code ${result.code}: ${detail}`);
    }
    return result;
  }

  return {
    resolve(version, stageDir) {
      const target = launcherTarget(stateDir, version, stageDir);
      return { command: target.command, args: [...target.args, "mcp"] };
    },
    run,
    async doctor(version, options = {}) {
      const result = await runRaw(version, ["doctor", "--json"], { timeoutMs: 30000, ...options });
      if (result.stdoutTruncated) {
        const error = new Error("REA returned more output than the allowed limit.");
        error.truncated = true;
        throw error;
      }
      if (result.code === 0) return parseJsonOutput(result.stdout, { truncated: false });
      if (result.code === 1) {
        try {
          const parsed = parseJsonOutput(result.stdout, { truncated: false });
          if (hasRecognizableDoctorReport(parsed) && !doctorFailed(parsed)) return parsed;
        } catch { /* fall through to exit-code error */ }
      }
      const detail = String(result.stderr || result.stdout || "").trim().slice(0, 300);
      throw new Error(`REA exited with code ${result.code}: ${detail}`);
    },
    async mcp(version, options = {}) {
      const init = JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "agent-hub", version: "1.0.0" } },
      });
      const initializedNotice = JSON.stringify({
        jsonrpc: "2.0", method: "notifications/initialized", params: {},
      });
      const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const result = await runRaw(version, ["mcp"], {
        timeoutMs: 30000,
        maxOutputBytes: REA_MAX_MCP_OUTPUT_BYTES,
        ...options,
        input: `${init}\n${initializedNotice}\n${list}\n`,
      });
      if (result.stdoutTruncated) {
        const error = new Error("REA returned more output than the allowed limit.");
        error.truncated = true;
        throw error;
      }
      if (result.code !== 0) return { ok: false, tools: [] };
      let initialized = false;
      let hasError = false;
      const tools = [];
      for (const line of String(result.stdout).split(/\r?\n/)) {
        const text = line.trim();
        if (!text.startsWith("{")) continue;
        try {
          const message = JSON.parse(text);
          if (message?.id === 1) {
            if (message.error || !message.result || typeof message.result !== "object") hasError = true;
            else initialized = true;
          } else if (message?.id === 2) {
            if (message.error) hasError = true;
            else if (Array.isArray(message.result?.tools)) {
              for (const tool of message.result.tools) {
                if (typeof tool === "string") tools.push(tool);
                else if (typeof tool?.name === "string") tools.push(tool.name);
              }
            }
          }
        } catch { /* ignore non-JSON log lines */ }
      }
      const uniqueTools = uniqueStrings(tools);
      return { ok: initialized && !hasError && uniqueTools.length > 0, tools: uniqueTools };
    },
    async identify(version, request = {}) {
      const fileArgs = request.filePath ? [String(request.filePath)] : [];
      const budgetMs = Math.max(1000, Number(request.timeoutMs) || 30000);
      const startedAt = Date.now();
      const maxOutputBytes = request.maxOutputBytes ?? REA_MAX_OUTPUT_BYTES;
      const primary = await runRaw(version, ["inspect-artifact", "--json", ...fileArgs], {
        timeoutMs: budgetMs,
        maxOutputBytes,
        stageDir: request.stageDir,
      });
      if (primary.stdoutTruncated) {
        const error = new Error("REA returned more output than the allowed limit.");
        error.truncated = true;
        throw error;
      }
      if (primary.code === 0) {
        try {
          const parsed = parseJsonOutput(primary.stdout, { truncated: false });
          if (inspectIdentifyPayload(parsed).ok) return parsed;
        } catch { /* fall through to byte-entropy fallback */ }
      }
      const remainingMs = budgetMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        const error = new Error("REA did not answer before the time limit.");
        error.code = "REA_TIMEOUT";
        throw error;
      }
      const fallback = await run(version, ["inspect-byte-entropy", "--json", ...fileArgs], {
        timeoutMs: remainingMs,
        maxOutputBytes,
        stageDir: request.stageDir,
      });
      const parsedFallback = parseJsonOutput(fallback.stdout, { truncated: fallback.stdoutTruncated });
      const check = inspectIdentifyPayload(parsedFallback);
      if (!check.ok) throw new Error(check.error);
      return parsedFallback;
    },
  };
}

function scanInstalledVersions(stateDir, state) {
  const found = new Set(Array.isArray(state?.installedVersions) ? state.installedVersions : []);
  try {
    const tree = assertSafeReaTree(stateDir, { requireVersions: false });
    if (!tree.versions) return [...found].filter((version) => parseSemver(version)).sort(compareSemver);
    for (const entry of fs.readdirSync(tree.versions, { withFileTypes: true })) {
      const stat = lstatOrNull(path.join(tree.versions, entry.name));
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      if (parseSemver(entry.name)) found.add(entry.name);
    }
  } catch { /* no versions folder yet */ }
  return [...found].filter((version) => parseSemver(version)).sort(compareSemver);
}

function normalizeProviders(doctor) {
  if (!doctor || typeof doctor !== "object") return [];
  const byId = new Map();
  const add = (id, available) => {
    if (typeof id !== "string" || !id) return;
    const name = id.slice(0, 80);
    const previous = byId.get(name);
    byId.set(name, { id: name, available: previous ? previous.available || available : available });
  };
  const addList = (list, available, { defaultAvailable = available } = {}) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === "string") add(item, defaultAvailable);
      else if (item && typeof item === "object") {
        const isAvail = typeof item.available === "boolean"
          ? (available ? item.available : false)
          : defaultAvailable;
        add(String(item.id ?? item.name ?? ""), isAvail);
      }
    }
  };
  const native = doctor.native_analysis ?? doctor.nativeAnalysis;
  addList(native?.available_providers, true);
  addList(native?.availableProviders, true);
  addList(native?.unavailable_providers, false);
  addList(native?.unavailableProviders, false);
  addList(doctor.providers, true);
  addList(doctor.providerInspections, true, { defaultAvailable: false });
  addList(doctor.provider_inspections, true, { defaultAvailable: false });
  if (doctor.providers && !Array.isArray(doctor.providers) && typeof doctor.providers === "object") {
    for (const [id, value] of Object.entries(doctor.providers)) {
      const available = typeof value === "object" && value !== null ? value.available !== false : Boolean(value);
      add(id, available);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function capabilitiesFrom(doctor, mcp, providers) {
  const tools = Array.isArray(mcp?.tools)
    ? uniqueStrings(mcp.tools.map((tool) => (typeof tool === "string" ? tool : tool?.name))).sort()
    : [];
  let runtime = typeof doctor?.runtime === "string" ? doctor.runtime : doctor?.runtime?.version ?? null;
  if (!runtime && Array.isArray(doctor?.checks)) {
    const nodeCheck = doctor.checks.find((item) => String(item?.name ?? "").toLowerCase() === "node");
    if (typeof nodeCheck?.details?.runtime === "string" && nodeCheck.details.runtime) {
      runtime = nodeCheck.details.runtime;
    }
  }
  return {
    tools,
    providers: providers.map((provider) => provider.id).sort(),
    availableProviders: providers.filter((provider) => provider.available).map((provider) => provider.id).sort(),
    doctorOk: true,
    sampleOk: true,
    runtime,
    permissions: Array.isArray(doctor?.permissions) ? doctor.permissions.filter((item) => typeof item === "string") : [],
  };
}

const IDENTIFY_ERROR_CODES = new Set([
  "unsupported_target",
  "target_unavailable",
  "command_not_found",
  "invalid_target",
  "analysis_failed",
  "error",
]);

function errorMessageOf(value) {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 300);
  if (value && typeof value === "object") {
    if (typeof value.message === "string" && value.message.trim()) return value.message.trim().slice(0, 300);
    if (typeof value.error === "string" && value.error.trim()) return value.error.trim().slice(0, 300);
    return "REA reported an error.";
  }
  return null;
}

export function inspectIdentifyPayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "REA returned no identification result." };
  }
  if (raw.ok === false || (raw.error !== undefined && raw.error !== null && raw.error !== false)) {
    return { ok: false, error: errorMessageOf(raw.error) ?? "REA could not identify the file." };
  }
  const code = typeof raw.code === "string" ? raw.code.trim().toLowerCase() : "";
  const category = typeof raw.category === "string" ? raw.category.trim().toLowerCase() : "";
  if (IDENTIFY_ERROR_CODES.has(code) || IDENTIFY_ERROR_CODES.has(category)
    || (code && /error|fail|invalid|unsupported|unavailable|not_found/.test(code))) {
    const detail = errorMessageOf(raw.message) ?? `REA reported ${code || category}.`;
    return { ok: false, error: detail };
  }
  const normalizedResult = raw.normalized_result && typeof raw.normalized_result === "object" && !Array.isArray(raw.normalized_result)
    ? raw.normalized_result
    : null;
  const hasFileType = (typeof raw.fileType === "string" && raw.fileType.trim().length > 0)
    || (typeof raw.file_type === "string" && raw.file_type.trim().length > 0);
  const hasObservations = (Array.isArray(raw.observations) && raw.observations.length > 0)
    || (Array.isArray(raw.findings) && raw.findings.length > 0);
  const hasEvidence = (Array.isArray(raw.evidence) && raw.evidence.length > 0)
    || (Array.isArray(raw.evidenceReferences) && raw.evidenceReferences.length > 0)
    || (Array.isArray(raw.evidence_references) && raw.evidence_references.length > 0);
  const hasNormalizedResult = Boolean(normalizedResult && Object.keys(normalizedResult).length > 0);
  const hasSubjectFormat = typeof raw.subject?.identity?.format === "string" && raw.subject.identity.format.trim().length > 0;
  const hasEvidenceV2 = hasNormalizedResult
    || hasSubjectFormat
    || (typeof raw.evidence_id === "string" && raw.evidence_id.trim().length > 0
      && typeof raw.operation === "string" && raw.operation.trim().length > 0);
  if (!hasFileType && !hasObservations && !hasEvidence && !hasEvidenceV2) {
    return { ok: false, error: "REA returned no usable identification data." };
  }
  return { ok: true };
}

function hasRecognizableDoctorReport(doctor) {
  if (!doctor || typeof doctor !== "object" || Array.isArray(doctor)) return false;
  if (Array.isArray(doctor.checks) && doctor.checks.length > 0) return true;
  if (Array.isArray(doctor.providerInspections) || Array.isArray(doctor.provider_inspections)) return true;
  if (doctor.native_analysis && typeof doctor.native_analysis === "object") return true;
  if (doctor.nativeAnalysis && typeof doctor.nativeAnalysis === "object") return true;
  return false;
}

function doctorFailed(doctor) {
  if (!doctor || typeof doctor !== "object" || Array.isArray(doctor)) return true;
  if (doctor.ok === false || (doctor.error !== undefined && doctor.error !== null && doctor.error !== false)) return true;
  if (["error", "failed", "fail"].includes(String(doctor.status ?? "").toLowerCase())) return true;
  if (typeof doctor.code === "string" && /not_found|error|invalid|fail/i.test(doctor.code) && !Array.isArray(doctor.checks)) return true;
  if (Array.isArray(doctor.checks)) {
    for (const check of doctor.checks) {
      const name = String(check?.name ?? "").toLowerCase();
      if ((name === "node" || name === "host") && check?.ok !== true) return true;
    }
  }
  const explicitOk = doctor.ok === true
    || String(doctor.status ?? "").toLowerCase() === "ok"
    || doctor.healthy === true;
  if (!explicitOk && !hasRecognizableDoctorReport(doctor)) return true;
  return false;
}

function sampleResultLooksUsable(result) {
  return inspectIdentifyPayload(result).ok;
}

async function verifyVersion({ launcher, version, stageDir, previousCapabilities }) {
  try {
    const doctor = await launcher.doctor(version, { stageDir });
    if (doctorFailed(doctor)) {
      return { ok: false, error: "The staged REA doctor check failed." };
    }
    const mcp = await launcher.mcp(version, { stageDir });
    if (!mcp || typeof mcp !== "object" || mcp.ok === false) {
      return { ok: false, error: "The staged REA MCP server did not initialize." };
    }
    const tools = uniqueStrings((Array.isArray(mcp.tools) ? mcp.tools : []).map((tool) => (typeof tool === "string" ? tool : tool?.name)));
    if (!tools.length) return { ok: false, error: "The staged REA MCP server did not report any tools." };
    const requiredTools = Array.isArray(previousCapabilities?.tools) ? previousCapabilities.tools : [];
    const missing = requiredTools.filter((tool) => !tools.includes(tool));
    if (missing.length) {
      return { ok: false, error: `The staged REA version is missing tools from the working version: ${missing.join(", ")}.` };
    }
    const sampleFile = path.join(os.tmpdir(), `agent-hub-rea-sample-${randomUUID()}.bin`);
    const sampleBytes = Buffer.from("REA sample file for verification.\n", "utf8");
    try {
      fs.writeFileSync(sampleFile, sampleBytes, { mode: 0o600 });
      const inputHash = createHash("sha256").update(sampleBytes).digest("hex");
      const sample = await launcher.identify(version, {
        filePath: sampleFile,
        inputHash,
        options: { sample: true },
        stageDir,
      });
      if (!sampleResultLooksUsable(sample)) {
        return { ok: false, error: "The staged REA version could not identify a known sample file." };
      }
    } finally {
      try { fs.rmSync(sampleFile, { force: true }); } catch { /* temp sample cleanup */ }
    }
    const providers = normalizeProviders(doctor);
    const capabilities = capabilitiesFrom(doctor, mcp, providers);
    return { ok: true, doctor, mcp, providers, capabilities };
  } catch (error) {
    return { ok: false, error: error?.message ? String(error.message).slice(0, 300) : "The staged REA verification failed." };
  }
}

function providerIdsOf(state) {
  const ids = new Set();
  for (const provider of Array.isArray(state?.providers) ? state.providers : []) {
    if (typeof provider === "string") ids.add(provider);
    else if (typeof provider?.id === "string") ids.add(provider.id);
  }
  for (const id of Array.isArray(state?.capabilities?.providers) ? state.capabilities.providers : []) {
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

function checkMinNodeRequirement(spec, currentText, releaseText) {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const branches = trimmed.split("||").map((part) => part.trim()).filter(Boolean);
  if (!branches.length) return null;
  let firstUnsatisfied = null;
  for (const branch of branches) {
    const match = /^(>=|>|\^|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(branch);
    if (!match) {
      return {
        reason: "runtime",
        detail: `REA ${releaseText} specifies Node.js requirement "${trimmed}", which needs review.`,
      };
    }
    const operator = match[1] || "=";
    const major = match[2];
    const minor = match[3] ?? "0";
    const patch = match[4] ?? "0";
    const requiredText = `${major}.${minor}.${patch}`;
    if (!parseSemver(requiredText)) {
      return {
        reason: "runtime",
        detail: `REA ${releaseText} specifies Node.js requirement "${trimmed}", which needs review.`,
      };
    }
    const display = match[4] !== undefined ? requiredText : (match[3] !== undefined ? `${major}.${minor}` : major);
    const cmp = compareSemver(currentText, requiredText);
    const ok = operator === ">" ? cmp > 0
      : operator === "=" ? cmp === 0
      : operator === "^" ? cmp >= 0 && Number(currentText.split(".")[0]) === Number(major)
      : cmp >= 0;
    if (ok) return null;
    if (!firstUnsatisfied) {
      firstUnsatisfied = operator === "="
        ? `REA ${releaseText} needs Node.js ${display}.`
        : `REA ${releaseText} needs Node.js ${display} or newer.`;
    }
  }
  return firstUnsatisfied ? { reason: "runtime", detail: firstUnsatisfied } : null;
}

function detectReview(meta, state, nodeVersion = process.versions.node) {
  if (!meta || typeof meta !== "object") return null;
  const previous = state?.capabilities ?? {};
  const previousRuntime = typeof previous.runtime === "string" ? previous.runtime : null;
  if (typeof meta.runtime === "string" && meta.runtime && previousRuntime && meta.runtime !== previousRuntime) {
    return { reason: "runtime", detail: `REA switches its runtime from ${previousRuntime} to ${meta.runtime}.` };
  }
  const knownProviders = providerIdsOf(state);
  if (Array.isArray(meta.providers) && knownProviders.size > 0) {
    const added = meta.providers
      .map((provider) => (typeof provider === "string" ? provider : provider?.id))
      .filter((id) => typeof id === "string" && id && !knownProviders.has(id));
    if (added.length) return { reason: "new-provider", detail: `REA would add external providers: ${uniqueStrings(added).join(", ")}.` };
  }
  const previousPermissions = new Set(Array.isArray(previous.permissions) ? previous.permissions : []);
  if (Array.isArray(meta.permissions)) {
    const added = meta.permissions.filter((permission) => typeof permission === "string" && permission && !previousPermissions.has(permission));
    if (added.length) return { reason: "permissions", detail: `REA would add permissions: ${uniqueStrings(added).join(", ")}.` };
  }
  if (typeof meta.minNode === "string" && meta.minNode.trim()) {
    const current = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(nodeVersion ?? process.versions.node));
    const releaseText = typeof meta.version === "string" && meta.version ? meta.version : "this release";
    if (!current) {
      return {
        reason: "runtime",
        detail: `REA ${releaseText} specifies Node.js requirement "${meta.minNode.trim()}", which needs review.`,
      };
    }
    const currentText = `${current[1]}.${current[2]}.${current[3]}`;
    const nodeReview = checkMinNodeRequirement(meta.minNode, currentText, releaseText);
    if (nodeReview) return nodeReview;
  }
  return null;
}

function detectCapabilityReview(capabilities, providers, state) {
  if (!state?.capabilities || typeof state.capabilities !== "object") return null;
  const previous = state.capabilities;
  if (capabilities && typeof capabilities === "object") {
    const knownProviders = providerIdsOf(state);
    const nextProviders = uniqueStrings([
      ...(Array.isArray(capabilities.providers) ? capabilities.providers : []),
      ...(Array.isArray(providers) ? providers.map((provider) => (typeof provider === "string" ? provider : provider?.id)) : []),
    ]);
    const addedProviders = nextProviders.filter((id) => typeof id === "string" && id && !knownProviders.has(id)).sort();
    if (addedProviders.length) {
      return { reason: "new-provider", detail: `REA would add external providers: ${addedProviders.join(", ")}.` };
    }
  }
  const previousPermissions = new Set(Array.isArray(previous.permissions) ? previous.permissions : []);
  if (capabilities && Array.isArray(capabilities.permissions)) {
    const added = capabilities.permissions
      .filter((permission) => typeof permission === "string" && permission && !previousPermissions.has(permission))
      .sort();
    if (added.length) {
      return { reason: "permissions", detail: `REA would add permissions: ${uniqueStrings(added).join(", ")}.` };
    }
  }
  const previousRuntime = typeof previous.runtime === "string" ? previous.runtime : null;
  const nextRuntime = typeof capabilities?.runtime === "string" ? capabilities.runtime : null;
  if (previousRuntime && nextRuntime && previousRuntime !== nextRuntime) {
    return { reason: "runtime", detail: `REA switches its runtime from ${previousRuntime} to ${nextRuntime}.` };
  }
  return null;
}

function markerSpans(text) {
  const spans = [];
  let offset = 0;
  let openStart = -1;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineNoCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = lineNoCr.trim();
    if (trimmed === REA_BLOCK_START) {
      if (openStart >= 0) throw new Error("Malformed REA managed block: nested opening marker.");
      openStart = offset + lineNoCr.indexOf(REA_BLOCK_START);
    } else if (trimmed === REA_BLOCK_END) {
      if (openStart < 0) throw new Error("Malformed REA managed block: unexpected closing marker.");
      const endOffset = offset + lineNoCr.indexOf(REA_BLOCK_END) + REA_BLOCK_END.length;
      spans.push({ start: openStart, end: endOffset });
      openStart = -1;
    }
    offset += rawLine.length + (i < lines.length - 1 ? 1 : 0);
  }
  if (openStart >= 0) throw new Error("Malformed REA managed block: incomplete block.");
  return spans;
}

function removeSpan(text, span) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let start = span.start;
  let end = span.end;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, start))) start = lineStart;
  if (text.startsWith("\r\n", end)) end += 2;
  else if (text[end] === "\n") end += 1;
  const left = text.slice(0, start);
  const right = text.slice(end);
  if (!left && !right) return "";
  if (!left.endsWith("\n") && right && !right.startsWith("\n") && !right.startsWith("\r\n")) return left + right;
  return (left + right).replace(/(?:\r?\n){3,}/g, eol + eol);
}

function hasReaBlock(text) {
  try { return markerSpans(text).length > 0; } catch { return false; }
}

function upsertReaBlock(text, block) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const normalized = `${REA_BLOCK_START}${eol}${block.trimEnd().split(/\r?\n/).join(eol)}${eol}${REA_BLOCK_END}`;
  const spans = markerSpans(text);
  if (spans.length === 0) {
    if (text.trim() === "" || text.trim() === "[]") return `${normalized}${eol}`;
    let next = text;
    if (!next.endsWith("\n")) next += eol;
    if (!next.endsWith(eol + eol)) next += eol;
    return next + normalized + eol;
  }
  let next = text;
  for (let index = spans.length - 1; index >= 1; index -= 1) next = removeSpan(next, spans[index]);
  const first = spans[0];
  const atEnd = first.end >= text.length;
  next = next.slice(0, first.start) + normalized + next.slice(first.end);
  if (atEnd && !next.endsWith("\n")) next += eol;
  return next;
}

function removeReaBlock(text) {
  const spans = markerSpans(text);
  if (!spans.length) return { text, changed: false };
  let next = text;
  for (let index = spans.length - 1; index >= 0; index -= 1) next = removeSpan(next, spans[index]);
  return { text: next, changed: true };
}

function clientConfigRoot(client, { home, env } = {}) {
  if (client === "claude_code") {
    if (typeof env?.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()) return env.CLAUDE_CONFIG_DIR.trim();
    return typeof home === "string" && home.trim() ? home.trim() : null;
  }
  if (client === "codex") {
    if (typeof env?.CODEX_HOME === "string" && env.CODEX_HOME.trim()) return env.CODEX_HOME.trim();
    return typeof home === "string" && home.trim() ? path.join(home.trim(), ".codex") : null;
  }
  if (client === "dsh") {
    if (typeof env?.DSH_HOME === "string" && env.DSH_HOME.trim()) return env.DSH_HOME.trim();
    return typeof home === "string" && home.trim() ? path.join(home.trim(), ".dsh") : null;
  }
  return null;
}

function expectedClientFile(client, file, root) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return false;
  const normalized = rel.split(path.sep).join("/");
  if (client === "dsh") {
    return normalized === "cordis.patch.yml" || /^profiles\/[^/]+\/cordis\.patch\.yml$/.test(normalized);
  }
  if (client === "codex") return normalized === "config.toml";
  if (client === "claude_code") return normalized === ".claude.json";
  return false;
}

function isSafeFileInsideRoot(root, file, { requireRegular = false } = {}) {
  if (typeof root !== "string" || !root.trim() || typeof file !== "string" || !file.trim() || file.includes("\0")) return false;
  let rootStat;
  try { rootStat = fs.lstatSync(root); } catch { return false; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  const rootPath = path.resolve(root);
  const absolute = path.resolve(file);
  const relative = path.relative(rootPath, absolute);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return false;
  let current = rootPath;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) return !requireRegular;
    if (stat.isSymbolicLink()) return false;
    if (current === absolute) {
      if (!stat.isFile()) return false;
    } else if (!stat.isDirectory()) {
      return false;
    }
  }
  const rootReal = fs.realpathSync.native(rootPath);
  const fileReal = canonicalExistingPath(absolute);
  return isStrictlyWithin(rootReal, fileReal);
}

function clientDescriptorFileValid(client, file, root) {
  if (typeof root !== "string" || !root.trim() || typeof file !== "string" || !file.trim() || file.includes("\0")) return false;
  if (!expectedClientFile(client, file, root)) return false;
  return isSafeFileInsideRoot(root, file, { requireRegular: false });
}

function descriptorAllowed(descriptor, { home, env } = {}) {
  try {
    if (!descriptor || typeof descriptor !== "object") return false;
    if (!REA_CLIENT_IDS.includes(descriptor.client)) return false;
    if (typeof descriptor.file !== "string" || !descriptor.file.trim() || descriptor.file.includes("\0")) return false;
    const authoritative = clientConfigRoot(descriptor.client, { home, env });
    const root = authoritative || (typeof descriptor.root === "string" && descriptor.root.trim() ? descriptor.root : null);
    if (!root) return false;
    return clientDescriptorFileValid(descriptor.client, descriptor.file, root);
  } catch {
    return false;
  }
}

function isBackupFile(stateDir, backup) {
  try {
    return isSafeFileInsideRoot(backupsDir(stateDir), backup, { requireRegular: true });
  } catch {
    return false;
  }
}

function dshConfigFiles(home, env) {
  const dshHome = clientConfigRoot("dsh", { home, env });
  const existing = [];
  const rootPatch = path.join(dshHome, "cordis.patch.yml");
  if (isFile(rootPatch)) existing.push({ profile: "default", file: rootPatch, root: dshHome });
  const profilesDir = path.join(dshHome, "profiles");
  if (isDirectory(profilesDir)) {
    let entries = [];
    try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(); } catch { entries = []; }
    for (const name of entries) {
      const file = path.join(profilesDir, name, "cordis.patch.yml");
      if (isFile(file)) existing.push({ profile: name, file, root: dshHome });
    }
  }
  if (existing.length) return existing;
  return [{ profile: "default", file: rootPatch, root: dshHome }];
}

function dshPatchBlock({ command, args, version }) {
  const quoted = (value) => JSON.stringify(String(value));
  const lines = [
    "- insert:",
    "    - id: mcp-rea",
    '      name: "@deepseek-ai/dsh-mcp-client"',
    "      config:",
    "        serverName: rea",
    "        transport: stdio",
    `        command: ${quoted(command)}`,
    "        args:",
    ...args.map((arg) => `          - ${quoted(arg)}`),
    "        env:",
    `          REA_MANAGED_BY: "agent-hub"`,
    `          REA_VERSION: ${quoted(version)}`,
  ];
  return lines.join("\n");
}

function codexTomlBlock({ command, args, version }) {
  const quoted = (value) => JSON.stringify(String(value));
  return [
    "[mcp_servers.rea]",
    `command = ${quoted(command)}`,
    `args = [${args.map(quoted).join(", ")}]`,
    "",
    "[mcp_servers.rea.env]",
    'REA_MANAGED_BY = "agent-hub"',
    `REA_VERSION = ${quoted(version)}`,
  ].join("\n");
}

function claudeEntry({ command, args, version }) {
  return {
    command: String(command),
    args: args.map(String),
    env: { REA_MANAGED_BY: "agent-hub", REA_VERSION: version },
  };
}

function clientFilePath(client, home, env) {
  if (client === "claude_code") {
    return path.join(clientConfigRoot(client, { home, env }), ".claude.json");
  }
  if (client === "codex") {
    return path.join(clientConfigRoot(client, { home, env }), "config.toml");
  }
  throw new Error(`Unknown REA client "${client}".`);
}

function backupFile(stateDir, descriptor, file, now) {
  if (descriptor?.backup && isBackupFile(stateDir, descriptor.backup)) return descriptor.backup;
  if (!isFile(file)) return null;
  const folder = backupsDir(stateDir);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const backup = path.join(folder, `${descriptor?.client ?? "client"}-${now}-${randomUUID().slice(0, 8)}.bak`);
  fs.copyFileSync(file, backup);
  return backup;
}

function restoreChanges(changes) {
  for (const change of [...changes].reverse()) {
    try {
      if (change.existed) {
        writeAtomicFile(change.file, typeof change.content === "string" ? change.content : "");
      } else {
        fs.rmSync(change.file, { force: true });
      }
    } catch { /* keep restoring the remaining files */ }
  }
}

function codexHasForeignRea(text) {
  return /^\s*\[mcp_servers\.rea(?:\]|\.)/m.test(text) && !hasReaBlock(text);
}

function verifyDescriptor(descriptor, file, version) {
  try {
    const text = fs.readFileSync(file, "utf8");
    if (descriptor.client === "claude_code") {
      const parsed = JSON.parse(text);
      const entry = parsed?.mcpServers?.rea;
      return entry?.env?.REA_MANAGED_BY === "agent-hub" && entry?.env?.REA_VERSION === version;
    }
    return hasReaBlock(text) && text.includes(JSON.stringify(String(version)));
  } catch {
    return false;
  }
}

async function registerClients({ stateDir, home, env, state, clients, version, launcher, now = Date.now }) {
  const baseHome = typeof home === "string" && home ? home : os.homedir();
  let target;
  if (typeof launcher?.resolve === "function") {
    target = await launcher.resolve(version);
  } else {
    target = {
      command: process.execPath,
      args: [path.join(versionsDir(stateDir), version, "node_modules", REA_PACKAGE, "bin", "rea.js"), "mcp"],
    };
  }
  if (!target || typeof target.command !== "string" || !Array.isArray(target.args)) {
    throw new Error("The REA launcher could not resolve the installed program.");
  }
  const existing = (Array.isArray(state.managedClients) ? state.managedClients : [])
    .filter((item) => descriptorAllowed(item, { home, env }));
  const existingByFile = new Map(existing.map((item) => [`${item.client}:${item.file}`, item]));
  const existingIds = uniqueStrings(existing.map((item) => item.client));
  const requestedIds = clients.length ? uniqueStrings(clients) : existingIds.length ? existingIds : CLIENTS_DEFAULT;
  for (const id of requestedIds) {
    if (!REA_CLIENT_IDS.includes(id)) throw new Error(`Unknown REA client "${id}".`);
  }
  const ids = uniqueStrings([...existingIds, ...requestedIds]);
  const changes = [];
  const managedClients = [];
  try {
    for (const client of ids) {
      if (client === "dsh") {
        const block = dshPatchBlock({ command: target.command, args: target.args, version });
        for (const { profile, file, root } of dshConfigFiles(baseHome, env)) {
          const key = `${client}:${file}`;
          const prior = existingByFile.get(key);
          const read = readTextFile(file);
          if (read.error) throw new Error(`Could not read the DeepSeek Harness profile (${read.error}).`);
          const before = read.text;
          const existed = before !== null;
          const next = upsertReaBlock(before ?? "", block);
          if (before === next && existed) {
            managedClients.push(prior ? { ...prior, client, profile, file, root } : { client, profile, file, root, created: false, backup: null });
            continue;
          }
          const backup = backupFile(stateDir, prior ?? { client }, file, now);
          changes.push({ file, existed, content: before ?? "", backup });
          writeAtomicFile(file, next);
          const descriptor = { client, profile, file, root, created: !existed, backup };
          managedClients.push(descriptor);
        }
        continue;
      }
      if (client === "codex") {
        const file = clientFilePath(client, baseHome, env);
        const root = clientConfigRoot(client, { home: baseHome, env });
        const key = `${client}:${file}`;
        const prior = existingByFile.get(key);
        const read = readTextFile(file);
        if (read.error) throw new Error(`Could not read the Codex configuration (${read.error}).`);
        const before = read.text;
        const existed = before !== null;
        let next;
        if (before !== null && codexHasForeignRea(before)) {
          if (prior && !prior.skipped) throw new Error("The Codex configuration has a REA server that Agent Hub does not manage.");
          managedClients.push({ ...(prior ?? {}), client, profile: "config", file, root, skipped: true, created: false, backup: null });
          continue;
        }
        const block = codexTomlBlock({ command: target.command, args: target.args, version });
        next = upsertReaBlock(before ?? "", block);
        if (before === next && existed) {
          managedClients.push(prior ? { ...prior, client, profile: "config", file, root } : { client, profile: "config", file, root, created: false, backup: null });
          continue;
        }
        const backup = backupFile(stateDir, prior ?? { client }, file, now);
        changes.push({ file, existed, content: before ?? "", backup });
        writeAtomicFile(file, next);
        managedClients.push({ client, profile: "config", file, root, created: !existed, backup });
        continue;
      }
      if (client === "claude_code") {
        const file = clientFilePath(client, baseHome, env);
        const root = clientConfigRoot(client, { home: baseHome, env });
        const key = `${client}:${file}`;
        const prior = existingByFile.get(key);
        const read = readTextFile(file);
        if (read.error) throw new Error(`Could not read the Claude Code configuration (${read.error}).`);
        const before = read.text;
        const existed = before !== null;
        let config = {};
        if (before !== null && before.trim() !== "") {
          try { config = JSON.parse(before); } catch { throw new Error("The Claude Code configuration is not valid JSON."); }
          if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("The Claude Code configuration is not a JSON object.");
        }
        const servers = config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
          ? { ...config.mcpServers }
          : {};
        const current = servers.rea;
        if (current && current?.env?.REA_MANAGED_BY !== "agent-hub") {
          if (prior && !prior.skipped) throw new Error("The Claude Code configuration has a REA server that Agent Hub does not manage.");
          managedClients.push({ ...(prior ?? {}), client, profile: "user", file, root, skipped: true, created: false, backup: null });
          continue;
        }
        const entry = claudeEntry({ command: target.command, args: target.args, version });
        const nextConfig = { ...config, mcpServers: { ...servers, rea: entry } };
        const next = JSON.stringify(nextConfig, null, 2) + "\n";
        if (before === next && existed) {
          managedClients.push(prior ? { ...prior, client, profile: "user", file, root } : { client, profile: "user", file, root, created: false, backup: null });
          continue;
        }
        const backup = backupFile(stateDir, prior ?? { client }, file, now);
        changes.push({ file, existed, content: before ?? "", backup });
        writeAtomicFile(file, next);
        managedClients.push({ client, profile: "user", file, root, created: !existed, backup });
      }
    }
    for (const descriptor of managedClients) {
      if (descriptor.skipped) continue;
      if (!verifyDescriptor(descriptor, descriptor.file, version)) {
        throw new Error(`The REA registration could not be verified for ${descriptor.client}.`);
      }
    }
    return {
      managedClients,
      snapshots: changes.map((change) => ({ ...change })),
      restore: () => restoreChanges(changes),
    };
  } catch (error) {
    restoreChanges(changes);
    throw error;
  }
}

function unregisterClients(stateDir, descriptors, { home, env } = {}) {
  const warnings = [];
  const removed = [];
  const failures = [];
  for (const descriptor of Array.isArray(descriptors) ? descriptors : []) {
    if (!descriptor || typeof descriptor !== "object") continue;
    if (descriptor.skipped) continue;
    if (!descriptorAllowed(descriptor, { home, env })) continue;
    const client = descriptor.client;
    let succeeded = false;
    try {
      if (!isFile(descriptor.file)) {
        succeeded = true;
      } else {
        const text = fs.readFileSync(descriptor.file, "utf8");
        let next;
        let changed = false;
        if (client === "claude_code") {
          const config = JSON.parse(text);
          const entry = config?.mcpServers?.rea;
          if (entry && entry?.env?.REA_MANAGED_BY === "agent-hub") {
            const servers = { ...config.mcpServers };
            delete servers.rea;
            const copy = { ...config };
            if (Object.keys(servers).length) copy.mcpServers = servers;
            else delete copy.mcpServers;
            next = JSON.stringify(copy, null, 2) + "\n";
            changed = true;
          }
        } else {
          const result = removeReaBlock(text);
          if (result.changed) {
            next = result.text;
            changed = true;
          }
        }
        if (changed) {
          if (!next.trim() && descriptor.created) {
            fs.rmSync(descriptor.file, { force: true });
          } else {
            writeAtomicFile(descriptor.file, next);
          }
          removed.push({ client, file: descriptor.file });
        }
        succeeded = true;
      }
    } catch (error) {
      const message = `Could not remove the REA entry from ${descriptor.file}: ${error?.message || "write failed"}`;
      warnings.push(message);
      failures.push({ descriptor, client, file: descriptor.file, error: message });
      succeeded = false;
    }
    if (succeeded) {
      try {
        if (isBackupFile(stateDir, descriptor.backup)) fs.rmSync(descriptor.backup, { force: true });
      } catch { /* best effort cleanup */ }
    }
  }
  return { removed, warnings, failures };
}

function parseClientsOption(clients) {
  if (clients === undefined || clients === null) return [];
  if (!Array.isArray(clients)) throw new Error("REA clients must be a list of client ids.");
  for (const id of clients) {
    if (typeof id !== "string" || !REA_CLIENT_IDS.includes(id)) throw new Error(`Unknown REA client "${String(id)}".`);
  }
  return uniqueStrings(clients);
}

/** Local status only. Never contacts npm; a capability probe runs the already installed launcher with a bound. */
export async function getReaStatus({
  stateDir, launcher, nodeVersion = process.versions.node, refresh = false, env, home,
} = {}) {
  const state = readReaState(stateDir);
  const installedVersions = scanInstalledVersions(stateDir, state);
  let providers = state.providers;
  let capabilities = state.capabilities;
  if (state.activeVersion && installedVersions.includes(state.activeVersion) && (refresh || !capabilities)) {
    try {
      const activeLauncher = launcher ?? createDefaultLauncher(stateDir, { env });
      const doctor = await activeLauncher.doctor(state.activeVersion, { timeoutMs: 5000, maxOutputBytes: REA_MAX_OUTPUT_BYTES });
      const probed = normalizeProviders(doctor);
      if (probed.length || !providers.length) providers = probed;
      if (!capabilities) capabilities = capabilitiesFrom(doctor, { tools: ["identify_file"] }, providers);
    } catch { /* a probe never breaks status */ }
  }
  let licenseFilePresent = false;
  if (state.activeVersion && parseSemver(state.activeVersion)) {
    try {
      const info = assertSafeVersionDir(stateDir, state.activeVersion, { mustExist: true, kind: "version" });
      licenseFilePresent = isFile(path.join(info.dir, "LICENSE"));
    } catch { licenseFilePresent = false; }
  }
  const licensePresent = state.licensePresent || licenseFilePresent;
  return {
    credit: REA_CREDIT,
    enabled: Boolean(state.enabled),
    managedBy: state.managedBy,
    activeVersion: state.activeVersion,
    previousVersion: state.previousVersion,
    pinnedVersion: state.pinnedVersion,
    autoUpdate: state.autoUpdate,
    node: checkNodeCompatibility(nodeVersion),
    installedVersions,
    registrations: (state.managedClients || [])
      .filter((item) => descriptorAllowed(item, { home, env }))
      .map((item) => ({
        client: item.client,
        profile: item.profile,
        file: item.file,
        created: item.created === true,
        skipped: item.skipped === true,
      })),
    providers: Array.isArray(providers) ? providers : [],
    capabilities,
    lastCheckAt: state.lastCheckAt,
    pendingActivation: state.pendingActivation,
    pendingReview: state.pendingReview,
    rejectedVersions: state.rejectedVersions,
    lastError: state.lastError,
    licensePresent,
  };
}

async function installReaUnlocked({
  stateDir, version, pin = false, autoUpdate, clients = [], registry, launcher, isBusy,
  now = Date.now, allowMajor = false, env = process.env, home, writeState = writeReaState, preservePinning = false,
} = {}) {
  const write = typeof writeState === "function" ? writeState : writeReaState;
  const state = readReaState(stateDir);
  let stageDir;
  let target;
  let staged = false;
  const cleanupStage = () => {
    if (!staged || !stageDir) return;
    try {
      const stat = lstatOrNull(stageDir);
      if (stat && !stat.isSymbolicLink()) fs.rmSync(stageDir, { recursive: true, force: true });
      else if (stat) fs.rmSync(stageDir, { force: true });
    } catch { /* best effort */ }
    staged = false;
  };
  const reject = async (message, extra = {}) => {
    cleanupStage();
    const next = readReaState(stateDir);
    next.rejectedVersions = uniqueStrings([...(next.rejectedVersions || []), version]);
    if (next.pendingActivation === version) next.pendingActivation = null;
    if (next.pendingInstall?.version === version) next.pendingInstall = null;
    next.lastError = message;
    try { await write(stateDir, next); } catch { /* status still reports the error */ }
    return {
      ok: false,
      error: message,
      message: `Could not install REA ${version}: ${message}`,
      rejected: true,
      ...extra,
    };
  };
  try {
    assertSafeReaTree(stateDir, { createRoots: true });
    stageDir = path.join(versionsDir(stateDir), `.staging-${version}-${randomUUID()}`);
    target = path.join(versionsDir(stateDir), version);
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    staged = true;
    assertSafeReaDirectory(stateDir, stageDir, { requireExists: true, label: "REA staging folder" });
    const metaRaw = await registry.view(version);
    if (!metaRaw || typeof metaRaw !== "object") throw new Error("The REA registry returned no package details.");
    const meta = normalizeRegistryMetadata(metaRaw, version);
    if (meta.version && meta.version !== version) {
      throw new Error(`The REA registry returned version ${meta.version}, expected ${version}.`);
    }
    const repoUrl = repositoryUrlOf(meta);
    if (!isReaRepositoryUrl(repoUrl)) {
      throw new Error("The REA package does not point to the morluto/rea repository.");
    }
    const expectedIntegrity = integrityOf(meta);
    const installed = await registry.install(version, stageDir);
    if (!installed || typeof installed !== "object") throw new Error("The REA package could not be staged.");
    if (installed.version && installed.version !== version) {
      throw new Error(`The staged REA package is version ${installed.version}, expected ${version}.`);
    }
    const stagedRepo = repositoryUrlOf(installed);
    if (stagedRepo && !isReaRepositoryUrl(stagedRepo)) {
      throw new Error("The staged REA package does not point to the morluto/rea repository.");
    }
    const installedIntegrity = integrityOf(installed);
    if (expectedIntegrity && installedIntegrity && expectedIntegrity !== installedIntegrity) {
      throw new Error("The REA package integrity check failed.");
    }
    if (!expectedIntegrity && !installedIntegrity) {
      throw new Error("No package integrity was available to verify the REA download.");
    }
    const packageDir = path.join(stageDir, "node_modules", REA_PACKAGE);
    const licenseFile = findLicenseFile(packageDir);
    if (installed.licensePresent === false || (!licenseFile && !installed.licenseText)) {
      throw new Error("The staged REA package is missing its upstream LICENSE file.");
    }
    const licenseText = installed.licenseText ?? (licenseFile ? fs.readFileSync(licenseFile, "utf8") : null);
    const verification = await verifyVersion({
      launcher,
      version,
      stageDir,
      previousCapabilities: state.capabilities,
    });
    if (!verification.ok) throw new Error(verification.error || "The staged REA version failed verification.");

    const capabilityReview = detectCapabilityReview(verification.capabilities, verification.providers, state);
    if (capabilityReview && !allowMajor) {
      cleanupStage();
      const pendingReview = { version, reason: capabilityReview.reason, detail: capabilityReview.detail, at: now() };
      const fresh = readReaState(stateDir);
      fresh.pendingReview = pendingReview;
      fresh.lastError = null;
      try { await write(stateDir, fresh); } catch { /* status still reports the review */ }
      return {
        ok: true,
        skipped: true,
        reason: "review",
        pendingReview,
        activeVersion: fresh.activeVersion,
        capabilities: fresh.capabilities,
        providers: fresh.providers,
        message: `REA ${version} needs review before it can be activated (${capabilityReview.reason}).`,
      };
    }

    const targetStat = lstatOrNull(target);
    if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) {
      throw new Error(`The REA version folder for ${version} is not a safe folder.`);
    }
    const activeAlready = state.activeVersion === version && Boolean(targetStat);
    if (activeAlready) {
      cleanupStage();
    } else {
      assertSafeReaDirectory(stateDir, target, { requireExists: false, label: `REA version folder for ${version}` });
      if (targetStat) fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(stageDir, target);
      staged = false;
      assertSafeReaDirectory(stateDir, target, { requireExists: true, label: `REA version folder for ${version}` });
    }
    const licenseAtTarget = path.join(target, "LICENSE");
    if (!isFile(licenseAtTarget)) {
      writeAtomicFile(licenseAtTarget, licenseText ?? `${REA_CREDIT.copyright}\n${REA_CREDIT.license} License\n${REA_CREDIT.repoUrl}\n`);
    }
    const current = readReaState(stateDir);
    current.installedVersions = scanInstalledVersions(stateDir, current);
    current.rejectedVersions = (current.rejectedVersions || []).filter((item) => item !== version);
    current.lastError = null;
    if (typeof isBusy === "function" && await isBusy()) {
      current.pendingActivation = version;
      current.pendingInstall = {
        version,
        pin: Boolean(pin),
        preservePinning: Boolean(preservePinning),
        ...(autoUpdate === undefined ? {} : { autoUpdate: Boolean(autoUpdate) }),
        clients: [...clients],
      };
      current.licensePresent = current.licensePresent || Boolean(licenseText);
      try {
        await write(stateDir, current);
      } catch (error) {
        if (!activeAlready && current.activeVersion !== version) {
          try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        throw error;
      }
      return {
        ok: true,
        staged: true,
        version,
        pendingActivation: version,
        activeVersion: current.activeVersion,
        capabilities: current.capabilities,
        providers: current.providers,
        message: `Staged REA ${version}. It activates after running sessions finish; REA ${current.activeVersion ?? "none"} stays active.`,
      };
    }
    const beforeActivation = JSON.parse(JSON.stringify(current));
    const oldActive = current.activeVersion;
    const next = {
      ...current,
      enabled: true,
      managedBy: "hub",
      activeVersion: version,
      previousVersion: oldActive && oldActive !== version ? oldActive : current.previousVersion,
      pinnedVersion: preservePinning ? current.pinnedVersion : (pin ? version : null),
      autoUpdate: autoUpdate === undefined ? current.autoUpdate : Boolean(autoUpdate),
      pendingActivation: null,
      pendingInstall: null,
      capabilities: verification.capabilities,
      providers: verification.providers,
      licensePresent: true,
      lastError: null,
    };
    const restoreRejectedState = async (message) => {
      if (!activeAlready && beforeActivation.activeVersion !== version) {
        try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      const restored = {
        ...beforeActivation,
        rejectedVersions: uniqueStrings([...(beforeActivation.rejectedVersions || []), version]),
        lastError: message,
      };
      restored.pendingActivation = restored.pendingActivation === version ? null : restored.pendingActivation;
      if (restored.pendingInstall?.version === version) restored.pendingInstall = null;
      restored.installedVersions = scanInstalledVersions(stateDir, restored);
      try { await write(stateDir, restored); } catch { /* previous state stays on disk */ }
      return restored;
    };
    let registration;
    try {
      registration = await registerClients({
        stateDir,
        home,
        env,
        state: next,
        clients,
        version,
        launcher,
        now: now(),
      });
    } catch (error) {
      // Failed activation: put the old state and profile files back, keep the working version.
      const message = error?.message ? String(error.message).slice(0, 300) : "The REA registration failed.";
      const restored = await restoreRejectedState(message);
      return {
        ok: false,
        error: message,
        message: `Could not install REA ${version}: ${message}`,
        rejected: true,
        rolledBack: true,
        activeVersion: restored.activeVersion,
      };
    }
    next.managedClients = registration.managedClients;
    next.installedVersions = scanInstalledVersions(stateDir, next);
    try {
      await write(stateDir, next);
    } catch (error) {
      registration.restore();
      const message = error?.message ? String(error.message).slice(0, 300) : "The REA state could not be saved.";
      await restoreRejectedState(message);
      return {
        ok: false,
        error: message,
        message: `Could not install REA ${version}: ${message}`,
        rejected: true,
        rolledBack: true,
        activeVersion: beforeActivation.activeVersion,
      };
    }
    return {
      ok: true,
      version,
      activeVersion: version,
      previousVersion: next.previousVersion,
      pendingActivation: null,
      capabilities: verification.capabilities,
      providers: verification.providers,
      credit: REA_CREDIT,
      clients: next.managedClients.map((item) => ({ client: item.client, profile: item.profile })),
      message: `Installed REA ${version}.${next.previousVersion ? ` Previous working version: ${next.previousVersion}.` : ""}`,
    };
  } catch (error) {
    return reject(error?.message ? String(error.message).slice(0, 300) : "The REA install failed.");
  }
}

export async function installRea({
  stateDir, version: requestedVersion = REA_DEFAULT_VERSION, pin = false, autoUpdate, clients = [],
  registry, launcher, nodeVersion = process.versions.node, isBusy, now = Date.now, allowMajor = false,
  env = process.env, home, platform = process.platform, writeState = writeReaState, preservePinning = false,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    const error = "A state folder is required for REA.";
    return { ok: false, error, message: `Could not install REA: ${error}` };
  }
  let version;
  try { version = validateReaVersion(requestedVersion); } catch (error) {
    return { ok: false, error: error.message, message: `Could not install REA: ${error.message}` };
  }
  let requestedClients;
  try { requestedClients = parseClientsOption(clients); } catch (error) {
    return { ok: false, error: error.message, message: `Could not install REA: ${error.message}` };
  }
  const parsed = parseSemver(version);
  if (parsed.major > REA_SUPPORTED_MAJOR && !allowMajor) {
    const pendingReview = { version, reason: "major", at: now(), detail: `REA ${version} is a new major version.` };
    const error = `REA ${version} is a new major version (${parsed.major}); review it before installing.`;
    return { ok: false, error, message: error, pendingReview };
  }
  const nodeCheck = checkNodeCompatibility(nodeVersion);
  if (!nodeCheck.ok) return { ok: false, error: nodeCheck.message, message: nodeCheck.message, node: nodeCheck };
  const reg = registry ?? createDefaultRegistry({ env, platform });
  const launch = launcher ?? createDefaultLauncher(stateDir, { env });

  let result;
  try {
    result = await withReaLock(stateDir, () => installReaUnlocked({
      stateDir,
      version,
      pin,
      autoUpdate,
      clients: requestedClients,
      registry: reg,
      launcher: launch,
      isBusy,
      now,
      allowMajor,
      env,
      home,
      writeState,
      preservePinning,
    }), { now });
  } catch (error) {
    if (error?.code === "REA_LOCKED") {
      return { ok: false, code: "REA_LOCKED", error: error.message, message: `Could not install REA: ${error.message}` };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA install failed.";
    return { ok: false, error: message, message: `Could not install REA: ${message}` };
  }
  return result;
}

function isPendingFirstInstall(state) {
  return Boolean(
    state && !state.enabled && state.managedBy === "none"
    && typeof state.pendingActivation === "string" && parseSemver(state.pendingActivation),
  );
}

async function activatePendingUnlocked({
  stateDir, state, launcher, nodeVersion = process.versions.node, isBusy, allowMajor = false, now = Date.now,
  env = process.env, home, writeState = writeReaState, force = false,
} = {}) {
  const version = state.pendingActivation;
  if (!version) return null;
  const write = typeof writeState === "function" ? writeState : writeReaState;
  if (!parseSemver(version)) {
    const error = `The staged REA version (${String(version).slice(0, 40)}) is not valid.`;
    const next = { ...state, pendingActivation: null, pendingInstall: null, lastError: error };
    try { await write(stateDir, next); } catch { /* status still reports the error */ }
    return { ok: false, error, message: error, activeVersion: state.activeVersion };
  }
  const nodeCheck = checkNodeCompatibility(nodeVersion);
  if (!nodeCheck.ok) {
    return {
      ok: false,
      reason: "incompatible-node",
      error: nodeCheck.message,
      message: nodeCheck.message,
      pendingActivation: version,
      activeVersion: state.activeVersion,
      node: nodeCheck,
    };
  }
  if (state.pinnedVersion && state.pinnedVersion !== version && !force) {
    return {
      ok: true,
      skipped: true,
      reason: "pinned",
      pinnedVersion: state.pinnedVersion,
      pendingActivation: version,
      activeVersion: state.activeVersion,
      message: `REA is pinned to ${state.pinnedVersion}; staged REA ${version} was not activated.`,
    };
  }
  if (typeof isBusy === "function" && await isBusy()) {
    return {
      ok: true,
      skipped: true,
      reason: "busy",
      pendingActivation: version,
      activeVersion: state.activeVersion,
      message: `REA ${version} is staged and will activate when sessions are idle.`,
    };
  }
  let versionInfo;
  try {
    versionInfo = assertSafeVersionDir(stateDir, version, { mustExist: true, kind: "staged REA version" });
  } catch (error) {
    const message = error?.message ? String(error.message).slice(0, 300) : "The staged REA version is missing.";
    const next = { ...state, pendingActivation: null, pendingInstall: null, lastError: message };
    try { await write(stateDir, next); } catch { /* status still reports the error */ }
    return { ok: false, error: message, message, activeVersion: state.activeVersion };
  }
  const launch = launcher ?? createDefaultLauncher(stateDir, { env });
  const verification = await verifyVersion({
    launcher: launch,
    version,
    stageDir: versionInfo.dir,
    previousCapabilities: state.capabilities,
  });
  if (!verification.ok) {
    const message = verification.error || `REA ${version} failed verification.`;
    const next = { ...state, lastError: message };
    try { await write(stateDir, next); } catch { /* status still reports the error */ }
    return { ok: false, error: message, message: `Could not activate staged REA ${version}: ${message}`, activeVersion: state.activeVersion };
  }
  const capabilityReview = detectCapabilityReview(verification.capabilities, verification.providers, state);
  if (capabilityReview && !allowMajor) {
    const pendingReview = { version, reason: capabilityReview.reason, detail: capabilityReview.detail, at: now() };
    const next = { ...state, pendingActivation: null, pendingInstall: null, pendingReview, lastError: null };
    try { await write(stateDir, next); } catch { /* status still reports the review */ }
    return {
      ok: true,
      skipped: true,
      reason: "review",
      pendingReview,
      activeVersion: state.activeVersion,
      message: `REA ${version} needs review before it can be activated (${capabilityReview.reason}).`,
    };
  }
  const beforeActivation = JSON.parse(JSON.stringify(state));
  const pendingPrefs = state.pendingInstall?.version === version ? state.pendingInstall : null;
  const nextPinned = pendingPrefs && !pendingPrefs.preservePinning
    ? (pendingPrefs.pin ? version : null)
    : state.pinnedVersion;
  const nextAutoUpdate = pendingPrefs && typeof pendingPrefs.autoUpdate === "boolean"
    ? pendingPrefs.autoUpdate
    : state.autoUpdate;
  const existingClients = (state.managedClients || []).map((item) => item.client).filter((id) => REA_CLIENT_IDS.includes(id));
  const requestedClients = uniqueStrings([...existingClients, ...(pendingPrefs?.clients ?? [])]);
  const next = {
    ...state,
    enabled: true,
    managedBy: "hub",
    activeVersion: version,
    previousVersion: state.activeVersion && state.activeVersion !== version ? state.activeVersion : state.previousVersion,
    pinnedVersion: nextPinned,
    autoUpdate: nextAutoUpdate,
    capabilities: verification.capabilities,
    providers: verification.providers,
    pendingActivation: null,
    pendingInstall: null,
    licensePresent: true,
    installedVersions: scanInstalledVersions(stateDir, state),
    lastError: null,
  };
  let registration;
  try {
    registration = await registerClients({
      stateDir,
      home,
      env,
      state: next,
      clients: requestedClients,
      version,
      launcher: launch,
      now: now(),
    });
  } catch (error) {
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA registration could not be updated.";
    const failed = { ...state, lastError: message };
    try { await write(stateDir, failed); } catch { /* status still reports the error */ }
    return { ok: false, error: message, message: `Could not activate staged REA ${version}: ${message}`, activeVersion: state.activeVersion };
  }
  next.managedClients = registration.managedClients;
  try {
    await write(stateDir, next);
  } catch (error) {
    registration.restore();
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA state could not be saved.";
    try { await write(stateDir, { ...beforeActivation, lastError: message }); } catch { /* previous state stays on disk */ }
    return { ok: false, error: message, message: `Could not activate staged REA ${version}: ${message}`, activeVersion: state.activeVersion };
  }
  return {
    ok: true,
    activated: true,
    updated: true,
    version,
    activeVersion: version,
    previousVersion: next.previousVersion,
    pendingActivation: null,
    capabilities: verification.capabilities,
    providers: verification.providers,
    credit: REA_CREDIT,
    clients: next.managedClients.map((item) => ({ client: item.client, profile: item.profile })),
    message: `Activated staged REA ${version}.`,
  };
}

async function activatePendingRea({
  stateDir, launcher, nodeVersion = process.versions.node, isBusy, allowMajor = false, now = Date.now,
  env = process.env, home, writeState = writeReaState, force = false,
} = {}) {
  try {
    return await withReaLock(stateDir, async () => {
      const state = readReaState(stateDir);
      if (!state.pendingActivation) return null;
      return activatePendingUnlocked({
        stateDir, state, launcher, nodeVersion, isBusy, allowMajor, now, env, home, writeState, force,
      });
    }, { now });
  } catch (error) {
    if (error?.code === "REA_LOCKED") {
      return {
        ok: true, skipped: true, reason: "locked", error: error.message,
        message: "Another REA operation is already running.",
      };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "The staged REA version could not be activated.";
    return { ok: false, error: message, message: `Could not activate staged REA: ${message}` };
  }
}

function updateStateSafely(stateDir, mutate, now, writeState = writeReaState) {
  const write = typeof writeState === "function" ? writeState : writeReaState;
  return withReaLock(stateDir, async () => {
    const state = readReaState(stateDir);
    mutate(state);
    await write(stateDir, state);
    return state;
  }, { now }).catch(() => null);
}

export async function updateRea({
  stateDir, registry, launcher, nodeVersion = process.versions.node, isBusy, force = false, allowMajor = false,
  now = Date.now, env = process.env, home, platform = process.platform, writeState = writeReaState,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) {
    const error = "A state folder is required for REA.";
    return { ok: false, error, message: `Could not update REA: ${error}` };
  }
  const initial = readReaState(stateDir);
  const pendingFirst = isPendingFirstInstall(initial);
  if (!initial.enabled && !pendingFirst) return { ok: true, skipped: true, reason: "disabled", message: "REA is not installed." };
  if (initial.managedBy !== "hub" && !pendingFirst) {
    return { ok: true, skipped: true, reason: "unmanaged", message: "REA is managed by someone else, so Agent Hub left it alone." };
  }
  const stamp = now();

  if (initial.pendingActivation) {
    const activation = await activatePendingRea({
      stateDir, launcher, nodeVersion, isBusy, allowMajor, now, env, home, writeState, force,
    });
    if (activation) {
      if (!activation.activated) return activation;
      if (!force) return activation;
    }
  }
  const current = readReaState(stateDir);
  if (!current.enabled) return { ok: true, skipped: true, reason: "disabled", message: "REA is not installed." };
  if (current.managedBy !== "hub") {
    return { ok: true, skipped: true, reason: "unmanaged", message: "REA is managed by someone else, so Agent Hub left it alone." };
  }
  if (!force && !current.autoUpdate) {
    return { ok: true, skipped: true, reason: "auto-update-off", message: "Automatic REA updates are turned off." };
  }
  if (!force && current.pinnedVersion) {
    return {
      ok: true, skipped: true, reason: "pinned", pinnedVersion: current.pinnedVersion,
      message: `REA is pinned to ${current.pinnedVersion}.`,
    };
  }
  if (!force && current.lastCheckAt && Math.abs(stamp - current.lastCheckAt) < REA_DAILY_MS) {
    return { ok: true, skipped: true, reason: "throttled", message: "REA was already checked in the last 24 hours." };
  }
  const baselineActiveVersion = current.activeVersion;
  const nodeCheck = checkNodeCompatibility(nodeVersion);
  if (!nodeCheck.ok) {
    return { ok: false, reason: "incompatible-node", error: nodeCheck.message, message: nodeCheck.message };
  }
  const reg = registry ?? createDefaultRegistry({ env, platform });
  let latestRaw;
  try {
    latestRaw = await reg.latestStable({ major: REA_SUPPORTED_MAJOR });
  } catch (error) {
    if (isOfflineError(error)) {
      await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; state.lastError = null; }, now, writeState);
      return {
        ok: true, skipped: true, reason: "offline",
        message: "The computer is offline; the REA update check was skipped.",
      };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "Could not check for a REA update.";
    await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; state.lastError = message; }, now, writeState);
    return { ok: false, skipped: true, reason: "error", error: message, message: `Could not check for a REA update: ${message}` };
  }
  const latest = typeof latestRaw === "string" ? { version: latestRaw } : latestRaw;
  let latestVersion;
  try { latestVersion = validateReaVersion(latest?.version); } catch (error) {
    await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; state.lastError = error.message; }, now, writeState);
    return { ok: false, skipped: true, reason: "error", error: error.message, message: `Could not check for a REA update: ${error.message}` };
  }
  const parsed = parseSemver(latestVersion);
  if (parsed.major > REA_SUPPORTED_MAJOR && !allowMajor) {
    const pendingReview = { version: latestVersion, reason: "major", at: stamp, detail: `REA ${latestVersion} is a new major version.` };
    await updateStateSafely(stateDir, (state) => {
      state.lastCheckAt = stamp;
      state.pendingReview = pendingReview;
      state.lastError = null;
    }, now, writeState);
    return {
      ok: true, skipped: true, reason: "review", pendingReview,
      message: `REA ${latestVersion} needs review before installing (${pendingReview.reason}).`,
    };
  }
  const checkState = readReaState(stateDir);
  if (checkState.activeVersion && parseSemver(checkState.activeVersion) && compareSemver(latestVersion, checkState.activeVersion) <= 0) {
    await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; state.lastError = null; }, now, writeState);
    return {
      ok: true, updated: false, upToDate: true, version: checkState.activeVersion, activeVersion: checkState.activeVersion,
      message: `REA ${checkState.activeVersion} is up to date.`,
    };
  }
  if (!force && checkState.rejectedVersions.includes(latestVersion)) {
    await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; }, now, writeState);
    return {
      ok: true, skipped: true, reason: "rejected", version: latestVersion,
      message: `REA ${latestVersion} was rejected earlier and will not be retried automatically.`,
    };
  }
  let meta = { ...latest, version: latestVersion };
  try {
    const viewed = await reg.view(latestVersion);
    const normalized = normalizeRegistryMetadata(viewed, latestVersion);
    meta = { ...meta, ...normalized };
  } catch (error) {
    if (isOfflineError(error)) {
      await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; state.lastError = null; }, now, writeState);
      return {
        ok: true, skipped: true, reason: "offline",
        message: "The computer is offline; the REA update check was skipped.",
      };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "Could not read REA package details.";
    await updateStateSafely(stateDir, (state) => { state.lastCheckAt = stamp; state.lastError = message; }, now, writeState);
    return { ok: false, skipped: true, reason: "error", error: message, message: `Could not read REA package details: ${message}` };
  }
  const review = detectReview(meta, checkState, nodeVersion);
  if (review && !allowMajor) {
    const pendingReview = { version: latestVersion, reason: review.reason, detail: review.detail, at: stamp };
    await updateStateSafely(stateDir, (state) => {
      state.lastCheckAt = stamp;
      state.pendingReview = pendingReview;
      state.lastError = null;
    }, now, writeState);
    return {
      ok: true, skipped: true, reason: "review", pendingReview,
      message: `REA ${latestVersion} needs review before installing (${pendingReview.reason}).`,
    };
  }
  const launch = launcher ?? createDefaultLauncher(stateDir, { env });
  let result;
  try {
    result = await withReaLock(stateDir, async () => {
      const fresh = readReaState(stateDir);
      if (!fresh.enabled) return { ok: true, skipped: true, reason: "disabled", message: "REA is no longer installed." };
      if (fresh.managedBy !== "hub") {
        return { ok: true, skipped: true, reason: "unmanaged", message: "REA is no longer managed by Agent Hub." };
      }
      if (!force && !fresh.autoUpdate) {
        return { ok: true, skipped: true, reason: "auto-update-off", message: "Automatic REA updates are turned off." };
      }
      if (!force && fresh.pinnedVersion) {
        return {
          ok: true, skipped: true, reason: "pinned", pinnedVersion: fresh.pinnedVersion,
          message: `REA is pinned to ${fresh.pinnedVersion}.`,
        };
      }
      if (!force && fresh.rejectedVersions.includes(latestVersion)) {
        return {
          ok: true, skipped: true, reason: "rejected", version: latestVersion,
          message: `REA ${latestVersion} was rejected earlier and will not be retried automatically.`,
        };
      }
      if (fresh.activeVersion !== baselineActiveVersion) {
        if (fresh.activeVersion && parseSemver(fresh.activeVersion) && compareSemver(latestVersion, fresh.activeVersion) <= 0) {
          return {
            ok: true, updated: false, upToDate: true, version: fresh.activeVersion, activeVersion: fresh.activeVersion,
            message: `REA ${fresh.activeVersion} is up to date.`,
          };
        }
        return {
          ok: true, skipped: true, reason: "changed", activeVersion: fresh.activeVersion,
          message: "REA changed while checking for an update; try again.",
        };
      }
      const freshReview = detectReview(meta, fresh, nodeVersion);
      if (freshReview && !allowMajor) {
        const pendingReview = { version: latestVersion, reason: freshReview.reason, detail: freshReview.detail, at: stamp };
        fresh.lastCheckAt = stamp;
        fresh.pendingReview = pendingReview;
        fresh.lastError = null;
        try { await writeState(stateDir, fresh); } catch { /* status still reports the review */ }
        return {
          ok: true, skipped: true, reason: "review", pendingReview,
          message: `REA ${latestVersion} needs review before installing (${pendingReview.reason}).`,
        };
      }
      const managedClientIds = (fresh.managedClients || []).map((item) => item.client).filter((id) => REA_CLIENT_IDS.includes(id));
      const installResult = await installReaUnlocked({
        stateDir,
        version: latestVersion,
        pin: false,
        autoUpdate: fresh.autoUpdate,
        clients: managedClientIds,
        registry: reg,
        launcher: launch,
        isBusy,
        now,
        allowMajor,
        env,
        home,
        writeState,
        preservePinning: true,
      });
      try {
        const after = readReaState(stateDir);
        after.lastCheckAt = stamp;
        if (installResult.ok) {
          after.lastError = null;
          if (installResult.pendingReview) after.pendingReview = installResult.pendingReview;
        } else {
          after.lastError = installResult.error ?? "The REA update failed.";
          if (installResult.pendingReview) after.pendingReview = installResult.pendingReview;
        }
        await writeState(stateDir, after);
      } catch { /* the install result still reports what happened */ }
      return {
        ...installResult,
        updated: Boolean(installResult.ok && !installResult.pendingActivation && !installResult.skipped),
        upToDate: false,
        message: installResult.skipped
          ? (installResult.message ?? `REA ${latestVersion} needs review before installing.`)
          : (installResult.ok
            ? (installResult.pendingActivation
              ? `Staged REA ${installResult.pendingActivation} for activation when sessions are idle.`
              : `Updated REA to ${installResult.version ?? latestVersion}.`)
            : (installResult.message ?? `REA update failed: ${installResult.error ?? "unknown error"}`)),
      };
    }, { now });
  } catch (error) {
    if (error?.code === "REA_LOCKED") {
      return { ok: false, code: "REA_LOCKED", error: error.message, message: `REA update failed: ${error.message}` };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA update failed.";
    return { ok: false, error: message, message: `REA update failed: ${message}` };
  }
  return result;
}

export async function rollbackRea({
  stateDir, launcher, now = Date.now, env = process.env, home, writeState = writeReaState,
} = {}) {
  const write = typeof writeState === "function" ? writeState : writeReaState;
  try {
    return await withReaLock(stateDir, async () => {
      const state = readReaState(stateDir);
      const previous = state.previousVersion;
      if (!previous || !parseSemver(previous)) {
        const error = "No previous working REA version is available for rollback.";
        return { ok: false, error, message: `Could not roll back REA: ${error}` };
      }
      let targetInfo;
      try {
        targetInfo = assertSafeVersionDir(stateDir, previous, { mustExist: true, kind: "previous REA version" });
      } catch {
        const error = `The previous REA version (${previous}) is no longer on disk.`;
        return { ok: false, error, message: `Could not roll back REA: ${error}` };
      }
      const target = targetInfo.dir;
      const launch = launcher ?? createDefaultLauncher(stateDir, { env });
      const verification = await verifyVersion({
        launcher: launch, version: previous, stageDir: target, previousCapabilities: null,
      });
      if (!verification.ok) {
        const error = verification.error || `REA ${previous} failed verification.`;
        return { ok: false, error, message: `Could not roll back REA: ${error}` };
      }
      const currentActive = state.activeVersion;
      const beforeRollback = JSON.parse(JSON.stringify(state));
      let registration;
      try {
        registration = await registerClients({
          stateDir,
          home,
          env,
          state: { ...state, activeVersion: previous },
          clients: (state.managedClients || []).map((item) => item.client).filter((id) => REA_CLIENT_IDS.includes(id)),
          version: previous,
          launcher: launch,
          now: now(),
        });
      } catch (error) {
        const message = error?.message ? String(error.message).slice(0, 300) : "The REA registration could not be updated.";
        return { ok: false, error: message, message: `Could not roll back REA: ${message}` };
      }
      state.previousVersion = currentActive;
      state.activeVersion = previous;
      state.enabled = true;
      state.managedBy = "hub";
      state.capabilities = verification.capabilities;
      state.providers = verification.providers;
      state.managedClients = registration.managedClients;
      state.lastError = null;
      state.pendingActivation = null;
      state.pendingInstall = null;
      state.installedVersions = scanInstalledVersions(stateDir, state);
      try {
        await write(stateDir, state);
      } catch (error) {
        registration.restore();
        const restored = { ...beforeRollback };
        try { await write(stateDir, restored); } catch { /* best effort */ }
        const message = error?.message ? String(error.message).slice(0, 300) : "The REA rollback could not be saved.";
        return {
          ok: false,
          error: message,
          message: `Could not roll back REA: ${message}`,
          rolledBack: true,
          activeVersion: beforeRollback.activeVersion,
        };
      }
      return {
        ok: true,
        activeVersion: previous,
        previousVersion: currentActive,
        capabilities: verification.capabilities,
        providers: verification.providers,
        credit: REA_CREDIT,
        message: `Rolled back REA to ${previous} (previous: ${currentActive ?? "none"}).`,
      };
    }, { now });
  } catch (error) {
    if (error?.code === "REA_LOCKED") {
      return { ok: false, code: "REA_LOCKED", error: error.message, message: `Could not roll back REA: ${error.message}` };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA rollback failed.";
    return { ok: false, error: message, message: `Could not roll back REA: ${message}` };
  }
}

function removeVersionsSafely(stateDir, { keepVersion = null } = {}) {
  const tree = assertSafeReaTree(stateDir, { requireVersions: false });
  if (!tree.versions) return;
  const keep = typeof keepVersion === "string" && parseSemver(keepVersion) ? keepVersion : null;
  if (!keep) {
    fs.rmSync(tree.versions, { recursive: true, force: true });
    return;
  }
  const versionsPath = tree.versions;
  for (const entry of fs.readdirSync(versionsPath, { withFileTypes: true })) {
    if (entry.name === keep) continue;
    const item = path.join(versionsPath, entry.name);
    const stat = lstatOrNull(item);
    if (!stat) continue;
    if (stat.isSymbolicLink()) fs.rmSync(item, { force: true });
    else fs.rmSync(item, { recursive: true, force: true });
  }
}

export async function removeRea({
  stateDir, keepVersions = false, now = Date.now, env, home,
} = {}) {
  try {
    return await withReaLock(stateDir, async () => {
      const state = readReaState(stateDir);
      if (!keepVersions) assertSafeReaTree(stateDir, { requireVersions: false });
      const { removed, warnings, failures } = unregisterClients(stateDir, state.managedClients, { home, env });
      if (failures.length) {
        const failedDescriptors = failures.map((item) => item.descriptor);
        let keptVersions;
        if (!keepVersions) {
          try {
            removeVersionsSafely(stateDir, { keepVersion: state.activeVersion });
          } catch { /* the failed registration still needs its version folder */ }
        }
        keptVersions = scanInstalledVersions(stateDir, { ...state, installedVersions: state.activeVersion ? [state.activeVersion] : [] });
        const error = `Could not remove REA from ${failures.length} client registration${failures.length === 1 ? "" : "s"}.`;
        const next = {
          ...state,
          managedClients: failedDescriptors,
          installedVersions: keptVersions,
          lastError: failures[0].error,
        };
        try { writeReaState(stateDir, next); } catch { /* status still reports the error */ }
        return {
          ok: false,
          partial: true,
          error,
          failedClients: failures.map((item) => ({ client: item.client, file: item.file, error: item.error })),
          removed: removed.map((item) => ({ client: item.client, file: item.file })),
          warnings,
          keptVersions,
          activeVersion: state.activeVersion,
          credit: REA_CREDIT,
          message: `Could not remove REA completely: ${failures[0].error}`,
        };
      }
      if (!keepVersions) {
        try { removeVersionsSafely(stateDir); } catch { /* best effort */ }
      }
      const next = {
        ...state,
        enabled: false,
        managedBy: "none",
        activeVersion: null,
        previousVersion: null,
        pinnedVersion: null,
        managedClients: [],
        capabilities: null,
        providers: [],
        pendingActivation: null,
        pendingInstall: null,
        pendingReview: null,
        installedVersions: keepVersions ? scanInstalledVersions(stateDir, state) : [],
        licensePresent: keepVersions ? state.licensePresent : false,
        lastError: null,
      };
      writeReaState(stateDir, next);
      return {
        ok: true,
        removed: removed.map((item) => ({ client: item.client, file: item.file })),
        warnings,
        keptVersions: keepVersions,
        credit: REA_CREDIT,
        message: `Removed REA${removed.length ? ` and ${removed.length} manager-created registration${removed.length === 1 ? "" : "s"}` : ""}. User-managed servers, providers and project evidence were left alone.`,
      };
    }, { now });
  } catch (error) {
    if (error?.code === "REA_LOCKED") {
      return { ok: false, code: "REA_LOCKED", error: error.message, message: `Could not remove REA: ${error.message}` };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA removal failed.";
    return { ok: false, error: message, message: `Could not remove REA: ${message}` };
  }
}

export async function saveReaSettings({ stateDir, autoUpdate, pinnedVersion, now = Date.now } = {}) {
  if (autoUpdate !== undefined && typeof autoUpdate !== "boolean") {
    const error = "autoUpdate must be true or false.";
    return { ok: false, error, message: `Could not save REA settings: ${error}` };
  }
  let pinned = pinnedVersion;
  if (pinned !== undefined && pinned !== null && pinned !== "") {
    try { pinned = validateReaVersion(pinned); } catch (error) {
      return { ok: false, error: error.message, message: `Could not save REA settings: ${error.message}` };
    }
  } else if (pinned !== undefined) {
    pinned = null;
  }
  try {
    return await withReaLock(stateDir, async () => {
      const state = readReaState(stateDir);
      if (autoUpdate !== undefined) {
        state.autoUpdate = autoUpdate;
        if (state.pendingInstall) delete state.pendingInstall.autoUpdate;
      }
      if (pinned !== undefined) {
        state.pinnedVersion = pinned;
        if (state.pendingInstall) {
          state.pendingInstall.preservePinning = true;
          state.pendingInstall.pin = false;
        }
      }
      writeReaState(stateDir, state);
      return {
        ok: true,
        autoUpdate: state.autoUpdate,
        pinnedVersion: state.pinnedVersion,
        credit: REA_CREDIT,
        message: `Saved REA settings: automatic updates ${state.autoUpdate ? "on" : "off"}${state.pinnedVersion ? `; pinned to ${state.pinnedVersion}` : ""}.`,
      };
    }, { now });
  } catch (error) {
    if (error?.code === "REA_LOCKED") {
      return { ok: false, code: "REA_LOCKED", error: error.message, message: `Could not save REA settings: ${error.message}` };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "The REA settings could not be saved.";
    return { ok: false, error: message, message: `Could not save REA settings: ${message}` };
  }
}

/**
 * Mirrors the agent app update scheduling: returns false with no network or process cost unless
 * REA is enabled, managed by the hub, unpinned, auto-updating and not checked within a day.
 */
export async function checkReaUpdate({
  stateDir, registry, nodeVersion = process.versions.node, now = Date.now, env = process.env,
  platform = process.platform, allowMajor = false,
} = {}) {
  const stamp = now();
  if (typeof stateDir !== "string" || !stateDir) {
    const error = "A state folder is required for REA.";
    return {
      ok: false, checked: false, activeVersion: null, latestVersion: null, updateAvailable: false,
      pendingReview: null, error, message: error,
    };
  }
  const state = readReaState(stateDir);
  const base = { activeVersion: state.activeVersion, latestVersion: null, updateAvailable: false, pendingReview: null };
  const nodeCheck = checkNodeCompatibility(nodeVersion);
  if (!nodeCheck.ok) {
    return { ok: false, checked: false, ...base, error: nodeCheck.message, message: nodeCheck.message };
  }
  const reg = registry ?? createDefaultRegistry({ env, platform });
  let latestRaw;
  try {
    latestRaw = await reg.latestStable({ major: REA_SUPPORTED_MAJOR });
  } catch (error) {
    if (isOfflineError(error)) {
      return {
        ok: true, checked: false, reason: "offline", ...base,
        message: "The computer is offline; could not check for a REA update.",
      };
    }
    const message = error?.message ? String(error.message).slice(0, 300) : "Could not check for a REA update.";
    return { ok: false, checked: false, ...base, error: message, message: `Could not check for a REA update: ${message}` };
  }
  const latest = typeof latestRaw === "string" ? { version: latestRaw } : latestRaw;
  let latestVersion;
  try { latestVersion = validateReaVersion(latest?.version); } catch (error) {
    return {
      ok: false, checked: false, ...base, error: error.message,
      message: `Could not check for a REA update: ${error.message}`,
    };
  }
  const updateAvailable = !state.activeVersion || !parseSemver(state.activeVersion)
    || compareSemver(latestVersion, state.activeVersion) > 0;
  let pendingReview = null;
  const parsed = parseSemver(latestVersion);
  if (parsed.major > REA_SUPPORTED_MAJOR && !allowMajor) {
    pendingReview = {
      version: latestVersion,
      reason: "major",
      at: stamp,
      detail: `REA ${latestVersion} is a new major version.`,
    };
  } else if (updateAvailable) {
    try {
      const viewed = await reg.view(latestVersion);
      const meta = { ...latest, ...normalizeRegistryMetadata(viewed, latestVersion) };
      const review = detectReview(meta, state, nodeVersion);
      if (review && !allowMajor) {
        pendingReview = { version: latestVersion, reason: review.reason, detail: review.detail, at: stamp };
      }
    } catch (error) {
      if (isOfflineError(error)) {
        return {
          ok: true, checked: false, reason: "offline", activeVersion: state.activeVersion,
          latestVersion, updateAvailable, pendingReview: null,
          message: "The computer is offline; could not read REA package details.",
        };
      }
      const message = error?.message ? String(error.message).slice(0, 300) : "Could not read REA package details.";
      return {
        ok: false, checked: false, activeVersion: state.activeVersion, latestVersion,
        updateAvailable, pendingReview: null, error: message,
        message: `Could not read REA package details: ${message}`,
      };
    }
  }
  let message;
  if (!updateAvailable) message = `REA ${state.activeVersion} is up to date (latest stable: ${latestVersion}).`;
  else if (pendingReview) message = `REA ${latestVersion} is available but needs review (${pendingReview.reason}).`;
  else message = `REA ${latestVersion} is available (installed: ${state.activeVersion ?? "none"}).`;
  return {
    ok: true,
    checked: true,
    activeVersion: state.activeVersion,
    latestVersion,
    updateAvailable,
    pendingReview,
    message,
  };
}

function dueAutoSpawnTarget(state, stamp, { requirePending } = {}) {
  const pendingVersion = typeof state.pendingActivation === "string" && parseSemver(state.pendingActivation)
    ? state.pendingActivation
    : null;
  const pending = requirePending ?? Boolean(pendingVersion);
  const pendingFirst = isPendingFirstInstall(state);
  if ((!state.enabled || state.managedBy !== "hub") && !(pending && pendingFirst)) return null;
  if (pending) {
    if (!pendingVersion) return null;
    if (state.pinnedVersion && state.pinnedVersion !== pendingVersion) return null;
    if (state.lastAutoSpawnAt && Math.abs(stamp - state.lastAutoSpawnAt) < REA_PENDING_SPAWN_MS) return null;
    return { pending: true, pendingVersion };
  }
  if (state.pinnedVersion || !state.autoUpdate) return null;
  if (state.lastCheckAt && Math.abs(stamp - state.lastCheckAt) < REA_DAILY_MS) return null;
  if (state.lastAutoSpawnAt && Math.abs(stamp - state.lastAutoSpawnAt) < REA_DAILY_MS) return null;
  return { pending: false, pendingVersion: null };
}

export function startDueReaUpdate({
  stateDir, root, now = Date.now, spawnImpl = spawn, env = process.env, isBusy,
} = {}) {
  const state = readReaState(stateDir);
  const stamp = now();
  const target = dueAutoSpawnTarget(state, stamp);
  if (!target) return false;
  if (target.pending) {
    if (typeof isBusy === "function" && isBusy()) return false;
    try {
      assertSafeVersionDir(stateDir, target.pendingVersion, { mustExist: true, kind: "staged REA version" });
    } catch {
      return false;
    }
  }
  if (isTestRun() && spawnImpl === spawn && !process.env.AGENT_HUB_REA_TEST_SPAWN) return false;
  // A small mark under the lock before starting, so opening several windows does not start several checks.
  if (!markAutoSpawn(stateDir, stamp, { pending: target.pending })) return false;
  try {
    const hubRoot = root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const script = path.join(hubRoot, "bin", "updater.js");
    const child = spawnImpl(process.execPath, [script, "rea", "update"], {
      cwd: os.tmpdir(),
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once?.("error", () => { /* the next window tries again */ });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function markAutoSpawn(stateDir, stamp, { pending = false } = {}) {
  let lock;
  try {
    lock = tryAcquireReaLock(stateDir, { now: () => stamp });
  } catch {
    return false;
  }
  try {
    const state = readReaState(stateDir);
    if (!dueAutoSpawnTarget(state, stamp, { requirePending: pending })) return false;
    state.lastAutoSpawnAt = stamp;
    writeReaState(stateDir, state);
    return true;
  } catch {
    return false;
  } finally {
    lock.release();
  }
}

function event(message, status = "info", extra = {}) {
  return { ...extra, id: "rea", message, status, credit: REA_CREDIT };
}

/** Commands used by `agent-hub rea ...` and the manager GUI. Returns updater-style events. */
export async function runReaCommand(options = {}) {
  const stateDir = options.stateDir;
  const action = typeof options.action === "string" && options.action ? options.action : "status";
  const creditLine = `${REA_CREDIT.name} by ${REA_CREDIT.author} · ${REA_CREDIT.copyright} · ${REA_CREDIT.license} License · ${REA_CREDIT.repoUrl} · npm: ${REA_CREDIT.npmPackage} (${REA_CREDIT.npmUrl})`;
  const common = {
    stateDir,
    nodeVersion: options.nodeVersion,
    env: options.env,
    home: options.home,
    platform: options.platform,
    now: options.now,
  };
  if (options.dryRun === true && !REA_READ_ONLY_ACTIONS.has(action)) {
    return [
      event(creditLine, "info"),
      event(reaDryRunMessage(action, options.version), "planned", { action, dryRun: true }),
    ];
  }
  if (action === "status") {
    const status = await getReaStatus({ ...common, launcher: options.launcher, refresh: options.refresh === true });
    const events = [
      event(creditLine, "info", { credit: REA_CREDIT }),
      event(status.enabled && status.activeVersion
        ? `REA ${status.activeVersion} is installed (managed by ${status.managedBy}). Automatic updates: ${status.autoUpdate ? "on" : "off"}.`
        : "REA is not installed (optional — run agent-hub rea install).", "info", { reaStatus: status }),
      event(status.node.message, status.node.ok ? "info" : "warning"),
    ];
    if (status.previousVersion) events.push(event(`Previous REA version ready for rollback: ${status.previousVersion}.`, "info"));
    if (status.pinnedVersion) events.push(event(`Pinned to REA ${status.pinnedVersion}.`, "info"));
    if (status.pendingActivation) events.push(event(`REA ${status.pendingActivation} is staged and activates when sessions are idle.`, "info"));
    if (status.pendingReview) events.push(event(`REA ${status.pendingReview.version} needs review (${status.pendingReview.reason}).`, "info"));
    if (status.lastError) events.push(event(`Last REA error: ${status.lastError}`, "warning"));
    if (status.enabled && status.registrations.length) {
      const names = status.registrations.map((item) => `${item.client}${item.profile && item.profile !== "default" ? ` (${item.profile})` : ""}`);
      events.push(event(`REA registrations: ${names.join(", ")}.`, "info"));
    }
    if (status.enabled) {
      const available = status.providers.filter((item) => item.available).map((item) => item.id);
      const missing = status.providers.filter((item) => !item.available).map((item) => item.id);
      if (status.providers.length) {
        events.push(event(`REA providers: ${available.length ? available.join(", ") : "none available"}${missing.length ? `; unavailable: ${missing.join(", ")}` : ""}.`, "info"));
      } else {
        events.push(event("REA providers: none detected.", "info"));
      }
    }
    return events;
  }
  if (action === "check") {
    const result = await checkReaUpdate({
      ...common,
      registry: options.registry,
      allowMajor: options.allowMajor === true,
    });
    const events = [event(creditLine, "info")];
    if (!result.ok) {
      events.push(event(result.message ?? `Could not check for a REA update: ${result.error}`, "warning", { result }));
      return events;
    }
    events.push(event(result.message, "info", { result }));
    if (result.pendingReview) {
      events.push(event(result.pendingReview.detail ?? `REA ${result.pendingReview.version} needs review.`, "warning"));
    }
    return events;
  }
  if (action === "install") {
    let autoUpdate;
    if (options.autoUpdate !== undefined) {
      if (typeof options.autoUpdate === "boolean") autoUpdate = options.autoUpdate;
      else if (options.autoUpdate === "on" || options.autoUpdate === "off") autoUpdate = options.autoUpdate === "on";
      else return [event("Use --auto-update on or --auto-update off.", "warning")];
    }
    const result = await installRea({
      ...common,
      version: options.version ?? REA_DEFAULT_VERSION,
      pin: options.pin === true,
      autoUpdate,
      clients: options.clients,
      registry: options.registry,
      launcher: options.launcher,
      isBusy: options.isBusy,
      allowMajor: options.allowMajor === true,
    });
    if (!result.ok) {
      return [event(creditLine, "info"), event(result.message ?? `Could not install REA: ${result.error}`, "warning", { result })];
    }
    const events = [event(creditLine, "info", { credit: REA_CREDIT })];
    if (result.skipped && result.reason === "review") {
      events.push(event(result.message, "warning", { result }));
    } else if (result.pendingActivation) {
      events.push(event(result.message ?? `Staged REA ${result.pendingActivation}. It activates after running sessions finish; REA ${result.activeVersion ?? "none"} stays active.`, "info", { result }));
    } else {
      events.push(event(result.message ?? `Installed REA ${result.version}.${result.previousVersion ? ` Previous working version: ${result.previousVersion}.` : ""}`, "info", { result }));
    }
    if (result.rejected) events.push(event("This REA version was rejected and will not be retried automatically.", "warning"));
    return events;
  }
  if (action === "update") {
    const result = await updateRea({
      ...common,
      registry: options.registry,
      launcher: options.launcher,
      isBusy: options.isBusy,
      force: options.force === true,
      allowMajor: options.allowMajor === true,
    });
    if (!result.ok && result.error) {
      return [event(creditLine, "info"), event(result.message ?? `REA update failed: ${result.error}`, "warning", { result })];
    }
    if (result.skipped) {
      const reasons = {
        disabled: "REA is not installed.",
        unmanaged: "REA is managed by someone else, so Agent Hub left it alone.",
        "auto-update-off": "Automatic REA updates are turned off.",
        pinned: `REA is pinned to ${result.pinnedVersion ?? "its selected version"}.`,
        throttled: "REA was already checked in the last 24 hours.",
        offline: "The computer is offline; the REA update check was skipped.",
        review: `REA ${result.pendingReview?.version ?? "update"} needs review before installing (${result.pendingReview?.reason ?? "new requirement"}).`,
        rejected: `REA ${result.version ?? "release"} was rejected earlier and will not be retried without --force.`,
      };
      return [event(creditLine, "info"), event(result.message ?? reasons[result.reason] ?? `REA update skipped: ${result.reason}.`, "info", { result })];
    }
    if (result.upToDate) {
      return [event(creditLine, "info"), event(result.message ?? `REA ${result.version ?? ""} is up to date.`.replace("  ", " "), "info", { result })];
    }
    if (result.pendingActivation) {
      return [event(creditLine, "info"), event(result.message ?? `Staged REA ${result.pendingActivation} for activation when sessions are idle.`, "info", { result })];
    }
    return [event(creditLine, "info"), event(result.message ?? `Updated REA to ${result.version ?? result.activeVersion}.`, "info", { result })];
  }
  if (action === "rollback") {
    const result = await rollbackRea({ ...common, launcher: options.launcher });
    if (!result.ok) return [event(creditLine, "info"), event(result.message ?? `Could not roll back REA: ${result.error}`, "warning", { result })];
    return [event(creditLine, "info"), event(result.message ?? `Rolled back REA to ${result.activeVersion} (previous: ${result.previousVersion ?? "none"}).`, "info", { result })];
  }
  if (action === "remove") {
    const result = await removeRea({
      stateDir, keepVersions: options.keepVersions === true, now: options.now, env: options.env, home: options.home,
    });
    if (!result.ok) return [event(creditLine, "info"), event(result.message ?? `Could not remove REA: ${result.error}`, "warning", { result })];
    const events = [event(creditLine, "info"), event(result.message, "info", { result })];
    for (const warning of result.warnings || []) events.push(event(warning, "warning"));
    return events;
  }
  if (action === "settings") {
    let pinnedVersion;
    if (options.pin === true) {
      const targetVersion = options.version ?? readReaState(stateDir).activeVersion;
      if (!targetVersion) {
        const error = "Install REA or pass --version X.Y.Z before pinning.";
        return [event(creditLine, "info"), event(`Could not save REA settings: ${error}`, "warning", { result: { ok: false, error } })];
      }
      pinnedVersion = targetVersion;
    } else if (options.version !== undefined) {
      pinnedVersion = null;
    }
    const result = await saveReaSettings({
      stateDir,
      autoUpdate: options.autoUpdate === undefined ? undefined : options.autoUpdate === true || options.autoUpdate === "on",
      pinnedVersion,
      now: options.now,
    });
    if (!result.ok) return [event(creditLine, "info"), event(result.message ?? `Could not save REA settings: ${result.error}`, "warning", { result })];
    return [event(creditLine, "info"), event(result.message ?? `Saved REA settings: automatic updates ${result.autoUpdate ? "on" : "off"}${result.pinnedVersion ? `; pinned to ${result.pinnedVersion}` : ""}.`, "info", { result })];
  }
  if (action === "identify") {
    const filePath = options.filePath;
    if (!filePath) return [event("Use agent-hub rea identify <file>.", "warning", { failed: true })];
    const { identifyFile } = await import("./adapter.js");
    try {
      const result = await identifyFile({
        stateDir,
        filePath,
        projectDir: options.projectDir,
        options: options.identifyOptions ?? {},
        launcher: options.launcher,
        now: options.now,
        env: options.env,
        nodeVersion: options.nodeVersion,
      });
      const summary = [
        `${result.fileType} (${result.cached ? "cached" : "fresh"})`,
        `sha256 ${result.inputHash.slice(0, 12)}…`,
        `REA ${result.reaVersion}`,
      ];
      if (result.observations.length) summary.push(`${result.observations.length} observation${result.observations.length === 1 ? "" : "s"}`);
      if (result.evidence.length) summary.push(`${result.evidence.length} evidence item${result.evidence.length === 1 ? "" : "s"}`);
      if (result.warnings.length) summary.push(`${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}`);
      const events = [
        event(creditLine, "info", { credit: REA_CREDIT }),
        event(`Identified ${filePath}: ${summary.join("; ")}.`, "info", { result }),
      ];
      for (const warning of result.warnings) events.push(event(String(warning), "warning"));
      return events;
    } catch (error) {
      const message = error?.message || "identification failed";
      return [
        event(creditLine, "info"),
        event(`Could not identify ${filePath}: ${message}`, "warning", { result: { ok: false, error: message, code: error?.code } }),
      ];
    }
  }
  return [event(`Unknown REA action "${String(action).slice(0, 40)}". Use status, check, install, update, rollback, remove, settings or identify.`, "warning", { failed: true })];
}
