// Configurable approval gates for the hub delegation boundary.
// Only editing calls (readOnly !== true) are gated. Read-only and API calls are unaffected by
// approvalGates, including when the setting is malformed. The setting is trusted config from
// agents.config.json; role labels supplied by callers can only tighten a rule, never loosen it.
// `edit` decides about the whole call. The action gates decide what the helper may do in it: see action-gates.js.
import { ROLES } from "../harness-hub/protocol.js";
import { ACTION_GATES } from "./action-gates.js";

export const APPROVAL_DECISIONS = Object.freeze(["allow", "confirm", "deny"]);

const GATE_KEYS = Object.freeze(["edit", ...ACTION_GATES]);
const EDIT_KEYS = Object.freeze(["default", "roles"]);
const RESTRICTION_RANK = Object.freeze({ allow: 0, confirm: 1, deny: 2 });
const ROLE_SET = new Set(ROLES);
/** A merger does the work of a worker, so every rule for workers holds for it as well. */
const ALSO_RULED_AS = Object.freeze({ merger: "implementor" });

const REASONS = Object.freeze({
  allow: "Editing calls are allowed by the delegation policy.",
  confirm: "This editing call requires approval before it can run.",
  deny: "This editing call is denied by the delegation policy.",
  notEditing: "Read-only and API calls are not subject to editing approval gates.",
});

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function allowedDecisions() {
  return APPROVAL_DECISIONS.map((value) => `"${value}"`).join(", ");
}

function validateApprovalGates(config) {
  const gates = config?.approvalGates;
  if (gates === undefined) return undefined;
  if (!isPlainObject(gates)) {
    return `approvalGates in agents.config.json must be an object whose only keys are ${GATE_KEYS.join(", ")}.`;
  }
  const unknownGate = Object.keys(gates).find((key) => !GATE_KEYS.includes(key));
  if (unknownGate !== undefined) {
    return `approvalGates in agents.config.json has an unknown key. Allowed keys: ${GATE_KEYS.join(", ")}.`;
  }
  for (const name of ACTION_GATES) {
    if (gates[name] !== undefined && !APPROVAL_DECISIONS.includes(gates[name])) {
      return `approvalGates.${name} in agents.config.json has an invalid value. Use ${allowedDecisions()}.`;
    }
  }
  if (!Object.hasOwn(gates, "edit") || gates.edit === undefined) return undefined;
  const edit = gates.edit;
  if (!isPlainObject(edit)) {
    return "approvalGates.edit in agents.config.json must be an object whose only keys are default and roles.";
  }
  const unknownEdit = Object.keys(edit).find((key) => !EDIT_KEYS.includes(key));
  if (unknownEdit !== undefined) {
    return "approvalGates.edit in agents.config.json has an unknown key. Allowed keys: default, roles.";
  }
  if (Object.hasOwn(edit, "default") && edit.default !== undefined && !APPROVAL_DECISIONS.includes(edit.default)) {
    return `approvalGates.edit.default in agents.config.json has an invalid value. Use ${allowedDecisions()}.`;
  }
  if (Object.hasOwn(edit, "roles") && edit.roles !== undefined) {
    const roles = edit.roles;
    if (!isPlainObject(roles)) {
      return "approvalGates.edit.roles in agents.config.json must be an object whose keys are helper roles.";
    }
    for (const role of Object.keys(roles)) {
      if (!ROLE_SET.has(role)) {
        return `approvalGates.edit.roles in agents.config.json has an unknown role entry. Allowed roles: ${ROLES.join(", ")}.`;
      }
      if (roles[role] !== undefined && !APPROVAL_DECISIONS.includes(roles[role])) {
        return `approvalGates.edit.roles.${role} in agents.config.json has an invalid value. Use ${allowedDecisions()}.`;
      }
    }
  }
  return undefined;
}

/**
 * Why approvalGates is invalid, or undefined when it is missing or valid. Never throws.
 * Any unknown key or bad value fails closed for editing calls: the whole setting is invalid.
 */
export function approvalGateError(config) {
  try {
    return validateApprovalGates(config);
  } catch {
    return "approvalGates in agents.config.json could not be read.";
  }
}

/**
 * Policy decision for one delegation attempt.
 * `readOnly` true means read-only/API (never gated). Any other value is treated as an editing
 * call so a missing flag fails closed. `role` is a caller-controlled label: an unknown label is
 * ignored, and the entries of a known label are combined with the default by keeping the most
 * restrictive decision (allow < confirm < deny).
 */
