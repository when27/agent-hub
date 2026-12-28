// Builds worker/auditor model options from listModels catalogs and agent configs.
import { listModels } from "../models.js";
import { supportsReadOnly } from "../config.js";
import { roleOverrideError } from "./presets.js";

const DSH_PROFILE_NAMES = Object.freeze(["desktop", "headless"]);

function effortList(values) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== "string" || !value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function catalogTitle(catalog, agent) {
  return typeof catalog.title === "string" && catalog.title ? catalog.title : agent;
}

function modelLabel(catalog, agent, model) {
  const name = typeof model.name === "string" && model.name && model.name !== model.id ? model.name : undefined;
  return `${catalogTitle(catalog, agent)} — ${name ? `${name} (${model.id})` : model.id}`;
}

function buildOption(catalog, agentConfig, agent, fields) {
  const supportsEdit = agentConfig?.provider !== "gemini";
  const canReadOnly = agentConfig?.provider === "gemini" || supportsReadOnly(agentConfig);
  const efforts = effortList(fields.efforts);
  const defaultEffort = typeof catalog.defaultEffort === "string" && catalog.defaultEffort ? catalog.defaultEffort : undefined;
  const effortDefault = defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : undefined;
  const override = fields.override;
  return {
    key: fields.key,
    label: fields.label,
    agent,
    ...(override.model !== undefined ? { model: override.model } : {}),
    ...(effortDefault !== undefined ? { effortDefault } : {}),
    efforts,
    ...(override.alibaba !== undefined ? { alibaba: override.alibaba } : {}),
    ...(override.provider !== undefined ? { provider: override.provider } : {}),
    ...(override.profile !== undefined ? { profile: override.profile } : {}),
    source: typeof catalog.source === "string" && catalog.source ? catalog.source : "unknown",
    fallback: Boolean(catalog.fallback),
    supportsEdit,
    supportsReadOnly: canReadOnly,
    override,
  };
}

function geminiOptions(catalog, agent, agentConfig) {
  const models = Array.isArray(catalog.models) ? catalog.models : [];
  const seen = new Set();
  const options = [];
  for (const model of models) {
    if (!model || typeof model.id !== "string" || !model.id || seen.has(model.id)) continue;
    const override = { agent, model: model.id };
    if (roleOverrideError(override) !== undefined) continue;
    seen.add(model.id);
    options.push(buildOption(catalog, agentConfig, agent, {
      key: `${agent}::model:${model.id}`,
      label: modelLabel(catalog, agent, model),
      efforts: catalog.efforts,
      override,
    }));
  }
  return options;
}

function isSkippedProfile(profile) {
  if (profile.unavailable === true || profile.invalid === true || profile.disabled === true) return true;
  if (profile.error !== undefined && profile.error !== null && profile.error !== false && profile.error !== "") return true;
  return typeof profile.status === "string" && profile.status !== "ok";
}

function isSkippedEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
  if (entry.discoveryOnly !== undefined && entry.discoveryOnly !== null && entry.discoveryOnly !== false) return true;
  if (entry.invalid === true || entry.disabled === true || entry.selectable === false || entry.callable === false) return true;
  if (entry.error !== undefined && entry.error !== null && entry.error !== false && entry.error !== "") return true;
  return typeof entry.status === "string" && entry.status !== "ok";
}

