import { readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPlainObject } from "./utils.js";
import { discoverAdapters } from "./adapters.js";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const MANIFEST_SUFFIX = ".manifest.json";
const LIFECYCLE_ADAPTERS = new Set(["json-hooks", "antigravity-hooks", "dsh-profiles"]);
const MCP_ADAPTERS = new Set(["toml-codex", "json-mcp", "dsh-mcp"]);
const JSON_MCP_BASES = new Set(["home", "config", "config-or-home"]);
const CLIENT_PLATFORMS = new Set(["win32", "darwin", "linux"]);
const CLIENT_SHELLS = new Set(["bash", "sh"]);
const WINGET_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
export const HARNESS_ID = /^[a-z0-9][a-z0-9-]*$/;

export function adapterFor(adapters, value) {
  if (typeof value !== "string") return undefined;
  if (adapters.has(value)) return adapters.get(value);
  if (value.endsWith(".adapter.js")) {
    const key = value.slice(0, -".adapter.js".length);
    if (HARNESS_ID.test(key)) return adapters.get(key);
  }
  return undefined;
}

function checkSafeRelative(value, label) {
  if (typeof value !== "string" || value === "" || value.includes("\0") || isAbsolute(value)) {
    throw new Error(`Invalid manifest ${label}`);
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.split("/").some(part => part === "..")) {
    throw new Error(`Invalid manifest ${label}`);
  }
  return value;
}

function isHttpsUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

function validateClient(client, file) {
  if (!isPlainObject(client)) throw new Error(`Invalid manifest client in ${file}`);
  for (const field of ["title", "command", "signIn", "docs"]) {
    if (typeof client[field] !== "string" || client[field].trim() === "") {
      throw new Error(`Invalid manifest client in ${file}`);
    }
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(client.command) || !isHttpsUrl(client.docs)) {
    throw new Error(`Invalid manifest client in ${file}`);
  }
  if (client.npm !== undefined && !(typeof client.npm === "string" && NPM_PACKAGE.test(client.npm))) {
    throw new Error(`Invalid manifest client in ${file}`);
  }
  if (client.install === undefined) return;
  if (!isPlainObject(client.install)) throw new Error(`Invalid manifest client install in ${file}`);
  for (const [platform, spec] of Object.entries(client.install)) {
    if (!CLIENT_PLATFORMS.has(platform) || !isPlainObject(spec)) {
      throw new Error(`Invalid manifest client install in ${file}`);
    }
    const keys = Object.keys(spec);
    const hasWinget = Object.hasOwn(spec, "winget");
    const hasScript = Object.hasOwn(spec, "script") || Object.hasOwn(spec, "shell");
    if (hasWinget && hasScript) throw new Error(`Invalid manifest client install in ${file}`);
    if (hasWinget) {
      if (keys.length !== 1 || typeof spec.winget !== "string" || !WINGET_ID.test(spec.winget)) {
        throw new Error(`Invalid manifest client install in ${file}`);
      }
    } else if (hasScript) {
      if (keys.length !== 2 || !isHttpsUrl(spec.script) ||
          typeof spec.shell !== "string" || !CLIENT_SHELLS.has(spec.shell)) {
        throw new Error(`Invalid manifest client install in ${file}`);
      }
    } else {
      throw new Error(`Invalid manifest client install in ${file}`);
    }
  }
}

