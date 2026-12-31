import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { hash } from "./platform.js";
import { payloadFileName, payloadSchema } from "./payload.js";

const RELEASE_PREFIX = "https://github.com/when27/agent-hub/releases/download/";
const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
// A slow connection may take its time as long as something arrives.
const DOWNLOAD_STALL_MS = 60_000;
// The manager's lock is good for two hours, and one run downloads two files.
const DOWNLOAD_LIMIT_MS = 30 * 60_000;

export function releaseVersionFromTag(tag) {
  if (typeof tag !== "string" || !/^v?\d+(?:\.\d+)*$/.test(tag)) return null;
  return tag.replace(/^v/i, "");
}

export function releasePackageUrl(tag) {
  if (!releaseVersionFromTag(tag)) return null;
  return RELEASE_PREFIX + tag + "/" + payloadFileName;
}

export function findReleaseAsset(release, tag) {
  const url = releasePackageUrl(tag);
  if (!url || !Array.isArray(release?.assets)) return null;
  const matches = release.assets.filter(
    (asset) => asset && typeof asset === "object" && asset.name === payloadFileName,
  );
  if (matches.length !== 1) return null;
  const asset = matches[0];
  if (asset.state !== undefined && asset.state !== "uploaded") return null;
  const digest = typeof asset.digest === "string" ? /^sha256:([a-f0-9]{64})$/i.exec(asset.digest) : null;
  if (!digest) return null;
  return { name: payloadFileName, digest: digest[1].toLowerCase(), url };
}

export function readReleasePackageMetadata(bytes) {
  const raw = gunzipSync(bytes, { maxOutputLength: MAX_PAYLOAD_BYTES }).toString("utf8");
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("damaged");
  if (payload.schema !== payloadSchema || payload.name !== "agent-hub") throw new Error("unsupported");
  for (const key of ["version", "commit", "builtAt", "id"]) {
    if (typeof payload[key] !== "string" || payload[key].length === 0) throw new Error("damaged");
  }
  if (!Array.isArray(payload.files)) throw new Error("damaged");
  const manifest = payload.files.find(file => file.path === "package.json");
  const pkg = JSON.parse(Buffer.from(manifest.data, "base64").toString("utf8"));
  if (pkg.name !== payload.name || pkg.version !== payload.version) throw new Error("damaged");
  return {
    schema: payload.schema,
    name: payload.name,
    version: payload.version,
    commit: payload.commit,
    builtAt: payload.builtAt,
    id: payload.id,
    nodeRange: pkg.engines?.node,
  };
}

/** The bytes behind an address that was checked before. Gives up when nothing arrives for `stallMs`. */
async function fetchBytes({ url, maxBytes, fetchImpl, label, onProgress, stallMs }) {
  const stalled = new AbortController();
  const stallTimer = setTimeout(() => stalled.abort(), stallMs);
  try {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { "User-Agent": "agent-hub" },
        signal: AbortSignal.any([stalled.signal, AbortSignal.timeout(DOWNLOAD_LIMIT_MS)]),
      });
    } catch {
      throw new Error(`Cannot download the ${label}. Check the internet connection.`);
    }
    if (!response || typeof response.status !== "number")
      throw new Error(`Cannot download the ${label}. GitHub returned an unexpected response.`);
    if (response.ok !== true && (response.status < 200 || response.status >= 300))
      throw new Error(`Cannot download the ${label} (GitHub answered ${response.status}).`);
    if (response.url && !/^https:\/\//i.test(response.url))
      throw new Error(`The ${label} was not downloaded over HTTPS. Nothing was changed.`);
    const lengthHeader = typeof response.headers?.get === "function" ? response.headers.get("content-length") : null;
    const announcedBytes = Number(lengthHeader ?? NaN);
    const totalBytes = Number.isFinite(announcedBytes) && announcedBytes > 0 ? announcedBytes : null;
    if (announcedBytes > maxBytes)
      throw new Error(`The ${label} package is unreasonably large. Nothing was changed.`);
    const chunks = [];
    let size = 0;
    let lastProgressAt = 0;
    let lastProgressPct = -1;
    const notifyProgress = (force = false) => {
      if (typeof onProgress !== "function") return;
      const nowMs = Date.now();
      const pct = totalBytes ? Math.min(100, Math.round((size / totalBytes) * 100)) : null;
      if (!force && nowMs - lastProgressAt < 100 && (pct === null || pct - lastProgressPct < 2)) return;
      lastProgressAt = nowMs;
      if (pct !== null) lastProgressPct = pct;
      try { onProgress({ loaded: size, total: totalBytes, percent: pct }); } catch { /* ignore */ }
    };
    notifyProgress(true);
    try {
      for await (const chunk of response.body) {
        stallTimer.refresh();
        size += chunk.byteLength;
        if (size > maxBytes) break;
        chunks.push(chunk);
        notifyProgress(false);
      }
    } catch {
      throw new Error(`Cannot download the ${label}. Check the internet connection.`);
    }
    if (size === 0 || size > maxBytes)
      throw new Error(`The ${label} package is empty or unreasonably large. Nothing was changed.`);
    notifyProgress(true);
    return Buffer.concat(chunks, size);
  } finally {
    clearTimeout(stallTimer);
  }
}

