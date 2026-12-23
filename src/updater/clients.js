import fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { findNpm, isTestRun, realHome, realPath } from "./platform.js";
import { isNewerVersion } from "../claude-app.js";
import {
  clearCommandCache, commandExists as hubCommandExists, findExecutableOnPath, hubPath,
} from "../config.js";
import { findCommand } from "../executable-lookup.js";
import { pathKey } from "../hub-path.js";
import { discoverManifests, HARNESS_ID, resolveBase } from "./harnesses/manifests.js";

const RUN_TIMEOUT_MS = 20 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const QUICK_RUN_MS = 60 * 1000;
// winget's documented codes. Windows hands them to Node.js as unsigned numbers; runWinget makes them signed again.
const WINGET_NO_UPGRADE = -1978335189;
const WINGET_NOT_FOUND = -1978335212;
const WINGET_ALREADY_INSTALLED = new Set([WINGET_NO_UPGRADE, -1978335135]);
const OTHER_MANAGERS = /[\\/](?:Cellar|Caskroom|pnpm|\.bun|\.volta)[\\/]/;
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;
const NODE_SCRIPT = /^#!.*\bnode\b/;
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

/** The program file behind a command with links followed, or undefined. */
function findProgram(command, { path = hubPath() } = {}) {
  const file = process.platform === "win32" ? findCommand(command, { path }) : findExecutableOnPath(command, path);
  return file && (realPath(file) ?? file);
}

/** The command and arguments that start one file of an npm package. */
function packageStart(file) {
  if (/\.[cm]?js$/i.test(file)) return [process.execPath, file];
  if (/\.exe$/i.test(file)) return [file];
  return NODE_SCRIPT.test(fs.readFileSync(file, "latin1").slice(0, 200)) ? [process.execPath, file] : [file];
}

