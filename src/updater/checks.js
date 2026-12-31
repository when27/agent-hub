import fs from "node:fs";
import net from "node:net";
import { isAbsolute, join, parse } from "node:path";
import { appLocationName, appStatus } from "./app.js";
import { formatBytes, planCleanup } from "./cleanup.js";
import { findLocalModelServers } from "./local-models.js";
import { autoUpdateOn, describeAutoUpdate } from "./auto-update.js";
import { autostartStatus } from "./autostart.js";
import { DEFAULT_API_PORT } from "../openai-api/key.js";
import { checkPath, isUtf8File, read, Transaction } from "./transaction.js";
import { loadReaModule } from "./platform.js";

const TWO_GB = 2 * 1024 * 1024 * 1024;
// What DeepSeek Harness calls the two programs. It wants a key for every provider, but they accept any.
const LOCAL_PROVIDERS = {
  ollama: { title: "Ollama", apiKeyEnv: "OLLAMA_API_KEY" },
  lmstudio: { title: "LM Studio", apiKeyEnv: "LMSTUDIO_API_KEY" },
};

function checkNode(ctx) {
  const configured = ctx.nodeCommand ?? process.execPath;
  const nodePath = configured === "node" ? process.execPath : configured;
  let present = false;
  try {
    present = fs.statSync(nodePath).isFile();
  } catch {
    present = false;
  }
  if (!present) {
    return {
      status: "warning",
      message: `Node.js was not found at ${nodePath}. Install Node.js or run agent-hub update to restore it, then restart your apps.`,
    };
  }
  // Only this process knows its version. Another program is not started just to ask for one.
  if (nodePath !== process.execPath) {
    return { status: "info", message: `Node.js for the apps is at ${nodePath}. This check runs on ${process.version}.` };
  }
  return { status: "info", message: `Node.js ${process.version} at ${nodePath}` };
}

async function checkGit(ctx) {
  const { commandExists } = await import("../program-path.js");
  const exists = ctx.commandExists ?? ((command) => commandExists(command));
  if (await exists("git")) return { status: "info", message: "Git was found on PATH." };
  return {
    status: "warning",
    message: "Git was not found. High pipeline runs and changed_symbols need it. Install Git and restart your apps.",
  };
}

function checkDisk(ctx) {
  const statfs = ctx.statfsSync ?? fs.statfsSync;
  const info = statfs(ctx.root);
  const freeBytes = Number(info?.bavail) * Number(info?.bsize);
  if (!Number.isFinite(freeBytes) || freeBytes < 0) throw new Error("Invalid disk statistics.");
  const formatted = formatBytes(freeBytes);
  if (freeBytes < TWO_GB) {
    return {
      status: "warning",
      message: `${formatted} free on the drive of Agent Hub. Less than 2 GB is left. Run agent-hub cleanup to remove old files.`,
    };
  }
  return { status: "info", message: `${formatted} free on the drive of Agent Hub` };
}

async function checkConfig(ctx) {
  const { loadConfig, harnessHubError, helperToolsError, fallbackError } = await import("../config.js");
  const { hideFromHelpersError } = await import("../private-variables.js");
  const { evaluateDelegationPolicy } = await import("../delegation/policy.js");
  let config;
  try {
    if (ctx.config !== undefined) {
      config = ctx.config;
    } else {
      const envPath = typeof ctx.env?.AGENT_HUB_CONFIG === "string"
        ? ctx.env.AGENT_HUB_CONFIG.trim()
        : "";
      const path = ctx.configPath ?? (envPath || undefined);
      config = path ? loadConfig(path) : loadConfig();
    }
  } catch {
    return {
      status: "warning",
      message: "Agent Hub configuration (agents.config.json) could not be read. Make sure it is a JSON object, then restart your apps.",
    };
  }
  const toolsError = helperToolsError(config);
  if (toolsError) {
    return {
      status: "warning",
      message: 'helperTools in agents.config.json is invalid. Use "all" or a list of lookup tool names, then restart your apps.',
    };
  }
  const settingError = harnessHubError(config) ?? hideFromHelpersError(config)
    ?? fallbackError(config, "readOnlyFallback") ?? fallbackError(config, "editFallback");
  if (settingError) return { status: "warning", message: `${settingError} Fix it, then restart your apps.` };
  const policy = evaluateDelegationPolicy(config, { readOnly: false });
  if (policy?.reasonCode === "invalid_policy") {
    return {
      status: "warning",
      message: `Approval policy is invalid: ${policy.reason} Fix agents.config.json, then restart your apps.`,
    };
  }
  return { status: "info", message: "Agent Hub configuration is valid." };
}

