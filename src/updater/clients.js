import fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, posix, relative, resolve, win32 } from "node:path";
import { spawnSync } from "node:child_process";
import { findNpm, isTestRun, realHome, realPath } from "./platform.js";
import { isNewerVersion } from "../claude-app.js";
import {
  clearCommandCache, commandExists as hubCommandExists, findExecutableOnPath, hubPath,
} from "../config.js";
import { findCommand } from "../executable-lookup.js";
import { envValue, pathKey } from "../hub-path.js";
import { utf16leText } from "../utf16.js";
import { discoverManifests, HARNESS_ID, resolveBase } from "./harnesses/manifests.js";

const RUN_TIMEOUT_MS = 20 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const QUICK_RUN_MS = 60 * 1000;
const MAX_SHIM_CHARS = 64 * 1024;
const CMD_SCRIPT = /"%(?:~dp0|dp0%)\\([^"%\r\n]+\.[cm]?js)"/i;
// winget's documented codes. Windows hands them to Node.js as unsigned numbers; runWinget makes them signed again.
const WINGET_NO_UPGRADE = -1978335189;
const WINGET_NOT_FOUND = -1978335212;
const WINGET_ALREADY_INSTALLED = new Set([WINGET_NO_UPGRADE, -1978335135]);
const OTHER_MANAGERS = /[\\/](?:Cellar|Caskroom|pnpm|\.bun|\.volta)[\\/]/;
const PACKAGE_FOLDER = /[\\/]node_modules[\\/]/;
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

/** The package.json of an installed package, or null when it is not there, not a plain release or a link to somebody's checkout. */
function readPackageInfo(folder, wanted) {
  try {
    if (fs.existsSync(join(folder, ".git"))) return null;
    const { name, version, bin, scripts } = JSON.parse(fs.readFileSync(join(folder, "package.json"), "utf8"));
    const isLinked = fs.lstatSync(folder).isSymbolicLink() && !PACKAGE_FOLDER.test(realPath(folder) ?? "");
    return name === wanted && PLAIN_VERSION.test(version) && !isLinked ? { folder, version, bin, scripts } : null;
  } catch {
    return null; // not a package install, or a preview version that the user chose
  }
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
  const info = readPackageInfo(join(modules, name), name);
  return info && { manager: "npm", name, prefix, modules, ...info };
}

function normalizedPath(value, platform) {
  const text = String(value).replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" ? text.toLowerCase() : text;
}

function isAbsolutePath(value) {
  return win32.isAbsolute(value) || posix.isAbsolute(value);
}

function absoluteEnvPath(env, name) {
  const value = envValue(env, name);
  return typeof value === "string" && value.trim() && isAbsolutePath(value.trim()) ? value.trim() : undefined;
}