function dshProfileOptions(catalog, agent, agentConfig) {
  const title = catalogTitle(catalog, agent);
  const pairs = new Map();
  const seen = new Set();
  const blockingProfiles = new Set();
  for (const profile of catalog.profiles) {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) continue;
    if (!DSH_PROFILE_NAMES.includes(profile.profile)) continue;
    // A profile with rejected entries may hold a rejection for the same provider or model, which
    // makes a call without `profile` fail, so any pair in another profile needs the profile named.
    if (profile.skipped === true) blockingProfiles.add(profile.profile);
    if (isSkippedProfile(profile)) {
      blockingProfiles.add(profile.profile);
      continue;
    }
    const providers = Array.isArray(profile.providers) ? profile.providers : [];
    for (const providerEntry of providers) {
      if (isSkippedEntry(providerEntry)) continue;
      const provider = providerEntry.provider;
      if (typeof provider !== "string" || !provider) continue;
      const models = Array.isArray(providerEntry.models) ? providerEntry.models : [];
      for (const modelEntry of models) {
        if (isSkippedEntry(modelEntry)) continue;
        const modelId = modelEntry.id;
        if (typeof modelId !== "string" || !modelId) continue;
        const override = { agent, provider, model: modelId };
        if (roleOverrideError(override) !== undefined) continue;
        const uniqueKey = `${profile.profile}\u0000${provider}\u0000${modelId}`;
        if (seen.has(uniqueKey)) continue;
        seen.add(uniqueKey);
        const pairKey = `${provider}\u0000${modelId}`;
        if (!pairs.has(pairKey)) pairs.set(pairKey, []);
        pairs.get(pairKey).push({
          profile: profile.profile,
          provider,
          modelId,
          efforts: effortList(modelEntry.efforts),
        });
      }
    }
  }
  const options = [];
  for (const entries of pairs.values()) {
    const profileSet = new Set(entries.map((entry) => entry.profile));
    const needsProfile = profileSet.size > 1
      || [...blockingProfiles].some((profile) => !profileSet.has(profile));
    entries.sort((a, b) => a.profile.localeCompare(b.profile));
    for (const entry of entries) {
      const override = {
        agent,
        provider: entry.provider,
        model: entry.modelId,
        ...(needsProfile ? { profile: entry.profile } : {}),
      };
      options.push(buildOption(catalog, agentConfig, agent, {
        key: `${agent}::dsh:${entry.provider}:${entry.modelId}${needsProfile ? `:${entry.profile}` : ""}`,
        label: `${title} — ${entry.provider} / ${entry.modelId}${needsProfile ? ` (${entry.profile})` : ""}`,
        efforts: entry.efforts,
        override,
      }));
    }
  }
  return options;
}

function dynamicOptions(catalog, agent, agentConfig) {
  const title = catalogTitle(catalog, agent);
  const options = [
    buildOption(catalog, agentConfig, agent, {
      key: `${agent}::default`,
      label: `${title} — Native default${catalog.defaultModel ? ` (${catalog.defaultModel})` : ""}`,
      efforts: catalog.efforts,
      override: { agent },
    }),
  ];
  if (catalog.alibaba) {
    const alibabaModel = typeof catalog.alibaba.model === "string" && catalog.alibaba.model
      ? catalog.alibaba.model
      : "Alibaba route";
    options.push(buildOption(catalog, agentConfig, agent, {
      key: `${agent}::alibaba`,
      label: `${title} (Alibaba) — ${alibabaModel}`,
      efforts: catalog.alibaba.efforts,
      override: { agent, alibaba: true },
    }));
  }
  if (Array.isArray(catalog.profiles)) options.push(...dshProfileOptions(catalog, agent, agentConfig));
  return options;
}

function shortcutOptions(catalog, agent, agentConfig) {
  return [buildOption(catalog, agentConfig, agent, {
    key: `${agent}::default`,
    label: `${catalogTitle(catalog, agent)} — ${catalog.defaultModel || agent}`,
    efforts: catalog.efforts,
    override: { agent },
  })];
}