function checkCleanup(ctx) {
  const candidates = planCleanup(ctx);
  if (!candidates.length) return null;
  const bytes = candidates.reduce((total, item) => total + (Number.isFinite(item.bytes) ? item.bytes : 0), 0);
  const count = candidates.length;
  return {
    status: "info",
    message: `${count} old ${count === 1 ? "file" : "files"} (${formatBytes(bytes)}) can be removed with agent-hub cleanup`,
  };
}

function checkApp(ctx) {
  const platform = ctx.platform ?? process.platform;
  const status = appStatus({ home: ctx.home, root: ctx.root, platform, env: ctx.env });
  if (!status?.supported) return null;
  const place = appLocationName(platform);
  if (!status.installed) {
    return { status: "info", message: `The Harness Hub app is not installed. Run agent-hub app install to add it to the ${place}.` };
  }
  if (!status.current && platform !== "win32") {
    return { status: "warning", message: "Some files of the Harness Hub app are missing. Run agent-hub app install to put them back." };
  }
  if (!status.current) {
    return { status: "warning", message: `The ${place} still opens the manager. Run agent-hub app install to replace it with Harness Hub.` };
  }
  return { status: "info", message: "The Harness Hub app is installed." };
}

/** What drew the last native window. A picture that flickers on one computer can't be explained without it. */
async function checkWindowGraphics(ctx) {
  // Loaded here, because the manager also starts from a copy without the window.
  const { readWindowGraphics } = await import("../harness-hub/window-log.js");
  const graphics = readWindowGraphics(ctx.stateBase ?? ctx.root);
  if (!graphics) return null;
  if (!graphics.drawnBy) {
    return { status: "warning", message: `The Harness Hub window found no graphics card it can use, so the browser window opens instead. ${graphics.failures.join(" ")}` };
  }
  return {
    status: "info",
    message: `The Harness Hub window was last drawn by ${graphics.drawnBy}. If its picture flickers, try another interface: set WGPU_BACKEND to dx12, vulkan or gl.`,
  };
}

/** Listens on the port for a moment. Nothing connects to it. */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function checkPort(ctx) {
  if (await (ctx.isPortFree ?? isPortFree)(DEFAULT_API_PORT)) return null;
  return {
    status: "info",
    message: `Port ${DEFAULT_API_PORT} is in use, by agent-hub serve or another program. Use agent-hub serve --port N if it does not start.`,
  };
}

async function checkLocalModels(ctx) {
  const servers = await (ctx.findLocalModelServers ?? findLocalModelServers)({ env: ctx.env });
  return servers.filter((server) => server.state !== "off").map(({ title, port, state, models }) => {
    if (state === "other") return { status: "info", message: `Port ${port}, where ${title} usually listens, is used by another program.` };
    const provider = Object.keys(LOCAL_PROVIDERS).find((id) => LOCAL_PROVIDERS[id].title === title);
    const save = `run agent-hub doctor --provider ${provider} for an entry that you can paste into DeepSeek Harness`;
    if (!models.length) return { status: "info", message: `${title} is running on port ${port} but has no models. Download one with it, then ${save}.` };
    const count = models.length === 1 ? "1 model" : `${models.length} models`;
    const names = models.slice(0, 5).join(", ") + (models.length > 5 ? ` and ${models.length - 5} more` : "");
    return {
      status: "info",
      message: `${title} is running on port ${port} with ${count}: ${names}. To use them through the hub, ${save}. Then agent-hub models deepseek lists them.`,
    };
  });
}

