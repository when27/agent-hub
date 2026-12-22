import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { isTestRun, realHome } from "./platform.js";
import {
  clearCommandCache, commandExists as hubCommandExists, findExecutableOnPath, hubPath,
} from "../config.js";
import { discoverManifests, HARNESS_ID, resolveBase } from "./harnesses/manifests.js";

const RUN_TIMEOUT_MS = 20 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
// winget's documented codes. Windows hands them to Node.js as unsigned numbers; runWinget makes them signed again.
const WINGET_NO_UPGRADE = -1978335189;
const WINGET_NOT_FOUND = -1978335212;
const WINGET_ALREADY_INSTALLED = new Set([WINGET_NO_UPGRADE, -1978335135]);
const PACKAGE_MANAGER_FOLDERS = /[\\/](?:node_modules|Cellar|Caskroom|pnpm|\.bun|\.volta)[\\/]/;
const WINGET_ARGS = [
  "--exact",
  "--source",
  "winget",
  "--silent",
  "--accept-package-agreements",
  "--accept-source-agreements",
  "--disable-interactivity",
];

export function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    windowsHide: true,
    ...options,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    error: result.error,
  };
}

/** Installers change the computer, so a test has to bring its own runner. */
function installerRunner(ctx) {
  if (!ctx.runner && isTestRun()) throw new Error("Tests must not start a real installer.");
  return ctx.runner ?? runProcess;
}

/** The program file behind a command on macOS and Linux, with links followed, or undefined. */
function findProgram(command, { path = hubPath() } = {}) {
  const file = findExecutableOnPath(command, path);
  return file && fs.realpathSync(file);
}

function isDirectory(path) {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function resolveContext(ctx = {}) {
  const platform = ctx.platform ?? process.platform;
  const home = ctx.home === undefined ? realHome() : realHome(ctx.home);
  const env = ctx.env ?? process.env;
  const detect = ctx.commandExists ?? ((command) => {
    if (ctx.path === undefined && platform === process.platform) return hubCommandExists(command);
    return hubCommandExists(command, {
      platform,
      ...(ctx.path !== undefined ? { path: ctx.path } : {}),
      ...(ctx.env ? { env } : {}),
    });
  });
  return { platform, home, env, detect };
}

function detectClient(manifest, context) {
  const command = manifest.client?.command;
  return {
    installed: Boolean(command && context.detect(command)),
    hasProfile: isDirectory(resolveBase(manifest, context.home, context.env)),
  };
}

function clientManifests(manifests) {
  return manifests.filter(manifest => manifest.client);
}

function platformCanInstall(client, platform) {
  const installer = client.install?.[platform];
  return Boolean(installer && (installer.winget || (installer.script && installer.shell)));
}

export async function validateClientIds(ids, manifests) {
  if (!Array.isArray(ids) || ids.length > 32) throw new Error("Invalid client selection.");
  manifests ??= (await discoverManifests()).manifests;
  const known = new Set(clientManifests(manifests).map(manifest => manifest.id));
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || !HARNESS_ID.test(id) || !known.has(id) || seen.has(id)) {
      throw new Error("Unknown client selection.");
    }
    seen.add(id);
  }
  return [...ids];
}

export async function listClients(ctx = {}) {
  const { manifests } = await discoverManifests();
  const context = resolveContext(ctx);
  const clients = [];
  for (const manifest of clientManifests(manifests)) {
    const client = manifest.client;
    const state = detectClient(manifest, context);
    clients.push({
      id: manifest.id,
      title: client.title,
      installed: state.installed,
      hasProfile: state.hasProfile,
      signIn: client.signIn,
      docs: client.docs,
      canInstall: platformCanInstall(client, context.platform),
    });
  }
  return clients;
}

/** Windows looks for a bare program name in the working folder first, so installers never run from the user's own. */
function installerFolder({ platform = process.platform, env = process.env } = {}) {
  return platform === "win32" ? win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32") : undefined;
}

