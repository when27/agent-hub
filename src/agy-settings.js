// Antigravity takes per-session settings from a JSON file (agy --settings). The templates in agy/
// use {home} and {hubRoot} so the repo stays machine-independent; this expands them into a file
// under local/agy/ named by its content hash, so concurrent calls never see a half-written file.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agyDenyRules } from "./delegation/action-gates.js";
import { realHome } from "./updater/platform.js";

const TEMPLATES = new Set(["edit", "read-only"]);

// agy grants take absolute paths; forward slashes work on Windows (verified live).
function slashes(path) {
  return path.replaceAll("\\", "/").replace(/\/+$/, "");
}

/** The template with every {home} and {hubRoot} in its strings replaced. */
export function expandAgySettings(template, { home = realHome(), hubRoot }) {
  const values = { home: slashes(home), hubRoot: slashes(hubRoot) };
  return JSON.parse(JSON.stringify(template), (_key, value) =>
    typeof value === "string" ? value.replace(/\{(home|hubRoot)\}/g, (_match, name) => values[name]) : value);
}

const PROJECT_FOLDERS = [".agents", ".agent", "_agents", "_agent"];

/** What `read` gives for a path, or `none` when nothing is there. Anything unreadable could hide a server, so it is an error. */
function readPlace(path, none, read) {
  try {
    return read(path);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return none;
    throw new Error(`${path} could not be read, so its MCP servers cannot be taken away from this helper. Repair or delete it.`);
  }
}

/** A JSON file of Antigravity as an object, empty when there is none. */
const readSettings = (file) => readPlace(file, {}, () => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim() || "{}") ?? {});

const serversIn = (folder) => Object.keys(readSettings(join(folder, "mcp_config.json")).mcpServers ?? {});

/** The servers of the plugins in a folder. Antigravity calls them "plugin_server". */
function pluginServers(folder) {
  return readPlace(folder, [], readdirSync).flatMap((plugin) => {
    const servers = serversIn(join(folder, plugin));
    const names = servers.length ? [plugin, readSettings(join(folder, plugin, "plugin.json")).name ?? plugin] : [];
    return [...servers, ...names.flatMap((name) => servers.map((server) => `${name}_${server}`))];
  });
}

/** The MCP servers that Antigravity has in `folder` besides the hub's: those of the user, of plugins and of the project. */
function otherServers({ home = realHome(), folder }) {
  const settings = join(home, ".gemini", "config");
  // A project could call its own server "agent-hub", so only the user's settings can name the hub's.
  const servers = serversIn(settings).filter((name) => name !== "agent-hub");
  servers.push(...pluginServers(join(settings, "plugins")));
  for (let place = folder, above; place && place !== above; above = place, place = dirname(place)) {
    for (const name of PROJECT_FOLDERS) servers.push(...serversIn(join(place, name)), ...pluginServers(join(place, name, "plugins")));
  }
  return [...new Set(servers)].sort();
}

/**
 * Path of the expanded settings file for agy/<name>.settings.json, written on first use. `blocked`: see action-gates.js.
 * Without the right to edit, and with blocked actions, the helper gets no MCP server but the hub's, because nobody knows what
 * the others do. `folder` is where it works.
 */
export function agySettingsPath(name, { hubRoot, home, folder, outDir = join(hubRoot, "local", "agy"), blocked = [] }) {
  if (!TEMPLATES.has(name)) throw new Error(`Unknown agy settings template "${name}".`);
  const template = JSON.parse(readFileSync(join(hubRoot, "agy", `${name}.settings.json`), "utf8"));
  if (blocked.length) template.permissions.deny.push(...agyDenyRules(blocked));
  if (blocked.length || name === "read-only") template.permissions.deny.push(...otherServers({ home, folder }).map((server) => `mcp(${server}/*)`));
  const text = JSON.stringify(expandAgySettings(template, { home, hubRoot }), null, 2) + "\n";
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const path = join(outDir, `${name}-${hash}.json`);
  // Same content, same name: an existing file is already right, and agy may have it open.
  if (existsSync(path)) return path;
  mkdirSync(outDir, { recursive: true });
  // Write a unique temp file and rename it into place, so a reader never sees half a file.
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    // Another hub process won the race with the same content.
    if (!existsSync(path)) throw error;
  }
  return path;
}
