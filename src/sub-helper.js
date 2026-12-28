// Optional per-agent sub-helper: a hub helper may hand one broad search to a cheaper, fixed,
// read-only call of its own agent. Validation stays lightweight so only connections that need
// the tool load it (dynamically, from src/hub-server.js) and only then load the runner.
import { SUB_HELPER_ENV, effortOptionsFor, supportsReadOnly } from "./config.js";
import { callSignal, killAllChildren, onShutdown } from "./workers.js";

export { SUB_HELPER_ENV };

export const SUB_HELPER_PROMPT_NOTE =
  "If you expect to open more than five files before you can start, give that search to delegate_search once and check the places it returns. Do small lookups yourself.";
export const DELEGATE_SEARCH_LIMIT = 5;
export const DELEGATE_SEARCH_MAX_QUESTION = 4000;
export const DELEGATE_SEARCH_MAX_ANSWER = 6000;
export const DELEGATE_SEARCH_MAX_TIMEOUT_SEC = 300;
export const DELEGATE_SEARCH_INSTRUCTION =
  "Find where the following is in the workspace. Answer with only file:line places, each with one short sentence. " +
  "Use at most 300 words. Do not write a plan and do not edit files.";

/** The delegate_search definition, without starting anything; also used to list the hub's tools. */
export function delegateSearchConfig(z) {
  return {
    title: "Delegate one broad search",
    description: "Hand one broad search to a cheaper read-only helper; it answers with file:line places in at most 300 words. Do small lookups yourself.",
    inputSchema: {
      question: z.string().min(1).max(DELEGATE_SEARCH_MAX_QUESTION)
        .describe("One broad search question, with all the context the helper needs."),
    },
    annotations: { readOnlyHint: true },
  };
}

/** Timeout for the nested search: the config default, capped at 300 seconds; bad values use 300. */
export function delegateTimeoutSec(defaultTimeoutSec) {
  const looksNumeric = typeof defaultTimeoutSec === "number"
    || (typeof defaultTimeoutSec === "string" && defaultTimeoutSec.trim() !== "");
  const configured = looksNumeric ? Number(defaultTimeoutSec) : NaN;
  return Number.isFinite(configured) && configured > 0
    ? Math.min(DELEGATE_SEARCH_MAX_TIMEOUT_SEC, configured)
    : DELEGATE_SEARCH_MAX_TIMEOUT_SEC;
}

const SUB_HELPER_KEYS = Object.freeze(["model", "effort"]);
const MAX_MODEL = 100;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clipped(value) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (typeof text !== "string") {
    try { text = String(value); } catch { text = typeof value; }
  }
  return text.length > 40 ? text.slice(0, 40) + "…" : text;
}

