import { open } from "node:fs/promises";
import { join } from "node:path";
import { isAlias, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { realHome } from "./updater/platform.js";

// Do not expand aliases, evaluate tags, serialize provider settings or pass YAML diagnostics to MCP.
// Only literal llm-pi-ai provider entries matching dsh/alibaba.patch.yml are accepted.
export const DSH_PROFILES = Object.freeze(["desktop", "headless"]);

const MAX_PATCH_BYTES = 4 * 1024 * 1024;
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const PROVIDER_KEYS = new Set(["apiKeyEnv", "api", "baseURL", "models", "disabled", "displayName", "defaultContextWindow", "defaultMaxTokens", "defaultInput"]);
const MODEL_KEYS = new Set(["id", "name", "reasoningEfforts", "disabled", "contextWindow", "maxTokens", "input"]);

function identifierNode(node) {
  return identifier(literalString(node));
}

function identifier(value) {
  if (typeof value !== "string" || RESERVED_NAMES.has(value)) return;
  if (/^[\p{L}\p{N}_@][\p{L}\p{N}_. @+:/-]{0,191}$/u.test(value) && !value.includes("://")) return value;
}

function literalString(node) {
  if (isAlias(node) || !isScalar(node) || node.tag || node.anchor || typeof node.value !== "string") return;
  return node.value;
}

function literalBoolean(node) {
  if (isAlias(node) || !isScalar(node) || node.tag || node.anchor || typeof node.value !== "boolean") return;
  return node.value;
}

function plainMap(node) {
  if (isAlias(node) || !isMap(node) || node.tag || node.anchor) return;
  const entries = new Map();
  for (const pair of node.items) {
    const key = literalString(pair?.key);
    if (key === undefined || entries.has(key)) return;
    entries.set(key, pair.value);
  }
  return entries;
}

function plainSeq(node) {
  if (isAlias(node) || !isSeq(node) || node.tag || node.anchor) return;
  return node.items;
}

function envReference(node) {
  const value = literalString(node);
  if (!value || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) return;
  return value;
}

function apiName(node) {
  const value = literalString(node);
  if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) return;
  return value;
}

function safeText(node, limit = 120) {
  const value = literalString(node);
  if (!value || value.length > limit || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return;
  return value;
}

function effortName(value) {
  if (typeof value !== "string" || RESERVED_NAMES.has(value)) return;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(value)) return value;
}

function isLoopbackHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

