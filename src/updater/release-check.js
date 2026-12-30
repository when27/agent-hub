import fs from "node:fs";
import { join } from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runProgressSubprocess, root } from "./platform.js";
import {
  RELEASES_PAGE,
  checkRelease,
  compareVersionParts,
  fetchLatestRelease,
  packageMarker,
  versionParts,
} from "./source.js";
import { releaseVersionFromTag } from "./self-update.js";

const UPDATE_FAILED = "Could not complete update. Run agent-hub doctor for details.";
const CHECK_FAILED = "Cannot check for a new release. Check the internet connection and try again.";
const MALFORMED_WARNING = "GitHub returned unexpected release information.";
const DEFAULT_KILL_GRACE_MS = 5_000;

function readInstalledVersion(marker, hubRoot) {
  if (typeof marker?.version === "string" && marker.version) return marker.version;
  try {
    const pkg = JSON.parse(fs.readFileSync(join(hubRoot, "package.json"), "utf8"));
    if (pkg && typeof pkg === "object" && typeof pkg.version === "string" && pkg.version) {
      return pkg.version;
    }
  } catch {
    // A missing or unreadable package.json leaves the installed version unknown.
  }
  return "";
}

function packagedResult({ checkedAt, currentVersion, res }) {
  const latestTag = typeof res?.latest === "string" && res.latest ? res.latest : null;
  return {
    checkedAt,
    currentVersion,
    latestVersion: releaseVersionFromTag(res?.latest) || null,
    latestTag,
    available: Boolean(res?.available),
    packaged: true,
    releaseUrl: typeof res?.url === "string" ? res.url : null,
    message: typeof res?.message === "string" && res.message
      ? res.message
      : res?.available
        ? `Update available: ${res?.latest}`
        : "Up to date",
    warning: typeof res?.warning === "string" && res.warning ? res.warning : null,
  };
}

async function checkPackagedRelease({ hubRoot, fetchImpl, currentVersion, checkedAt }) {
  let res;
  try {
    res = await checkRelease({ cwd: hubRoot, fetch: fetchImpl });
  } catch {
    res = null;
  }
  if (!res || typeof res !== "object") {
    return packagedResult({
      checkedAt,
      currentVersion,
      res: { warning: CHECK_FAILED },
    });
  }
  return packagedResult({ checkedAt, currentVersion, res });
}

async function checkGitCheckoutRelease({ fetchImpl, currentVersion, checkedAt, timeoutMs }) {
  const empty = {
    checkedAt,
    currentVersion,
    latestVersion: null,
    latestTag: null,
    available: false,
    packaged: false,
    releaseUrl: RELEASES_PAGE,
    message: "Up to date",
    warning: null,
  };
  if (typeof fetchImpl !== "function") {
    return { ...empty, warning: CHECK_FAILED };
  }
  const latest = await fetchLatestRelease({ fetch: fetchImpl, timeoutMs });
  if (latest.error === "network") {
    return {
      ...empty,
      warning: "Cannot reach GitHub to check for a new release. Check the internet connection.",
    };
  }
  if (latest.error === "malformed") return { ...empty, warning: MALFORMED_WARNING };
  if (latest.error === "notFound") {
    return { ...empty, message: "No published release yet", warning: null };
  }
  if (latest.error === "status") {
    return {
      ...empty,
      warning: `Cannot check for a new release (GitHub answered ${latest.status}).`,
    };
  }
  const currentParts = versionParts(currentVersion);
  if (!currentParts) {
    return {
      ...empty,
      latestVersion: latest.version,
      latestTag: latest.tag,
      releaseUrl: latest.url,
      warning: "Could not determine the installed Agent Hub version.",
    };
  }
  const available = compareVersionParts(versionParts(latest.version), currentParts) > 0;
  return {
    checkedAt,
    currentVersion,
    latestVersion: latest.version,
    latestTag: latest.tag,
    available,
    packaged: false,
    releaseUrl: latest.url,
    message: available ? `Agent Hub ${latest.version} is available` : "Up to date",
    warning: null,
  };
}