export async function downloadVerified({
  url,
  sha256,
  maxBytes,
  fetch: fetchImpl = globalThis.fetch,
  label = "Agent Hub update",
  onProgress,
  stallMs = DOWNLOAD_STALL_MS,
} = {}) {
  if (
    typeof url !== "string" ||
    !/^https:\/\//i.test(url) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0
  )
    throw new Error(`The ${label} package cannot be verified. Nothing was changed.`);
  if (typeof fetchImpl !== "function")
    throw new Error(`Cannot download the ${label}. Check the internet connection.`);
  const bytes = await fetchBytes({ url, maxBytes, fetchImpl, label, onProgress, stallMs });
  if (hash(bytes) !== sha256)
    throw new Error(`The ${label} package failed its integrity check. Nothing was changed.`);
  return bytes;
}

export async function downloadReleasePayload({
  tag,
  asset,
  fetch: fetchImpl = globalThis.fetch,
  expectedVersion = releaseVersionFromTag(tag),
  onProgress,
} = {}) {
  const version = releaseVersionFromTag(tag);
  const url = releasePackageUrl(tag);
  if (
    !version ||
    !url ||
    !asset ||
    asset.name !== payloadFileName ||
    asset.url !== url ||
    typeof asset.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(asset.digest) ||
    expectedVersion !== version
  )
    throw new Error("The Agent Hub update package cannot be verified. Nothing was changed.");
  const bytes = await downloadVerified({
    url,
    sha256: asset.digest,
    maxBytes: MAX_PACKAGE_BYTES,
    fetch: fetchImpl,
    label: "Agent Hub update",
    onProgress,
  });
  let metadata;
  try {
    metadata = readReleasePackageMetadata(bytes);
  } catch {
    throw new Error("The Agent Hub update package is damaged. Nothing was changed.");
  }
  if (metadata.version !== version)
    throw new Error("The Agent Hub update package does not match the release. Nothing was changed.");
  if (metadata.nodeRange) {
    // Agent Hub specifies a single minimum version. Unknown ranges need a matching launcher.
    const minimum = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(metadata.nodeRange);
    const current = process.versions.node.split(".").map(Number);
    const diff = minimum && current.map((part, i) => part - Number(minimum[i + 1] || 0)).find(n => n !== 0);
    if (!minimum || diff < 0)
      throw new Error("The Agent Hub update requires a compatible Node runtime. Use the latest launcher.");
  }
  return { bytes, metadata };
}

export function bootstrapPathFor(appRoot) {
  return join(appRoot, "packaging", "bootstrap.mjs");
}

export function assertBootstrapAvailable(appRoot) {
  const bootstrapPath = bootstrapPathFor(appRoot);
  let stat;
  try {
    stat = fs.lstatSync(bootstrapPath);
  } catch {
    throw new Error(
      "The Agent Hub update cannot continue because packaging/bootstrap.mjs is missing from the installed app.",
    );
  }
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error(
      "The Agent Hub update cannot continue because packaging/bootstrap.mjs is not a regular file in the installed app.",
    );
  return bootstrapPath;
}

export function applyReleasePayload({
  appRoot,
  home,
  env = process.env,
  workDir,
  bytes,
}) {
  const bootstrapPath = assertBootstrapAvailable(appRoot);
  if (typeof home !== "string" || home.length === 0)
    throw new Error("The Agent Hub update failed. Cannot find your home folder.");
  if (!workDir)
    throw new Error("The Agent Hub update failed. The manager state folder is unavailable.");
  try {
    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error("The Agent Hub update failed. Check folder permissions and free disk space.");
  }
  const payloadPath = join(workDir, "update-" + randomUUID() + ".json.gz");
  try {
    fs.writeFileSync(payloadPath, bytes, { flag: "wx", mode: 0o600 });
  } catch {
    throw new Error("The Agent Hub update failed. Check folder permissions and free disk space.");
  }
  try {
    const childEnv = {
      ...process.env,
      ...(env && typeof env === "object" ? env : {}),
      HOME: home,
      USERPROFILE: home,
    };
    const result = spawnSync(process.execPath, [bootstrapPath, "--payload", payloadPath], {
      cwd: home,
      env: childEnv,
      encoding: "utf8",
      windowsHide: true,
      timeout: 600000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const { stdout, stderr } = result;
    if (result.error || result.status !== 0) {
      const detail = String(stderr || stdout || "")
        .replace(/\s+/g, " ")
        .replace(/\brun the launcher again\b/gi, "retry the update")
        .replace(/\bdownload the launcher again\b/gi, "download the update again")
        .trim()
        .slice(0, 300);
      throw new Error(
        "The Agent Hub update failed." + (detail ? " " + detail : " Run agent-hub doctor for details."),
      );
    }
    return {
      messages: String(stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    };
  } finally {
    fs.rmSync(payloadPath, { force: true });
  }
}
