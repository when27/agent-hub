// Side-effect-free delegation preparation for dry-run previews and preflight checks.
// Mirrors the validation and route resolution in runner.js askAgent up to (but not including)
// slots, sessions, edit locks, live feed, logging, prompt expansion, generated patch files or
// spawning. It deliberately does not import runner.js, which will import this module.
import { realpathSync, statSync } from "node:fs";
import {
  currentCaller,
  currentDepth,
  helperSettings,
  helperToolsError,
  modelAliasEntries,
  supportsReadOnly,
} from "../config.js";
import { commandAvailable } from "../executable-lookup.js";
import { ALLOWED_MODELS } from "../gemini.js";
import { resolveDshRoute as defaultResolveDshRoute } from "../dsh-route.js";
import { helperNotes } from "../helper-prompt.js";
import { helperRole, roleContract } from "../helper-role.js";
import { copyForCall } from "../parts/origin.js";
import { helperSkillsNote } from "../skill-context.js";
import { checkSkillName, coreRules, indexedSkills } from "../skills.js";
import { subHelperSettings } from "../sub-helper.js";
import { blockActions } from "./action-gates.js";
import { namedFiles, textTokens } from "./estimate.js";
import { evaluateActionGates, evaluateDelegationPolicy } from "./policy.js";
import { hideFromHelpersError } from "../private-variables.js";

export const MAX_TIMEOUT_SEC = 5400;
export const PREVIEW_ADVISORY = "No command was run; checks that depend on live runtime state are advisory.";
const DEFAULT_TIMEOUT_SEC = 600;

/**
 * A guard said no during side-effect-free preparation. Shaped like runner.js HubRefusal
 * (message and optional code) but not the same class, so the runner can import this module
 * without a cycle. Callers map it to HubRefusal when they need that exact class.
 */
export class DelegationRefusal extends Error {
  constructor(message, code) {
    super(message);
    this.name = "DelegationRefusal";
    if (code) this.code = code;
  }
}

/** Compatibility alias for callers that prefer the shorter name. */
export const DelegationError = DelegationRefusal;

function routedAgent(agent, alibaba) {
  if (alibaba !== undefined && typeof alibaba !== "boolean") {
    throw new DelegationRefusal("alibaba must be true or false.");
  }
  if (!alibaba) return agent;
  if (!agent.alibaba) throw new DelegationRefusal(`${agent.title || "This agent"} has no alibaba option.`);
  return { ...agent, ...agent.alibaba, oneShot: true };
}

function resolveModel(agent, model) {
  if (!model) return model;
  const match = modelAliasEntries(agent).find((entry) => entry.alias === model);
  return match ? match.id : model;
}

function effortFor(agent, agentName, requested) {
  const chosen = requested || agent.effort;
  if (!chosen) return undefined;
  const title = agent.title || agentName;
  if (!Array.isArray(agent.effortArgs) || !agent.effortArgs.length || !agent.args?.includes("{effort}")) {
    throw new DelegationRefusal(`${title} has no effort setting in agents.config.json (needs effortArgs, efforts and {effort} in args).`);
  }
  const allowed = Array.isArray(agent.efforts) ? agent.efforts : [];
  if (!allowed.includes(chosen)) {
    throw new DelegationRefusal(`${title} does not take effort "${chosen}". Choose one of: ${allowed.join(", ") || "none configured"}.`);
  }
  return chosen;
}

function selectedSkillNames(config, readOnly, selected) {
  const floors = config.helperSkills ?? {};
  const shape = "helperSkills in agents.config.json must be an object whose only keys are edit and read, each an array of skill names.";
  if (typeof floors !== "object" || Array.isArray(floors) || floors === null
      || Object.keys(floors).some((key) => !["edit", "read"].includes(key))
      || Object.values(floors).some((names) => !Array.isArray(names))) {
    throw new DelegationRefusal(shape);
  }
  return [...new Set([...(floors[readOnly ? "read" : "edit"] ?? []), ...(selected ?? [])])];
}

