import fs from "node:fs";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { root, hash } from "./platform.js";

export const payloadSchema = 1;
export const payloadFileName = "agent-hub.json.gz";

const payloadDirectories = ["src", "bin", "dsh", "agy", "skills", "examples", "docs", "packaging"];
const payloadFiles = [
  "agents.config.json",
  "package.json",
  "package-lock.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "AGENTS.md",
  "CLAUDE.md",
  "local/.env.example",
];
export function payloadId(files) {
  const lines = files.map((file) => file.path + "\0" + file.sha256).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b2\u00b3\u00b9]|lpt[0-9\u00b2\u00b3\u00b9])(?:\.|$)/i;

function isForbiddenEnvName(name) {
  return (name === ".env" || name.startsWith(".env.")) && name !== ".env.example";
}

export function isSafePayloadPath(relativePath) {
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
  return true;
}

function normalizeText(bytes) {
  if (bytes.includes(0)) return bytes;
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) return bytes;
  return Buffer.from(text.replace(/\r\n?/g, "\n"), "utf8");
}

function joinRelative(base, relativePath) {
  return join(base, ...relativePath.split("/"));
}

/** True for a symbolic link or Windows junction. False when nothing exists there. */
export function isLinkedPath(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink()) return true;
  const parent = dirname(target);
  const name = basename(target);
  try {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      const sameName =
        process.platform === "win32"
          ? entry.name.toLowerCase() === name.toLowerCase()
          : entry.name === name;
      if (sameName && entry.isSymbolicLink()) return true;
    }
  } catch {}
  return false;
}

function walkDirectory(base, relativeDir, files) {
  const full = joinRelative(base, relativeDir);
  if (isLinkedPath(full)) throw new Error("Refusing linked path in payload: " + relativeDir);
  const stat = fs.lstatSync(full);
  if (!stat.isDirectory()) throw new Error("Expected a directory in payload: " + relativeDir);
  const entries = fs.readdirSync(full, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const relativePath = relativeDir + "/" + entry.name;
    const entryFull = joinRelative(base, relativePath);
    const entryStat = fs.lstatSync(entryFull);
    if (entry.isSymbolicLink() || isLinkedPath(entryFull))
      throw new Error("Refusing linked path in payload: " + relativePath);
    if (entryStat.isDirectory()) {
      walkDirectory(base, relativePath, files);
    } else if (entryStat.isFile()) {
      if (isForbiddenEnvName(entry.name))
        throw new Error("Refusing private environment file in payload: " + relativePath);
      if (entry.name.endsWith(".test.js")) continue;
      if (!isSafePayloadPath(relativePath))
        throw new Error("Refusing unsafe path in payload: " + relativePath);
      files.set(relativePath, normalizeText(fs.readFileSync(entryFull)));
    } else {
      throw new Error("Refusing non-regular file in payload: " + relativePath);
    }
  }
}

function checkExplicitPath(base, relativePath) {
  const parts = relativePath.split("/");
  let current = base;
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index]);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    if (isLinkedPath(current)) throw new Error("Refusing linked path in payload: " + relativePath);
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) throw new Error("Expected a directory in payload: " + relativePath);
    } else if (!stat.isFile()) {
      throw new Error("Refusing non-regular file in payload: " + relativePath);
    }
  }
  return current;
}

export function collectPayloadFiles(base = root) {
  const collected = new Map();
  for (const directory of payloadDirectories) {
    const full = join(base, ...directory.split("/"));
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (isLinkedPath(full)) throw new Error("Refusing linked path in payload: " + directory);
    if (!stat.isDirectory()) continue;
    walkDirectory(base, directory, collected);
  }
  for (const relativePath of payloadFiles) {
    const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
    if (isForbiddenEnvName(name))
      throw new Error("Refusing private environment file in payload: " + relativePath);
    const full = checkExplicitPath(base, relativePath);
    if (!full) continue;
    collected.set(relativePath, normalizeText(fs.readFileSync(full)));
  }
  const seenLower = new Set();
  for (const relativePath of collected.keys()) {
    const lower = relativePath.toLowerCase();
    if (seenLower.has(lower))
      throw new Error("Refusing duplicate path by case in payload: " + relativePath);
    seenLower.add(lower);
  }
  return [...collected.entries()]
    .map(([path, bytes]) => ({ path, bytes }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function gitCommit(base) {
  const run = (args) => {
    const folder = fs.mkdtempSync(join(os.tmpdir(), "agent-hub-git-"));
    try {
      const outputFile = join(folder, "out");
      const descriptor = fs.openSync(outputFile, "w");
      let result;
      try {
        result = spawnSync(
          "git",
          ["-c", "safe.directory=" + base.replaceAll("\\", "/"), ...args],
          {
            cwd: base,
            stdio: ["ignore", descriptor, "ignore"],
            windowsHide: true,
            timeout: 60000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
          },
        );
      } finally {
        fs.closeSync(descriptor);
      }
      return {
        status: result.error ? -1 : result.status,
        stdout: fs.readFileSync(outputFile, "utf8"),
      };
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  };
  const head = run(["rev-parse", "HEAD"]);
  if (head.status !== 0) return "unknown";
  const commit = head.stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) return "unknown";
  const status = run(["status", "--porcelain"]);
  if (status.status !== 0) return commit + "-dirty";
  return status.stdout.trim() === "" ? commit : commit + "-dirty";
}

export function buildPayload(base = root, options = {}) {
  const manifest = JSON.parse(fs.readFileSync(join(base, "package.json"), "utf8"));
  if (manifest.name !== "agent-hub") throw new Error("Expected an agent-hub checkout.");
  if (options.extraFiles !== undefined && !Array.isArray(options.extraFiles))
    throw new Error("Expected a list of extra payload files.");
  const entries = collectPayloadFiles(base);
  const seenLower = new Set(entries.map((entry) => entry.path.toLowerCase()));
  for (const extra of options.extraFiles ?? []) {
    if (!extra || typeof extra !== "object") throw new Error("Invalid extra payload file.");
    const relativePath = extra.path;
    if (!isSafePayloadPath(relativePath))
      throw new Error("Refusing unsafe path in payload: " + relativePath);
    const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
    if (isForbiddenEnvName(name))
      throw new Error("Refusing private environment file in payload: " + relativePath);
    if (!(extra.bytes instanceof Uint8Array))
      throw new Error("Expected bytes for payload file: " + relativePath);
    const lower = relativePath.toLowerCase();
    if (seenLower.has(lower))
      throw new Error("Refusing duplicate path by case in payload: " + relativePath);
    seenLower.add(lower);
    entries.push({
      path: relativePath,
      bytes: Buffer.isBuffer(extra.bytes) ? extra.bytes : Buffer.from(extra.bytes),
    });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files = entries.map(({ path, bytes }) => ({
    path,
    sha256: hash(bytes),
    data: bytes.toString("base64"),
  }));
  return {
    schema: payloadSchema,
    name: "agent-hub",
    version: manifest.version,
    commit: options.commit ?? gitCommit(base),
    builtAt: options.builtAt ?? new Date().toISOString(),
    id: payloadId(files),
    files,
  };
}

export function encodePayload(payload) {
  return gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
}