export function validateManifest(manifest, file, adapters) {
  if (!isPlainObject(manifest)) throw new Error(`Invalid manifest ${file}`);
  if (typeof manifest.id !== "string" || !HARNESS_ID.test(manifest.id)) {
    throw new Error(`Invalid manifest id in ${file}`);
  }
  if ((typeof manifest.version !== "string" || manifest.version === "") &&
      (typeof manifest.version !== "number" || !Number.isFinite(manifest.version))) {
    throw new Error(`Invalid manifest version in ${file}`);
  }
  if (!isPlainObject(manifest.base)) throw new Error(`Invalid manifest base in ${file}`);
  checkSafeRelative(manifest.base.dir, "base.dir");
  if (manifest.base.env !== undefined && (typeof manifest.base.env !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(manifest.base.env))) {
    throw new Error(`Invalid manifest base.env in ${file}`);
  }
  checkSafeRelative(manifest.instructions, "instructions");
  if (manifest.client !== undefined) validateClient(manifest.client, file);
  const lifecycle = manifest.lifecycle;
  if (!isPlainObject(lifecycle) || typeof lifecycle.adapter !== "string" ||
      (!LIFECYCLE_ADAPTERS.has(lifecycle.adapter) &&
       !adapterFor(adapters, lifecycle.adapter)?.lifecycle)) {
    throw new Error(`Invalid lifecycle adapter in ${file}`);
  }
  if (lifecycle.adapter === "dsh-profiles") {
    checkSafeRelative(lifecycle.dir, "lifecycle.dir");
    if (!Array.isArray(lifecycle.profiles) || lifecycle.profiles.length === 0) {
      throw new Error(`Invalid lifecycle profiles in ${file}`);
    }
    const names = new Set();
    for (const profile of lifecycle.profiles) {
      if (!isPlainObject(profile) || typeof profile.name !== "string" || !/^[a-z0-9-]+$/.test(profile.name)) {
        throw new Error(`Invalid lifecycle profile in ${file}`);
      }
      checkSafeRelative(profile.plugin, "profile.plugin");
      if (names.has(profile.name)) throw new Error(`Duplicate lifecycle profile in ${file}`);
      names.add(profile.name);
    }
  } else {
    checkSafeRelative(lifecycle.path, "lifecycle.path");
  }
  if (manifest.mcp !== undefined) {
    if (!isPlainObject(manifest.mcp)) throw new Error(`Invalid MCP adapter in ${file}`);
    const adapter = manifest.mcp.adapter;
    const custom = typeof adapter === "string" && !MCP_ADAPTERS.has(adapter) &&
      adapterFor(adapters, adapter)?.mcp;
    if (typeof adapter !== "string" ||
        (!MCP_ADAPTERS.has(adapter) && !custom)) {
      throw new Error(`Invalid MCP adapter in ${file}`);
    }
    if (adapter === "json-mcp") {
      if (!JSON_MCP_BASES.has(manifest.mcp.base) || typeof manifest.mcp.caller !== "string") {
        throw new Error(`Invalid JSON MCP manifest in ${file}`);
      }
      checkSafeRelative(manifest.mcp.path, "mcp.path");
    } else if (adapter === "toml-codex") {
      checkSafeRelative(manifest.mcp.path, "mcp.path");
    } else if (adapter === "dsh-mcp") {
      if (typeof manifest.mcp.profile !== "string" || typeof manifest.mcp.caller !== "string" ||
          typeof manifest.mcp.plugin !== "string" || typeof manifest.mcp.id !== "string" ||
          typeof manifest.mcp.serverName !== "string") {
        throw new Error(`Invalid DSH MCP manifest in ${file}`);
      }
      if (lifecycle.adapter !== "dsh-profiles" ||
          !lifecycle.profiles.some(profile => profile.name === manifest.mcp.profile && profile.mcp)) {
        throw new Error(`Invalid DSH MCP profile in ${file}`);
      }
    } else {
      checkSafeRelative(manifest.mcp.path, "mcp.path");
      if (manifest.mcp.base !== undefined && !JSON_MCP_BASES.has(manifest.mcp.base)) {
        throw new Error(`Invalid MCP manifest in ${file}`);
      }
    }
  }
  return manifest;
}

export async function discoverManifests() {
  const adapters = await discoverAdapters(HARNESS_DIR);
  let entries;
  try {
    entries = readdirSync(HARNESS_DIR, { withFileTypes: true });
  } catch {
    throw new Error("Unable to read harness manifests");
  }
  const manifests = [];
  const ids = new Set();
  const files = entries
    .filter(entry => entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(MANIFEST_SUFFIX))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of files) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(HARNESS_DIR, entry.name), "utf8"));
    } catch {
      throw new Error(`Invalid manifest ${entry.name}`);
    }
    const manifest = validateManifest(raw, entry.name, adapters);
    if (ids.has(manifest.id)) throw new Error(`Duplicate manifest id ${manifest.id}`);
    ids.add(manifest.id);
    manifests.push(manifest);
  }
  if (manifests.length === 0) throw new Error("No harness manifests found");
  return { manifests, adapters };
}

export function baseOverride(manifest, env) {
  const override = manifest.base.env ? env[manifest.base.env] : undefined;
  if (override === undefined || override === null || override === "") return undefined;
  if (typeof override !== "string" || override.includes("\0")) throw new Error("Invalid harness path override");
  return override;
}

export function resolveBase(manifest, home, env) {
  const override = baseOverride(manifest, env ?? {});
  if (override !== undefined) {
    return isAbsolute(override) ? resolve(override) : resolve(home, override);
  }
  return join(home, manifest.base.dir);
}
