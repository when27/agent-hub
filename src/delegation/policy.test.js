import test from "node:test";
import assert from "node:assert/strict";
import { ROLES } from "../harness-hub/protocol.js";
import {
  APPROVAL_DECISIONS,
  approvalGateError,
  canPromptForApproval,
  evaluateDelegationPolicy,
  resolveApproval,
} from "./policy.js";

const evaluateEdit = (gates, role = "implementor", readOnly = false) =>
  evaluateDelegationPolicy(gates === undefined ? {} : { approvalGates: gates }, {
    role,
    readOnly,
    caller: "claude",
    agent: "codex",
  });

test("absent, empty or edit-less approvalGates preserve the existing allow behavior", () => {
  assert.deepEqual(APPROVAL_DECISIONS, ["allow", "confirm", "deny"]);
  for (const config of [
    undefined,
    null,
    {},
    { approvalGates: undefined },
    { approvalGates: {} },
    { approvalGates: { edit: undefined } },
    { approvalGates: { edit: {} } },
    { approvalGates: { edit: { roles: {} } } },
    { approvalGates: { edit: { default: undefined, roles: { auditor: undefined } } } },
  ]) {
    assert.equal(approvalGateError(config), undefined, JSON.stringify(config));
    const result = evaluateDelegationPolicy(config, { role: "implementor", readOnly: false, caller: "claude", agent: "codex" });
    assert.equal(result.decision, "allow", JSON.stringify(config));
    assert.equal(result.reasonCode, "policy_allow", JSON.stringify(config));
    assert.equal(typeof result.reason, "string");
    assert.match(result.reason, /allowed/i);
  }
});

test("default allow, confirm and deny each produce their structured decision", () => {
  for (const [value, decision, reasonCode] of [
    ["allow", "allow", "policy_allow"],
    ["confirm", "confirm", "approval_required"],
    ["deny", "deny", "policy_denied"],
  ]) {
    const result = evaluateEdit({ edit: { default: value } }, "auditor");
    assert.deepEqual(Object.keys(result).sort(), ["decision", "reason", "reasonCode"]);
    assert.equal(result.decision, decision, value);
    assert.equal(result.reasonCode, reasonCode, value);
    assert.equal(typeof result.reason, "string");
    assert.ok(result.reason.length > 0);
    assert.doesNotMatch(result.reason, /[\r\n]/);
  }
  assert.equal(approvalGateError({ approvalGates: { edit: { default: "confirm" } } }), undefined);
  assert.equal(approvalGateError({ approvalGates: { edit: { default: "deny", roles: { auditor: "confirm" } } } }), undefined);
});

test("role entries tighten the default; missing roles use the default", () => {
  const tightenFromAllow = { edit: { default: "allow", roles: { auditor: "confirm", "test-writer": "deny" } } };
  assert.equal(evaluateEdit(tightenFromAllow, "auditor").decision, "confirm");
  assert.equal(evaluateEdit(tightenFromAllow, "test-writer").decision, "deny");
  assert.equal(evaluateEdit(tightenFromAllow, "implementor").decision, "allow");
  assert.equal(evaluateEdit(tightenFromAllow, "reader").decision, "allow");
  assert.equal(evaluateEdit({ edit: { roles: { auditor: "confirm" } } }, "auditor").decision, "confirm", "missing default means allow");
  assert.equal(evaluateEdit({ edit: { roles: { auditor: "confirm" } } }, "reader").decision, "allow", "missing role uses default");

  // A role entry can add restriction beyond an explicit allow default, including for every role.
  for (const role of ROLES) {
    const result = evaluateEdit({ edit: { default: "allow", roles: { [role]: "deny" } } }, role);
    assert.equal(result.decision, "deny", role);
    assert.equal(result.reasonCode, "policy_denied", role);
  }
});

