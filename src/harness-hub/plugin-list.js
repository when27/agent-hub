// Lists plugins of Agent Hub and the connected agent apps. Files and program answers of others are
// untrusted: every text is cleaned and bounded before the window sees it.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { parse as parseToml } from "smol-toml";
import { HUB_ROOT, hubEnv, loadConfig } from "../config.js";
import { programFile } from "../executable-lookup.js";
import { envValue } from "../hub-path.js";
import { runDiscoveryProbe } from "../models.js";
import { listPlugins as listStoredPlugins } from "../plugins/store.js";
import { isClientConnected } from "../updater/auto-update.js";
import { listClients as listUpdaterClients } from "../updater/clients.js";
import { managerHome, realHome } from "../updater/platform.js";
import { HARNESSES, isPlainObject } from "./protocol.js";

const MAX_PLUGINS = 200;
const MAX_TEXT_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 300;
const MAX_FILE_BYTES = 256 * 1024;
const DISCOVERY_TIMEOUT_MS = 15000;
const DISCOVERY_MAX_BYTES = 1024 * 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const ALL_STATES = new Set(["on", "off", "changed", "broken", "installed"]);
const HUB_STATES = Object.freeze({ enabled: "on", disabled: "off", changed: "changed", invalid: "broken" });
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const APP_COMMANDS = Object.freeze({ claude: "claude", antigravity: "agy" });

/** One line of text from someone else's file, cut to `max` characters. Non-strings count as empty. */
export function cleanText(value, max = MAX_TEXT_CHARS) {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(CONTROL_CHARS, " ").trim();
  if (!cleaned) return "";
  const chars = [...cleaned];
  return chars.length > max ? chars.slice(0, max).join("") : cleaned;
}

function cleanVersion(value) {
  const text = cleanText(value, MAX_TEXT_CHARS);
  return text.toLowerCase() === "unknown" ? "" : text;
}

