// Pure delegation rules shared by the runner and the side-effect-free dry run. Each rule throws
// the caller's refusal class, so both report exactly the same message.
import { modelAliasEntries, sameAgentName } from "../config.js";

/**
 * The agent as this call runs it. alibaba: true layers the agent's "alibaba" block (model, efforts, args,
 * effortArgs) over it; false or omitted keeps the native route. Alibaba calls always run one-shot.
 */
export function routedAgent(agent, alibaba, Refusal) {
  if (alibaba !== undefined && typeof alibaba !== "boolean") throw new Refusal("alibaba must be true or false.");
  if (!alibaba) return agent;
  if (!agent.alibaba) throw new Refusal(`${agent.title || "This agent"} has no alibaba option.`);
  return { ...agent, ...agent.alibaba, oneShot: true };
}

/** An agent calls itself only when the hub's own sub-helper asks for it: one level deep and without editing. */
export function checkSelfCall({ agentName, caller, allowSelfCall, depth, readOnlyCall }, Refusal) {
  if (allowSelfCall !== undefined && typeof allowSelfCall !== "boolean") {
    throw new Refusal("allowSelfCall must be true or false.");
  }
  const isSelf = sameAgentName(agentName, caller);
  if (allowSelfCall === true) {
    if (!isSelf) throw new Refusal("Self-delegation can only call the same agent.");
    if (depth !== 1) throw new Refusal("Self-delegation is only allowed from a depth-1 helper.");
    if (!readOnlyCall) throw new Refusal("Self-delegation is only allowed for read-only calls.");
  } else if (isSelf) {
    throw new Refusal(`${agentName} cannot call itself through the hub.`, "self_call");
  }
}

/** The model this call runs: a configured short alias resolves to its full ID; other IDs pass through. */
export function resolveModel(agent, model) {
  if (!model) return model;
  const match = modelAliasEntries(agent).find((entry) => entry.alias === model);
  return match ? match.id : model;
}

/**
 * The reasoning effort for this call: the caller's choice, else the agent's configured default,
 * else none (the CLI's own default). Only values listed in the agent's efforts are passed on, so
 * nothing a caller sends ends up as a free-form CLI argument.
 */
export function effortFor(agent, agentName, requested, Refusal) {
  const chosen = requested || agent.effort;
  if (!chosen) return undefined;
  const title = agent.title || agentName;
  if (!Array.isArray(agent.effortArgs) || !agent.effortArgs.length || !agent.args?.includes("{effort}")) {
    // Without {effort} in args a one-shot call would drop the flag while the log claims the effort.
    throw new Refusal(`${title} has no effort setting in agents.config.json (needs effortArgs, efforts and {effort} in args).`);
  }
  const allowed = Array.isArray(agent.efforts) ? agent.efforts : [];
  if (!allowed.includes(chosen)) {
    throw new Refusal(`${title} does not take effort "${chosen}". Choose one of: ${allowed.join(", ") || "none configured"}.`);
  }
  return chosen;
}

/**
 * Skills preloaded for a CLI helper: the config's floor for this mode (helperSkills.edit or
 * helperSkills.read), then the caller's picks. The floor keeps a skill an editing helper almost
 * always needs from depending on the caller remembering it.
 */
export function helperSkillNames(config, readOnly, selected, Refusal) {
  const floors = config.helperSkills ?? {};
  const shape = "helperSkills in agents.config.json must be an object whose only keys are edit and read, each an array of skill names.";
  // A typo such as "edits" would otherwise drop the floor without a word.
  if (typeof floors !== "object" || Array.isArray(floors) || floors === null
      || Object.keys(floors).some((key) => !["edit", "read"].includes(key))
      || Object.values(floors).some((names) => !Array.isArray(names))) {
    throw new Refusal(shape);
  }
  return [...new Set([...(floors[readOnly ? "read" : "edit"] ?? []), ...(selected ?? [])])];
}

/** The effort of a saved DSH route: it must be declared by that model. */
export function routeEffortFor(efforts, providerId, modelId, requested, Refusal) {
  if (requested === undefined || efforts.includes(requested)) return requested;
  const shown = typeof requested === "string" ? requested : String(requested).slice(0, 64);
  throw new Refusal(
    `Saved DSH model "${providerId}/${modelId}" does not declare effort ${JSON.stringify(shown)}. ` +
    (efforts.length ? `Choose one of: ${efforts.join(", ")}.` : "Omit effort."),
  );
}