function uniquePaths(paths, platform) {
  const seen = new Set();
  return paths.filter((path) => {
    const key = normalizedPath(path, platform);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readDirNames(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function isFile(path) {
  try {
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}

function isInsidePath(file, folder, platform) {
  if (typeof file !== "string" || !file) return false;
  const target = comparablePath(file, platform);
  const base = comparablePath(folder, platform);
  return target === base || target.startsWith(base + "/");
}

function comparablePath(value, platform) {
  return normalizedPath(realPath(value) ?? value, platform);
}

/** Whether `program` is this command in a manager's folder for commands, or what a link there leads to. */
function isCommandIn(dir, program, command, platform, suffixes) {
  const target = comparablePath(program, platform);
  const place = comparablePath(dir, platform);
  return ["", ...suffixes].some((suffix) => {
    if (target === `${place}/${platform === "win32" ? command.toLowerCase() : command}${suffix}`) return true;
    const resolved = realPath(join(dir, command + suffix));
    return Boolean(resolved) && comparablePath(resolved, platform) === target;
  });
}

function localAppDataPath(env, home) {
  return absoluteEnvPath(env, "LOCALAPPDATA") ?? join(home, "AppData", "Local");
}

/** The folders where a manager may be: the one that its variable names, and its usual ones. */
function managerHomes({ env, platform }, variable, ...usual) {
  return uniquePaths([absoluteEnvPath(env, variable), ...usual].filter(Boolean), platform);
}

function pnpmHomes(context) {
  const { home, env, platform } = context;
  if (platform === "darwin") return managerHomes(context, "PNPM_HOME", join(home, "Library", "pnpm"));
  const data = platform === "win32" ? localAppDataPath(env, home) : absoluteEnvPath(env, "XDG_DATA_HOME") ?? join(home, ".local", "share");
  return managerHomes(context, "PNPM_HOME", join(data, "pnpm"));
}

function voltaHomes(context) {
  const { home, env, platform } = context;
  return managerHomes(context, "VOLTA_HOME", join(home, ".volta"), platform === "win32" && join(localAppDataPath(env, home), "Volta"));
}

function pnpmPackageFolders(root, name) {
  const globalDir = join(root, "global");
  const layouts = readDirNames(globalDir);
  return [
    ...layouts.filter((entry) => /^v\d+$/.test(entry)).flatMap((entry) => readDirNames(join(globalDir, entry)).map((hash) => join(entry, hash))),
    ...layouts.filter((entry) => /^\d+$/.test(entry)),
  ].map((folder) => join(globalDir, folder, "node_modules", ...name.split("/")));
}

function bunPackageFolders(root, name, { env, platform }) {
  const globals = [join(root, "install", "global"), absoluteEnvPath(env, "BUN_INSTALL_GLOBAL_DIR")].filter(Boolean);
  return uniquePaths(globals.map((folder) => join(folder, "node_modules", ...name.split("/"))), platform);
}

function voltaPackageFolders(root, name, { platform }) {
  const parts = name.split("/");
  const packageRoot = join(root, "tools", "image", "packages", ...parts);
  const unix = join(packageRoot, "lib", "node_modules", ...parts);
  const windows = join(packageRoot, "node_modules", ...parts);
  return uniquePaths(
    platform === "win32" ? [windows, unix, packageRoot] : [unix, windows, packageRoot],
    platform,
  );
}

function binPathFor(bin, command, name) {
  if (typeof bin === "string") return command === name.replace(/^@[^/]+\//, "") ? bin : undefined;
  const value = bin && typeof bin === "object" ? bin[command] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Whether Volta's command belongs to this package. Volta keeps one file per command that names its package. */
function voltaShimProvides(root, client) {
  try {
    return JSON.parse(fs.readFileSync(join(root, "tools", "user", "bins", `${client.command}.json`), "utf8")).package === client.npm;
  } catch {
    return false; // then Volta doesn't start it either
  }
}

/**
 * Whether this pnpm would work on the folder of an installed package, and can allow its install script. pnpm 11 keeps its
 * global packages in another place than the versions before it, which pnpm 12 has kept, and 10.0 to 10.3 skip install scripts without a way to allow one.
 */
function pnpmFits(version, { root, folder }, needsScript) {
  const layout = /^v(\d+)[\\/]/.exec(relative(join(root, "global"), folder))?.[1];
  const major = parseInt(version, 10);
  if (layout ? !(major >= Number(layout)) : !(major <= 10)) return false;
  return !needsScript || major !== 10 || !isNewerVersion("10.4.0", version);
}

// pnpm 10+ and Bun skip install scripts unless the package itself is allowed to run its own.
const MANAGERS = {
  npm: {
    label: "npm",
    preview: (name) => `npm install --global ${name}@latest`,
  },
  pnpm: {
    label: "pnpm",
    environment: ({ root }) => ({ PNPM_HOME: root }),
    fits: pnpmFits,
    homes: pnpmHomes,
    folders: pnpmPackageFolders,
    binDirs: (root) => [root, join(root, "bin")],
    programName: "pnpm",
    programNames: (platform) => platform === "win32" ? ["pnpm.exe", "pnpm.cmd"] : ["pnpm"],
    shimSuffixes: (platform) => platform === "win32" ? [".cmd", ".ps1", ".exe", ".bat"] : [],
    viewArgs: (name) => ["view", `${name}@latest`, "name", "version", "scripts", "--json"],
    installArgs: (name, version, needsScript, managerVersion) => [
      "add", "--global", ...(needsScript && parseInt(managerVersion, 10) >= 10 ? [`--allow-build=${name}`] : []), `${name}@${version}`,
    ],
    preview: (name) => `pnpm add --global ${name}@latest`,
  },
  bun: {
    label: "Bun",
    environment: ({ root, folder, name, binDir = join(root, "bin") }) => ({
      BUN_INSTALL: root, BUN_INSTALL_GLOBAL_DIR: join(folder, "..", ...name.split("/").map(() => "..")), BUN_INSTALL_BIN: binDir,
    }),
    homes: (context) => managerHomes(context, "BUN_INSTALL", join(context.home, ".bun")),
    folders: bunPackageFolders,
    binDirs: (root, { env }) => [join(root, "bin"), absoluteEnvPath(env, "BUN_INSTALL_BIN")].filter(Boolean),
    programName: "bun",
    programNames: (platform) => platform === "win32" ? ["bun.exe", "bun.cmd"] : ["bun"],
    shimSuffixes: (platform) => platform === "win32" ? [".exe", ".cmd"] : [],
    viewArgs: (name) => ["pm", "view", `${name}@latest`, "name", "version", "scripts", "--json"],
    installArgs: (name, version, needsScript) => [
      "add", "--global", ...(needsScript ? ["--trust"] : []), `${name}@${version}`,
    ],
    preview: (name) => `bun add --global ${name}@latest`,
  },
  volta: {
    label: "Volta",
    environment: ({ root }) => ({ VOLTA_HOME: root }),
    homes: voltaHomes,
    folders: voltaPackageFolders,
    binDirs: (root) => [join(root, "bin")],
    programName: "volta",
    programNames: (platform) => platform === "win32" ? ["volta.exe"] : ["volta"],
    shimSuffixes: (platform) => platform === "win32" ? [".exe", ".cmd"] : [],
    viewArgs: null,
    installArgs: (name, version) => ["install", `${name}@${version}`],
    preview: (name) => `volta install ${name}@latest`,
    checkShim: voltaShimProvides,
  },
};

function locateInManager(managerId, client, program, context) {
  const manager = MANAGERS[managerId];
  const { platform } = context;
  for (const root of manager.homes(context)) {
    const binDir = manager.binDirs(root, context).find((dir) => isCommandIn(dir, program, client.command, platform, manager.shimSuffixes(platform)));
    const copies = manager.folders(root, client.npm, context).flatMap((folder) => {
      const info = readPackageInfo(folder, client.npm);
      return info && binPathFor(info.bin, client.command, client.npm) ? [{ manager: managerId, name: client.npm, root, binDir, ...info }] : [];
    });
    const own = copies.find(({ folder }) => isInsidePath(program, folder, platform));
    if (own) return own;
    if (!binDir || !copies.length || (manager.checkShim && !manager.checkShim(root, client))) continue;
    return startedBy(program, copies, client.npm);
  }
  return null;
}

/** The text of a start script, "" when it can't be read. Programs are longer, but their start is enough. */
function readStart(path, decode = String) {
  try {
    return decode(fs.readFileSync(path)).slice(0, MAX_SHIM_CHARS);
  } catch {
    return "";
  }
}

/** The copy that a small start script names, or null. pnpm keeps old ones after a new version of itself. */
function startedBy(shim, copies, name) {
  // On Windows, Bun starts everything with the same program, and a file beside it says what.
  const target = /\.exe$/i.test(shim) ? readStart(shim.replace(/exe$/i, "bunx"), utf16leText) : "";
  const text = (readStart(shim) + target).replaceAll("\\", "/");
  // A single copy is meant, unless the script names another package. A shim that is a program names none.
  if (copies.length === 1) return !text.includes("node_modules/") || text.includes(`/${name}/`) ? copies[0] : null;
  const named = copies.filter(({ root, folder }) => [folder, realPath(folder) ?? folder]
    .some((path) => text.includes(`${relative(realPath(root) ?? root, path).replaceAll("\\", "/")}/`)
      || text.includes(`${relative(root, path).replaceAll("\\", "/")}/`)));
  return named.length === 1 ? named[0] : null;
}

function locateManagedPackage(client, program, context) {
  if (!client.npm || !program) return null;
  for (const managerId of ["pnpm", "bun", "volta"]) {
    const found = locateInManager(managerId, client, program, context);
    if (found) return found;
  }
  return readNpmPackage(client.npm, program, context.platform);
}

/** How to start the manager that installed a package, as a command with its first arguments, or undefined. */
function findManagerProgram(found, { platform, env, home }, ctx) {
  const manager = MANAGERS[found.manager];
  const own = manager.binDirs(found.root, { env }).flatMap((dir) => manager.programNames(platform).map((name) => join(dir, name))).find(isFile);
  const file = own ?? findCommand(manager.programName, {
    platform, env, home, ...(ctx.path !== undefined ? { path: ctx.path } : {}),
  });
  if (!file || !isAbsolutePath(file)) return undefined; // a relative folder in PATH can lie in a project
  if (platform !== "win32" || /\.exe$/i.test(file)) return [file];
  // Windows starts a .cmd file only through a shell. The ones of npm and pnpm name a script, which Node.js can run.
  const script = CMD_SCRIPT.exec(readStart(file))?.[1];
  const path = script && join(dirname(file), ...script.split("\\"));
  return path && isFile(path) ? [process.execPath, path] : undefined;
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
  const sourceHome = ctx.home === undefined || ctx.home === null || ctx.home === ""
    ? home
    : resolve(ctx.home);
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
  return { platform, home, sourceHome, env, detect, programPath };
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

function createPackageRun(ctx, context, found) {
  const path = ctx.path ?? hubPath();
  const runner = installerRunner(ctx);
  const key = pathKey(context.env);
  const { environment, binDirs } = MANAGERS[found.manager];
  // Install scripts call `node`, which the PATH of an app may lack. pnpm wants its own folder there too.
  const folders = [...path.split(delimiter).filter(isAbsolutePath), ...(binDirs?.(found.root, context) ?? []), dirname(process.execPath)];
  const env = {
    ...context.env, [key]: folders.join(delimiter),
    ...environment?.(found), // the copy that was found, not a second one elsewhere
  };
  // Not in the folder of a project, whose settings the managers would read. A home folder can be one too.
  const cwd = installerFolder(context) ?? "/";
  const run = (command, args, timeout) => runner(command, args, { cwd, env, windowsHide: true, timeout });
  return { run, path };
}

/**
 * Updates a global package through the manager that installed it. A new version that does not start is replaced by
 * the version before it with the same manager.
 */
async function updateManagedPackage(client, found, context, ctx) {
  const { run, path } = createPackageRun(ctx, context, found);
  const npmFind = ctx.findNpm ?? findNpm;
  const npmForPackage = found.manager === "npm"
    ? npmFind([join(found.modules, "npm", "bin", "npm-cli.js")], path)
    : undefined;
  const start = found.manager === "npm"
    ? npmForPackage && [process.execPath, npmForPackage]
    : findManagerProgram(found, context, ctx);
  if (!start) return { kind: found.manager === "npm" ? "failed" : "no-manager" };
  const [program, ...firstArgs] = start;
  const npm = npmForPackage ?? npmFind([], path);
  const ask = async (command, args, timeout) => {
    const result = await run(command, args, timeout);
    return result?.status === 0 ? String(result.stdout ?? "").trim() : "";
  };
  const manager = MANAGERS[found.manager];
  let latest;
  if (npm) {
    // Global, so that no .npmrc of a project counts.
    const answer = await ask(process.execPath, [
      npm, "view", `${found.name}@latest`, "name", "version", "scripts", "--json", "--global",
    ], QUICK_RUN_MS);
    latest = parseLatest(answer);
    if (!latest) return { kind: "unchecked", label: "npm" };
  } else if (manager.viewArgs) {
    const answer = await ask(program, [...firstArgs, ...manager.viewArgs(found.name)], QUICK_RUN_MS);
    latest = parseLatest(answer);
    if (!latest) return { kind: "unchecked", label: manager.label };
  } else {
    return { kind: "unchecked", reason: "no-npm" };
  }
  // Looked up again from the command itself, because a new version can lie in a new folder.
  const read = () => found.manager === "npm"
    ? readPackageInfo(found.folder, found.name)
    : locateInManager(found.manager, client, ctx.programPath(client.command, ctx), context);
  const starts = async (installed) => {
    const bin = typeof installed?.bin === "string" ? installed.bin : installed?.bin?.[client.command];
    if (!bin) return false;
    const file = join(installed.folder, bin);
    if (!fs.existsSync(file)) return false;
    const [command, ...args] = packageStart(file);
    return (await run(command, [...args, "--version"], QUICK_RUN_MS)).status === 0;
  };

  const hasWorked = await starts(found);
  const target = isNewerVersion(latest.version, found.version) ? latest : found;
  if (target === found && hasWorked) return { kind: "current" };

  const needsScript = ["preinstall", "install", "postinstall"].some((name) => target.scripts?.[name] || found.scripts?.[name]);
  // npm 12 skips install scripts that nobody allowed, and Claude Code does not start without its own.
  if (found.manager === "npm" && needsScript &&
      await ask(process.execPath, [npm, "config", "get", "ignore-scripts", "--global"], QUICK_RUN_MS) === "true") {
    return { kind: "scripts-off" };
  }
  const managerVersion = manager.fits && await ask(program, [...firstArgs, "--version"], QUICK_RUN_MS);
  if (manager.fits && !manager.fits(managerVersion, found, needsScript)) return { kind: "other-version" };
  const install = (version) => {
    if (found.manager === "npm") {
      return run(program, [
        ...firstArgs, "install", "--global", "--prefix", found.prefix, `${found.name}@${version}`,
        ...(needsScript ? [`--allow-scripts=${found.name}`] : []),
        "--no-audit", "--no-fund",
      ], RUN_TIMEOUT_MS);
    }
    return run(program, [...firstArgs, ...manager.installArgs(found.name, version, needsScript, managerVersion)], RUN_TIMEOUT_MS);
  };

  const { status } = await install(target.version);
  const installed = read();
  const works = await starts(installed);
  if (status === 0 && works && installed?.version === target.version) return { kind: "updated", version: target.version };
  if (!hasWorked || (works && installed?.version === found.version)) return { kind: "failed", isCostly: true };
  await install(found.version);
  const back = read();
  const isRestored = back?.version === found.version && await starts(back);
  return { kind: isRestored ? "restored" : "failed", version: target.version, isCostly: true };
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

function updateResult(client, managerId, outcome) {
  const manager = MANAGERS[managerId];
  if (outcome.kind === "updated") return [true, `${client.title} was updated to ${outcome.version}.`];
  if (outcome.kind === "current") return [true, `${client.title} is already up to date.`];
  const text = {
    unchecked: outcome.reason === "no-npm"
      ? `${client.title} could not be checked for updates: npm was not found, and ${manager.label} could not look up the newest version. Update it from ${client.docs}.`
      : `${outcome.label ?? "npm"} could not look up the newest version of ${client.title}. Are you online?`,
    "scripts-off": `${client.title} was left alone, because npm's ignore-scripts setting is on and it needs its install script.`,
    restored: `${client.title} ${outcome.version} did not work, so the version before it was put back.`,
    "other-version": `${client.title} was left alone, because the ${manager.label} here is not the version that can update it in place. Update it from ${client.docs}.`,
    "no-manager": `${client.title} could not be updated, because ${manager.label} was not found. Update it from ${client.docs}.`,
  }[outcome.kind];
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
  const managerContext = { ...context, home: context.sourceHome };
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
      const managed = locateManagedPackage(client, program, managerContext);
      if (managed) {
        if (ctx.preview) {
          done(false, `Planned: ${MANAGERS[managed.manager].preview(client.npm)} for ${client.title}.`, "planned");
        } else {
          const outcome = await updateManagedPackage(client, managed, managerContext, { ...ctx, ...context });
          const [updated, message, status] = updateResult(client, managed.manager, outcome);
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
      } else if (program && !isOwnInstall(program, context)) {
        // The script would install a second copy beside it.
        done(false, `${client.title} was not installed with its own installer. Update it the way you installed it, or see ${client.docs}.`, "warning");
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

/** Whether the vendor's installer can have put a program there: in the home folder, but not in a package or somebody's checkout. */
function isOwnInstall(program, { home, platform }) {
  if (OTHER_MANAGERS.test(program) || PACKAGE_FOLDER.test(program)) return false;
  const base = realPath(home) ?? home;
  let folder = dirname(program);
  if (!isInsidePath(folder, base, platform)) return false;
  for (; isInsidePath(folder, base, platform) && comparablePath(folder, platform) !== comparablePath(base, platform); folder = dirname(folder)) {
    if (["package.json", ".git"].some((name) => fs.existsSync(join(folder, name)))) return false;
  }
  return true;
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