/** The npm package installed with `npm install -g` that `program` belongs to, or null. */
function readNpmPackage(name, program, platform) {
  if (!name || !program) return null;
  let modules = join(dirname(program), "node_modules");
  let prefix = dirname(program);
  if (platform !== "win32") {
    const at = program.indexOf(`/lib/node_modules/${name}/`);
    if (at < 0 || OTHER_MANAGERS.test(program)) return null;
    prefix = program.slice(0, at);
    modules = join(prefix, "lib", "node_modules");
  }
  const folder = join(modules, name);
  try {
    const { version, bin, scripts } = JSON.parse(fs.readFileSync(join(folder, "package.json"), "utf8"));
    return PLAIN_VERSION.test(version) ? { name, prefix, modules, folder, version, bin, scripts } : null;
  } catch {
    return null; // not an npm install, or a preview version that the user chose
  }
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
  // Whoever brings an own `commandExists` describes another computer than this one.
  const programPath = ctx.programPath ?? (ctx.commandExists ? () => undefined : findProgram);
  return { platform, home, env, detect, programPath };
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

/** The program file that an update of this agent app replaces, or undefined. */
export async function findClientProgram(id, ctx = {}) {
  const { manifests } = await discoverManifests();
  const client = manifests.find((manifest) => manifest.id === id)?.client;
  return client && resolveContext(ctx).programPath(client.command, ctx);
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

/** Updates a global npm package with npm itself. A new version that does not start is replaced by the old one again. */
async function updateNpmPackage(client, found, program, ctx) {
  const path = ctx.path ?? hubPath();
  const npm = (ctx.findNpm ?? findNpm)([join(found.modules, "npm", "bin", "npm-cli.js")], path);
  if (!npm) return { kind: "failed" };
  const runner = installerRunner(ctx);
  const key = pathKey(ctx.env);
  // Install scripts call `node`, which the PATH of an app may lack.
  const env = { ...ctx.env, [key]: [path, dirname(process.execPath)].join(delimiter) };
  const run = (command, args, timeout) =>
    runner(command, args, { cwd: installerFolder(ctx), env, windowsHide: true, timeout });
  // Global, so that no .npmrc of a project counts.
  const askNpm = async (...args) => {
    const result = await run(process.execPath, [npm, ...args, "--global"], QUICK_RUN_MS);
    return result.status === 0 ? result.stdout.trim() : "";
  };
  const read = () => readNpmPackage(found.name, program, ctx.platform);
  const starts = async (installed) => {
    const bin = typeof installed?.bin === "string" ? installed.bin : installed?.bin?.[client.command];
    if (!bin) return false;
    const file = join(installed.folder, bin);
    if (!fs.existsSync(file)) return false;
    const [command, ...args] = packageStart(file);
    return (await run(command, [...args, "--version"], QUICK_RUN_MS)).status === 0;
  };

  const latest = parseLatest(await askNpm("view", `${found.name}@latest`, "name", "version", "scripts", "--json"));
  if (!latest) return { kind: "unchecked" };
  const hasWorked = await starts(found);
  const target = isNewerVersion(latest.version, found.version) ? latest : found;
  if (target === found && hasWorked) return { kind: "current" };

  const needsScript = ["preinstall", "install", "postinstall"].some((name) => target.scripts?.[name] || found.scripts?.[name]);
  if (needsScript && await askNpm("config", "get", "ignore-scripts") === "true") return { kind: "scripts-off" };
  const install = (version) => run(process.execPath, [
    npm, "install", "--global", "--prefix", found.prefix, `${found.name}@${version}`,
    // npm 12 skips install scripts that nobody allowed, and Claude Code does not start without its own.
    ...(needsScript ? [`--allow-scripts=${found.name}`] : []),
    "--no-audit", "--no-fund",
  ], RUN_TIMEOUT_MS);

  const { status } = await install(target.version);
  const installed = read();
  const works = await starts(installed);
  if (status === 0 && works && installed.version === target.version) return { kind: "updated", version: target.version };
  if (!hasWorked || (works && installed.version === found.version)) return { kind: "failed", isCostly: true };
  await install(found.version);
  return { kind: await starts(read()) ? "restored" : "failed", version: target.version, isCostly: true };
}

/** Version and scripts from `npm view --json`, or null when there is no plain version in it. npm 12 answers with a list. */
function parseLatest(text) {
  try {
    const { version, scripts } = [JSON.parse(text)].flat().at(-1);
    return PLAIN_VERSION.test(version) ? { version, scripts } : null;
  } catch {
    return null; // offline, or an answer that is not npm's
  }
}

function npmResult(client, { kind, version }) {
  if (kind === "updated") return [true, `${client.title} was updated to ${version}.`];
  if (kind === "current") return [true, `${client.title} is already up to date.`];
  const text = {
    unchecked: `npm could not look up the newest version of ${client.title}. Are you online?`,
    "scripts-off": `${client.title} was left alone, because npm's ignore-scripts setting is on and it needs its install script.`,
    restored: `${client.title} ${version} did not work, so the version before it was put back.`,
  }[kind];
  return [false, text ?? updateFailureMessage(client), "warning"];
}

function updateFailureMessage(client) {
  return `${client.title} could not be updated. Close it and try again, or see ${client.docs}.`;
}

function noUpdaterMessage(client, platform) {
  return `No automatic updater for ${client.title} on ${platform}. Update it from ${client.docs}.`;
}

/** Updates the given clients, or all. A result with `isCostly` downloaded a whole program and need not be repeated soon. */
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
    const done = (updated, message, status = "info", isCostly = false) => {
      report(id, message, status);
      results.push({ id, updated, message, ...(isCostly ? { isCostly } : {}) });
    };
    try {
      if (selected && !detectClient(manifest, context).installed) {
        done(false, `${client.title} is not installed. Run agent-hub clients install ${id}.`, "warning");
        continue;
      }
      const program = context.programPath(client.command, ctx);
      const npmPackage = readNpmPackage(client.npm, program, context.platform);
      if (npmPackage) {
        if (ctx.preview) done(false, `Planned: npm install --global ${client.npm}@latest for ${client.title}.`, "planned");
        else {
          const outcome = await updateNpmPackage(client, npmPackage, program, { ...ctx, ...context });
          const [updated, message, status] = npmResult(client, outcome);
          done(updated, message, status, outcome.isCostly);
        }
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
      } else if (OTHER_MANAGERS.test(program ?? "") || /[\\/]node_modules[\\/]/.test(program ?? "")) {
        // The script would install a second copy beside it.
        done(false, `${client.title} was installed with npm or Homebrew. Update it the same way, or see ${client.docs}.`, "warning");
      } else {
        const outcome = await installWithScript(installer, { ...ctx, ...context });
        // The script downloads the newest version each time, also when it is installed already.
        if (outcome.ok) done(true, `${client.title} was updated.`, "info", true);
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
