// Shown to main agents: which helper suits which job when the user names none.
import { effortOptionsFor, loadConfig, supportsReadOnly } from "./config.js";
import { ALLOWED_MODELS } from "./gemini.js";

export const HELPER_JOBS_LIMIT = 700;
const MAX_JOBS = 6;
const MAX_JOB_NAME = 30;
const MAX_USE = 100;
const MAX_MODEL = 100;
const MAX_QUOTED = 40;
const JOB_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;
const JOB_KEYS = Object.freeze(["use", "agent", "model", "effort", "alibaba", "readOnly"]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const HEADER = "[agent-hub helper jobs] When the user wants a helper but names none, pick by job. " +
  "A helper the user names wins. This is advice, not permission to call one. Skip a job whose tool you do not have.";

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clipped(value) {
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value); } catch { text = undefined; }
    if (typeof text !== "string") {
      try { text = String(value); } catch { text = typeof value; }
    }
  }
  return text.length > MAX_QUOTED ? text.slice(0, MAX_QUOTED) + "…" : text;
}

function quoted(value) {
  return JSON.stringify(clipped(value))
    .replace(/[\u007f-\u009f\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function allowed(values) {
  if (!values.length) return "none";
  const text = values.map((value) => quoted(value).slice(1, -1)).join(", ");
  return text.length > 200 ? text.slice(0, 200) + "…" : text;
}

function hasAlibaba(agent) {
  return isPlainObject(agent?.alibaba);
}

function jobArguments(job, agent) {
  const args = {};
  if (job.alibaba === true) args.alibaba = true;
  if (job.model !== undefined) args.model = job.model;
  if (job.effort !== undefined) args.effort = job.effort;
  if (job.readOnly === true && agent?.provider !== "gemini") args.read_only = true;
  return args;
}

/** The only function that builds the helper job text. */
function buildHelperJobsText(config, { caller, isInstalled, all = false } = {}) {
  const agents = isPlainObject(config?.agents) ? config.agents : {};
  const who = typeof caller === "string" ? caller.toLowerCase() : undefined;
  const lines = [];
  for (const [name, job] of Object.entries(config?.jobs ?? {})) {
    const agent = agents[job.agent];
    if (!all) {
      if (!agent?.enabled) continue;
      if (who && job.agent.toLowerCase() === who) continue;
      if (typeof isInstalled === "function" && !isInstalled(agent, job.agent)) continue;
    }
    const args = jobArguments(job, agent);
    const suffix = Object.keys(args).length ? " " + JSON.stringify(args) : "";
    lines.push(`- ${name} (${job.use}): ask_${job.agent}${suffix}`);
  }
  if (!lines.length) return undefined;
  return [HEADER, ...lines].join("\n");
}

function validateHelperJobs(config) {
  const jobs = config?.jobs;
  if (jobs === undefined) return undefined;
  if (!isPlainObject(jobs)) {
    return "jobs in agents.config.json must be an object whose keys are job names.";
  }
  const entries = Object.entries(jobs);
  if (entries.length > MAX_JOBS) {
    return `jobs in agents.config.json has ${entries.length} jobs; use at most ${MAX_JOBS}.`;
  }
  const agents = isPlainObject(config?.agents) ? config.agents : {};
  const agentNames = Object.keys(agents);
  for (const [name, job] of entries) {
    if (typeof name !== "string" || name.length > MAX_JOB_NAME || !JOB_NAME_PATTERN.test(name)) {
      return `jobs in agents.config.json has invalid job name ${quoted(name)}. ` +
        `Use 1 to ${MAX_JOB_NAME} lowercase letters, digits or hyphens, starting with a letter.`;
    }
    const label = `job ${JSON.stringify(name)} in agents.config.json`;
    if (!isPlainObject(job)) return `${label} must be an object.`;
    const unknownKey = Object.keys(job).find((key) => !JOB_KEYS.includes(key));
    if (unknownKey !== undefined) {
      return `${label} has unknown key ${quoted(unknownKey)}. Allowed keys: ${JOB_KEYS.join(", ")}.`;
    }
    if (!Object.hasOwn(job, "use")) {
      return `${label} needs "use": one line of 1 to ${MAX_USE} characters without control characters.`;
    }
    if (typeof job.use !== "string" || !job.use.trim() || job.use.length > MAX_USE
        || CONTROL_CHARACTERS.test(job.use) || /[\u2028\u2029]/u.test(job.use)) {
      return `${label} has invalid use ${quoted(job.use)}. ` +
        `Use one line of 1 to ${MAX_USE} characters without control characters.`;
    }
    if (!Object.hasOwn(job, "agent")) {
      return `${label} needs "agent". Use an agent from agents.config.json: ${allowed(agentNames)}.`;
    }
    if (typeof job.agent !== "string" || !Object.hasOwn(agents, job.agent)) {
      return `${label} has invalid agent ${quoted(job.agent)}. ` +
        `Use an agent from agents.config.json: ${allowed(agentNames)}.`;
    }
    const agent = agents[job.agent];
    if (Object.hasOwn(job, "alibaba") && typeof job.alibaba !== "boolean") {
      return `${label} has invalid alibaba ${quoted(job.alibaba)}. Use true or false.`;
    }
    const alibaba = job.alibaba === true;
    if (alibaba && !hasAlibaba(agent)) {
      const withAlibaba = agentNames.filter((agentName) => hasAlibaba(agents[agentName]));
      return `${label} sets alibaba true, but agent ${quoted(job.agent)} has no alibaba block. ` +
        `Agents with alibaba: ${allowed(withAlibaba)}.`;
    }
    const routed = alibaba ? { ...agent, ...agent.alibaba, oneShot: true } : agent;
    if (Object.hasOwn(job, "effort")) {
      const efforts = effortOptionsFor(routed);
      if (!efforts) {
        return `${label} uses effort ${quoted(job.effort)}, but agent ${quoted(job.agent)} has no effort setting.`;
      }
      if (typeof job.effort !== "string" || !efforts.includes(job.effort)) {
        return `${label} has invalid effort ${quoted(job.effort)}. ` +
          `Agent ${quoted(job.agent)} allows: ${allowed(efforts)}.`;
      }
    }
    if (Object.hasOwn(job, "model")) {
      const validModel = typeof job.model === "string" && job.model.length > 0 && job.model.length <= MAX_MODEL
        && !/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(job.model);
      if (!validModel) {
        return `${label} has invalid model ${quoted(job.model)}. ` +
          `Use a non-empty string up to ${MAX_MODEL} characters without whitespace or control characters.`;
      }
      if (agent?.provider === "gemini") {
        if (!ALLOWED_MODELS.includes(job.model)) {
          return `${label} has invalid model ${quoted(job.model)} for the Gemini reader. ` +
            `Allowed models: ${allowed([...ALLOWED_MODELS])}.`;
        }
      } else if (agent?.dynamicRoutes) {
        return `${label} sets model ${quoted(job.model)}, but agent ${quoted(job.agent)} takes a model only ` +
          `together with a provider, which jobs do not support.`;
      } else if (!Array.isArray(agent?.modelArgs) || !agent.modelArgs.length
          || !Array.isArray(routed?.modelArgs) || !routed.modelArgs.length) {
        return `${label} sets model ${quoted(job.model)}, but agent ${quoted(job.agent)} has no model option.`;
      }
    }
    if (Object.hasOwn(job, "readOnly")) {
      if (typeof job.readOnly !== "boolean") {
        return `${label} has invalid readOnly ${quoted(job.readOnly)}. Use true or false.`;
      }
      if (job.readOnly && (!supportsReadOnly(agent) || !supportsReadOnly(routed))) {
        return `${label} sets readOnly true, but agent ${quoted(job.agent)} has no read-only mode.`;
      }
    }
  }
  const fullText = buildHelperJobsText(config, { all: true });
  if (fullText && fullText.length > HELPER_JOBS_LIMIT) {
    return `jobs in agents.config.json makes ${fullText.length} characters of helper job text; ` +
      `the limit is ${HELPER_JOBS_LIMIT}. Shorten use or remove a job.`;
  }
  return undefined;
}

/** Why jobs is invalid, or undefined when it is valid. */
export function helperJobsError(config) {
  try {
    return validateHelperJobs(config);
  } catch {
    return "jobs in agents.config.json could not be read.";
  }
}

/**
 * The helper job guide, or undefined without jobs, with an invalid table, or when every job is hidden.
 * `isInstalled(agent, agentName)` filters programs, only call it where spawning is acceptable (list_agents).
 */
export function helperJobsGuide(config, options = {}) {
  try {
    const { caller, isInstalled } = options ?? {};
    if (helperJobsError(config) !== undefined || config?.jobs === undefined) return undefined;
    return buildHelperJobsText(config, { caller, isInstalled });
  } catch {
    return undefined;
  }
}

/** Use the given config or load it; broken or missing files just hide the guide. Never throws. */
export function readHelperJobsGuide(config, options = {}) {
  try {
    return helperJobsGuide(config === undefined ? loadConfig() : config, options);
  } catch {
    return undefined;
  }
}
