import fs from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { root, installModules, hash } from "./platform.js";
import { trustedOrigin } from "./origin.js";
import {
  applyReleasePayload,
  assertBootstrapAvailable,
  downloadReleasePayload,
  findReleaseAsset,
  releaseVersionFromTag,
} from "./self-update.js";

export const PACKAGE_MARKER = ".agent-hub-package.json";
export const RELEASE_API = "https://api.github.com/repos/when27/agent-hub/releases/latest";
export const RELEASES_PAGE = "https://github.com/when27/agent-hub/releases/latest";
const TRUSTED_RELEASE_URL = /^https:\/\/github\.com\/when27\/agent-hub\//i;

export function packageMarker(base = root) {
  const file = join(base, PACKAGE_MARKER);
  if (!fs.existsSync(file)) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Installed Agent Hub version from the update marker, else package.json, else "unknown". */
export function installedVersion(base = root, marker = packageMarker(base)) {
  let version = typeof marker?.version === "string" ? marker.version.trim() : "";
  if (!version) {
    try {
      const pkg = JSON.parse(fs.readFileSync(join(base, "package.json"), "utf8"));
      version = typeof pkg?.version === "string" ? pkg.version.trim() : "";
    } catch {
      version = "";
    }
  }
  return /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version) ? version : "unknown";
}

export function isPackaged(base = root) {
  return packageMarker(base) !== null;
}

export function installedVersionMessage(marker = packageMarker()) {
  if (!marker) return null;
  const version = typeof marker.version === "string" && marker.version ? marker.version : "unknown";
  const commit = typeof marker.commit === "string" && marker.commit
    ? marker.commit.slice(0, 12)
    : "unknown";
  return `Installed version ${version}, commit ${commit}`;
}

