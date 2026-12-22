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
import { effectiveRuntimeMode } from "./runtime-mode.js";

const requireAddon = createRequire(import.meta.url);
const VERSION_PATTERN = /^\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.+-]+)?$/;

let cached = null;

export { nativeSearchFilename };

function searchOverride(env) {
  return typeof env?.AGENT_HUB_NATIVE_SEARCH === "string" && env.AGENT_HUB_NATIVE_SEARCH.trim()
    ? env.AGENT_HUB_NATIVE_SEARCH.trim()
    : "";
}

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

// Indexing asks for the addon once per file, and finding it reads files each time. The answer for this
// process is kept briefly, so a new build or saved variant is still noticed.
const REMEMBER_MS = 2000;
let remembered = null;

/** The loaded native search addon, or null when disabled, missing or broken. */
export function loadNativeSearch(options) {
  if (options) return findNativeSearch(options);
  const { AGENT_HUB_NATIVE, AGENT_HUB_NATIVE_SEARCH, AGENT_HUB_STATE_DIR } = process.env;
  const at = performance.now();
  if (
    remembered && at - remembered.at < REMEMBER_MS &&
    remembered.off === AGENT_HUB_NATIVE &&
    remembered.path === AGENT_HUB_NATIVE_SEARCH &&
    remembered.stateDir === AGENT_HUB_STATE_DIR
  )
    return remembered.mod;
  const mod = findNativeSearch();
  remembered = { at, off: AGENT_HUB_NATIVE, path: AGENT_HUB_NATIVE_SEARCH, stateDir: AGENT_HUB_STATE_DIR, mod };
  return mod;
}

function findNativeSearch({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  hubRoot = HUB_ROOT,
  mode,
  stateDir,
} = {}) {
  if (String(env?.AGENT_HUB_NATIVE ?? "") === "0") return null;
  const override = searchOverride(env);
  const selectedMode = override ? "override" : effectiveRuntimeMode({ mode, env, hubRoot, stateDir });
  // An explicit addon path is a developer override and still wins for this component.
  // Saved mode "js" otherwise forces the pure-JavaScript search.
  if (selectedMode === "js" && !override) return null;
  const version = hubVersion(hubRoot);
  // A packaged addon counts only when no link leads to it. An override is the developer's own choice.
  const usable = override || isInstalledNativeFile(hubRoot, version, nativeSearchFilename(platform, arch));
  const candidates = usable ? nativeSearchCandidates({ platform, arch, env, hubRoot, version }) : [];
  const key = `${platform}\0${arch}\0${hubRoot}\0${selectedMode}\0${override ? "override" : "installed"}\0${candidates.join("\0")}`;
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
  remembered = null;
}