function validateSharedSkills(config, { api, readOnly, skills, environment }) {
  if (!config.includeSharedSkills) return;
  const readCore = typeof environment.coreRules === "function" ? environment.coreRules : coreRules;
  if (api) {
    try {
      readCore();
    } catch (err) {
      throw new DelegationRefusal("Shared skills: " + (err?.message || String(err)));
    }
    return;
  }
  // Match helperSkillsPrompt: a bad helperSkills floor is reported directly, while catalog and
  // skill-name errors are wrapped with the "Shared skills:" prefix.
  const names = selectedSkillNames(config, readOnly, skills);
  try {
    readCore();
    const known = (typeof environment.indexedSkills === "function" ? environment.indexedSkills : indexedSkills)();
    if (!Array.isArray(known)) throw new Error("could not read the skill index.");
    for (const name of names) checkSkillName(name, known);
  } catch (err) {
    throw new DelegationRefusal("Shared skills: " + (err?.message || String(err)));
  }
}

function resolveCaller(options, environment) {
  const raw = options.caller !== undefined ? options.caller : environment.caller !== undefined ? environment.caller : currentCaller();
  return raw === undefined || raw === null ? currentCaller() : String(raw).toLowerCase();
}

function resolveDepth(options, environment) {
  const raw = options.depth !== undefined ? options.depth : environment.depth !== undefined ? environment.depth : currentDepth();
  const parsed = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw ?? "0"), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function resolveInheritedReadOnly(options, environment) {
  const raw = options.inheritedReadOnly !== undefined ? options.inheritedReadOnly : environment.inheritedReadOnly;
  if (typeof raw === "function") return Boolean(raw());
  if (raw !== undefined) return Boolean(raw);
  return process.env.AGENT_HUB_READ_ONLY === "1";
}

function normalizeSelectedSkills(skills) {
  if (!Array.isArray(skills)) return [];
  return [...new Set(skills.filter((name) => typeof name === "string"))];
}

function describeAgent(agentName, agent, api) {
  return {
    name: agentName,
    title: agent.title || agentName,
    kind: api ? "api" : "cli",
    ...(typeof agent.responseFormat === "string" ? { responseFormat: agent.responseFormat } : {}),
    oneShot: Boolean(agent.oneShot),
  };
}

/**
 * Prepare a delegation decision without executing anything. Throws DelegationRefusal when one of
 * askAgent's pre-execution guards refuses the call. Approval policy denials are returned in
 * `decision.policy` (mode decision "deny" or "confirm") so a dry run can show the blocker.
 */