test("a rule for workers holds for the merger too, and an own rule can only be stricter", () => {
  const decide = (roles, role = "merger") => evaluateEdit({ edit: { roles } }, role).decision;
  assert.equal(decide({ implementor: "deny" }), "deny");
  assert.equal(decide({ implementor: "deny", merger: "allow" }), "deny");
  assert.equal(decide({ implementor: "confirm", merger: "deny" }), "deny");
  assert.equal(decide({ implementor: "allow", merger: "confirm" }), "confirm");
  assert.equal(decide({ auditor: "deny" }), "allow");
  assert.equal(decide({ merger: "deny" }, "implementor"), "allow", "not the other way round");
  assert.equal(evaluateEdit({ edit: { default: "deny", roles: { implementor: "allow" } } }, "merger").decision, "deny");
});

test("role entries can never loosen a global confirm or deny", () => {
  for (const role of ROLES) {
    const globalConfirm = evaluateEdit({ edit: { default: "confirm", roles: { [role]: "allow" } } }, role);
    assert.equal(globalConfirm.decision, "confirm", role);
    assert.equal(globalConfirm.reasonCode, "approval_required", role);
    const globalDenyAllow = evaluateEdit({ edit: { default: "deny", roles: { [role]: "allow" } } }, role);
    assert.equal(globalDenyAllow.decision, "deny", role);
    assert.equal(globalDenyAllow.reasonCode, "policy_denied", role);
    const globalDenyConfirm = evaluateEdit({ edit: { default: "deny", roles: { [role]: "confirm" } } }, role);
    assert.equal(globalDenyConfirm.decision, "deny", role);
  }
  assert.equal(evaluateEdit({ edit: { default: "confirm", roles: { auditor: "deny" } } }, "auditor").decision, "deny");
  assert.equal(evaluateEdit({ edit: { default: "confirm", roles: { auditor: "deny" } } }, "reader").decision, "confirm");
  assert.equal(evaluateEdit({ edit: { default: "deny", roles: { auditor: "confirm" } } }, "auditor").decision, "deny");
});

test("caller-controlled or forged role labels never bypass the global restriction", () => {
  const gates = { edit: { default: "deny", roles: { auditor: "allow" } } };
  for (const role of ["admin", "__proto__", "constructor", "toString", "hasOwnProperty", "", null, undefined, 0, {}, ["auditor"]]) {
    const result = evaluateEdit(gates, role);
    assert.equal(result.decision, "deny", `forged role ${String(role)}`);
    assert.equal(result.reasonCode, "policy_denied", `forged role ${String(role)}`);
  }
  for (const role of ["admin", "__proto__", "toString", "", null, undefined]) {
    assert.equal(evaluateEdit({ edit: { default: "confirm", roles: { auditor: "allow" } } }, role).decision, "confirm");
  }
  // A JSON "__proto__" role key is an unknown role and invalidates the policy, not a prototype grant.
  const protoConfig = { approvalGates: JSON.parse('{"edit":{"default":"allow","roles":{"__proto__":"allow"}}}') };
  assert.match(approvalGateError(protoConfig), /unknown role entry/);
  const result = evaluateDelegationPolicy(protoConfig, { role: "__proto__", readOnly: false });
  assert.equal(result.decision, "deny");
  assert.equal(result.reasonCode, "invalid_policy");
  // Caller and agent metadata are not policy inputs.
  const byCaller = evaluateDelegationPolicy({ approvalGates: gates }, { role: "reader", readOnly: false, caller: "auditor", agent: "auditor" });
  assert.equal(byCaller.decision, "deny");
});