function safeBaseUrl(node) {
  const value = literalString(node);
  if (!value || value.length > 2048 || /[\s\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return;
  let url;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash) return;
  if (url.protocol === "https:") return value;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return value;
}

// Copy only the size and modality fields understood by the DSH adapter.
function limits(entries, provider = false) {
  const result = {};
  const keys = provider ? ["defaultContextWindow", "defaultMaxTokens", "defaultInput"] : ["contextWindow", "maxTokens", "input"];
  for (const key of keys) {
    if (!entries.has(key)) continue;
    const node = entries.get(key);
    if (key.toLowerCase().endsWith("input")) {
      const input = plainSeq(node)?.map(literalString);
      if (!input?.length || !input.every(type => ["text", "image"].includes(type))) return;
      result[key] = input;
    } else {
      if (!isScalar(node) || node.tag || node.anchor || !Number.isSafeInteger(node.value) || node.value < 1) return;
      result[key] = node.value;
    }
  }
  return result;
}

function readReasoningEfforts(node) {
  if (literalBoolean(node) === false) return { ok: true, entries: [], disabled: true };
  if (node === undefined) return { ok: true, entries: [] };
  const entries = plainMap(node);
  if (!entries) return { ok: false };
  const result = [];
  const seen = new Set();
  for (const [key, valueNode] of entries) {
    const name = effortName(key);
    const label = isScalar(valueNode) && !valueNode.tag && !valueNode.anchor && valueNode.value === null ? null : safeText(valueNode, 64);
    if (!name || label === undefined || seen.has(name)) return { ok: false };
    seen.add(name);
    result.push({ key: name, value: label });
  }
  return { ok: true, entries: result };
}

function readModel(node) {
  const entries = plainMap(node);
  if (!entries) return { status: "invalid" };
  const maybeId = identifierNode(entries.get("id"));
  for (const key of entries.keys()) {
    if (!MODEL_KEYS.has(key)) return { status: "invalid", id: maybeId };
  }
  let disabled = false;
  if (entries.has("disabled")) {
    const value = literalBoolean(entries.get("disabled"));
    if (value === undefined) return { status: "invalid", id: maybeId };
    disabled = value;
  }
  if (!maybeId) return { status: "invalid" };
  if (disabled) return { status: "disabled", id: maybeId };
  let name;
  if (entries.has("name")) {
    name = safeText(entries.get("name"));
    if (name === undefined) return { status: "invalid", id: maybeId };
  }
  const efforts = readReasoningEfforts(entries.get("reasoningEfforts"));
  const settings = limits(entries);
  if (!settings || !efforts.ok) return { status: "invalid", id: maybeId };
  return {
    status: "ok",
    model: {
      id: maybeId,
      settings,
      reasoningDisabled: efforts.disabled,
      ...(name !== undefined ? { name } : {}),
      reasoningEfforts: efforts.entries,
      efforts: efforts.entries.map((entry) => entry.key),
    },
  };
}

function readProvider(provider, node) {
  const entries = plainMap(node);
  if (!entries) return { status: "invalid" };
  for (const key of entries.keys()) {
    if (!PROVIDER_KEYS.has(key)) return { status: "invalid" };
  }
  let disabled = false;
  if (entries.has("disabled")) {
    const value = literalBoolean(entries.get("disabled"));
    if (value === undefined) return { status: "invalid" };
    disabled = value;
  }
  if (disabled) return { status: "disabled" };
  const settings = limits(entries, true);
  if (!settings || (entries.has("displayName") && !safeText(entries.get("displayName")))) return { status: "invalid" };
  const apiKeyEnv = envReference(entries.get("apiKeyEnv"));
  const api = apiName(entries.get("api"));
  const baseURL = safeBaseUrl(entries.get("baseURL"));
  if (!apiKeyEnv || !api || !baseURL || !entries.has("models")) return { status: "invalid" };
  const nodes = plainSeq(entries.get("models"));
  if (!nodes) return { status: "invalid" };
  const models = [];
  const rejectedModels = new Set();
  const seen = new Set();
  let invalidModels = false;
  for (const node of nodes) {
    const parsed = readModel(node);
    if (parsed.status === "ok") {
      if (seen.has(parsed.model.id)) return { status: "invalid" };
      seen.add(parsed.model.id);
      models.push(parsed.model);
    } else if (parsed.status === "invalid") {
      invalidModels = true;
      if (parsed.id) rejectedModels.add(parsed.id);
    }
  }
  return {
    status: "ok",
    provider: { provider, settings, apiKeyEnv, api, baseURL, models, rejectedModels, invalidModels },
  };
}

// Preserve the ID inventory for incomplete providers and plugins that cannot run headlessly.
function inventory(provider, node) {
  const entry = plainMap(node);
  if (!entry || entry.has("apiKey") || entry.has("headers") || literalBoolean(entry.get("disabled"))) return;
  const ids = new Set();
  for (const model of plainSeq(entry.get("models")) ?? []) {
    const fields = plainMap(model);
    if (fields && (fields.has("apiKey") || fields.has("headers") || literalBoolean(fields.get("disabled")))) continue;
    const id = identifierNode(fields ? fields.get("id") : model);
    if (id) ids.add(id);
  }
  return { provider, ids: [...ids] };
}

function providersIn(patches) {
  const discoveryOnly = new Map();
  const providers = new Map();
  const rejectedProviders = new Set();
  let skipped = false;
  for (const patch of patches.items) {
    const entries = plainMap(patch);
    if (!entries) continue;
    const id = entries.has("id") ? identifierNode(entries.get("id")) : undefined;
    const name = entries.has("name") ? literalString(entries.get("name")) : undefined;
    if (!id?.startsWith("llm-") && !name?.startsWith("@deepseek-ai/dsh-llm-")) continue;
    const pi = (id === "llm-pi-ai" || name === "@deepseek-ai/dsh-llm-pi-ai") &&
      (!entries.has("name") || name === "@deepseek-ai/dsh-llm-pi-ai");
    let disabled = false;
    if (entries.has("disabled")) {
      const value = literalBoolean(entries.get("disabled"));
      if (value === undefined) {
        skipped = true;
        continue;
      }
      disabled = value;
    }
    if (disabled) continue;
    const config = entries.get("config");
    const configEntries = config === undefined ? undefined : plainMap(config);
    if (!configEntries) {
      skipped = true;
      continue;
    }
    const providerNodes = configEntries.get("providers");
    if (providerNodes === undefined) continue;
    const providerEntries = plainMap(providerNodes);
    if (!providerEntries) {
      skipped = true;
      continue;
    }
    for (const [key, node] of providerEntries) {
      const provider = identifier(key);
      if (!provider) {
        skipped = true;
        continue;
      }
      const parsed = pi ? readProvider(provider, node) : { status: "invalid" };
      discoveryOnly.delete(provider);
      if (parsed.status === "disabled") {
        providers.delete(provider);
        rejectedProviders.delete(provider);
        continue;
      }
      if (parsed.status === "invalid") {
        const item = inventory(provider, node);
        if (item) discoveryOnly.set(provider, item);
        providers.delete(provider);
        rejectedProviders.add(provider);
        skipped = true;
        continue;
      }
      if (parsed.provider.invalidModels) {
        const item = inventory(provider, node);
        const routable = new Set(parsed.provider.models.map(model => model.id));
        const ids = item?.ids.filter(id => !routable.has(id));
        if (ids?.length) discoveryOnly.set(provider, { provider, ids });
      }
      rejectedProviders.delete(provider);
      if (parsed.provider.rejectedModels.size || parsed.provider.invalidModels) skipped = true;
      providers.set(provider, parsed.provider);
    }
  }
  return { providers: [...providers.values()], rejectedProviders, skipped, discoveryOnly: [...discoveryOnly.values()] };
}

async function readProfile(home, profile) {
  let file;
  try {
    file = await open(join(home, "profiles", profile, "cordis.patch.yml"), "r");
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_PATCH_BYTES) return { profile, unavailable: true };
    const doc = parseDocument(await file.readFile("utf8"), { logLevel: "silent", prettyErrors: false });
    if (doc.errors.length || (doc.contents && !isSeq(doc.contents))) return { profile, unavailable: true };
    const extracted = doc.contents ? providersIn(doc.contents) : { providers: [], rejectedProviders: new Set(), skipped: false };
    return { profile, ...extracted };
  } catch (error) {
    return error.code === "ENOENT" ? null : { profile, unavailable: true };
  } finally {
    await file?.close();
  }
}

