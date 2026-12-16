import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { realHome } from "./platform.js";
import {
  clearCommandCache, commandExists as hubCommandExists,
} from "../config.js";
import { discoverManifests, HARNESS_ID, resolveBase } from "./harnesses/manifests.js";

const RUN_TIMEOUT_MS = 20 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const WINGET_ALREADY_INSTALLED = new Set([-1978335189, -1978335135]);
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

export async function validateClientIds(ids) {
  if (!Array.isArray(ids) || ids.length > 32) throw new Error("Invalid client selection.");
  const { manifests } = await discoverManifests();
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

export function wingetInstallArgs(id) {
  return ["install", "--id", id, ...WINGET_ARGS];
}

export async function installWingetPackage(id, ctx = {}) {
  const runner = ctx.runner ?? runProcess;
  let result;
  try {
    result = await runner("winget", wingetInstallArgs(id), {
      windowsHide: true,
      timeout: RUN_TIMEOUT_MS,
    });
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, unavailable: true };
    return { ok: false };
  }
  if (!result || typeof result !== "object") return { ok: false };
  if (result.error?.code === "ENOENT") return { ok: false, unavailable: true };
  if (result.status === 0) return { ok: true };
  if (WINGET_ALREADY_INSTALLED.has(result.status)) return { ok: true, alreadyInstalled: true };
  return { ok: false, status: result.status };
}

function httpsUrl(value, fallback) {
  try {
    return new URL(value || fallback).protocol === "https:";
  } catch {
    return false;
  }
}

async function installWithScript(installer, ctx = {}) {
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, reason: "fetch" };
  let response;
  try {
    response = await fetchImpl(installer.script, {
      redirect: "follow",
      headers: { "User-Agent": "agent-hub" },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  const success = response?.ok === true ||
    (typeof response?.status === "number" && response.status >= 200 && response.status < 300);
  if (!response || !success) {
    return { ok: false, reason: "status" };
  }
  const finalUrl = typeof response.url === "string" && response.url ? response.url : installer.script;
  if (!httpsUrl(finalUrl, installer.script)) return { ok: false, reason: "protocol" };
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return { ok: false, reason: "read" };
  }
  if (bytes.length < 2 || bytes[0] !== 0x23 || bytes[1] !== 0x21) {
    return { ok: false, reason: "format" };
  }
  let folder;
  try {
    folder = fs.mkdtempSync(join(tmpdir(), "agent-hub-client-"));
  } catch {
    return { ok: false, reason: "temp" };
  }
  const file = join(folder, "install.sh");
  try {
    fs.writeFileSync(file, bytes, { mode: 0o700 });
    const runner = ctx.runner ?? runProcess;
    let result;
    try {
      result = await runner(installer.shell, [file], {
        windowsHide: true,
        timeout: RUN_TIMEOUT_MS,
      });
    } catch (error) {
      if (error?.code === "ENOENT") return { ok: false, reason: "shell" };
      return { ok: false, reason: "runner" };
    }
    if (result?.error?.code === "ENOENT") return { ok: false, reason: "shell" };
    if (!result || result.status !== 0) return { ok: false, reason: "status" };
    return { ok: true };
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
  const selected = await validateClientIds(ids);
  if (selected.length === 0) return [];
  const { manifests } = await discoverManifests();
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