export async function prepareDelegation(config, agentName, options = {}, environment = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const env = environment && typeof environment === "object" ? environment : {};
  const {
    prompt, skills, cwd, sessionId, fresh, model, effort, alibaba, provider, profile,
    timeoutSec, readOnly, role, roleNote, allowSelfCall,
  } = opts;
  const signal = opts.signal;
  const baseAgent = config?.agents?.[agentName];
  const caller = resolveCaller(opts, env);
  const depth = resolveDepth(opts, env);
  const inheritedRO = resolveInheritedReadOnly(opts, env);

  if (!baseAgent) throw new DelegationRefusal(`Unknown agent "${agentName}".`);
  const settingsProblem = helperToolsError(config) ?? hideFromHelpersError(config);
  if (settingsProblem) throw new DelegationRefusal(settingsProblem);
  if (alibaba !== undefined && typeof alibaba !== "boolean") throw new DelegationRefusal("alibaba must be true or false.");
  const dynamicCapable = Boolean(baseAgent.dynamicRoutes);
  if (!dynamicCapable && (provider !== undefined || profile !== undefined)) {
    throw new DelegationRefusal(`${baseAgent.title || agentName} does not accept provider or profile selectors.`);
  }
  const dynamicRequested = dynamicCapable && (provider !== undefined || profile !== undefined || model !== undefined);
  if (dynamicRequested && alibaba !== undefined) {
    throw new DelegationRefusal("Choose either alibaba or provider/model/profile selectors, not both.");
  }
  let agent = routedAgent(baseAgent, alibaba);
  if (!agent.enabled) throw new DelegationRefusal(`${agent.title || agentName} is disabled in agents.config.json.`, "disabled");
  const api = agent.provider === "gemini";
  const readOnlyCall = api || Boolean(readOnly) || inheritedRO;
  if (allowSelfCall !== undefined && typeof allowSelfCall !== "boolean") {
    throw new DelegationRefusal("allowSelfCall must be true or false.");
  }
  if (allowSelfCall === true) {
    if (agentName !== caller) throw new DelegationRefusal("Self-delegation can only call the same agent.");
    if (depth !== 1) throw new DelegationRefusal("Self-delegation is only allowed from a depth-1 helper.");
    if (!readOnlyCall) throw new DelegationRefusal("Self-delegation is only allowed for read-only calls.");
  }
  if (agentName === caller && allowSelfCall !== true) {
    throw new DelegationRefusal(`${agentName} cannot call itself through the hub.`, "self_call");
  }
  const subHelper = depth === 0 ? subHelperSettings(baseAgent, agentName) : undefined;
  if (typeof prompt !== "string" || !prompt.trim()) throw new DelegationRefusal("The prompt is empty.");
  if (fresh && sessionId) throw new DelegationRefusal("Choose either fresh or session_id.");
  const callRole = helperRole({ role, prompt, readOnly: readOnlyCall });

  let dynamicRoute, dynamicEffort, routeProviderId, routeProfile;
  if (dynamicRequested) {
    if (provider === undefined || model === undefined) {
      throw new DelegationRefusal("Pass provider and model together to call a saved DSH route.");
    }
    if (profile !== undefined && profile !== "desktop" && profile !== "headless") {
      throw new DelegationRefusal('profile must be "desktop" or "headless".');
    }
    const resolveRoute = typeof env.resolveDshRoute === "function" ? env.resolveDshRoute : defaultResolveDshRoute;
    let resolution;
    try {
      resolution = await resolveRoute({ provider, model, profile });
    } catch {
      throw new DelegationRefusal("Could not resolve the saved DSH route.");
    }
    if (!resolution?.ok) {
      throw new DelegationRefusal(
        typeof resolution?.message === "string" && resolution.message.trim()
          ? resolution.message
          : "Could not resolve the saved DSH route.",
      );
    }
    dynamicRoute = resolution.route;
    const providerInfo = dynamicRoute?.provider;
    const modelInfo = dynamicRoute?.model;
    routeProviderId = typeof providerInfo === "string"
      ? providerInfo
      : typeof providerInfo?.provider === "string" ? providerInfo.provider : undefined;
    if (!routeProviderId || typeof modelInfo?.id !== "string" || !modelInfo.id || !Array.isArray(modelInfo.efforts)) {
      throw new DelegationRefusal("Could not resolve the saved DSH route.");
    }
    dynamicEffort = effort ?? agent.effort;
    if (dynamicEffort !== undefined && !modelInfo.efforts.includes(dynamicEffort)) {
      const requested = typeof dynamicEffort === "string" ? dynamicEffort : String(dynamicEffort).slice(0, 64);
      const allowed = modelInfo.efforts;
      throw new DelegationRefusal(
        `Saved DSH model "${routeProviderId}/${modelInfo.id}" does not declare effort ${JSON.stringify(requested)}. ` +
        (allowed.length ? `Choose one of: ${allowed.join(", ")}.` : "Omit effort."),
      );
    }
    routeProfile = typeof dynamicRoute.profile === "string"
      ? dynamicRoute.profile
      : typeof profile === "string" ? profile : undefined;
  }
  if (model && !api && !agent.modelArgs?.length && !dynamicRoute) {
    throw new DelegationRefusal(`${agent.title || agentName} has no model option; it always runs ${agent.model || "its CLI's default model"}.`);
  }
  if (skills?.length && api) throw new DelegationRefusal("The Gemini API reader does not accept skills; it gets the core rules only.");
  if (skills?.length && !config.includeSharedSkills) throw new DelegationRefusal("Shared skills are disabled in the hub configuration.");
  if (readOnlyCall && !supportsReadOnly(agent)) {
    throw new DelegationRefusal(
      `${agent.title || agentName} has no read-only mode in agents.config.json (needs "{mode}" in args and modeArgs.read)` +
      (inheritedRO ? ", and this request comes from a read-only helper." : "."),
    );
  }
  if (depth >= config.maxDepth) {
    throw new DelegationRefusal(
      `Refused: this request is already ${depth} hub hops deep (maxDepth ${config.maxDepth}). Answer it yourself instead of delegating again.`,
    );
  }
  if (api && sessionId) throw new DelegationRefusal("Gemini uses automatic in-memory MCP conversations only.");
  const checkCommand = typeof env.commandExists === "function"
    ? env.commandExists
    : (command) => commandAvailable(command, {
        env: env.env ?? process.env,
        platform: env.platform ?? process.platform,
        cwd: env.cwd ?? process.cwd(),
      });
  if (!api && !checkCommand(agent.command)) {
    throw new DelegationRefusal(`"${agent.command}" is not on PATH, so ${agent.title || agentName} cannot be called yet.`, "not_installed");
  }
  if (signal?.aborted) throw new DelegationRefusal(`The call to ${agentName} was cancelled before it started.`);

  validateSharedSkills(config, { api, readOnly: readOnlyCall, skills, environment: env });

  let folder;
  const requestedCwd = cwd || process.cwd();
  try {
    const realpath = typeof env.realpath === "function" ? env.realpath : (value) => realpathSync.native(value);
    folder = realpath(requestedCwd);
  } catch {
    throw new DelegationRefusal(`The folder ${requestedCwd} does not exist. Pass an existing cwd.`);
  }
  if (typeof folder !== "string" || !folder) {
    throw new DelegationRefusal(`The folder ${requestedCwd} does not exist. Pass an existing cwd.`);
  }
  let isDirectory = false;
  try {
    isDirectory = typeof env.isDirectory === "function" ? Boolean(env.isDirectory(folder)) : statSync(folder).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) throw new DelegationRefusal(`The folder ${requestedCwd} is not a directory. Pass an existing folder as cwd.`);
  try {
    copyForCall(folder, { isEditing: !readOnlyCall });
  } catch (error) {
    throw new DelegationRefusal(error.message);
  }

  let chosenModel, chosenEffort;
  if (dynamicRoute) {
    chosenModel = dynamicRoute.model.id;
    chosenEffort = dynamicEffort;
  } else {
    chosenModel = resolveModel(agent, model || agent.model);
    chosenEffort = effortFor(agent, agentName, effort);
  }
  if (api && !ALLOWED_MODELS.includes(chosenModel)) {
    throw new DelegationRefusal(`The Gemini reader model "${String(chosenModel)}" is not supported. Choose one of: ${ALLOWED_MODELS.join(", ")}.`);
  }

  const chosenTimeoutSec = timeoutSec ?? config.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (typeof chosenTimeoutSec !== "number" || !Number.isFinite(chosenTimeoutSec)
      || chosenTimeoutSec <= 0 || chosenTimeoutSec > MAX_TIMEOUT_SEC) {
    throw new DelegationRefusal(`timeoutSec must be a positive finite number of seconds up to ${MAX_TIMEOUT_SEC}.`);
  }

  const policyResult = evaluateDelegationPolicy(config, {
    role: callRole,
    readOnly: readOnlyCall,
    caller,
    agent: agentName,
  });
  const policy = {
    decision: policyResult.decision,
    reasonCode: policyResult.reasonCode,
    reason: policyResult.reason,
    allowedWithoutApproval: policyResult.decision === "allow",
  };
  const { blocked, ask } = evaluateActionGates(config, { readOnly: readOnlyCall });
  // What a person can still allow is not a problem yet: they are asked before the call starts.
  const gated = blockActions(agent, blocked.filter((name) => !ask.includes(name)), agentName);
  if (gated.problem && policy.decision !== "deny") throw new DelegationRefusal(gated.problem, "action_gate");
  const routeKind = api ? "api" : dynamicRoute ? "saved-dsh" : alibaba === true ? "alibaba" : "native";
  const dynamicRouteInfo = dynamicRoute ? {
    ...(routeProfile ? { profile: routeProfile } : {}),
    provider: routeProviderId,
    model: dynamicRoute.model.id,
    ...(dynamicEffort !== undefined ? { effort: dynamicEffort } : {}),
  } : undefined;
  const limited = blockActions(agent, blocked, agentName);
  const preparedAt = (typeof env.now === "function" ? env.now : Date.now)();

  return {
    agentName,
    effectiveAgent: describeAgent(agentName, agent, api),
    routeKind,
    api,
    readOnly: readOnlyCall,
    callRole,
    roleContract: roleContract(callRole),
    ...(roleNote ? { roleNote } : {}),
    model: chosenModel ?? null,
    effort: chosenEffort ?? null,
    ...(dynamicRouteInfo ? { dynamicRoute: dynamicRouteInfo } : {}),
    ...(dynamicRoute ? { dynamicEffort: dynamicEffort ?? null } : {}),
    ...(routeProviderId ? { provider: routeProviderId } : {}),
    ...(dynamicRoute && routeProfile ? { profile: routeProfile } : {}),
    ...(alibaba === true ? { alibaba: true } : {}),
    ...(subHelper ? { subHelper: { ...subHelper } } : {}),
    prompt,
    skills: normalizeSelectedSkills(skills),
    cwd: folder,
    timeoutSec: chosenTimeoutSec,
    timeoutMs: chosenTimeoutSec * 1000,
    policy,
    actions: { blocked, ask, problem: limited.problem, note: limited.note },
    preparedAt,
  };
}