export async function checkGitHubRelease({
  hubRoot = root,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = 10000,
} = {}) {
  let checkedAt;
  try {
    checkedAt = typeof now === "function" ? now() : Date.now();
  } catch {
    checkedAt = Date.now();
  }
  let currentVersion = "";
  let packaged = false;
  try {
    const marker = packageMarker(hubRoot);
    packaged = marker !== null;
    currentVersion = readInstalledVersion(marker, hubRoot);
    if (packaged) {
      const markerVersion = typeof marker.version === "string" ? marker.version : "";
      return await checkPackagedRelease({
        hubRoot,
        fetchImpl,
        currentVersion: markerVersion,
        checkedAt,
      });
    }
    return await checkGitCheckoutRelease({
      fetchImpl,
      currentVersion,
      checkedAt,
      timeoutMs,
    });
  } catch {
    return {
      checkedAt,
      currentVersion,
      latestVersion: null,
      latestTag: null,
      available: false,
      packaged,
      releaseUrl: RELEASES_PAGE,
      message: "Up to date",
      warning: CHECK_FAILED,
    };
  }
}

const MAX_UPDATE_STDOUT_BYTES = 4 * 1024 * 1024;

function parseUpdateStdout(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ""));
  } catch {
    return { ok: false, error: UPDATE_FAILED };
  }
  if (Array.isArray(parsed)) return { ok: true, events: parsed };
  if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
    return { ok: false, error: parsed.error };
  }
  return { ok: false, error: UPDATE_FAILED };
}

/**
 * Classifies the JSON events returned by an Agent Hub update run.
 * Requires a positively confirmed applied update before a caller may restart into a new version.
 */
export function classifyUpdateEvents(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return { outcome: "warning", error: "Update did not install a new version." };
  }
  const errorEvent = events.find((event) =>
    event?.status === "error" && typeof event?.message === "string" && event.message.trim(),
  );
  if (errorEvent) {
    return { outcome: "warning", error: errorEvent.message.trim() };
  }
  const applied = events.some((event) =>
    event?.id === "source"
    && event?.status === "info"
    && typeof event?.message === "string"
    && /^(Updated to Agent Hub|Agent Hub updated|Fast-forward )/.test(event.message.trim()),
  );
  if (applied) return { outcome: "updated" };
  const warning = events.find((event) =>
    (event?.id === "source" || event?.id === "manager")
    && event?.status === "warning"
    && typeof event?.message === "string"
    && event.message.trim(),
  );
  if (warning) return { outcome: "warning", error: warning.message.trim() };
  const alreadyCurrent = events.some((event) =>
    event?.id === "source"
    && event?.status === "info"
    && typeof event?.message === "string"
    && (event.message.trim() === "Up to date" || event.message.trim() === "No published release yet"),
  );
  if (alreadyCurrent) return { outcome: "current" };
  return { outcome: "warning", error: "Update did not install a new version." };
}

export async function runUpdateSubprocess({
  hubRoot = root,
  nodeCommand = process.execPath,
  timeoutMs = 15 * 60 * 1000,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  execFileImpl = execFile,
  spawnImpl = spawn,
  onProgress,
} = {}) {
  try {
    const script = fileURLToPath(new URL("request.js", import.meta.url));
    const reportProgress = typeof onProgress === "function";
    const stdinPayload = JSON.stringify(
      reportProgress ? { action: "update", reportProgress: true } : { action: "update" },
    );

    if (execFileImpl !== execFile) {
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        const callback = (error, stdout) => {
          if (error) return finish({ ok: false, error: UPDATE_FAILED });
          return finish(parseUpdateStdout(stdout));
        };
        let child;
        try {
          child = execFileImpl(
            nodeCommand,
            [script],
            { cwd: hubRoot, windowsHide: true, timeout: timeoutMs },
            callback,
          );
        } catch {
          return finish({ ok: false, error: UPDATE_FAILED });
        }
        if (!child || !child.stdin || typeof child.stdin.end !== "function") {
          return finish({ ok: false, error: UPDATE_FAILED });
        }
        if (typeof child.stdin.on === "function") child.stdin.on("error", () => {});
        try {
          child.stdin.end(stdinPayload);
        } catch {
          // The execFile callback reports process failures; ignore stdin close races.
        }
      });
    }

    const result = await runProgressSubprocess({
      command: nodeCommand,
      args: [script],
      cwd: hubRoot,
      stdinPayload,
      timeoutMs,
      killGraceMs,
      maxStdoutBytes: MAX_UPDATE_STDOUT_BYTES,
      spawnImpl,
      onProgress: reportProgress ? onProgress : undefined,
    });
    if (result.timedOut || result.status !== 0 || result.stdoutOverflow) {
      return { ok: false, error: UPDATE_FAILED };
    }
    return parseUpdateStdout(result.stdout);
  } catch {
    return { ok: false, error: UPDATE_FAILED };
  }
}