function cliOptions(catalog, agent, agentConfig) {
  const models = Array.isArray(catalog.models) ? catalog.models : [];
  const seen = new Set();
  const options = [];
  for (const model of models) {
    if (!model || typeof model.id !== "string" || !model.id || seen.has(model.id)) continue;
    const override = { agent, model: model.id };
    if (roleOverrideError(override) !== undefined) continue;
    seen.add(model.id);
    const modelEfforts = Array.isArray(model.efforts) && model.efforts.length ? model.efforts : catalog.efforts;
    options.push(buildOption(catalog, agentConfig, agent, {
      key: `${agent}::model:${model.id}`,
      label: modelLabel(catalog, agent, model),
      efforts: modelEfforts,
      override,
    }));
  }
  if (options.length) return options;
  return [buildOption(catalog, agentConfig, agent, {
    key: `${agent}::default`,
    label: `${catalogTitle(catalog, agent)} — CLI default`,
    efforts: catalog.efforts,
    override: { agent },
  })];
}

/** Model options for one agent's listModels catalog and its config.agents entry. */
export function buildModelOptionsFromCatalog(catalog, agentConfig) {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return [];
  const agent = typeof catalog.agent === "string" && catalog.agent ? catalog.agent : undefined;
  if (!agent) return [];
  if (agentConfig?.provider === "gemini") return geminiOptions(catalog, agent, agentConfig);
  if (catalog.dynamicRoutes || catalog.alibaba) return dynamicOptions(catalog, agent, agentConfig);
  if (!catalog.selectable && !catalog.dynamicRoutes) return shortcutOptions(catalog, agent, agentConfig);
  return cliOptions(catalog, agent, agentConfig);
}

function safeErrorText(error) {
  let text;
  if (typeof error === "string") text = error;
  else if (error && typeof error === "object" && typeof error.message === "string") text = error.message;
  if (!text) return "model discovery failed";
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();
  if (!cleaned) return "model discovery failed";
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
}

function discoveryCall(listModelsFn, config, name) {
  try {
    return Promise.resolve(listModelsFn(config, name));
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Discover worker and auditor options for every enabled agent in the hub config. */
export async function discoverSelectableModels(config, { listModelsFn = listModels, now = Date.now } = {}) {
  const agentsConfig = config?.agents && typeof config.agents === "object" && !Array.isArray(config.agents)
    ? config.agents
    : {};
  const names = Object.keys(agentsConfig).filter((name) => agentsConfig[name]?.enabled === true);
  const settled = await Promise.allSettled(names.map((name) => discoveryCall(listModelsFn, config, name)));
  const options = [];
  const agents = [];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const agentConfig = agentsConfig[name];
    const fallbackTitle = agentConfig?.title || name;
    const result = settled[index];
    if (result.status === "rejected") {
      agents.push({ agent: name, title: fallbackTitle, source: "error", fallback: false, count: 0, error: safeErrorText(result.reason) });
      continue;
    }
    const catalog = result.value;
    if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
      agents.push({ agent: name, title: fallbackTitle, source: "error", fallback: false, count: 0, error: "model discovery returned no catalog" });
      continue;
    }
    const title = typeof catalog.title === "string" && catalog.title ? catalog.title : fallbackTitle;
    const source = typeof catalog.source === "string" && catalog.source ? catalog.source : "unknown";
    const fallback = Boolean(catalog.fallback);
    if (catalog.error) {
      agents.push({ agent: name, title, source, fallback, count: 0, error: safeErrorText(catalog.error) });
      continue;
    }
    if (catalog.enabled === false) {
      agents.push({ agent: name, title, source, fallback, count: 0, error: "agent is disabled" });
      continue;
    }
    let built;
    try {
      built = buildModelOptionsFromCatalog(catalog, agentConfig);
    } catch (error) {
      agents.push({ agent: name, title, source, fallback, count: 0, error: safeErrorText(error) });
      continue;
    }
    options.push(...built);
    const note = typeof catalog.note === "string" && catalog.note ? { note: catalog.note } : {};
    agents.push({ agent: name, title, source, fallback, count: built.length, ...note });
  }
  return {
    generatedAt: now(),
    workers: options.filter((option) => option.supportsEdit),
    auditors: options.filter((option) => option.supportsReadOnly),
    agents,
  };
}
