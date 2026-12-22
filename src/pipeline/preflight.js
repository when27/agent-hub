// Pure preset preflight: checks configured routes before any helper is started.
// It never starts agents, reads secrets or mutates settings.
import { commandExists, effortOptionsFor, supportsReadOnly } from "../config.js";
import { ALLOWED_MODELS } from "../gemini.js";
import {
  PRESET_ROLE_SETTING_MAP,
  normalizePreset,
  normalizeRoleOverride,
  presetWorkerLimit,
  resolvePreset,
} from "./presets.js";

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizePreflightOverrides(input) {
  const overrides = {};
  const warnings = [];
  if (input === null || input === undefined) return { overrides, warnings };
  if (!isPlainObject(input)) {
    warnings.push("Ignored invalid preset overrides; expected an object.");
    return { overrides, warnings };
  }
  for (const [role, settingKey] of Object.entries(PRESET_ROLE_SETTING_MAP)) {
    let raw;
    let present = false;
    if (Object.hasOwn(input, role)) {
      raw = input[role];
      present = true;
    } else if (Object.hasOwn(input, settingKey)) {
      raw = input[settingKey];
      present = true;
    }
    if (!present) continue;
    const normalized = normalizeRoleOverride(raw);
    if (normalized) overrides[role] = normalized;
    else if (normalized === undefined) warnings.push(`Ignored invalid override ${settingKey} for role ${role}.`);
  }
  return { overrides, warnings };
}

function routeFields(source) {
  const route = {};
  if (typeof source?.agent === "string" && source.agent) route.agent = source.agent;
  for (const key of ["model", "effort", "alibaba", "provider", "profile"]) {
    if (source?.[key] !== undefined) route[key] = source[key];
  }
  return route;
}

// Roles the main harness can fill in its own session instead of calling itself.
const CALLER_ROLE = Object.freeze({ doneByCaller: true });

function buildRoleSpecs(preset) {
  const specs = [];
  const add = (role, settingKey, route, readOnly, alternatives, flags = {}) => {
    specs.push({ role, settingKey, ...route, readOnly, ...(alternatives ? { alternatives } : {}), ...flags });
  };
  if (preset.id === "high") {
    add("orchestrator", PRESET_ROLE_SETTING_MAP.orchestrator, routeFields(preset.orchestrator), false, undefined, CALLER_ROLE);
    add("architect", PRESET_ROLE_SETTING_MAP.architect, routeFields(preset.architect), false, undefined, CALLER_ROLE);
    add("worker", PRESET_ROLE_SETTING_MAP.worker, routeFields(preset.implementation), false);
    add("compiler", PRESET_ROLE_SETTING_MAP.compiler, routeFields(preset.compiler), true);
    for (const slot of Array.isArray(preset.billboard) ? preset.billboard : []) {
      if (!slot || typeof slot.slot !== "string") continue;
      const roleKey = `billboard${slot.slot[0].toUpperCase()}${slot.slot.slice(1)}`;
      if (!Object.hasOwn(PRESET_ROLE_SETTING_MAP, roleKey)) continue;
      add(roleKey, PRESET_ROLE_SETTING_MAP[roleKey], routeFields(slot), true, undefined, {
        manualOnSelfCall: true,
        fixedModel: true,
      });
    }
    add("finalJudge", PRESET_ROLE_SETTING_MAP.auditor, routeFields(preset.finalJudge), true, undefined, CALLER_ROLE);
  } else {
    if (preset.architect?.agent) {
      add("architect", PRESET_ROLE_SETTING_MAP.architect, routeFields(preset.architect), false, undefined, CALLER_ROLE);
    }
    add("worker", PRESET_ROLE_SETTING_MAP.worker, routeFields(preset.implementation), false);
    if (preset.reader?.agent) {
      add("reader", PRESET_ROLE_SETTING_MAP.reader, routeFields(preset.reader), true);
    } else {
      const alternatives = (Array.isArray(preset.reader?.agents) ? preset.reader.agents : [])
        .filter((agent) => typeof agent === "string" && agent);
      add("reader", PRESET_ROLE_SETTING_MAP.reader, { agent: alternatives[0] || "gemini" }, true, alternatives);
    }
    add("auditor", PRESET_ROLE_SETTING_MAP.auditor, routeFields(preset.auditor), true);
  }
  add("test-writer", PRESET_ROLE_SETTING_MAP.testWriter, routeFields(preset.testWriter), false);
  add("debloater", PRESET_ROLE_SETTING_MAP.debloater, routeFields(preset.debloater), true);
  return specs;
}

