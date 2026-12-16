import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ADAPTER_FILE = /^([a-z0-9][a-z0-9-]*)\.adapter\.js$/;

// A trusted module adjacent to the manifests may export factories for
// lifecycle (createLifecycleTransform/lifecycle), MCP (createMcpTransform/mcp),
// or both (createTransform/default). Each factory receives manifest options and
// returns a text transform.
function adapterFactory(module, key) {
  const sources = [module];
  if (module.default && typeof module.default === "object") sources.push(module.default);
  for (const source of sources) {
    const named = key === "lifecycle"
      ? source.createLifecycleTransform
      : source.createMcpTransform;
    if (typeof named === "function") return named;
    const direct = source[key];
    if (typeof direct === "function") return direct;
    if (direct && typeof direct.createTransform === "function") return direct.createTransform;
    if (source.adapters && typeof source.adapters[key] === "function") return source.adapters[key];
    if (source.adapters?.[key] && typeof source.adapters[key].createTransform === "function") {
      return source.adapters[key].createTransform;
    }
    if (typeof source.createTransform === "function") return source.createTransform;
    if (typeof source.transform === "function") return source.transform;
  }
  if (typeof module.default === "function") return module.default;
  return null;
}

function normalizeAdapter(module) {
  if (module === null || (typeof module !== "object" && typeof module !== "function")) return null;
  const lifecycle = adapterFactory(module, "lifecycle");
  const mcp = adapterFactory(module, "mcp");
  if (!lifecycle && !mcp) return null;
  return { lifecycle, mcp };
}

export async function discoverAdapters(directory) {
  const entries = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.isSymbolicLink() && ADAPTER_FILE.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const adapters = new Map();
  for (const entry of entries) {
    const id = ADAPTER_FILE.exec(entry.name)[1];
    if (adapters.has(id)) throw new Error(`Duplicate harness adapter ${id}`);
    let module;
    try {
      module = await import(pathToFileURL(join(directory, entry.name)).href);
    } catch {
      throw new Error(`Invalid harness adapter ${entry.name}`);
    }
    const normalized = normalizeAdapter(module);
    if (!normalized) throw new Error(`Invalid harness adapter ${entry.name}`);
    adapters.set(id, normalized);
  }
  return adapters;
}