export function evaluateDelegationPolicy(config, input = {}) {
  const { role, readOnly } = input && typeof input === "object" ? input : {};
  if (readOnly === true) {
    return { decision: "allow", reasonCode: "not_editing", reason: REASONS.notEditing };
  }
  const invalid = approvalGateError(config);
  if (invalid !== undefined) {
    return {
      decision: "deny",
      reasonCode: "invalid_policy",
      reason: `${invalid} Editing calls are denied until this is fixed.`,
    };
  }
  const edit = config?.approvalGates?.edit;
  if (edit === undefined) {
    return { decision: "allow", reasonCode: "policy_allow", reason: REASONS.allow };
  }
  const names = ROLE_SET.has(role) ? [role, ALSO_RULED_AS[role]] : [];
  const roles = edit.roles ?? {};
  const rules = names.filter((name) => Object.hasOwn(roles, name)).map((name) => roles[name]);
  const effective = [edit.default, ...rules].filter((rule) => rule !== undefined)
    .reduce((strictest, rule) => (RESTRICTION_RANK[rule] > RESTRICTION_RANK[strictest] ? rule : strictest), "allow");
  if (effective === "confirm") {
    return { decision: "confirm", reasonCode: "approval_required", reason: REASONS.confirm };
  }
  if (effective === "deny") {
    return { decision: "deny", reasonCode: "policy_denied", reason: REASONS.deny };
  }
  return { decision: "allow", reasonCode: "policy_allow", reason: REASONS.allow };
}

/**
 * Which actions an editing call must keep from its helper. `ask` lists those a person at the terminal could still
 * allow: without that approval they are blocked too, so an unattended call never does more than the settings say.
 */
export function evaluateActionGates(config, { readOnly = false, approved = false, interactive = false } = {}) {
  if (readOnly === true) return { blocked: [], ask: [] };
  if (approvalGateError(config) !== undefined) return { blocked: [...ACTION_GATES], ask: [] };
  const decision = (name) => config?.approvalGates?.[name] ?? "allow";
  const ask = ACTION_GATES.filter((name) => decision(name) === "confirm");
  const isAllowed = interactive === true && approved === true;
  return {
    blocked: ACTION_GATES.filter((name) => decision(name) === "deny" || (!isAllowed && ask.includes(name))),
    ask,
  };
}

/**
 * Turn a policy decision into an execution decision. A `confirm` decision needs both
 * `interactive === true` and `approved === true`; truthy strings or numbers do not count.
 * Approval comes only from the trusted host/UI, never from a prompt, preset or handoff.
 */
export function resolveApproval(input = {}) {
  const { policy, interactive = false, approved = false } = input && typeof input === "object" ? input : {};
  const decision = policy && typeof policy === "object" ? policy.decision : undefined;
  const reason = policy && typeof policy === "object" && typeof policy.reason === "string" ? policy.reason : undefined;
  if (!APPROVAL_DECISIONS.includes(decision) || policy?.reasonCode === "invalid_policy") {
    return {
      allowed: false,
      reasonCode: "invalid_policy",
      message: reason || "Invalid delegation policy; the call is denied.",
    };
  }
  if (decision === "deny") {
    return {
      allowed: false,
      reasonCode: "policy_denied",
      message: reason || "The delegation policy denies this call.",
    };
  }
  if (decision === "allow") {
    return {
      allowed: true,
      reasonCode: "policy_allow",
      message: reason || "The delegation policy allows this call.",
    };
  }
  if (interactive === true && approved === true) {
    return {
      allowed: true,
      reasonCode: "approved",
      message: "Interactive approval was granted for this editing call.",
    };
  }
  return {
    allowed: false,
    reasonCode: "approval_required",
    message: interactive === true
      ? "This editing call requires interactive approval, and approval was not granted. It was not run."
      : "This editing call requires interactive approval, but this session is not interactive. It was not run.",
  };
}

/** Only a top-level CLI with all three standard streams attached to a terminal may ask for approval. */
export function canPromptForApproval({ stdinTTY = false, stdoutTTY = false, stderrTTY = false, depth = 0 } = {}) {
  return stdinTTY === true && stdoutTTY === true && stderrTTY === true && depth === 0;
}
