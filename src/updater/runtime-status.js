// Effective runtime variant and native component availability, shared by the manager and the
// status command. Reads saved preferences, config and installed files only; never writes.
import { accessSync, constants as fsConstants, lstatSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRuntimeMode } from "../runtime-mode.js";
import {
  NATIVE_TARGETS,
  hubVersion,
  isInstalledNativeFile,
  nativeSearchFilename,
  nativeUiFilename,
} from "../native-files.js";

function nativeFileExists(path) {
  try {
    const stat = lstatSync(resolve(path));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function nativeExecutableExists(path, platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readWindowRenderer(baseRoot, env = {}) {
  try {
    const path = env.AGENT_HUB_CONFIG || join(baseRoot, "agents.config.json");
    const config = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    const setting = config?.harnessHub;
    if (!setting || typeof setting !== "object" || Array.isArray(setting)) return "auto";
    if (Object.keys(setting).some((key) => key !== "enabled" && key !== "renderer")) return "auto";
    if (setting.enabled !== undefined && typeof setting.enabled !== "boolean") return "auto";
    if (setting.renderer !== undefined && !["auto", "native", "browser"].includes(setting.renderer)) {
      return "auto";
    }
    return setting.renderer ?? "auto";
  } catch {
    return "auto";
  }
}

export function runtimeModeStatus({ baseRoot, stateBase, env = {}, platform, arch }) {
  const requested = readRuntimeMode(stateBase);
  const version = hubVersion(baseRoot);
  const nativeDisabled = String(env?.AGENT_HUB_NATIVE ?? "") === "0";

  const searchFilename = nativeSearchFilename(platform, arch);
  const searchPlatformSupported = Boolean(searchFilename);
  const searchInstalled =
    searchPlatformSupported && isInstalledNativeFile(baseRoot, version, searchFilename);
  const searchOverride =
    typeof env?.AGENT_HUB_NATIVE_SEARCH === "string" ? env.AGENT_HUB_NATIVE_SEARCH.trim() : "";
  const rustSearch = {
    available: searchOverride ? nativeFileExists(searchOverride) : searchInstalled,
    installed: searchInstalled,
    platformSupported: searchPlatformSupported,
    override: Boolean(searchOverride),
  };

  const uiPlatformSupported = NATIVE_TARGETS.some((target) => target.split("-")[0] === platform);
  const uiFilename = nativeUiFilename(platform);
  const uiInstalled = uiPlatformSupported && isInstalledNativeFile(baseRoot, version, uiFilename);
  const installedUiPath = uiInstalled ? join(baseRoot, "native", version, uiFilename) : null;
  const installedUiRunnable = installedUiPath
    ? nativeExecutableExists(installedUiPath, platform)
    : false;
  const uiOverride =
    typeof env?.AGENT_HUB_NATIVE_UI === "string" ? env.AGENT_HUB_NATIVE_UI.trim() : "";
  const uiBlockedInTests = Boolean(env?.NODE_TEST_CONTEXT) && !uiOverride;
  const rustWindow = {
    available: uiOverride
      ? nativeExecutableExists(resolve(uiOverride), platform)
      : uiInstalled && installedUiRunnable && !uiBlockedInTests,
    installed: uiInstalled && installedUiRunnable,
    platformSupported: uiPlatformSupported,
    override: Boolean(uiOverride),
  };

  const configRenderer = readWindowRenderer(baseRoot, env);
  const searchPreferred = requested === "js" ? "js" : "native";
  let searchEffective;
  if (nativeDisabled) searchEffective = "js";
  else if (rustSearch.override) searchEffective = rustSearch.available ? "native" : "js";
  else if (requested === "js") searchEffective = "js";
  else searchEffective = rustSearch.available ? "native" : "js";

  const windowPreferred =
    requested === "js"
      ? "browser"
      : requested === "rust"
        ? "native"
        : configRenderer === "browser"
          ? "browser"
          : "native";
  let windowEffective;
  if (nativeDisabled) windowEffective = "browser";
  else if (rustWindow.override) windowEffective = rustWindow.available ? "native" : "browser";
  else if (requested === "js") windowEffective = "browser";
  else if (requested === "rust") windowEffective = rustWindow.available ? "native" : "browser";
  else windowEffective =
    configRenderer === "browser" ? "browser" : rustWindow.available ? "native" : "browser";

  return {
    requested,
    // A saved change is read by new hub processes; the manager cannot restart open apps itself.
    restartRequired: true,
    env: {
      nativeDisabled,
      searchOverride: rustSearch.override,
      uiOverride: rustWindow.override,
    },
    js: { available: true, window: "browser", search: "js" },
    rust: { window: rustWindow, search: rustSearch },
    window: {
      preferred: windowPreferred,
      effective: windowEffective,
      configRenderer,
      fallback: windowPreferred === "native" && windowEffective === "browser" && !nativeDisabled,
      forcedByEnv: nativeDisabled,
    },
    search: {
      preferred: searchPreferred,
      effective: searchEffective,
      fallback: searchPreferred === "native" && searchEffective === "js" && !nativeDisabled,
      forcedByEnv: nativeDisabled,
    },
  };
}