/** Estimated tokens of the notes and skills that the hub sends to a helper before its task. */
export function estimateNotes(config, { agentName, alibaba = false, readOnly, role, roleNote, skills, subHelper = false, blockedNote }) {
  const agent = config.agents[agentName];
  const api = agent.provider === "gemini";
  const notes = helperNotes(config, {
    agent: alibaba ? { ...agent, ...agent.alibaba } : agent,
    caller: currentCaller(), api, readOnly: readOnly || api, role, roleNote, subHelper, blockedNote,
    skillsNote: config.includeSharedSkills
      ? helperSkillsNote(api ? [] : selectedSkillNames(config, readOnly, skills), { api, findFiles: !api })
      : undefined,
    helperTools: api ? null : helperSettings(config),
  });
  return textTokens(notes.join("\n\n"));
}

/** What the call sends at its start and which project files its task names. Token numbers are estimates. */
export function estimateDelegation(config, decision) {
  const { agentName, readOnly, skills, subHelper, alibaba, callRole: role, roleNote, actions: { note: blockedNote } } = decision;
  return {
    taskTokens: textTokens(decision.prompt),
    notesTokens: estimateNotes(config, { agentName, alibaba, readOnly, role, roleNote, skills, subHelper, blockedNote }),
    files: namedFiles(decision.prompt, decision.cwd),
  };
}