test("malformed or unknown policy keys fail closed for editing calls without throwing", () => {
  const badSettings = [
    null, [], "confirm", 5, true,
    { edit: null }, { edit: [] }, { edit: "deny" }, { edit: 1 },
    { network: { default: "deny" } },
    { edit: { default: "allow" }, extra: true },
    { edit: { default: "Confirm" } },
    { edit: { default: "ALLOW" } },
    { edit: { default: "" } },
    { edit: { default: null } },
    { edit: { default: 1 } },
    { edit: { default: "allow", extra: 1 } },
    { edit: { default: "allow", roles: null } },
    { edit: { default: "allow", roles: [] } },
    { edit: { default: "allow", roles: "auditor" } },
    { edit: { default: "allow", roles: { admin: "deny" } } },
    { edit: { default: "allow", roles: { "test_writer": "deny" } } },
    { edit: { default: "allow", roles: { auditor: "maybe" } } },
    { edit: { default: "allow", roles: { auditor: 1 } } },
    { edit: { default: "allow", roles: { auditor: null } } },
    { edit: { default: "allow", roles: { auditor: "Allow" } } },
  ];
  for (const gates of badSettings) {
    const config = { approvalGates: gates };
    const message = approvalGateError(config);
    assert.equal(typeof message, "string", JSON.stringify(gates));
    assert.match(message, /^approvalGates/, JSON.stringify(gates));
    assert.ok(!/[\r\n]/.test(message), "policy error stays on one line");
    const result = evaluateDelegationPolicy(config, { role: "implementor", readOnly: false });
    assert.equal(result.decision, "deny", JSON.stringify(gates));
    assert.equal(result.reasonCode, "invalid_policy", JSON.stringify(gates));
    assert.match(result.reason, /Editing calls are denied until this is fixed\./);
    assert.doesNotMatch(result.reason, /[\r\n]/);
  }
  // Unknown keys and malformed values are described by field only; their contents are not echoed.
  const huge = "x".repeat(200);
  const message = approvalGateError({ approvalGates: { [huge]: {} } });
  assert.match(message, /unknown key\. Allowed keys: edit/);
  assert.equal(message.includes("xxxx"), false);
  const newline = approvalGateError({ approvalGates: { "bad\nkey": {} } });
  assert.ok(!/[\r\n]/.test(newline));
  for (const secret of ["example.invalid/private-path", "sk-sensitive-value", "C:\\private\\route"]) {
    for (const config of [
      { approvalGates: { edit: { default: secret } } },
      { approvalGates: { edit: { default: "allow", roles: { implementor: secret } } } },
    ]) {
      const diagnostic = approvalGateError(config);
      assert.equal(typeof diagnostic, "string");
      assert.equal(diagnostic.includes(secret), false, "invalid policy values are never echoed");
      const decision = evaluateDelegationPolicy(config, { role: "implementor", readOnly: false });
      assert.equal(decision.reasonCode, "invalid_policy");
      assert.equal(decision.reason.includes(secret), false);
    }
  }
  // A throwing getter is invalid, not an uncaught error, and its message is not echoed.
  const throwing = { get approvalGates() { throw new Error("do-not-echo-this"); } };
  assert.equal(approvalGateError(throwing), "approvalGates in agents.config.json could not be read.");
  const result = evaluateDelegationPolicy(throwing, { role: "implementor", readOnly: false });
  assert.equal(result.decision, "deny");
  assert.equal(result.reasonCode, "invalid_policy");
  assert.doesNotMatch(result.reason, /do-not-echo-this/);
});

test("read-only and API calls are never gated, even by a deny or invalid policy", () => {
  for (const config of [
    {},
    { approvalGates: { edit: { default: "deny" } } },
    { approvalGates: { edit: { default: "confirm" } } },
    { approvalGates: { edit: { default: "not-a-decision" } } },
    { approvalGates: "broken" },
  ]) {
    const result = evaluateDelegationPolicy(config, {
      role: "auditor",
      readOnly: true,
      caller: "claude",
      agent: "gemini",
    });
    assert.equal(result.decision, "allow", JSON.stringify(config));
    assert.equal(result.reasonCode, "not_editing", JSON.stringify(config));
    assert.equal(typeof result.reason, "string");
  }
  // Only strict true is read-only; a missing readOnly flag must not bypass an edit gate.
  assert.equal(evaluateDelegationPolicy({ approvalGates: { edit: { default: "deny" } } }, { role: "implementor" }).decision, "deny");
  assert.equal(evaluateDelegationPolicy({ approvalGates: { edit: { default: "deny" } } }, { role: "implementor", readOnly: undefined }).decision, "deny");
});