function evaluateAgentCandidate(agentName, spec, agentsConfig, options) {
  const reasons = [];
  const warnings = [];
  const agentConfig = agentsConfig && Object.hasOwn(agentsConfig, agentName) ? agentsConfig[agentName] : undefined;
  if (!agentsConfig) {
    reasons.push(`agent "${agentName}" cannot be checked without an agents map in the hub config.`);
  } else if (!isPlainObject(agentConfig)) {
    reasons.push(`unknown agent "${agentName}" (not defined in agents.config.json).`);
  } else if (agentConfig.enabled !== true) {
    reasons.push(`agent "${agentName}" is disabled in agents.config.json.`);
  } else {
    let routed = agentConfig;
    if (spec.alibaba === true) {
      if (!isPlainObject(agentConfig.alibaba)) {
        reasons.push(`agent "${agentName}" has no Alibaba route (alibaba: true is unsupported).`);
      } else {
        routed = { ...agentConfig, ...agentConfig.alibaba, oneShot: true };
      }
    }
    const hasProvider = spec.provider !== undefined;
    const hasModel = spec.model !== undefined;
    const savedRoute = hasProvider && hasModel && agentConfig.dynamicRoutes === true;
    if (hasProvider && !hasModel) reasons.push(`route for agent "${agentName}" sets provider without model.`);
    if (spec.profile !== undefined && (!hasProvider || !hasModel)) {
      reasons.push(`route for agent "${agentName}" sets profile without provider and model.`);
    }
    if (spec.alibaba !== undefined && (hasProvider || hasModel || spec.profile !== undefined)) {
      reasons.push(`route for agent "${agentName}" cannot combine alibaba with provider, model or profile.`);
    }
    if (hasProvider && hasModel) {
      if (agentConfig.dynamicRoutes !== true) {
        reasons.push(`agent "${agentName}" does not support saved provider/model routes.`);
      } else if (spec.profile !== undefined && spec.profile !== "desktop" && spec.profile !== "headless") {
        reasons.push(`route for agent "${agentName}" has invalid profile "${String(spec.profile)}".`);
      } else {
        warnings.push(`Saved DSH route ${spec.provider}/${spec.model} for "${agentName}" is checked by list_models when called.`);
      }
    } else if (hasModel) {
      const modelArgs = Array.isArray(routed.modelArgs) ? routed.modelArgs : [];
      if (agentConfig.provider === "gemini") {
        if (!ALLOWED_MODELS.includes(spec.model)) {
          reasons.push(`model "${spec.model}" is not allowed for Gemini reader "${agentName}"; allowed: ${ALLOWED_MODELS.join(", ")}.`);
        }
      } else if (spec.fixedModel === true && modelArgs.length === 0 && !hasProvider) {
        if (agentConfig.model && spec.model !== agentConfig.model) {
          reasons.push(`agent "${agentName}" is a fixed route (${agentConfig.model}) and cannot use model "${spec.model}".`);
        }
      } else if (agentConfig.dynamicRoutes === true) {
        reasons.push(`agent "${agentName}" takes a model only together with provider (saved DSH route).`);
      } else if (modelArgs.length === 0 || !Array.isArray(routed.args) || !routed.args.includes("{model}")) {
        reasons.push(`agent "${agentName}" has no model option for model "${spec.model}".`);
      }
    }
    if (spec.effort !== undefined && !savedRoute) {
      const efforts = effortOptionsFor(routed);
      if (!Array.isArray(efforts) || efforts.length === 0) {
        reasons.push(`agent "${agentName}" has no effort setting for effort "${spec.effort}".`);
      } else if (!efforts.includes(spec.effort)) {
        reasons.push(`agent "${agentName}" does not support effort "${spec.effort}"; supported: ${efforts.join(", ")}.`);
      }
    }
    const canReadOnly = supportsReadOnly(agentConfig) || supportsReadOnly(routed);
    if ((spec.readOnly === true || options.readOnly === true) && !canReadOnly) {
      const source = options.readOnly === true && spec.readOnly !== true ? "this connection is read-only" : `role ${spec.role} runs read-only`;
      reasons.push(`agent "${agentName}" has no read-only mode and ${source}.`);
    }
    if (spec.readOnly !== true && agentConfig.provider === "gemini") {
      reasons.push(`agent "${agentName}" is read-only (Gemini API reader) and cannot fill editing role "${spec.role}".`);
    }
    if (agentConfig.provider !== "gemini") {
      const command = typeof routed.command === "string" ? routed.command : agentConfig.command;
      if (typeof command !== "string" || !command.trim()) {
        reasons.push(`agent "${agentName}" has no command configured.`);
      } else {
        let available = false;
        try {
          available = options.explicitCheck
            ? Boolean(options.explicitCheck(command, agentName, agentConfig, spec))
            : Boolean(options.defaultCheck(command));
        } catch {
          reasons.push(`availability check failed for command "${command}" of agent "${agentName}".`);
        }
        if (!available && !reasons.some((reason) => reason.startsWith("availability check failed"))) {
          reasons.push(`command "${command}" for agent "${agentName}" was not found on PATH.`);
        }
      }
    }
  }
  if (options.caller && options.caller === agentName.toLowerCase()) {
    if (spec.manualOnSelfCall === true) {
      warnings.push(`Role ${spec.role}: agent "${agentName}" is the calling harness; submit this Blind Billboard slot manually with pipeline submit_note.`);
    } else if (spec.doneByCaller === true) {
      warnings.push(`Role ${spec.role}: agent "${agentName}" is the calling harness; do this role in your own session, because self-calls are refused.`);
    } else {
      reasons.push(`agent "${agentName}" is the calling harness; self-calls are refused.`);
    }
  }
  return { reasons, warnings };
}