const DSH_PROFILES = Object.freeze(["desktop", "headless"]);

function providerSnippet(ctx, id, title, apiKeyEnv, server) {
  return `# Paste this into profiles/headless/cordis.patch.yml in the folder of DeepSeek Harness (${ctx.env?.DSH_HOME || "~/.dsh"}),
# or into profiles/desktop/cordis.patch.yml for its app. Then set the variable ${apiKeyEnv} to any text:
# ${title} does not check it, but DeepSeek Harness wants one.
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      ${id}:
        apiKeyEnv: ${apiKeyEnv}
        api: openai-completions
        baseURL: ${server.url}
        models:
${[...new Set(server.models)].map((name) => `          - id: ${JSON.stringify(name)}`).join("\n")}`;
}

const MAX_PROFILE_BYTES = 4 * 1024 * 1024;

function providerEntryFor(id, apiKeyEnv, server) {
  return {
    apiKeyEnv,
    api: "openai-completions",
    baseURL: server.url,
    models: [...new Set(server.models)].map((name) => ({ id: name })),
  };
}

async function addProviderResult(ctx, id, title, apiKeyEnv, server, profile, snippet) {
  const ownFolder = ctx.env?.DSH_HOME?.trim() ? ctx.env.DSH_HOME : "";
  // On Windows \folder is on whichever drive is the current one.
  if (ownFolder && (!isAbsolute(ownFolder) || (process.platform === "win32" && parse(ownFolder).root.length < 3))) {
    return {
      status: "warning",
      message: `Could not add the ${id} provider: DSH_HOME is "${ownFolder}", which means another folder in each place that DeepSeek Harness starts in. Set it to a full path.\n${snippet}`,
    };
  }
  const dshHome = ownFolder || join(ctx.home, ".dsh");
  const profileDir = join(dshHome, "profiles", profile);
  const file = join(profileDir, "cordis.patch.yml");
  let folderExists = false;
  try {
    folderExists = fs.statSync(profileDir).isDirectory();
  } catch {
    folderExists = false;
  }
  if (!folderExists) {
    return {
      status: "warning",
      message: `DeepSeek Harness has not created the ${profile} profile yet (${profileDir}). Open DeepSeek Harness once, then run agent-hub doctor --provider ${id} --add again.\n${snippet}`,
    };
  }
  const provider = providerEntryFor(id, apiKeyEnv, server);
  let before;
  try {
    checkPath(file);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && stat.isFile() && stat.size > MAX_PROFILE_BYTES) {
      return {
        status: "warning",
        message: `Could not add the ${id} provider to ${file}: the file is larger than 4 MiB.\n${snippet}`,
      };
    }
    before = read(file);
    if (before !== null && !isUtf8File(file)) {
      return {
        status: "warning",
        message: `Could not add the ${id} provider to ${file}: the file is not UTF-8 text.\n${snippet}`,
      };
    }
  } catch (error) {
    const reason = /Refusing linked/.test(error?.message ?? "")
      ? "the file or a folder above it is a link or not a regular file"
      : "the file could not be read";
    return {
      status: "warning",
      message: `Could not add the ${id} provider to ${file}: ${reason}.\n${snippet}`,
    };
  }
  // Loaded only here: it needs an npm package, and the manager also runs before those exist.
  const { addDshProviderEntry } = await import("./harnesses/dsh-profiles.js");
  let result;
  try {
    result = addDshProviderEntry(before ?? "", id, provider);
  } catch {
    result = { status: "refused", reason: "the file could not be read as YAML." };
  }
  if (result.status === "refused") {
    const reason = result.reason.endsWith(".") ? result.reason : `${result.reason}.`;
    return {
      status: "warning",
      message: `Could not add the ${id} provider to ${file}: ${reason}\n${snippet}`,
    };
  }
  if (result.status === "already") {
    return { status: "info", message: `The ${id} provider is already there in ${file}. Nothing was changed.` };
  }
  if (result.status === "differs") {
    return {
      status: "warning",
      message: `The ${id} provider is already in ${file} with different settings. Nothing was changed. It differs, so change it by hand if you want these settings:\n${snippet}`,
    };
  }
  let next = result.text;
  if (before === null && next !== "" && !/(\r?\n)$/.test(next)) next += "\n";
  if (Buffer.byteLength(next) > MAX_PROFILE_BYTES) {
    return {
      status: "warning",
      message: `Could not add the ${id} provider to ${file}: the file would be larger than 4 MiB.\n${snippet}`,
    };
  }
  if (ctx.preview) {
    return {
      status: "planned",
      message: `Would add the ${id} provider to ${file}. Set the variable ${apiKeyEnv} to any text (${title} does not check it, but DeepSeek Harness wants one), then restart DeepSeek Harness and the apps that use the hub. To undo it after applying, run agent-hub rollback.\n${snippet}`,
    };
  }
  fs.mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
  const tx = new Transaction(ctx.dir);
  if (fs.existsSync(tx.path)) throw new Error("Interrupted update. Run repair to recover first.");
  try {
    tx.write(file, before, next);
    tx.commit();
  } catch (error) {
    try {
      if (fs.existsSync(tx.path)) {
        // Somebody else changed the file first: nothing of ours is in it, so there is nothing to roll back.
        if (read(file) === next) await tx.rollback();
        fs.rmSync(tx.path, { force: true });
      }
    } catch {
      // Leave the journal for repair if it cannot be rolled back cleanly.
    }
    throw error;
  }
  return {
    status: "info",
    message: `Added the ${id} provider to ${file}. Set the variable ${apiKeyEnv} to any text (${title} does not check it, but DeepSeek Harness wants one), then restart DeepSeek Harness and the apps that use the hub. To undo it, run agent-hub rollback.`,
  };
}

