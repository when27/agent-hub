// Bounded read-only file identification through the managed REA version, with a content-addressed cache.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  REA_CREDIT, REA_IDENTIFY_TIMEOUT_MS, REA_MAX_FILE_BYTES, REA_MAX_OUTPUT_BYTES,
} from "./constants.js";
import { cacheDir, checkNodeCompatibility, parseSemver, readReaState, versionsDir, writeAtomicFile } from "./state.js";
import { createDefaultLauncher, inspectIdentifyPayload } from "./manager.js";

const MAX_TEXT = 4000;

function invalidFile(message, code = "REA_INVALID_FILE") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= 6) return String(value).slice(0, MAX_TEXT);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => normalizeValue(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).slice(0, 50)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      out[key] = normalizeValue(value[key], depth + 1);
    }
    return out;
  }
  return String(value).slice(0, MAX_TEXT);
}

function normalizeList(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 200).map((item) => normalizeValue(item));
}

function stableValue(value, depth = 0) {
  if (value === null || typeof value !== "object") return value;
  if (depth >= 8) return String(value);
  if (Array.isArray(value)) return value.map((item) => stableValue(item, depth + 1));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    out[key] = stableValue(value[key], depth + 1);
  }
  return out;
}

function normalizeOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) return {};
  return normalizeValue(stableValue(options), 0);
}

function hashFile(filePath) {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function validateTargetFile(filePath, projectDir) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0") || filePath.length > 4096) {
    throw invalidFile("Enter a file path.");
  }
  const resolved = path.resolve(filePath.trim());
  let real;
  try { real = fs.realpathSync(resolved); } catch {
    throw invalidFile("The file does not exist or cannot be read.");
  }
  let stat;
  try { stat = fs.statSync(real); } catch {
    throw invalidFile("The file does not exist or cannot be read.");
  }
  if (!stat.isFile()) throw invalidFile("The path is not a regular file.");
  if (stat.size > REA_MAX_FILE_BYTES) {
    throw invalidFile("The file is larger than the 256 MiB REA limit.");
  }
  if (projectDir !== undefined && projectDir !== null) {
    if (typeof projectDir !== "string" || !projectDir.trim() || projectDir.includes("\0")) {
      throw invalidFile("Enter a project folder.");
    }
    let realProject;
    try { realProject = fs.realpathSync(path.resolve(projectDir.trim())); } catch {
      throw invalidFile("The project folder does not exist.");
    }
    if (real !== realProject && !real.startsWith(realProject + path.sep)) {
      throw invalidFile("The file is outside the project folder.");
    }
  }
  return { real };
}

function firstNonEmptyString(values, maxLen = 200) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, maxLen);
  }
  return null;
}

function normalizeIdentifyResult(raw, version) {
  const check = inspectIdentifyPayload(raw);
  if (!check.ok) throw new Error(check.error);
  const rawProviders = raw.providerVersions ?? raw.provider_versions;
  const providerVersions = rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
    ? normalizeValue(rawProviders)
    : { rea: version };
  if (raw.provider && typeof raw.provider === "object" && typeof raw.provider.id === "string" && raw.provider.id) {
    const providerId = raw.provider.id.slice(0, 80);
    if (!Object.hasOwn(providerVersions, providerId)) {
      providerVersions[providerId] = String(raw.provider.version ?? "unknown").slice(0, 80);
    }
  }
  if (!Object.hasOwn(providerVersions, "rea")) providerVersions.rea = version;
  const normalizedResult = raw.normalized_result && typeof raw.normalized_result === "object" && !Array.isArray(raw.normalized_result)
    ? raw.normalized_result
    : null;
  const identity = raw.subject?.identity && typeof raw.subject.identity === "object" ? raw.subject.identity : null;
  const fileType = firstNonEmptyString([
    raw.fileType,
    raw.file_type,
    identity?.format,
    normalizedResult?.format,
    normalizedResult?.artifact?.format,
    identity?.kind,
  ], 200) ?? "unknown";
  const observations = normalizeList(raw.observations ?? raw.findings);
  if (!observations.length && (normalizedResult || identity || typeof raw.operation === "string")) {
    const format = firstNonEmptyString([identity?.format, normalizedResult?.format, normalizedResult?.artifact?.format], 120);
    const arch = firstNonEmptyString([identity?.architecture, normalizedResult?.architecture], 120);
    if (format) observations.push(arch ? `Format: ${format} (${arch})` : `Format: ${format}`);
    const bytes = normalizedResult?.artifact?.bytes;
    if (typeof bytes === "number" && Number.isFinite(bytes)) observations.push(`Size: ${bytes} bytes`);
    const entropy = normalizedResult?.file_entropy;
    if (typeof entropy === "number" && Number.isFinite(entropy)) observations.push(`Byte entropy: ${entropy} bits/byte`);
    if (!observations.length && typeof raw.operation === "string" && raw.operation) {
      observations.push(`Operation: ${raw.operation.slice(0, 200)}`);
    }
  }
  const evidence = normalizeList(raw.evidence ?? raw.evidenceReferences ?? raw.evidence_references);
  if (!evidence.length && (typeof raw.evidence_id === "string" || normalizedResult || Array.isArray(raw.locations))) {
    const entry = {};
    if (typeof raw.evidence_id === "string" && raw.evidence_id) entry.evidenceId = raw.evidence_id.slice(0, 200);
    if (typeof raw.operation === "string" && raw.operation) entry.operation = raw.operation.slice(0, 200);
    if (raw.provider && typeof raw.provider === "object") entry.provider = normalizeValue(raw.provider);
    if (Array.isArray(raw.locations) && raw.locations.length) entry.locations = normalizeValue(raw.locations);
    if (normalizedResult) entry.result = normalizeValue(normalizedResult);
    if (Object.keys(entry).length) evidence.push(entry);
  }
  let warnings = normalizeList(raw.warnings).map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
  if (!warnings.length) {
    const limitations = [
      ...(Array.isArray(raw.limitations) ? raw.limitations : []),
      ...(Array.isArray(normalizedResult?.limitations) ? normalizedResult.limitations : []),
    ];
    warnings = [...new Set(
      normalizeList(limitations).map((item) => (typeof item === "string" ? item : JSON.stringify(item))),
    )];
  }
  return {
    providerVersions,
    fileType,
    observations,
    evidence,
    warnings,
    unresolvedQuestions: normalizeList(raw.unresolvedQuestions ?? raw.unresolved_questions ?? raw.questions)
      .map((item) => (typeof item === "string" ? item : JSON.stringify(item))),
  };
}