function plural(count, one, many) {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

function describeParts({ skills = 0, roles = 0, formats = 0, presets = 0, mcpServers = 0 } = {}) {
  const parts = [];
  if (skills > 0) parts.push(plural(skills, "skill", "skills"));
  if (roles > 0) parts.push(plural(roles, "role", "roles"));
  if (formats > 0) parts.push(plural(formats, "file format", "file formats"));
  if (presets > 0) parts.push(plural(presets, "preset", "presets"));
  if (mcpServers > 0) parts.push(plural(mcpServers, "MCP server", "MCP servers"));
  return parts;
}

function makePlugin(fields) {
  const state = ALL_STATES.has(fields.state) ? fields.state : "installed";
  return {
    id: cleanText(fields.id, MAX_TEXT_CHARS),
    title: cleanText(fields.title, MAX_TEXT_CHARS),
    description: cleanText(fields.description, MAX_DESCRIPTION_CHARS),
    version: cleanVersion(fields.version),
    state,
    parts: Array.isArray(fields.parts) ? fields.parts.filter((part) => typeof part === "string" && part) : [],
    source: cleanText(fields.source, MAX_TEXT_CHARS),
    problem: cleanText(fields.problem, MAX_DESCRIPTION_CHARS),
  };
}

function comparePlugins(left, right) {
  const leftTitle = left.title.toLowerCase();
  const rightTitle = right.title.toLowerCase();
  if (leftTitle !== rightTitle) return leftTitle < rightTitle ? -1 : 1;
  if (left.title !== right.title) return left.title < right.title ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

function finishPlugins(plugins) {
  return plugins.filter((plugin) => plugin.id !== "").sort(comparePlugins).slice(0, MAX_PLUGINS);
}

function arrayCount(value) {
  return Array.isArray(value) ? value.length : 0;
}

function stringCount(value) {
  if (!Array.isArray(value)) return 0;
  let count = 0;
  for (const entry of value) if (typeof entry === "string" && entry.trim()) count += 1;
  return count;
}

function detailCount(value) {
  if (!Array.isArray(value)) return 0;
  let count = 0;
  for (const entry of value) {
    if ((typeof entry === "string" && entry.trim()) || isPlainObject(entry)) count += 1;
  }
  return count;
}

function parseJsonText(text) {
  if (typeof text !== "string") return undefined;
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(withoutBom);
  } catch {
    return undefined;
  }
}

/** The object that `read` gives, or undefined when it fails or gives something else. */
function objectFrom(read) {
  try {
    const value = read();
    return isPlainObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonArray(stdout) {
  const data = parseJsonText(stdout);
  return Array.isArray(data) ? data : null;
}

function isAbsoluteAny(value) {
  return typeof value === "string" && (posix.isAbsolute(value) || win32.isAbsolute(value));
}

function splitPluginId(rawId) {
  const trimmed = rawId.trim();
  const at = trimmed.lastIndexOf("@");
  if (at > 0) return { name: trimmed.slice(0, at), marketplace: trimmed.slice(at + 1) };
  return { name: trimmed, marketplace: "" };
}

function isWithin(root, target) {
  const path = relative(root, target);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function readTextFile(file, maxBytes = MAX_FILE_BYTES) {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return undefined;
    const bytes = readFileSync(file);
    if (bytes.length > maxBytes) return undefined;
    return bytes.toString("utf8");
  } catch {
    return undefined;
  }
}

/** A regular file at `parts` under `root`, not a link, and its real path stays inside `root`. */
function safeFile(root, parts, maxBytes = MAX_FILE_BYTES) {
  try {
    if (typeof root !== "string" || !root) return undefined;
    const base = resolve(root);
    const candidate = resolve(base, ...parts);
    if (!isWithin(base, candidate)) return undefined;
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return undefined;
    const realBase = realpathSync(base);
    const realCandidate = realpathSync(candidate);
    if (!isWithin(realBase, realCandidate)) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function readTextWithin(root, parts) {
  const file = safeFile(root, parts);
  return file === undefined ? undefined : readTextFile(file);
}

function readJsonWithin(root, parts) {
  const text = readTextWithin(root, parts);
  return text === undefined ? undefined : parseJsonText(text);
}

function resolveInside(root, value) {
  try {
    if (typeof value !== "string" || !value.trim()) return undefined;
    const base = resolve(root);
    const candidate = resolve(base, value.trim());
    if (!isWithin(base, candidate)) return undefined;
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return undefined;
    const realBase = realpathSync(base);
    const realCandidate = realpathSync(candidate);
    if (!isWithin(realBase, realCandidate)) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function isRealDirectory(file) {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    return Boolean(stat && !stat.isSymbolicLink() && stat.isDirectory());
  } catch {
    return false;
  }
}

function directoryNames(folder) {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function homeFromEnv(env, name, home, usual) {
  const value = envValue(env, name);
  if (typeof value === "string" && value.trim() && !value.includes("\0")) {
    const trimmed = value.trim();
    return isAbsoluteAny(trimmed) ? trimmed : resolve(home, trimmed);
  }
  return join(home, usual);
}

/** The manager's state.json, the same `previous` that runDueClientUpdates gets. Missing or damaged means no saved state. */
function readManagerPrevious(home) {
  try {
    const text = readTextFile(join(managerHome(home), "state.json"));
    if (text === undefined) return {};
    const parsed = parseJsonText(text);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The hub's own installed plugins, with the window's states and part counts. Never throws. */
export function listHubPlugins(stateDir) {
  const plugins = [];
  for (const entry of listStoredPlugins(stateDir)) {
    const state = HUB_STATES[entry.state];
    if (!state) continue;
    const plugin = isPlainObject(entry.plugin) ? entry.plugin : undefined;
    const record = makePlugin({
      id: entry.id,
      title: entry.title || entry.id, // a broken plugin.json gives no title
      description: entry.description ?? plugin?.description,
      state,
      parts: describeParts({
        skills: arrayCount(plugin?.skills),
        roles: arrayCount(plugin?.roles),
        formats: arrayCount(plugin?.parsers),
        presets: arrayCount(plugin?.presets),
      }),
      problem: state === "broken" ? entry.error : "",
    });
    plugins.push(record);
  }
  return finishPlugins(plugins);
}

/** Parse `claude plugin list --json`. `readManifest(installPath)` reads `.claude-plugin/plugin.json`. */
export function parseClaudePluginList(stdout, readManifest = () => undefined) {
  const data = parseJsonArray(stdout);
  if (data === null) return null;
  const plugins = [];
  for (const item of data) {
    if (!isPlainObject(item) || typeof item.id !== "string") continue;
    const rawId = item.id.trim();
    if (!rawId) continue;
    const { name: namePart, marketplace } = splitPluginId(rawId);
    const builtin = rawId.endsWith("@builtin");
    let title = cleanText(item.displayName, MAX_TEXT_CHARS);
    let description = cleanText(item.summary, MAX_DESCRIPTION_CHARS);
    if ((!title || !description) && isAbsoluteAny(item.installPath)) {
      const manifest = objectFrom(() => readManifest(item.installPath));
      if (!title) title = cleanText(manifest?.name, MAX_TEXT_CHARS);
      if (!description) description = cleanText(manifest?.description, MAX_DESCRIPTION_CHARS);
    }
    if (!title) title = cleanText(namePart, MAX_TEXT_CHARS);
    const record = makePlugin({
      id: rawId,
      title,
      description,
      version: item.version,
      state: item.enabled === true ? "on" : item.enabled === false ? "off" : "installed",
      source: builtin ? "Built in" : marketplace,
    });
    plugins.push(record);
  }
  return finishPlugins(plugins);
}

/** Parse `agy plugin list --json`. `readManifest(path)` reads its `plugin.json`. */
export function parseAntigravityPluginList(stdout, readManifest = () => undefined) {
  const data = parseJsonArray(stdout);
  if (data === null) return null;
  const plugins = [];
  for (const item of data) {
    if (!isPlainObject(item) || typeof item.name !== "string") continue;
    const name = cleanText(item.name, MAX_TEXT_CHARS);
    if (!name) continue;
    let title = "";
    let description = "";
    if (isAbsoluteAny(item.path)) {
      const manifest = objectFrom(() => readManifest(item.path));
      title = cleanText(manifest?.displayName, MAX_TEXT_CHARS) || cleanText(manifest?.title, MAX_TEXT_CHARS);
      description = cleanText(manifest?.description, MAX_DESCRIPTION_CHARS);
    }
    if (!title) title = name;
    const record = makePlugin({
      id: name,
      title,
      description,
      version: item.version,
      state: item.enabled === true ? "on" : item.enabled === false ? "off" : "installed",
      parts: describeParts({
        skills: stringCount(item.skills),
        mcpServers: stringCount(item.mcpServers),
      }),
      source: item.source,
    });
    plugins.push(record);
  }
  return finishPlugins(plugins);
}

/** Parse `<codex home>/config.toml` plugin entries. Null when the TOML cannot be read. */
export function parseCodexConfig(text) {
  if (typeof text !== "string") return null;
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let document;
  try {
    document = parseToml(withoutBom);
  } catch {
    return null;
  }
  if (!isPlainObject(document)) return null;
  if (document.plugins === undefined) return [];
  if (!isPlainObject(document.plugins)) return null;
  const entries = [];
  for (const key of Object.keys(document.plugins)) {
    const id = key.trim();
    if (!id) continue;
    const value = document.plugins[key];
    const enabled = isPlainObject(value) && typeof value.enabled === "boolean" ? value.enabled : undefined;
    const { name, marketplace } = splitPluginId(id);
    entries.push({ id, name, marketplace, enabled });
  }
  return entries;
}

/** Compare the numbers in two versions: "1.10.0" is newer than "1.9.0". */
export function compareVersionNumbers(left, right) {
  const numbers = (value) => (String(value ?? "").match(/\d+/g) ?? []).map(Number);
  const leftNumbers = numbers(left);
  const rightNumbers = numbers(right);
  const shared = Math.min(leftNumbers.length, rightNumbers.length);
  for (let index = 0; index < shared; index += 1) {
    if (leftNumbers[index] !== rightNumbers[index]) return leftNumbers[index] < rightNumbers[index] ? -1 : 1;
  }
  if (leftNumbers.length === rightNumbers.length) return 0;
  return leftNumbers.length < rightNumbers.length ? -1 : 1;
}

function countSkillFolders(folder) {
  let count = 0;
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    try {
      const stat = lstatSync(join(folder, entry.name, "SKILL.md"), { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isFile()) count += 1;
    } catch {
      // An unreadable skill folder is simply not counted.
    }
  }
  return count;
}

function countSkills(value, root) {
  if (typeof value === "string") {
    const folder = resolveInside(root, value);
    return folder && isRealDirectory(folder) ? countSkillFolders(folder) : 0;
  }
  if (Array.isArray(value)) return detailCount(value);
  if (isPlainObject(value)) {
    if (typeof value.skills === "string" || Array.isArray(value.skills)) return countSkills(value.skills, root);
    if (isPlainObject(value.skills)) return Object.keys(value.skills).length;
    return Object.keys(value).length;
  }
  return 0;
}

function looksLikeServerConfig(value) {
  return isPlainObject(value)
    && ["command", "args", "env", "url", "httpUrl", "type", "transport", "headers", "cwd"]
      .some((key) => Object.hasOwn(value, key));
}

function countServerEntries(value) {
  if (Array.isArray(value)) return detailCount(value);
  if (isPlainObject(value)) {
    if (isPlainObject(value.mcpServers)) return Object.keys(value.mcpServers).length;
    if (Array.isArray(value.mcpServers)) return detailCount(value.mcpServers);
    if (isPlainObject(value.servers)) return Object.keys(value.servers).length;
    if (looksLikeServerConfig(value)) return 1;
    return Object.keys(value)
      .filter((key) => isPlainObject(value[key]) || (typeof value[key] === "string" && value[key].trim())).length;
  }
  return 0;
}

function countMcpServers(value, root) {
  if (typeof value === "string") {
    const file = resolveInside(root, value);
    if (!file) return 0;
    const json = parseJsonText(readTextFile(file));
    return countServerEntries(json);
  }
  return countServerEntries(value);
}

function readCodexCache(cacheRoot) {
  const entries = [];
  for (const marketplace of directoryNames(cacheRoot).sort()) {
    const marketFolder = join(cacheRoot, marketplace);
    for (const name of directoryNames(marketFolder).sort()) {
      const pluginFolder = join(marketFolder, name);
      const versions = directoryNames(pluginFolder).filter((entry) => !entry.startsWith(".")).sort();
      let best;
      for (const version of versions) {
        if (best === undefined || compareVersionNumbers(version, best) > 0) best = version;
      }
      if (best === undefined) continue;
      const versionFolder = join(pluginFolder, best);
      const manifest = readJsonWithin(versionFolder, [".codex-plugin", "plugin.json"]);
      entries.push({
        marketplace,
        name,
        versionName: best,
        versionFolder,
        manifest: isPlainObject(manifest) ? manifest : undefined,
      });
    }
  }
  return entries;
}

/** Codex plugins from config.toml and the plugin cache. Missing or damaged files just leave entries out. */
export async function readCodexPlugins(options = {}) {
  const env = options.env ?? hubEnv();
  const home = options.home ?? realHome();
  const codexHome = homeFromEnv(env, "CODEX_HOME", home, ".codex");
  const configText = readTextWithin(codexHome, ["config.toml"]);
  const configEntries = configText === undefined ? [] : (parseCodexConfig(configText) ?? []);
  const cacheRoot = resolveInside(codexHome, join("plugins", "cache"));
  const cacheEntries = cacheRoot && isRealDirectory(cacheRoot) ? readCodexCache(cacheRoot) : [];
  const byId = new Map();
  for (const entry of configEntries) byId.set(entry.id, { ...entry });
  for (const entry of cacheEntries) {
    const id = entry.marketplace ? `${entry.name}@${entry.marketplace}` : entry.name;
    const existing = byId.get(id);
    if (existing) existing.cache = entry;
    else byId.set(id, { id, name: entry.name, marketplace: entry.marketplace, cache: entry });
  }
  const plugins = [];
  for (const entry of byId.values()) {
    const cache = entry.cache;
    const manifest = cache?.manifest;
    const ui = isPlainObject(manifest?.interface) ? manifest.interface : undefined;
    const title = cleanText(ui?.displayName, MAX_TEXT_CHARS)
      || cleanText(manifest?.name, MAX_TEXT_CHARS)
      || cleanText(entry.name, MAX_TEXT_CHARS);
    const description = cleanText(ui?.shortDescription, MAX_DESCRIPTION_CHARS)
      || cleanText(manifest?.description, MAX_DESCRIPTION_CHARS);
    const version = manifest ? manifest.version : cache?.versionName;
    const parts = manifest ? describeParts({
      skills: countSkills(manifest.skills, cache.versionFolder),
      mcpServers: countMcpServers(manifest.mcpServers, cache.versionFolder),
    }) : [];
    const record = makePlugin({
      id: entry.id,
      title,
      description,
      version,
      state: entry.enabled === true ? "on" : entry.enabled === false ? "off" : "installed",
      parts,
      source: entry.marketplace,
    });
    plugins.push(record);
  }
  return { plugins: finishPlugins(plugins), error: "" };
}

function isSafePackageName(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 214 || !PACKAGE_NAME.test(name)) return false;
  return name.split("/").every((part) => part !== "." && part !== "..");
}

/** Parse a DeepSeek Harness profile package.json. `readPackage(name)` reads its installed package.json. */
export function parseDshProfile(profile, readPackage = () => undefined) {
  if (!isPlainObject(profile)) return null;
  const dependencies = isPlainObject(profile.dependencies) ? profile.dependencies : {};
  const bundleList = profile.dsh?.profile?.bundles;
  const bundles = new Set(Array.isArray(bundleList) ? bundleList.filter((name) => typeof name === "string") : []);
  const plugins = [];
  for (const name of Object.keys(dependencies)) {
    if (typeof name !== "string" || name.startsWith("@deepseek-ai/") || !isSafePackageName(name)) continue;
    const pkg = objectFrom(() => readPackage(name));
    const record = makePlugin({
      id: name,
      title: name,
      description: pkg?.description,
      version: pkg?.version,
      state: bundles.has(name) ? "on" : "off",
    });
    plugins.push(record);
  }
  return finishPlugins(plugins);
}

/** DeepSeek Harness plugins from the desktop profile, or the headless one when desktop does not exist. */
export async function readDshPlugins(options = {}) {
  const env = options.env ?? hubEnv();
  const home = options.home ?? realHome();
  const dshHome = homeFromEnv(env, "DSH_HOME", home, ".dsh");
  const desktop = ["profiles", "desktop", "package.json"];
  const profileName = safeFile(dshHome, desktop) ? "desktop" : "headless";
  const text = readTextWithin(dshHome, ["profiles", profileName, "package.json"]);
  if (text === undefined) return { plugins: [], error: "" };
  const profile = parseJsonText(text);
  if (!isPlainObject(profile)) return { plugins: [], error: "" };
  const profileFolder = join(dshHome, "profiles", profileName);
  const readPackage = (name) => {
    if (!isSafePackageName(name)) return undefined;
    return readJsonWithin(profileFolder, ["node_modules", ...name.split("/"), "package.json"]);
  };
  return { plugins: parseDshProfile(profile, readPackage) ?? [], error: "" };
}

function loadConfigSafely() {
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}

async function readProgramPlugins(app, title, args, parse, manifestParts, options) {
  const env = options.env ?? hubEnv();
  const platform = options.platform ?? process.platform;
  const config = options.config ?? loadConfigSafely();
  const configured = config?.agents?.[app]?.command;
  const command = typeof configured === "string" && configured.trim() ? configured.trim() : APP_COMMANDS[app];
  const runner = typeof options.run === "function" ? options.run : runDiscoveryProbe;
  let program = command;
  try {
    if (typeof options.findProgram === "function") {
      const found = options.findProgram(command);
      if (typeof found === "string" && found) program = found;
    } else if (typeof options.run !== "function") {
      program = programFile(command, env, platform);
    }
  } catch {
    return { plugins: [], error: `${title} could not list its plugins.` };
  }
  const runOptions = {
    cwd: options.cwd ?? HUB_ROOT,
    env,
    timeoutMs: options.timeoutMs ?? DISCOVERY_TIMEOUT_MS,
    maxBytes: options.maxBytes ?? DISCOVERY_MAX_BYTES,
  };
  let result;
  try {
    result = await runner(program, args, runOptions);
  } catch {
    return { plugins: [], error: `${title} could not list its plugins.` };
  }
  if (result?.ok !== true) {
    const reason = String(result?.reason ?? "");
    const timedOut = result?.timedOut === true || /(?:timed?\s*out|timeout)/i.test(reason);
    return {
      plugins: [],
      error: timedOut ? `${title} did not list its plugins in time.` : `${title} could not list its plugins.`,
    };
  }
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const plugins = parse(stdout, (root) => readJsonWithin(root, manifestParts));
  if (plugins === null) return { plugins: [], error: `${title} could not list its plugins.` };
  return { plugins, error: "" };
}

export async function readClaudePlugins(options = {}) {
  return readProgramPlugins(
    "claude", HARNESSES.claude, ["plugin", "list", "--json"], parseClaudePluginList,
    [".claude-plugin", "plugin.json"], options,
  );
}

export async function readAntigravityPlugins(options = {}) {
  return readProgramPlugins(
    "antigravity", HARNESSES.antigravity, ["plugin", "list", "--json"], parseAntigravityPluginList,
    ["plugin.json"], options,
  );
}

/**
 * Plugins of the connected agent apps that are on this computer, in HARNESSES order.
 * Reads all apps at the same time; a failing app gets an error sentence and an empty list.
 */
export async function readAppPlugins(options = {}) {
  const env = options.env ?? hubEnv();
  const home = options.home ?? realHome();
  const platform = options.platform ?? process.platform;
  const previous = options.previous !== undefined ? options.previous : readManagerPrevious(home);
  const clientContext = {
    home,
    env,
    platform,
    path: options.path !== undefined ? options.path : (envValue(env, "PATH") ?? ""),
  };
  let clients;
  try {
    clients = typeof options.listClients === "function"
      ? await options.listClients(clientContext)
      : await listUpdaterClients(clientContext);
  } catch {
    clients = [];
  }
  const byId = new Map();
  for (const client of Array.isArray(clients) ? clients : []) {
    if (isPlainObject(client) && typeof client.id === "string") byId.set(client.id, client);
  }
  const readers = {
    claude: readClaudePlugins,
    codex: readCodexPlugins,
    antigravity: readAntigravityPlugins,
    deepseek: readDshPlugins,
  };
  const targets = [];
  for (const id of Object.keys(HARNESSES)) {
    if (!Object.hasOwn(readers, id) || !isClientConnected(id, previous)) continue;
    const client = byId.get(id);
    if (!client || !(client.installed === true || client.hasProfile === true)) continue;
    targets.push(id);
  }
  return Promise.all(targets.map(async (id) => {
    const title = HARNESSES[id];
    try {
      const answer = await readers[id]({ ...options, env, home, platform });
      const plugins = Array.isArray(answer?.plugins) ? answer.plugins : [];
      const error = typeof answer?.error === "string" ? answer.error : "";
      return { id, title, plugins, error };
    } catch {
      return { id, title, plugins: [], error: `${title} could not list its plugins.` };
    }
  }));
}