/** For `doctor --provider`: the model server on this computer as a provider for a DeepSeek Harness profile. */
export async function providerEntry(ctx) {
  const id = String(ctx.provider).toLowerCase().replace("-", "");
  if (!Object.hasOwn(LOCAL_PROVIDERS, id)) throw new Error("Use --provider ollama or --provider lmstudio.");
  const profile = ctx.profile ?? "headless";
  if (!DSH_PROFILES.includes(profile)) throw new Error("Use --profile headless or --profile desktop.");
  const { title, apiKeyEnv } = LOCAL_PROVIDERS[id];
  const servers = await (ctx.findLocalModelServers ?? findLocalModelServers)({ env: ctx.env });
  const server = servers.find((found) => found.title === title);
  const again = `then run agent-hub doctor --provider ${id} again.`;
  if (server?.state !== "running") return { status: "warning", message: `${title} does not answer on this computer. Start it, ${again}` };
  if (!server.models.length) return { status: "warning", message: `${title} has no models. Download one with it, ${again}` };
  const snippet = providerSnippet(ctx, id, title, apiKeyEnv, server);
  if (!ctx.add) return { status: "info", message: snippet };
  return addProviderResult(ctx, id, title, apiKeyEnv, server, profile, snippet);
}

const ONEDRIVE_VARIABLES = ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"];

function isAbsolutePath(value, platform) {
  if (typeof value !== "string" || value === "" || value.includes("\0")) return false;
  if (platform === "win32") return /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value);
  return value.startsWith("/");
}

function normalizeFolderPath(value, platform) {
  let normalized = value.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized === "") normalized = "/";
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function folderInside(child, parent, platform) {
  if (!isAbsolutePath(child, platform) || !isAbsolutePath(parent, platform)) return false;
  const normalizedChild = normalizeFolderPath(child, platform);
  const normalizedParent = normalizeFolderPath(parent, platform);
  if (normalizedChild === normalizedParent) return true;
  return normalizedChild.startsWith(normalizedParent === "/" ? "/" : normalizedParent + "/");
}