function quoted(value) {
  return JSON.stringify(clipped(value))
    .replace(/[\u007f-\u009f\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function label(agentName) {
  return `subHelper of agent ${quoted(agentName)} in agents.config.json`;
}

function allowedEfforts(efforts) {
  return efforts.map((value) => quoted(value).slice(1, -1)).join(", ");
}

function validateSubHelper(agent, agentName) {
  if (!isPlainObject(agent)) {
    return `${label(agentName)} refers to an agent that is not in agents.config.json.`;
  }
  const setting = Object.hasOwn(agent, "subHelper") ? agent.subHelper : undefined;
  if (setting === undefined) return undefined;
  if (agent.provider === "gemini") {
    return `${label(agentName)} is not allowed for the Gemini API reader.`;
  }
  if (agent.responseFormat === "dsh") {
    return `${label(agentName)} is not allowed for DSH agents (responseFormat "dsh"); DeepSeek Harness has its own subagent tool.`;
  }
  if (!isPlainObject(setting)) {
    return `${label(agentName)} must be an object whose only keys are model and effort.`;
  }
  const unknown = Object.keys(setting).find((key) => !SUB_HELPER_KEYS.includes(key));
  if (unknown !== undefined) {
    return `${label(agentName)} has unknown key ${quoted(unknown)}. Allowed keys: model, effort.`;
  }
  const hasModel = Object.hasOwn(setting, "model");
  const hasEffort = Object.hasOwn(setting, "effort");
  if (!hasModel && !hasEffort) {
    return `${label(agentName)} needs "model", "effort", or both.`;
  }
  if (!supportsReadOnly(agent)) {
    return `${label(agentName)} needs an agent with a read-only mode in agents.config.json.`;
  }
  if (hasModel) {
    const model = setting.model;
    const valid = typeof model === "string" && model.length > 0 && model.length <= MAX_MODEL
      && !CONTROL_OR_SPACE.test(model);
    if (!valid) {
      return `${label(agentName)} has invalid model ${quoted(model)}. ` +
        `Use a non-empty string up to ${MAX_MODEL} characters without whitespace or control characters.`;
    }
    const hasModelArgs = Array.isArray(agent.modelArgs) && agent.modelArgs.length > 0;
    const hasModelPlaceholder = Array.isArray(agent.args) && agent.args.includes("{model}");
    if (!hasModelArgs || !hasModelPlaceholder) {
      return `${label(agentName)} sets model ${quoted(model)}, but agent ${quoted(agentName)} has no model option ` +
        '(needs modelArgs and "{model}" in args in agents.config.json).';
    }
  }
  if (hasEffort) {
    const efforts = effortOptionsFor(agent);
    if (!efforts) {
      return `${label(agentName)} uses effort ${quoted(setting.effort)}, but agent ${quoted(agentName)} has no effort setting.`;
    }
    if (typeof setting.effort !== "string" || !efforts.includes(setting.effort)) {
      return `${label(agentName)} has invalid effort ${quoted(setting.effort)}. ` +
        `Agent ${quoted(agentName)} allows: ${allowedEfforts(efforts)}.`;
    }
  }
  return undefined;
}

/** Why this agent's subHelper setting is invalid, or undefined when it is absent or valid. Never throws. */
export function subHelperError(agent, agentName) {
  try {
    return validateSubHelper(agent, agentName);
  } catch {
    return `${label(agentName)} could not be read.`;
  }
}

/** The valid { model?, effort? } setting, or undefined when absent/invalid. Never throws. */
export function subHelperSettings(agent, agentName) {
  try {
    if (subHelperError(agent, agentName) !== undefined) return undefined;
    const setting = isPlainObject(agent) && Object.hasOwn(agent, "subHelper") ? agent.subHelper : undefined;
    if (setting === undefined) return undefined;
    return {
      ...(Object.hasOwn(setting, "model") ? { model: setting.model } : {}),
      ...(Object.hasOwn(setting, "effort") ? { effort: setting.effort } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Short list_agents note for an agent with a valid subHelper setting. */
export function subHelperNote(agent, agentName) {
  try {
    const setting = subHelperSettings(agent, agentName);
    if (!setting) return undefined;
    if (setting.model) return `can hand searches to ${setting.model}`;
    return `can hand searches to the same agent at ${setting.effort} effort`;
  } catch {
    return undefined;
  }
}

/**
 * Register delegate_search on one helper connection. The caller (hub-server.js) has already
 * checked the restricted depth-1 workspace conditions, the caller match, that the agent is
 * enabled, and the config setting.
 */
export async function registerDelegateSearch(server, {
  agentName, setting, workspaceRoot, config,
} = {}) {
  const { z } = await import("zod");
  const { HubRefusal, askAgent } = await import("./runner.js");

  const stopping = new AbortController();
  const stop = onShutdown(() => {
    stopping.abort();
    killAllChildren();
  });
  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    previousOnClose?.();
    stop();
  };

  let active = false;
  let calls = 0;
  const error = (text) => ({ isError: true, content: [{ type: "text", text }] });
  const timeoutSec = delegateTimeoutSec(config?.defaultTimeoutSec);

  server.registerTool(
    "delegate_search",
    delegateSearchConfig(z),
    async ({ question }, extra) => {
      if (!question.trim()) return error("The question is empty.");
      if (calls >= DELEGATE_SEARCH_LIMIT) {
        return error("This connection has used all 5 delegate_search searches. Do the search yourself.");
      }
      calls += 1;
      if (active) {
        return error("A delegate_search is already running. Do the search yourself instead of waiting.");
      }
      active = true;
      try {
        const answer = await askAgent(config, agentName, {
          prompt: `${DELEGATE_SEARCH_INSTRUCTION}\n\n${question}`,
          skills: [],
          cwd: workspaceRoot,
          fresh: true,
          model: setting.model,
          effort: setting.effort,
          readOnly: true,
          timeoutSec,
          allowSelfCall: true,
          signal: callSignal(stopping.signal, extra),
        });
        const text = String(answer ?? "");
        return {
          content: [{
            type: "text",
            text: text.length > DELEGATE_SEARCH_MAX_ANSWER
              ? text.slice(0, DELEGATE_SEARCH_MAX_ANSWER)
              : text || "(the helper returned no output)",
          }],
        };
      } catch (err) {
        if (err?.code === "busy") {
          return error("No hub call slot is free right now. Do the search yourself instead of waiting.");
        }
        const prefix = err instanceof HubRefusal ? "" : `agent-hub could not get an answer from ${agentName}: `;
        return error(prefix + (err?.message || "delegate_search failed."));
      } finally {
        active = false;
      }
    },
  );
}