/** Internal snapshot: includes validated provider settings, never exposed to MCP output. */
export async function dshProfileSnapshot(home = process.env.DSH_HOME || join(realHome(), ".dsh")) {
  const profiles = await Promise.all(DSH_PROFILES.map((name) => readProfile(home, name)));
  return profiles.filter(Boolean);
}

export async function dshProfiles(home) {
  const snapshot = await dshProfileSnapshot(home);
  return snapshot
    .map((profile) => {
      if (profile.unavailable) return { profile: profile.profile, unavailable: true };
      return {
        profile: profile.profile,
        providers: profile.providers.map(({ provider, models }) => ({
          provider,
          models: models.map(({ id, efforts }) => ({ id, efforts })),
        })),
        ...(profile.discoveryOnly?.length ? { discoveryOnly: profile.discoveryOnly } : {}),
        ...(profile.skipped ? { skipped: true } : {}),
      };
    })
    .filter((profile) => profile.unavailable || profile.providers.length || profile.skipped);
}

export function formatDshProfiles(profiles) {
  const lines = [];
  for (const { profile, providers, unavailable, skipped, discoveryOnly = [] } of profiles) {
    if (unavailable) {
      lines.push(`Could not read the DSH ${profile} profile. Its saved providers are unavailable.`);
      continue;
    }
    lines.push(`Saved DSH providers (${profile}). Call them with ask_deepseek by passing provider and model; add profile desktop or headless when both profiles define the pair.`);
    for (const { provider, models } of providers) {
      lines.push(`Provider ${provider}${models.length ? "" : " (no explicit models)"}`);
      for (const { id, efforts } of models) {
        lines.push(`- ${id}${efforts.length ? " — efforts: " + efforts.join(", ") : ""}`);
      }
    }
    for (const { provider, ids } of discoveryOnly) {
      lines.push("Discovery only (not callable) — " + provider + ": " + (ids.join(", ") || "no explicit models"));
    }
    if (skipped) {
      lines.push("Some saved entries in this profile were skipped: only safe literal llm-pi-ai settings with apiKeyEnv, api, a safe baseURL and explicit models can be routed.");
    }
  }
  return lines;
}