function folderNameService(name) {
  const lower = name.toLowerCase();
  if (lower === "onedrive" || lower.startsWith("onedrive - ")) return "OneDrive";
  if (lower === "dropbox" || lower.startsWith("dropbox (") || lower.startsWith("dropbox - ")) return "Dropbox";
  if (lower === "google drive" || /^googledrive-.+@/.test(lower)) return "Google Drive";
  if (["iclouddrive", "icloud drive", "mobile documents", "cloudstorage"].includes(lower)) return "iCloud Drive";
  if (lower === "nextcloud" || lower.startsWith("nextcloud - ")) return "Nextcloud";
  return null;
}

function syncedServiceFor(path, env, platform) {
  if (typeof path !== "string" || path === "" || path.includes("\0")) return null;
  for (const name of ONEDRIVE_VARIABLES) {
    const folder = env?.[name];
    if (typeof folder === "string" && folder.trim() !== "" && folderInside(path, folder.trim(), platform)) {
      return "OneDrive";
    }
  }
  const segments = path.replaceAll("\\", "/").split("/").filter(Boolean);
  for (const segment of segments.reverse()) {
    const service = folderNameService(segment);
    if (service) return service;
  }
  return null;
}

function checkSyncedFolder(ctx) {
  const platform = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  const found = new Map();
  for (const [label, path] of [["hub folder", ctx.root], ["state folder", ctx.stateBase]]) {
    const service = syncedServiceFor(path, env, platform);
    if (!service) continue;
    if (!found.has(service)) found.set(service, new Set());
    found.get(service).add(label);
  }
  return [...found.entries()].map(([service, labels]) => {
    const list = [...labels];
    const where = list.length === 2
      ? "The hub folder and the state folder are"
      : list[0] === "hub folder" ? "The hub folder is" : "The state folder is";
    const action = list.length === 2
      ? "Move the clone out of it, and the state folder too."
      : list[0] === "hub folder"
        ? "Move the clone out of it."
        : "Move the clone out of it or move the state folder elsewhere.";
    return {
      status: "warning",
      message: `${where} inside a ${service} folder. ${service} uploads the Gemini key, project indexes and logs with the rest. ${action}`,
    };
  });
}

function checkAutoUpdate(ctx) {
  const text = autoUpdateOn(ctx.dir) && describeAutoUpdate(ctx.dir);
  return text ? { status: "info", message: `Automatic updates of the agent apps. ${text}` } : null;
}

function checkAutostart(ctx) {
  const { supported, warnings } = autostartStatus({
    platform: ctx.platform, home: ctx.home, root: ctx.root, env: ctx.env, runner: ctx.autostartRunner,
  });
  return supported ? warnings.map((message) => ({ status: "warning", message })) : null;
}