function evaluateRoleSpec(spec, agentsConfig, options) {
  const candidates = Array.isArray(spec.alternatives) && spec.alternatives.length > 0
    ? spec.alternatives
    : [spec.agent];
  const evaluated = candidates.map((agentName) => ({
    agentName,
    ...evaluateAgentCandidate(agentName, spec, agentsConfig, options),
  }));
  const chosenIndex = evaluated.findIndex((candidate) => candidate.reasons.length === 0);
  const chosen = chosenIndex >= 0 ? evaluated[chosenIndex] : evaluated[0];
  const warnings = [];
  let reasons = chosen.reasons;
  if (chosenIndex > 0) {
    const skipped = evaluated.slice(0, chosenIndex)
      .map((candidate) => `"${candidate.agentName}": ${candidate.reasons.join(" ")}`)
      .join(" ");
    warnings.push(`Role ${spec.role}: preferred agent is unavailable (${skipped}); using "${chosen.agentName}" instead.`);
  }
  if (chosenIndex < 0 && evaluated.length > 1) {
    reasons = evaluated.flatMap((candidate) => (
      candidate.reasons.map((reason) => `"${candidate.agentName}": ${reason}`)
    ));
  }
  if (options.readOnly === true && spec.readOnly !== true && reasons.length === 0) {
    warnings.push(`Connection is read-only; role ${spec.role} cannot edit files.`);
  }
  const entry = {
    role: spec.role,
    settingKey: spec.settingKey,
    agent: chosen.agentName,
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.effort !== undefined ? { effort: spec.effort } : {}),
    ...(spec.alibaba !== undefined ? { alibaba: spec.alibaba } : {}),
    ...(spec.provider !== undefined ? { provider: spec.provider } : {}),
    ...(spec.profile !== undefined ? { profile: spec.profile } : {}),
    readOnly: spec.readOnly === true,
    available: reasons.length === 0,
    ...(reasons.length > 0 ? { reasons } : {}),
  };
  return { entry, warnings: [...chosen.warnings, ...warnings] };
}

