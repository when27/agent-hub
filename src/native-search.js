// Finds and loads the optional native search addon, with a pure-JS fallback in callers.
import fs from "node:fs";
import { createRequire } from "node:module";
import { posix, resolve, win32 } from "node:path";
import {
  HUB_ROOT,
  NATIVE_API_VERSION,
  hubVersion,
  isInstalledNativeFile,
  nativeSearchFilename,
} from "./native-files.js";

const requireAddon = createRequire(import.meta.url);
const VERSION_PATTERN = /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.+-]+)?$/;

let cached = null;

export { nativeSearchFilename };

/** Candidate native search addon paths, in preference order. */
export function nativeSearchCandidates({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  hubRoot = HUB_ROOT,
  version = hubVersion(hubRoot),
} = {}) {
  const override = env?.AGENT_HUB_NATIVE_SEARCH;
  if (typeof override === "string" && override.trim()) return [override.trim()];
  const filename = nativeSearchFilename(platform, arch);
  if (!filename) return [];
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) return [];
  const join = platform === "win32" ? win32.join : posix.join;
  return [join(hubRoot, "native", version, filename)];
}

function loadCandidate(candidate) {
  const fullPath = resolve(candidate);
  try {
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  try {
    const mod = requireAddon(fullPath);
    if (
      mod &&
      typeof mod.scanWorkspace === "function" &&
      typeof mod.textSearch === "function" &&
      mod.nativeApiVersion?.() === NATIVE_API_VERSION
    )
      return mod;
  } catch {
    // A missing, stale or mismatched addon must never break the pure-JS search path.
  }
  return null;
}

/** The loaded native search addon, or null when disabled, missing or broken. */
export function loadNativeSearch({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  hubRoot = HUB_ROOT,
} = {}) {
  if (String(env?.AGENT_HUB_NATIVE ?? "") === "0") return null;
  const override = typeof env?.AGENT_HUB_NATIVE_SEARCH === "string" && env.AGENT_HUB_NATIVE_SEARCH.trim();
  const version = hubVersion(hubRoot);
  // A packaged addon counts only when no link leads to it. An override is the developer's own choice.
  const usable = override || isInstalledNativeFile(hubRoot, version, nativeSearchFilename(platform, arch));
  const candidates = usable ? nativeSearchCandidates({ platform, arch, env, hubRoot, version }) : [];
  const key = `${platform}\0${arch}\0${hubRoot}\0${candidates.join("\0")}`;
  if (cached && cached.key === key) return cached.mod;
  let mod = null;
  for (const candidate of candidates) {
    mod = loadCandidate(candidate);
    if (mod) break;
  }
  cached = { key, mod };
  return mod;
}

export function isNativeSearchAvailable(options) {
  return Boolean(loadNativeSearch(options));
}

/** Forget the cached addon so tests or an installed addon can be seen again. */
export function resetNativeSearchCache() {
  cached = null;
}