/** Allowlisted dry-run summary. Never includes prompts, environment, command args or endpoints. */
export function publicPreview(decision, estimate) {
  if (!decision || typeof decision !== "object") {
    throw new TypeError("publicPreview expects a prepared delegation decision.");
  }
  const policy = decision.policy && typeof decision.policy === "object" ? decision.policy : {};
  return {
    agent: decision.agentName,
    routeKind: decision.routeKind,
    ...(typeof decision.provider === "string" && decision.provider ? { provider: decision.provider } : {}),
    ...(typeof decision.profile === "string" && decision.profile ? { profile: decision.profile } : {}),
    model: decision.model || null,
    effort: decision.effort || null,
    role: decision.callRole,
    access: decision.readOnly ? "read-only" : "can edit",
    skills: Array.isArray(decision.skills) ? decision.skills.filter((name) => typeof name === "string") : [],
    cwd: decision.cwd,
    timeoutSec: decision.timeoutSec,
    policy: { decision: policy.decision, reasonCode: policy.reasonCode, reason: policy.reason },
    actions: { blocked: decision.actions?.blocked ?? [], ask: decision.actions?.ask ?? [] },
    ...(estimate ? { estimate } : {}),
    ready: policy.decision === "allow" || policy.decision === "confirm",
    requiresApproval: policy.decision === "confirm",
    willExecute: false,
    advisory: PREVIEW_ADVISORY,
  };
}