async function runWinget(verb, id, ctx) {
  const runner = installerRunner(ctx);
  let result;
  try {
    result = await runner("winget", [verb, "--id", id, ...WINGET_ARGS], {
      cwd: installerFolder(ctx),
      windowsHide: true,
      timeout: RUN_TIMEOUT_MS,
    });
  } catch (error) {
    if (error?.code === "ENOENT") return { unavailable: true };
    return { failed: true };
  }
  if (!result || typeof result !== "object") return { failed: true };
  if (result.error?.code === "ENOENT") return { unavailable: true };
  return { status: Number.isInteger(result.status) ? result.status | 0 : result.status };
}

export async function installWingetPackage(id, ctx = {}) {
  const outcome = await runWinget("install", id, ctx);
  if (outcome.unavailable) return { ok: false, unavailable: true };
  if (outcome.failed) return { ok: false };
  if (outcome.status === 0) return { ok: true };
  if (WINGET_ALREADY_INSTALLED.has(outcome.status)) return { ok: true, alreadyInstalled: true };
  return { ok: false, status: outcome.status };
}

async function updateWingetPackage(id, ctx = {}) {
  const outcome = await runWinget("upgrade", id, ctx);
  if (outcome.unavailable || outcome.failed) return { kind: "failed" };
  if (outcome.status === 0) return { kind: "updated" };
  if (outcome.status === WINGET_NO_UPGRADE) return { kind: "current" };
  if (outcome.status === WINGET_NOT_FOUND) return { kind: "not-winget" };
  return { kind: "failed" };
}

function updateFailureMessage(client) {
  return `${client.title} could not be updated. Close it and try again, or see ${client.docs}.`;
}

function noUpdaterMessage(client, platform) {
  return `No automatic updater for ${client.title} on ${platform}. Update it from ${client.docs}.`;
}

export async function updateClients(ids, ctx = {}) {
  const { manifests } = await discoverManifests();
  const selected = Array.isArray(ids) && ids.length === 0 ? null : await validateClientIds(ids, manifests);
  const context = resolveContext(ctx);
  const report = (id, message, status = "info") => ctx.report?.(id, message, status);
  const all = clientManifests(manifests);
  const byId = new Map(all.map(manifest => [manifest.id, manifest]));
  const targets = selected
    ? selected.map(id => byId.get(id))
    : all.filter(manifest => detectClient(manifest, context).installed);
  const results = [];
  for (const manifest of targets) {
    const id = manifest.id;
    const client = manifest.client;
    const done = (updated, message, status = "info") => {
      report(id, message, status);
      results.push({ id, updated, message });
    };
    try {
      if (selected && !detectClient(manifest, context).installed) {
        done(false, `${client.title} is not installed. Run agent-hub clients install ${id}.`, "warning");
        continue;
      }
      const installer = client.install?.[context.platform];
      if (!installer) {
        done(false, noUpdaterMessage(client, context.platform), "warning");
        continue;
      }
      if (ctx.preview) {
        const detail = installer.winget
          ? `winget upgrade ${installer.winget}`
          : `Download and run ${installer.script} with ${installer.shell}`;
        done(false, `Planned: ${detail} for ${client.title}.`, "planned");
        continue;
      }
      if (installer.winget) {
        const outcome = await updateWingetPackage(installer.winget, { ...ctx, ...context });
        if (outcome.kind === "updated") done(true, `${client.title} was updated.`);
        else if (outcome.kind === "current") done(true, `${client.title} is already up to date.`);
        else if (outcome.kind === "not-winget")
          done(false, `${client.title} was not installed with winget. Update it the way you installed it, or see ${client.docs}.`, "warning");
        else done(false, updateFailureMessage(client), "warning");
      } else if (PACKAGE_MANAGER_FOLDERS.test((ctx.programPath ?? findProgram)(client.command, ctx) ?? "")) {
        // The script would install a second copy beside it.
        done(false, `${client.title} was installed with npm or Homebrew. Update it the same way, or see ${client.docs}.`, "warning");
      } else {
        const outcome = await installWithScript(installer, { ...ctx, ...context });
        if (outcome.ok) done(true, `${client.title} was updated.`);
        else done(false, updateFailureMessage(client), "warning");
      }
    } catch {
      done(false, updateFailureMessage(client), "warning");
    }
  }
  return results;
}

function httpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function installWithScript(installer, ctx = {}) {
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false };
  let response;
  try {
    response = await fetchImpl(installer.script, {
      redirect: "follow",
      headers: { "User-Agent": "agent-hub" },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch {
    return { ok: false };
  }
  const success = response?.ok === true ||
    (typeof response?.status === "number" && response.status >= 200 && response.status < 300);
  if (!response || !success) {
    return { ok: false };
  }
  const finalUrl = typeof response.url === "string" && response.url ? response.url : installer.script;
  if (!httpsUrl(finalUrl)) return { ok: false };
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return { ok: false };
  }
  if (bytes.length < 2 || bytes[0] !== 0x23 || bytes[1] !== 0x21) {
    return { ok: false };
  }
  let folder;
  try {
    folder = fs.mkdtempSync(join(tmpdir(), "agent-hub-client-"));
  } catch {
    return { ok: false };
  }
  const file = join(folder, "install.sh");
  try {
    fs.writeFileSync(file, bytes, { mode: 0o700 });
    const runner = installerRunner(ctx);
    let result;
    try {
      result = await runner(installer.shell, [file], {
        cwd: installerFolder(ctx),
        windowsHide: true,
        timeout: RUN_TIMEOUT_MS,
      });
    } catch {
      return { ok: false };
    }
    return { ok: result?.status === 0 };
  } finally {
    try {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
    } catch {
      // A temporary installer copy is not worth failing the installation over.
    }
  }
}

function failureMessage(client, platform, reason, unavailableWinget) {
  const suffix = `Install it from ${client.docs}`;
  if (reason === "none") {
    return `No automatic installer for ${client.title} on ${platform}. ${suffix}`;
  }
  if (unavailableWinget) return `winget is not available for ${client.title}. ${suffix}`;
  return `${client.title} installation did not complete. ${suffix}`;
}

export async function installClients(ids, ctx = {}) {
  const { manifests } = await discoverManifests();
  const selected = await validateClientIds(ids, manifests);
  const byId = new Map(clientManifests(manifests).map(manifest => [manifest.id, manifest]));
  const context = resolveContext(ctx);
  const report = (id, message, status = "info") => ctx.report?.(id, message, status);
  const results = [];
  for (const id of selected) {
    const manifest = byId.get(id);
    const client = manifest.client;
    const done = (installed, message, status = "info") => {
      report(id, message, status);
      results.push({ id, installed, message });
    };
    if (detectClient(manifest, context).installed) {
      done(true, `${client.title} is already installed.`);
      continue;
    }
    const installer = client.install?.[context.platform];
    if (!installer) {
      done(false, failureMessage(client, context.platform, "none"), "warning");
      continue;
    }
    if (ctx.preview) {
      const detail = installer.winget
        ? `winget install ${installer.winget}`
        : `Download and run ${installer.script} with ${installer.shell}`;
      done(false, `Planned: ${detail} for ${client.title}.`, "planned");
      continue;
    }
    try {
      let outcome;
      if (installer.winget) {
        outcome = await installWingetPackage(installer.winget, { ...ctx, ...context });
      } else {
        outcome = await installWithScript(installer, { ...ctx, ...context });
      }
      const clear = ctx.clearCommandCache ?? clearCommandCache;
      clear();
      const installed = Boolean(client.command && context.detect(client.command));
      if (installed) done(true, `${client.title} installed.`);
      else if (!outcome.ok)
        done(false, failureMessage(client, context.platform, "failed", outcome.unavailable), "warning");
      else
        done(false, `${client.title} installer finished, but the command was not found yet. Open a new terminal or see ${client.docs}`, "warning");
    } catch {
      done(false, failureMessage(client, context.platform, "failed"), "warning");
    }
  }
  return results;
}