async function checkRea(ctx) {
  const rea = await loadReaModule();
  if (rea === null) {
    return { status: "ok", message: "REA support is not in this minimal copy." };
  }
  const stateDir = ctx.stateBase ?? ctx.root;
  let status;
  try {
    const read = typeof ctx.getReaStatus === "function" ? ctx.getReaStatus : rea.getReaStatus;
    status = await read({
      stateDir,
      refresh: ctx.reaRefresh === true,
      nodeVersion: ctx.nodeVersion,
      launcher: ctx.reaLauncher,
      env: ctx.env,
      home: ctx.home,
    });
  } catch {
    return { status: "warning", message: "The REA check failed. Run agent-hub rea status for details." };
  }
  if (!status || !status.enabled || !status.activeVersion) {
    return { status: "ok", message: "Not installed (optional — run agent-hub rea install)." };
  }
  const lines = [];
  const node = status.node ?? { ok: true, message: "" };
  if (node.message) lines.push({ status: node.ok ? "info" : "warning", message: `REA runtime: ${node.message}` });
  const owner = status.managedBy === "hub" ? "managed by Agent Hub" : `managed by ${status.managedBy || "none"}`;
  lines.push({
    status: "info",
    message: `REA ${status.activeVersion} is installed (${owner})${status.pinnedVersion ? `, pinned to ${status.pinnedVersion}` : ""}.`,
  });
  const registrations = (Array.isArray(status.registrations) ? status.registrations : []).filter((item) => !item.skipped);
  if (registrations.length) {
    const names = registrations.map((item) => `${item.client}${item.profile && item.profile !== "default" ? ` (${item.profile})` : ""}`);
    lines.push({ status: "info", message: `REA registrations: ${[...new Set(names)].join(", ")}.` });
  } else {
    lines.push({ status: "info", message: "REA has no manager-created client registrations." });
  }
  const providers = Array.isArray(status.providers) ? status.providers : [];
  const available = providers.filter((item) => item.available).map((item) => item.id);
  const missing = providers.filter((item) => !item.available).map((item) => item.id);
  if (providers.length) {
    const availableText = available.length ? `${available.join(", ")} available` : "none available";
    const missingText = missing.length ? `; ${missing.join(", ")} unavailable (optional, dependent tasks stay off)` : "";
    lines.push({ status: "info", message: `REA providers: ${availableText}${missingText}.` });
  } else {
    lines.push({ status: "info", message: "REA providers: none detected yet. Native analysis tasks are unavailable." });
  }
  if (status.pendingActivation) {
    lines.push({ status: "info", message: `REA ${status.pendingActivation} is staged and activates when sessions are idle.` });
  }
  if (status.pendingReview) {
    lines.push({ status: "info", message: `REA ${status.pendingReview.version} needs review before installing (${status.pendingReview.reason}).` });
  }
  if (status.lastError) lines.push({ status: "warning", message: `Last REA error: ${status.lastError}` });
  return lines;
}

const CHECKS = [
  {
    id: "node",
    run: checkNode,
    warning: "The Node.js check failed. Run agent-hub update or reinstall Node.js.",
  },
  {
    id: "git",
    run: checkGit,
    warning: "The Git check failed. Install Git and restart your apps.",
  },
  {
    id: "disk",
    run: checkDisk,
    warning: "The disk space check failed. Check free space on the drive with Agent Hub, or run agent-hub cleanup.",
  },
  {
    id: "synced-folder",
    run: checkSyncedFolder,
    warning: "The synced folder check failed. Check that the hub and state folders are not in OneDrive, Dropbox, Google Drive, iCloud Drive or Nextcloud.",
  },
  {
    id: "config",
    run: checkConfig,
    warning: "The Agent Hub configuration check failed. Check agents.config.json and restart your apps.",
  },
  {
    id: "cleanup",
    run: checkCleanup,
    warning: "The old files check failed. Run agent-hub cleanup to see whether old files can be removed.",
  },
  {
    id: "app",
    run: checkApp,
    warning: "The Harness Hub app check failed. Run agent-hub app install.",
  },
  {
    id: "window-graphics",
    run: checkWindowGraphics,
    warning: "The graphics of the Harness Hub window could not be read. Open the window and run doctor again.",
  },
  {
    id: "port",
    run: checkPort,
    warning: "The port check failed. Run doctor again.",
  },
  {
    id: "local-models",
    run: checkLocalModels,
    warning: "The check for Ollama and LM Studio failed. Run doctor again.",
  },
  {
    id: "autoupdate",
    run: checkAutoUpdate,
    warning: "The result of the last automatic update could not be read.",
  },
  {
    id: "autostart",
    run: checkAutostart,
    warning: "The startup entry check failed. Run agent-hub serve autostart status.",
  },
  {
    id: "rea",
    run: checkRea,
    warning: "The REA check failed. Run agent-hub rea status for details.",
  },
];

/** Extra doctor checks. Never throws: a failed check becomes a warning for that check only. */
export async function healthChecks(ctx = {}) {
  const results = [];
  for (const check of CHECKS) {
    try {
      const found = await check.run(ctx);
      for (const { message, status } of [found ?? []].flat()) {
        results.push({
          id: check.id,
          message,
          status: status === "warning" ? "warning" : status === "ok" ? "ok" : "info",
        });
      }
    } catch {
      results.push({ id: check.id, message: check.warning, status: "warning" });
    }
  }
  return results;
}