export function git(args, cwd = root) {
  const r = spawnSync("git", ["-c", "safe.directory=" + cwd.replaceAll("\\", "/"), ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
  return r.status === 0 ? r.stdout.trim() : null;
}
export function upstream(cwd = root) {
  const url = git(["remote", "get-url", "origin"], cwd);
  if (!trustedOrigin(url)) return null;
  return url;
}
export function versionParts(value) {
  const match = /^v?(\d+(?:\.\d+)*)(?:[-+].*)?$/i.exec(String(value ?? "").trim());
  if (!match) return null;
  return match[1].split(".").map(Number);
}
export function compareVersionParts(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}
function malformedRelease() {
  return { available: false, malformed: true, warning: "GitHub returned unexpected release information." };
}
export async function fetchLatestRelease({ fetch: fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  let response;
  try {
    response = await fetchImpl(RELEASE_API, {
      redirect: "error",
      headers: { "User-Agent": "agent-hub", Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { error: "network" };
  }
  if (!response || typeof response.status !== "number") return { error: "malformed" };
  if (response.status === 404) return { error: "notFound" };
  const success = response.ok === true || (response.status >= 200 && response.status < 300);
  if (!success) return { error: "status", status: response.status };
  let release;
  try {
    release = await response.json();
  } catch {
    return { error: "malformed" };
  }
  if (!release || typeof release !== "object" || Array.isArray(release)) return { error: "malformed" };
  if (release.draft || release.prerelease) return { error: "malformed" };
  const tag = typeof release.tag_name === "string" ? release.tag_name.trim() : "";
  const version = releaseVersionFromTag(tag);
  if (!tag || !version || !versionParts(version)) return { error: "malformed" };
  const url = typeof release.html_url === "string" && TRUSTED_RELEASE_URL.test(release.html_url)
    ? release.html_url
    : RELEASES_PAGE;
  return { tag, version, url, release };
}
export async function checkRelease({ cwd = root, fetch: fetchImpl = globalThis.fetch } = {}) {
  const marker = packageMarker(cwd);
  if (marker) {
    const installed = installedVersion(cwd, marker);
    const commit = typeof marker.commit === "string" ? marker.commit : "";
    const installing = marker.status === "installing";
    const base = { packaged: true, installed, commit, ...(installing ? { resume: true } : {}) };
    if (typeof fetchImpl !== "function") {
      return { ...base, available: false, warning: "Cannot check for releases. Check the internet connection and try again." };
    }
    const latest = await fetchLatestRelease({ fetch: fetchImpl, timeoutMs: 15000 });
    if (latest.error === "network") {
      return { ...base, available: false, warning: "Cannot reach GitHub to check for a new release. Check the internet connection." };
    }
    if (latest.error === "malformed") return { ...base, ...malformedRelease() };
    if (latest.error === "notFound") {
      return { ...base, available: false, notFound: true, message: "No published release yet" };
    }
    if (latest.error === "status") {
      return { ...base, available: false, warning: `Cannot check for a new release (GitHub answered ${latest.status}).` };
    }
    const installedParts = versionParts(installed);
    if (!installedParts) {
      return { ...base, available: false, warning: "The installed version is not known. Run the installer again: it keeps your settings." };
    }
    // Bootstrap records the target version before it starts replacing files.
    const comparison = compareVersionParts(versionParts(latest.version), installedParts);
    if (comparison > 0 || (comparison === 0 && installing)) {
      const asset = findReleaseAsset(latest.release, latest.tag);
      return {
        ...base,
        latest: latest.tag,
        available: true,
        url: latest.url,
        ...(asset ? { asset } : {}),
        message: `Agent Hub ${latest.version} is available at ${latest.url}. Run update or open the manager to install it. Your settings and indexes are kept.`,
      };
    }
    if (marker.status === "installing")
      return { ...base, available: false, warning: "Interrupted update. Retry with the matching release." };
    return { ...base, latest: latest.tag, available: false, url: latest.url, message: "Up to date" };
  }
  if (!upstream(cwd)) throw new Error("Expected the official when27/agent-hub origin.");
  const remote = git(["ls-remote", "--exit-code", "origin", "refs/heads/main"], cwd)?.split(/\s/)[0];
  if (!/^[a-f0-9]{40}$/.test(remote || ""))
    throw new Error("Cannot check origin/main. Check Git access or use --local.");
  const current = git(["rev-parse", "HEAD"], cwd);
  return {
    remote,
    current,
    available: remote !== current && git(["merge-base", "--is-ancestor", remote, "HEAD"], cwd) !== "",
  };
}
export function reportRelease(ctx, result) {
  if (result.warning) ctx.report("source", result.warning, "warning");
  else if (result.available) ctx.report("source", result.message ?? "Update available", "available");
  else ctx.report("source", result.message ?? "Up to date", "info");
}
export async function updateSource(ctx, tx) {
  if (ctx.action !== "update" || ctx.local || ctx.component) return;
  const base = ctx.root ?? root;
  const marker = packageMarker(base);
  if (marker) {
    const beforeVersion =
      marker.status === "installing" &&
      typeof marker.previousVersion === "string" &&
      marker.previousVersion
        ? marker.previousVersion
        : typeof marker.version === "string"
          ? marker.version
          : "";
    ctx.progress?.("Checking release…", 8);
    const result = await checkRelease({ cwd: base, fetch: ctx.fetch });
    if (!result.available) {
      if (marker.status === "installing" && !ctx.preview)
        throw new Error("The Agent Hub update was interrupted. " + (result.warning ?? "Connect to GitHub and retry update."));
      reportRelease(ctx, result);
      return;
    }
    if (ctx.preview) {
      reportRelease(ctx, result);
      ctx.report("source", "Preview does not download or install the release package.", "info");
      return;
    }
    const version = releaseVersionFromTag(result.latest);
    if (!version || !result.asset)
      throw new Error(
        "The Agent Hub update package is missing or cannot be verified. Nothing was changed.",
      );
    const expected = join(ctx.home, ".agent-hub", "app");
    if (!fs.existsSync(expected) || fs.realpathSync.native(base) !== fs.realpathSync.native(expected))
      throw new Error("The Agent Hub update must run from the installed app in your home folder.");
    assertBootstrapAvailable(base);
    ctx.report("source", `Downloading and verifying Agent Hub ${version}...`);
    ctx.progress?.(`Downloading Agent Hub ${version}…`, 14);
    const download = await downloadReleasePayload({
      tag: result.latest,
      asset: result.asset,
      fetch: ctx.fetch,
      expectedVersion: version,
      onProgress: ({ percent }) => {
        const mapped = percent === null ? 25 : 14 + Math.round((percent / 100) * 40);
        ctx.progress?.(`Downloading Agent Hub ${version}…`, mapped);
      },
    });
    ctx.progress?.(`Installing Agent Hub ${version}…`, 58);
    const applied = applyReleasePayload({
      appRoot: base,
      home: ctx.home,
      env: ctx.env,
      workDir: ctx.dir,
      bytes: download.bytes,
    });
    for (const message of applied.messages) ctx.report("source", message);
    const installed = packageMarker(base);
    if (installed?.status !== "complete" || installed.id !== download.metadata.id || installed.version !== version)
      throw new Error("The Agent Hub update could not confirm the installed version. Retry update.");
    tx.record({
      kind: "package",
      before: {
        version: beforeVersion,
        id: typeof marker.id === "string" ? marker.id : "",
      },
      after: {
        version,
        id: download.metadata.id,
        commit: download.metadata.commit,
        builtAt: download.metadata.builtAt,
      },
    });
    ctx.report(
      "source",
      `Installed Agent Hub ${version} release package. Applying integrations with the new manager...`,
    );
    return;
  }
  if (!upstream()) {
    ctx.report("source", "No official Git checkout. Updating local components only.", "warning");
    return;
  }
  if (git(["branch", "--show-current"]) !== "main" || git(["status", "--porcelain"]) !== "") {
    ctx.report(
      "source",
      "Local changes or non-main branch. Preserving checkout and syncing local components only.",
      "warning",
    );
    return;
  }
  const { current, remote, available } = await checkRelease();
  if (!available) {
    ctx.report("source", "Up to date");
    return;
  }
  ctx.report("source", "Fast-forward " + current.slice(0, 8) + " → " + remote.slice(0, 8));
  if (ctx.preview) {
    ctx.report("source", "Preview uses local manifests. The new release may contain additional steps.");
    return;
  }
  if (
    git(["fetch", "--no-tags", "origin", "main"]) === null ||
    git(["rev-parse", "FETCH_HEAD"]) !== remote ||
    git(["merge-base", "--is-ancestor", current, remote]) !== "" ||
    git(["status", "--porcelain"]) !== ""
  )
    throw new Error("Cannot safely fast-forward. Resolve upstream changes first.");
  tx.record({ kind: "source", before: current, after: remote });
  if (git(["merge", "--ff-only", remote]) === null) throw new Error("Git fast-forward failed.");
}
export function modulesCurrent(base = root) {
  const lock = JSON.parse(fs.readFileSync(join(base, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages).every(([name, entry]) => {
    if (
      !name ||
      (entry.os && !entry.os.includes(process.platform)) ||
      (entry.cpu && !entry.cpu.includes(process.arch))
    )
      return true;
    const path = join(base, name, "package.json");
    try {
      return JSON.parse(fs.readFileSync(path, "utf8")).version === entry.version;
    } catch {
      return !!entry.optional && !fs.existsSync(path);
    }
  });
}
export function packageIdentity(folder) {
  const stat = fs.lstatSync(folder, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Expected a regular dependency directory.");
  const lock = join(folder, ".package-lock.json");
  const checksum = fs.existsSync(lock) ? hash(fs.readFileSync(lock)) : "absent";
  return [stat.dev, stat.ino, checksum].join(":");
}
export function dependencyHash() {
  const bytes = fs.readFileSync(join(root, "package-lock.json"));
  if (!isPackaged()) return hash(bytes);
  // A release bumps both root versions even when no pinned dependency changed.
  const lock = JSON.parse(bytes);
  delete lock.version;
  delete lock.packages?.[""]?.version;
  return hash(JSON.stringify(lock));
}
export function dependencies(ctx, tx) {
  const digest = dependencyHash();
  const changed = ctx.previous.lockHash && ctx.previous.lockHash !== digest;
  ctx.state.lockHash = digest;
  if (modulesCurrent() && !changed && !ctx.forceDeps) {
    ctx.report("dependencies", "Pinned packages installed");
    return true;
  }
  ctx.report("dependencies", "Stage npm ci and verify pinned packages");
  if (ctx.preview) return modulesCurrent();
  ctx.progress?.("Downloading the packages Agent Hub needs. This can take a few minutes…");
  const stage = join(root, ".agent-hub-stage", tx.id);
  if (fs.existsSync(stage)) throw new Error("Dependency staging area already exists.");
  for (const p of [join(root, "node_modules"), join(root, ".agent-hub-stage")]) {
    if (fs.existsSync(p) && !fs.lstatSync(p).isDirectory())
      throw new Error("Expected regular package directories.");
  }
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
  try {
    for (const file of ["package.json", "package-lock.json"])
      fs.copyFileSync(join(root, file), join(stage, file));
    installModules(stage);
    if (!modulesCurrent(stage)) throw new Error("Staged packages failed validation.");
    fs.mkdirSync(join(stage, "node_modules"), { recursive: true });
    const target = join(root, "node_modules");
    const existed = fs.existsSync(target);
    tx.record({ kind: "dependencies", existed, installed: packageIdentity(join(stage, "node_modules")) });
    if (existed) fs.renameSync(target, join(stage, "previous"));
    fs.renameSync(join(stage, "node_modules"), target);
    return true;
  } catch (error) {
    if (!tx.entries.some((e) => e.kind === "dependencies"))
      fs.rmSync(stage, { recursive: true, force: true });
    if (["EBUSY", "EPERM", "EACCES"].includes(error.code))
      throw new Error("Close running harnesses and retry. A dependency is locked.");
    throw error;
  }
}