function oneLine(value) {
  return String(value ?? "").replace(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
}

function actionLines({ blocked = [], ask = [] } = {}) {
  const off = blocked.filter((name) => !ask.includes(name));
  return [
    ...(off.length ? [`Switched off: ${off.map(oneLine).join(", ")}`] : []),
    ...(ask.length ? [`Asked first at a terminal, otherwise off: ${ask.map(oneLine).join(", ")}`] : []),
  ];
}

function estimateLines(estimate) {
  if (!estimate) return [];
  const files = estimate.files.map(({ path, tokens }) => `${oneLine(path)} (${tokens})`);
  return [
    `Tokens sent at the start (estimate): ${estimate.taskTokens + estimate.notesTokens}, ${estimate.taskTokens} for the task and ${estimate.notesTokens} for the hub's notes and skills`,
    files.length
      ? `Files named in the task (estimated tokens): ${files.join(", ")}`
      : "Files named in the task: none found in the folder",
    "Not counted: what the agent reads, runs and answers, and its own system prompt",
  ];
}

/** Human-readable preview. Reads only allowlisted preview fields, never a full decision object. */
export function formatDelegationPreview(preview) {
  const value = preview && typeof preview === "object" ? preview : {};
  const policy = value.policy && typeof value.policy === "object" ? value.policy : {};
  const skills = Array.isArray(value.skills) && value.skills.length
    ? value.skills.map(oneLine).join(", ")
    : "(none)";
  const lines = [
    "Agent Hub delegation preview (dry run; no command was run)",
    `Agent: ${oneLine(value.agent)} (${oneLine(value.routeKind)})`,
    ...(value.provider ? [`Provider: ${oneLine(value.provider)}`] : []),
    ...(value.profile ? [`Profile: ${oneLine(value.profile)}`] : []),
    `Model: ${value.model == null ? "(default)" : oneLine(value.model)}`,
    `Effort: ${value.effort == null ? "(default)" : oneLine(value.effort)}`,
    `Role: ${oneLine(value.role)}`,
    `Access: ${oneLine(value.access)}`,
    `Skills: ${skills}`,
    `Folder: ${oneLine(value.cwd)}`,
    `Timeout: ${oneLine(value.timeoutSec)}s`,
    `Policy: ${oneLine(policy.decision)} (${oneLine(policy.reasonCode)}): ${oneLine(policy.reason)}`,
    `Ready: ${value.ready ? "yes" : "no"}`,
    ...actionLines(value.actions),
    ...estimateLines(value.estimate),
    `Approval: ${!value.ready ? "blocked" : value.requiresApproval ? "required (interactive confirmation)" : "not required"}`,
    `Will execute: ${value.willExecute === true ? "yes" : "no"}`,
    ...(value.advisory ? [`Advisory: ${oneLine(value.advisory)}`] : []),
  ];
  return lines.join("\n");
}
