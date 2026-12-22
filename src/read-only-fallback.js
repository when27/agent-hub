// Asks another agent when the chosen one cannot answer a read-only question. Off unless `readOnlyFallback` in
// agents.config.json names the replacements, because each agent has its own provider, plan and costs:
//   "readOnlyFallback": { "antigravity": [{ "agent": "codex", "effort": "high" }] }
// Editing calls never move to another agent: the first one may have changed files already.
import { readOnlyFallbackError } from "./config.js";
import { normalizeRoleOverride } from "./pipeline/presets.js";
import { AgentFailure, askAgent, inheritedReadOnly } from "./runner.js";

const REFUSED = { not_installed: "it is not installed", disabled: "it is disabled" };
// A bare number is not enough: error output can also name line 429 of a file.
const httpStatus = (codes) => `\\b(?:http|status|code|error)(?: code)?\\W{0,3}(?:${codes})\\b`;
const USED_UP = "exceeded|exhausted|reached|insufficient|out of|limit";
const REASONS = [
  [new RegExp(`${httpStatus("429")}|too many requests|rate.?limit|usage limit|resource.?exhausted|budget cap`
    + `|(?:${USED_UP})[^\\n]{0,40}quota\\b|\\bquota[^\\n]{0,40}(?:${USED_UP})`, "i"), "its usage limit is reached"],
  [new RegExp(`${httpStatus("502|503|529")}|overloaded|at capacity|(?:temporarily|service) unavailable`, "i"), "its service is overloaded"],
  [new RegExp(`${httpStatus("401")}|not (?:logged|signed) in|please (?:log|sign) ?in|authentication (?:failed|required|error)`, "i"), "it is not signed in"],
];

/**
 * Why the agent itself is unavailable, or undefined for anything else: a wrong request, a refused approval, a
 * timeout, a cancelled call or an error in the agent's work. Only an agent's own error text is searched.
 */
export function unavailableReason(error) {
  if (Object.hasOwn(REFUSED, error?.code ?? "")) return REFUSED[error.code];
  if (!(error instanceof AgentFailure) || error.wasStopped) return undefined;
  return REASONS.find(([pattern]) => pattern.test(error.message))?.[1];
}

/**
 * askAgent, and for a read-only call the configured replacements in order while the agents are unavailable. Any other
 * failure ends the search. The answer says who gave it. When nobody can, the first error is the one reported.
 */
export async function askWithFallback(config, agentName, options = {}, ask = askAgent) {
  try {
    return await ask(config, agentName, options);
  } catch (error) {
    const reason = unavailableReason(error);
    const readOnly = options.readOnly || inheritedReadOnly() || config.agents?.[agentName]?.provider === "gemini";
    // A session belongs to its agent, so the question would arrive without its conversation.
    if (!reason || !readOnly || options.sessionId || options.signal?.aborted) throw error;
    const problem = readOnlyFallbackError(config);
    if (problem) throw new Error(`${error.message}\n${problem}`);
    const failures = [];
    for (const entry of config.readOnlyFallback?.[agentName] ?? []) {
      const { agent, model, effort, alibaba, provider, profile } = normalizeRoleOverride(entry);
      const api = config.agents[agent].provider === "gemini";
      try {
        const answer = await ask(config, agent, {
          ...options, model, effort, alibaba, provider, profile, fresh: true, readOnly: true,
          skills: api ? undefined : options.skills,
        });
        return `[agent-hub fallback] ${agentName} could not answer because ${reason}. This answer is from ${agent}.\n\n${answer}`;
      } catch (failure) {
        if (options.signal?.aborted) throw failure;
        const why = failure?.code === "self_call" ? "it is the one asking" : unavailableReason(failure);
        failures.push(`${agent}: ${why ?? String(failure.message).split("\n")[0].slice(0, 200)}`);
        if (!why) break;
      }
    }
    if (failures.length === 0) throw error;
    throw new Error(`${error.message}\nThe fallback agents could not answer either. ${failures.join("; ")}`);
  }
}