test("resolveApproval turns policy decisions into execution decisions", () => {
  const allow = evaluateEdit({ edit: { default: "allow" } });
  const allowed = resolveApproval({ policy: allow });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reasonCode, "policy_allow");
  assert.equal(typeof allowed.message, "string");
  assert.equal(resolveApproval({ policy: allow, interactive: false, approved: false }).allowed, true);

  const deny = evaluateEdit({ edit: { default: "deny" } });
  for (const input of [
    { policy: deny },
    { policy: deny, interactive: true, approved: true },
    { policy: deny, interactive: true, approved: "true" },
  ]) {
    const denied = resolveApproval(input);
    assert.equal(denied.allowed, false);
    assert.equal(denied.reasonCode, "policy_denied");
    assert.match(denied.message, /denied/i);
  }

  const invalid = evaluateEdit({ edit: { default: "sometimes" } });
  assert.equal(invalid.decision, "deny");
  assert.equal(invalid.reasonCode, "invalid_policy");
  for (const input of [
    { policy: invalid },
    { policy: invalid, interactive: true, approved: true },
    { policy: undefined, interactive: true, approved: true },
    { policy: null },
    { policy: {} },
    { policy: { decision: "maybe" } },
    { policy: { decision: "confirm", reasonCode: "invalid_policy" }, interactive: true, approved: true },
    { policy: { decision: "allow", reasonCode: "invalid_policy" }, interactive: true, approved: true },
    {},
  ]) {
    const result = resolveApproval(input);
    assert.equal(result.allowed, false, JSON.stringify(input));
    assert.equal(result.reasonCode, "invalid_policy", JSON.stringify(input));
    assert.equal(typeof result.message, "string");
  }
  assert.equal(resolveApproval().allowed, false);
});

test("confirm needs both interactive and approved to be strict true booleans", () => {
  const confirm = evaluateEdit({ edit: { default: "confirm" } });
  assert.equal(confirm.decision, "confirm");
  assert.equal(confirm.reasonCode, "approval_required");
  const refused = [
    { policy: confirm },
    { policy: confirm, interactive: false, approved: false },
    { policy: confirm, interactive: false, approved: true },
    { policy: confirm, interactive: true, approved: false },
    { policy: confirm, interactive: true, approved: "true" },
    { policy: confirm, interactive: true, approved: 1 },
    { policy: confirm, interactive: true, approved: {} },
    { policy: confirm, interactive: "true", approved: true },
    { policy: confirm, interactive: 1, approved: true },
  ];
  for (const input of refused) {
    const result = resolveApproval(input);
    assert.equal(result.allowed, false, JSON.stringify(input));
    assert.equal(result.reasonCode, "approval_required", JSON.stringify(input));
    assert.equal(typeof result.message, "string");
    assert.doesNotMatch(result.message, /do-not-echo|https?:\/\//);
  }
  const granted = resolveApproval({ policy: confirm, interactive: true, approved: true });
  assert.equal(granted.allowed, true);
  assert.equal(granted.reasonCode, "approved");
  assert.equal(typeof granted.message, "string");
  // A policy object, not caller text, decides: a confirm cannot be satisfied by a forged reason.
  const forged = resolveApproval({ policy: { decision: "confirm", reason: "approved by preset" }, interactive: false, approved: true });
  assert.equal(forged.allowed, false);
  assert.equal(forged.reasonCode, "approval_required");
});

test("interactive approval requires a top-level CLI with stdin, stdout and stderr on a terminal", () => {
  assert.equal(canPromptForApproval({ stdinTTY: true, stdoutTTY: true, stderrTTY: true, depth: 0 }), true);
  for (const input of [
    { stdinTTY: true, stdoutTTY: false, stderrTTY: true, depth: 0 },
    { stdinTTY: true, stdoutTTY: true, stderrTTY: false, depth: 0 },
    { stdinTTY: false, stdoutTTY: true, stderrTTY: true, depth: 0 },
    { stdinTTY: true, stdoutTTY: true, stderrTTY: true, depth: 1 },
    { stdinTTY: "true", stdoutTTY: true, stderrTTY: true, depth: 0 },
    {},
  ]) {
    assert.equal(canPromptForApproval(input), false, JSON.stringify(input));
  }
});