export async function identifyFile({
  stateDir, filePath, projectDir, options = {}, launcher, now = Date.now, env = process.env,
  nodeVersion = process.versions.node,
} = {}) {
  if (typeof stateDir !== "string" || !stateDir) throw invalidFile("A state folder is required for REA.");
  const target = validateTargetFile(filePath, projectDir);
  const state = readReaState(stateDir);
  if (!state.enabled || !state.activeVersion || !parseSemver(state.activeVersion)) {
    throw invalidFile("REA is not installed or enabled. Run agent-hub rea install.", "REA_NOT_INSTALLED");
  }
  const version = state.activeVersion;
  if (!fs.existsSync(path.join(versionsDir(stateDir), version))) {
    throw invalidFile(`REA ${version} is not on disk. Run agent-hub rea install.`, "REA_NOT_INSTALLED");
  }
  const nodeCheck = checkNodeCompatibility(nodeVersion);
  if (!nodeCheck.ok) throw invalidFile(nodeCheck.message, "REA_NODE_INCOMPATIBLE");
  const inputHash = hashFile(target.real);
  const normalizedOptions = normalizeOptions(options);
  const optionsKey = JSON.stringify(normalizedOptions);
  const cacheKey = createHash("sha256")
    .update(JSON.stringify({
      inputHash,
      reaVersion: version,
      options: normalizedOptions,
    }))
    .digest("hex");
  const cacheFile = path.join(cacheDir(stateDir), `${cacheKey}.json`);
  const buildResult = (cached, normalized) => ({
    ok: true,
    cached,
    inputHash,
    filePath: target.real,
    reaVersion: version,
    ...normalized,
    credit: REA_CREDIT,
  });
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (cached && cached.inputHash === inputHash && cached.reaVersion === version
      && JSON.stringify(cached.options) === optionsKey && cached.result && typeof cached.result === "object") {
      return buildResult(true, normalizeIdentifyResult(cached.result, version));
    }
  } catch { /* missing or damaged cache entries are recomputed */ }

  const launch = launcher ?? createDefaultLauncher(stateDir, { env });
  let timer;
  let raw;
  try {
    raw = await Promise.race([
      Promise.resolve().then(() => launch.identify(version, {
        filePath: target.real,
        inputHash,
        options: normalizedOptions,
        timeoutMs: REA_IDENTIFY_TIMEOUT_MS,
        maxOutputBytes: REA_MAX_OUTPUT_BYTES,
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(invalidFile("REA did not answer before the time limit.", "REA_TIMEOUT"));
        }, REA_IDENTIFY_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  let parsedRaw = raw;
  if (typeof parsedRaw === "string") {
    if (Buffer.byteLength(parsedRaw, "utf8") > REA_MAX_OUTPUT_BYTES) {
      throw invalidFile("REA returned more output than the allowed limit.", "REA_OUTPUT_LIMIT");
    }
    try { parsedRaw = JSON.parse(parsedRaw); } catch { throw new Error("REA returned output that is not valid JSON."); }
  }
  const normalized = normalizeIdentifyResult(parsedRaw, version);
  const reportedHashes = [
    parsedRaw?.subject?.identity?.sha256,
    parsedRaw?.normalized_result?.artifact?.sha256,
  ].filter((value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value.trim()));
  for (const reported of reportedHashes) {
    if (reported.trim().toLowerCase() !== inputHash) {
      throw invalidFile("The file changed while REA was inspecting it. Try again.", "REA_FILE_CHANGED");
    }
  }
  let postHash;
  try {
    postHash = hashFile(target.real);
  } catch {
    throw invalidFile("The file changed while REA was inspecting it. Try again.", "REA_FILE_CHANGED");
  }
  if (postHash !== inputHash) {
    throw invalidFile("The file changed while REA was inspecting it. Try again.", "REA_FILE_CHANGED");
  }
  const result = buildResult(false, normalized);
  try {
    writeAtomicFile(cacheFile, JSON.stringify({
      inputHash,
      reaVersion: version,
      options: normalizedOptions,
      result: normalized,
      savedAt: now(),
    }, null, 2) + "\n");
  } catch { /* cache writing failure never hides a valid result */ }
  return result;
}