/**
 * Preflight a preset without starting helpers.
 * Positional: preflightPreset(config, presetId, overrides = {}, options = {})
 * Object form: preflightPreset({ config, preset, overrides, caller, readOnly, isAvailable, commandExists })
 */
export function preflightPreset(configOrInput, presetArg, overridesArg = {}, optionsArg = {}) {
  let config;
  let presetInput;
  let overridesInput;
  let rawOptions;
  const objectForm = isPlainObject(configOrInput)
    && !Object.hasOwn(configOrInput, "agents")
    && (Object.hasOwn(configOrInput, "config") || Object.hasOwn(configOrInput, "hubConfig")
      || Object.hasOwn(configOrInput, "preset") || Object.hasOwn(configOrInput, "presetId")
      || Object.hasOwn(configOrInput, "presetName"));
  if (objectForm) {
    config = configOrInput.config ?? configOrInput.hubConfig ?? null;
    presetInput = configOrInput.preset ?? configOrInput.presetId ?? configOrInput.presetName;
    overridesInput = configOrInput.overrides ?? configOrInput.settings ?? {};
    rawOptions = configOrInput;
  } else {
    config = configOrInput;
    presetInput = presetArg;
    overridesInput = overridesArg;
    rawOptions = isPlainObject(optionsArg) ? optionsArg : {};
  }
  const options = isPlainObject(rawOptions.options) ? { ...rawOptions, ...rawOptions.options } : rawOptions;
  let presetId = null;
  if (typeof presetInput === "string") presetId = normalizePreset(presetInput.trim());
  else if (isPlainObject(presetInput) && typeof presetInput.id === "string") presetId = normalizePreset(presetInput.id);
  if (!presetId) {
    const rawPresetText = typeof presetInput === "string" ? presetInput.trim() : "";
    const notSelected = presetInput === null || presetInput === undefined || rawPresetText === ""
      || rawPresetText.toLowerCase() === "none";
    return {
      ok: false,
      preset: null,
      workerLimit: 0,
      roles: [],
      warnings: [],
      blockers: [
        notSelected
          ? "No preset selected; choose low, medium, or high."
          : `Unknown preset ${JSON.stringify(typeof presetInput === "object" ? presetInput?.id ?? presetInput : presetInput)}. Choose low, medium, or high.`,
      ],
    };
  }
  const normalized = normalizePreflightOverrides(overridesInput);
  const resolved = resolvePreset(presetId, normalized.overrides);
  const agentsConfig = isPlainObject(config) && isPlainObject(config.agents) ? config.agents : null;
  const explicitCheck = typeof options.isAvailable === "function"
    ? options.isAvailable
    : (typeof options.commandExists === "function" ? options.commandExists : null);
  const context = {
    caller: typeof options.caller === "string" ? options.caller.trim().toLowerCase() : "",
    readOnly: options.readOnly === true || options.inheritedReadOnly === true,
    explicitCheck,
    defaultCheck: commandExists,
  };
  const warnings = [...normalized.warnings];
  const blockers = [];
  if (!isPlainObject(config)) blockers.push("Hub config is missing or invalid; cannot check preset routes.");
  const roles = [];
  for (const spec of buildRoleSpecs(resolved)) {
    const result = evaluateRoleSpec(spec, agentsConfig, context);
    roles.push(result.entry);
    for (const warning of result.warnings) warnings.push(warning);
    if (!result.entry.available) {
      blockers.push(`${result.entry.role} (${result.entry.settingKey}): ${(result.entry.reasons || []).join(" ")}`);
    }
  }
  const workerLimit = presetWorkerLimit(resolved);
  const maxInFlight = Number.isFinite(config?.maxInFlight) && config.maxInFlight > 0
    ? Math.floor(config.maxInFlight)
    : 3;
  if (workerLimit > maxInFlight) {
    warnings.push(`Worker capacity is ${workerLimit}, but hub maxInFlight is ${maxInFlight}; at most ${maxInFlight} helper calls run at once.`);
  }
  return {
    ok: blockers.length === 0,
    preset: resolved.id,
    workerLimit,
    roles,
    warnings: [...new Set(warnings)],
    blockers: [...new Set(blockers)],
  };
}
