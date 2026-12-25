import test from "node:test";
import assert from "node:assert/strict";
import { ROLES } from "../harness-hub/protocol.js";
import { damageJson, forRounds } from "../../dev/generated-input.js";
import { ACTION_GATES } from "./action-gates.js";
import {
  APPROVAL_DECISIONS,
  approvalGateError,
  canPromptForApproval,
  evaluateActionGates,
  evaluateDelegationPolicy,
  resolveApproval,
} from "./policy.js";

const RANK = Object.freeze({ allow: 0, confirm: 1, deny: 2 });
const REASON_CODE = Object.freeze({ allow: "policy_allow", confirm: "approval_required", deny: "policy_denied" });

function expectedEditDecision(edit, role) {
  // A merger has to keep the rules for workers as well as its own.
  if (role === "merger") {
    const [own, worker] = [expectedRoleDecision(edit, "merger"), expectedRoleDecision(edit, "implementor")];
    return RANK[own] > RANK[worker] ? own : worker;
  }
  return expectedRoleDecision(edit, role);
}

function expectedRoleDecision(edit, role) {
  const defaultDecision = edit?.default ?? "allow";
  const roleDecision = edit !== undefined && ROLES.includes(role) && edit.roles && typeof edit.roles === "object"
    && !Array.isArray(edit.roles) && Object.hasOwn(edit.roles, role) && edit.roles[role] !== undefined
    ? edit.roles[role]
    : undefined;
  if (roleDecision === undefined) return defaultDecision;
  return RANK[roleDecision] > RANK[defaultDecision] ? roleDecision : defaultDecision;
}

function expectedActionGates(gates, { readOnly = false, approved = false, interactive = false } = {}) {
  if (readOnly === true) return { blocked: [], ask: [] };
  const decision = (name) => gates?.[name] ?? "allow";
  const ask = ACTION_GATES.filter((name) => decision(name) === "confirm");
  const isAllowed = interactive === true && approved === true;
  return {
    blocked: ACTION_GATES.filter((name) => decision(name) === "deny" || (!isAllowed && ask.includes(name))),
    ask,
  };
}

function randomValidConfig(random) {
  const gates = {};
  for (const name of ACTION_GATES) if (random.chance(0.65)) gates[name] = random.pick(APPROVAL_DECISIONS);
  if (random.chance(0.85)) {
    const edit = {};
    if (random.chance(0.8)) edit.default = random.pick(APPROVAL_DECISIONS);
    if (random.chance(0.8)) {
      const roles = {};
      for (const role of ROLES) if (random.chance(0.35)) roles[role] = random.pick(APPROVAL_DECISIONS);
      edit.roles = roles;
    }
    gates.edit = edit;
  }
  return {
    maxDepth: 2,
    jobs: { find: { agent: "gemini", readOnly: true }, implement: { agent: "deepseek" } },
    agents: { fake: { enabled: true, args: ["{mode}", "--json"], modeArgs: { edit: ["--rw"], read: ["--ro"] } } },
    approvalGates: gates,
  };
}

test("a role entry can only tighten the default, and missing policy entries mean allow", () => {
  let checked = 0;
  for (const defaultDecision of [undefined, ...APPROVAL_DECISIONS]) {
    for (const role of ROLES) {
      for (const roleDecision of [undefined, ...APPROVAL_DECISIONS]) {
        const edit = {
          ...(defaultDecision === undefined ? {} : { default: defaultDecision }),
          ...(roleDecision === undefined ? {} : { roles: { [role]: roleDecision } }),
        };
        const config = { approvalGates: { edit } };
        assert.equal(approvalGateError(config), undefined, JSON.stringify(edit));
        const base = defaultDecision ?? "allow";
        const expected = roleDecision === undefined ? base : RANK[roleDecision] > RANK[base] ? roleDecision : base;
        const result = evaluateDelegationPolicy(config, { role, readOnly: false });
        assert.equal(result.decision, expected, JSON.stringify({ defaultDecision, role, roleDecision }));
        assert.equal(result.reasonCode, REASON_CODE[expected]);
        const baseline = evaluateDelegationPolicy({ approvalGates: { edit: defaultDecision === undefined ? {} : { default: defaultDecision } } }, { role, readOnly: false });
        assert.ok(RANK[result.decision] >= RANK[baseline.decision], "a role entry must never loosen the default");
        checked += 1;
      }
    }
  }
  assert.equal(checked, 4 * ROLES.length * 4);

  for (const config of [
    undefined, null, {}, { approvalGates: undefined }, { approvalGates: {} },
    { approvalGates: { edit: undefined } }, { approvalGates: { edit: {} } },
    { approvalGates: { edit: { roles: {} } } },
    { approvalGates: { edit: { default: "allow", roles: undefined } } },
    { approvalGates: { edit: { roles: undefined } } },
    { approvalGates: { edit: { default: undefined, roles: undefined } } },
    { approvalGates: { delete: "deny", network: "confirm", push: "deny" } },
  ]) {
    const result = evaluateDelegationPolicy(config, { role: "implementor", readOnly: false });
    assert.equal(result.decision, "allow", JSON.stringify(config));
    assert.equal(result.reasonCode, "policy_allow", JSON.stringify(config));
  }

  // Forged or unknown role labels use the default and can never reach a role entry.
  for (const roleDecision of APPROVAL_DECISIONS) {
    const roles = Object.fromEntries(ROLES.map((name) => [name, roleDecision]));
    for (const role of ["admin", "__proto__", "constructor", "toString", "hasOwnProperty", "", null, undefined, 0, {}, ["auditor"]]) {
      for (const defaultDecision of [undefined, ...APPROVAL_DECISIONS]) {
        const config = { approvalGates: { edit: { ...(defaultDecision === undefined ? {} : { default: defaultDecision }), roles } } };
        const result = evaluateDelegationPolicy(config, { role, readOnly: false });
        assert.equal(result.decision, defaultDecision ?? "allow", `${String(role)} ${defaultDecision} ${roleDecision}`);
      }
    }
  }
});

test("action gates allow, confirm or deny every combination of the three actions and approval inputs", () => {
  const values = [undefined, ...APPROVAL_DECISIONS];
  let checked = 0;
  for (const del of values) {
    for (const network of values) {
      for (const push of values) {
        const gates = {};
        if (del !== undefined) gates.delete = del;
        if (network !== undefined) gates.network = network;
        if (push !== undefined) gates.push = push;
        const config = { approvalGates: { ...gates, edit: { default: "allow" } } };
        assert.equal(approvalGateError(config), undefined, JSON.stringify(gates));
        for (const readOnly of [true, false, undefined, "true", 1]) {
          for (const interactive of [true, false, undefined, "true", 1]) {
            for (const approved of [true, false, undefined, "true", 1]) {
              const options = { readOnly, interactive, approved };
              const result = evaluateActionGates(config, options);
              assert.deepEqual(result, expectedActionGates(gates, options), JSON.stringify({ gates, options }));
              checked += 1;
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 4 * 4 * 4 * 5 * 5 * 5);
});

test("only plain policy objects are accepted and every other shape fails closed", () => {
  class Sample { constructor() { this.edit = { default: "allow" }; } }
  const nullProtoGates = Object.create(null);
  nullProtoGates.edit = { default: "deny" };
  assert.equal(approvalGateError({ approvalGates: nullProtoGates }), undefined, "null-prototype objects are plain objects");
  assert.equal(evaluateDelegationPolicy({ approvalGates: nullProtoGates }, { role: "implementor", readOnly: false }).decision, "deny");
  const nullProtoRoles = Object.create(null);
  nullProtoRoles.auditor = "deny";
  assert.equal(approvalGateError({ approvalGates: { edit: { default: "allow", roles: nullProtoRoles } } }), undefined);
  assert.equal(evaluateDelegationPolicy({ approvalGates: { edit: { default: "allow", roles: nullProtoRoles } } }, { role: "auditor", readOnly: false }).decision, "deny");

  for (const bad of [new Date(0), new Map(), new Sample(), new Number(1), /x/, () => {}]) {
    for (const [label, config, pattern] of [
      ["gates", { approvalGates: bad }, /^approvalGates in agents\.config\.json must be an object whose only keys are edit, delete, network, push\.$/],
      ["edit", { approvalGates: { edit: bad } }, /^approvalGates\.edit in agents\.config\.json must be an object whose only keys are default and roles\.$/],
      ["roles", { approvalGates: { edit: { default: "allow", roles: bad } } }, /^approvalGates\.edit\.roles in agents\.config\.json must be an object whose keys are helper roles\.$/],
    ]) {
      const message = approvalGateError(config);
      assert.match(message ?? "", pattern, `${label} ${Object.prototype.toString.call(bad)}`);
      const result = evaluateDelegationPolicy(config, { role: "implementor", readOnly: false });
      assert.equal(result.decision, "deny", label);
      assert.equal(result.reasonCode, "invalid_policy", label);
      assert.deepEqual(evaluateActionGates(config), { blocked: [...ACTION_GATES], ask: [] }, label);
      assert.deepEqual([evaluateDelegationPolicy(config, { role: "implementor", readOnly: true }).decision,
        evaluateDelegationPolicy(config, { role: "implementor", readOnly: true }).reasonCode], ["allow", "not_editing"], label);
    }
  }
});

test("damaged policy configurations fail closed, and valid ones follow the independent oracle", async () => {
  const rounds = 300;
  let valid = 0;
  let invalid = 0;
  const roleLabels = [...ROLES, "admin", "__proto__", "constructor", "toString", "", null, undefined, 0, {}, ["auditor"]];
  const effectiveRounds = await forRounds(rounds, (random) => {
    const baseConfig = randomValidConfig(random);
    let config;
    if (random.chance(0.4)) {
      config = { ...baseConfig, approvalGates: damageJson(random, baseConfig.approvalGates) };
      if (random.chance(0.5)) config = damageJson(random, config);
    } else {
      config = damageJson(random, baseConfig);
      if (random.chance(0.4)) config = damageJson(random, config);
    }
    const error = approvalGateError(config);
    const role = random.pick(roleLabels);
    if (error !== undefined) {
      invalid += 1;
      assert.equal(typeof error, "string");
      assert.match(error, /^approvalGates/);
      assert.ok(!/[\r\n]/.test(error), "policy error stays on one line");
      const result = evaluateDelegationPolicy(config, { role, readOnly: false });
      assert.equal(result.decision, "deny", JSON.stringify(config));
      assert.equal(result.reasonCode, "invalid_policy");
      assert.ok(result.reason.startsWith(error), "the reason repeats the validation message");
      assert.match(result.reason, /Editing calls are denied until this is fixed\./);
      const readOnlyResult = evaluateDelegationPolicy(config, { role, readOnly: true });
      assert.deepEqual([readOnlyResult.decision, readOnlyResult.reasonCode], ["allow", "not_editing"]);
      assert.deepEqual(evaluateActionGates(config), { blocked: [...ACTION_GATES], ask: [] });
      const resolved = resolveApproval(result);
      assert.equal(resolved.allowed, false);
      assert.equal(resolved.reasonCode, "invalid_policy");
      return;
    }

    valid += 1;
    const readOnly = random.chance(0.15) ? true : random.chance(0.1) ? undefined : false;
    const input = { role, ...(readOnly === undefined ? {} : { readOnly }) };
    const result = evaluateDelegationPolicy(config, input);
    if (readOnly === true) {
      assert.deepEqual([result.decision, result.reasonCode], ["allow", "not_editing"]);
    } else {
      const gates = config?.approvalGates;
      const expected = expectedEditDecision(gates?.edit, role);
      assert.equal(result.decision, expected, JSON.stringify({ config, role }));
      assert.equal(result.reasonCode, REASON_CODE[expected]);
      const baseline = gates?.edit?.default ?? "allow";
      assert.ok(RANK[result.decision] >= RANK[baseline], "a valid policy never loosens its default");
    }
    const interactive = random.pick([true, false, undefined, "true", 1]);
    const approved = random.pick([true, false, undefined, "true", 1]);
    const actionReadOnly = random.chance(0.15) ? true : false;
    const gatesResult = evaluateActionGates(config, { readOnly: actionReadOnly, interactive, approved });
    assert.deepEqual(gatesResult, expectedActionGates(config?.approvalGates, { readOnly: actionReadOnly, interactive, approved }),
      JSON.stringify({ config, interactive, approved, actionReadOnly }));

    const resolved = resolveApproval({ policy: result, interactive, approved });
    if (result.decision === "deny") {
      assert.equal(resolved.allowed, false);
      assert.equal(resolved.reasonCode, "policy_denied");
    } else if (result.decision === "confirm") {
      const granted = interactive === true && approved === true;
      assert.equal(resolved.allowed, granted);
      assert.equal(resolved.reasonCode, granted ? "approved" : "approval_required");
    } else {
      assert.equal(resolved.allowed, true);
      assert.equal(resolved.reasonCode, "policy_allow");
    }
  });
  assert.ok(valid >= Math.floor(effectiveRounds * 0.1), `only ${valid} of ${effectiveRounds} damaged configurations stayed valid`);
  assert.ok(invalid >= Math.floor(effectiveRounds * 0.1), `only ${invalid} of ${effectiveRounds} damaged configurations were rejected`);
});

test("resolveApproval allows only strict approval and damaged policy objects fail closed", async () => {
  const rounds = 250;
  let resolvedValid = 0;
  let resolvedInvalid = 0;
  const effectiveRounds = await forRounds(rounds, (random) => {
    const basePolicy = random.chance(0.5)
      ? { decision: random.pick(APPROVAL_DECISIONS), reasonCode: random.pick(["policy_allow", "approval_required", "policy_denied"]), reason: "Keep this reason." }
      : { decision: random.pick([...APPROVAL_DECISIONS, "maybe", undefined]), reasonCode: random.pick(["invalid_policy", "weird", undefined]) };
    const policy = random.chance(0.6) ? damageJson(random, basePolicy) : basePolicy;
    const input = { policy };
    if (random.chance(0.7)) input.interactive = random.pick([true, false, "true", 1, 0, null, undefined]);
    if (random.chance(0.7)) input.approved = random.pick([true, false, "true", 1, 0, null, undefined]);
    if (random.chance(0.05)) input.policy = random.pick([undefined, null, "x", [], 42, () => {}]);
    const result = resolveApproval(input);
    assert.equal(typeof result.allowed, "boolean");
    assert.equal(typeof result.reasonCode, "string");
    assert.equal(typeof result.message, "string");
    assert.ok(result.message.length > 0);
    const p = input.policy;
    const decision = p && typeof p === "object" ? p.decision : undefined;
    const invalidCode = p && typeof p === "object" && p.reasonCode === "invalid_policy";
    const validDecision = APPROVAL_DECISIONS.includes(decision);
    const customReason = p && typeof p === "object" && typeof p.reason === "string" ? p.reason : undefined;
    if (!validDecision || invalidCode) {
      resolvedInvalid += 1;
      assert.equal(result.allowed, false);
      assert.equal(result.reasonCode, "invalid_policy");
      assert.equal(result.message, customReason || "Invalid delegation policy; the call is denied.");
    } else if (decision === "deny") {
      resolvedValid += 1;
      assert.equal(result.allowed, false);
      assert.equal(result.reasonCode, "policy_denied");
      assert.equal(result.message, customReason || "The delegation policy denies this call.");
    } else if (decision === "allow") {
      resolvedValid += 1;
      assert.equal(result.allowed, true);
      assert.equal(result.reasonCode, "policy_allow");
      assert.equal(result.message, customReason || "The delegation policy allows this call.");
    } else {
      resolvedValid += 1;
      const granted = input.interactive === true && input.approved === true;
      assert.equal(result.allowed, granted);
      assert.equal(result.reasonCode, granted ? "approved" : "approval_required");
      assert.equal(result.message, granted
        ? "Interactive approval was granted for this editing call."
        : input.interactive === true
          ? "This editing call requires interactive approval, and approval was not granted. It was not run."
          : "This editing call requires interactive approval, but this session is not interactive. It was not run.");
    }
  });
  assert.ok(resolvedValid >= Math.floor(effectiveRounds * 0.1), `only ${resolvedValid} resolved policies were valid`);
  assert.ok(resolvedInvalid >= Math.floor(effectiveRounds * 0.1), `only ${resolvedInvalid} resolved policies were closed`);

  // Explicit checks for the messages and defaults that the random rounds may not hit.
  assert.equal(resolveApproval({ policy: { decision: "confirm", reasonCode: "invalid_policy" }, interactive: true, approved: true }).allowed, false);
  assert.equal(resolveApproval({ policy: { decision: "allow", reason: 123 } }).message, "The delegation policy allows this call.");
  assert.equal(resolveApproval({ policy: { decision: "deny", reason: "" } }).message, "The delegation policy denies this call.");
  assert.equal(resolveApproval({ policy: { decision: "confirm" }, interactive: false, approved: true }).message,
    "This editing call requires interactive approval, but this session is not interactive. It was not run.");
  assert.equal(resolveApproval({ policy: { decision: "confirm" }, interactive: true, approved: false }).message,
    "This editing call requires interactive approval, and approval was not granted. It was not run.");
});

test("approval prompts need all three terminal streams at the top level", () => {
  let checked = 0;
  for (const stdinTTY of [true, false, undefined, "true", 1]) {
    for (const stdoutTTY of [true, false, undefined, "true", 1]) {
      for (const stderrTTY of [true, false, undefined, "true", 1]) {
        for (const depth of [0, 1, -1, "0", undefined]) {
          const input = { stdinTTY, stdoutTTY, stderrTTY, depth };
          const expected = stdinTTY === true && stdoutTTY === true && stderrTTY === true && (depth === 0 || depth === undefined);
          assert.equal(canPromptForApproval(input), expected, JSON.stringify(input));
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 5 ** 4);
  assert.equal(canPromptForApproval(), false);
});

test("non-object caller input never throws and confirm needs both defaults to be false", () => {
  for (const input of [null, undefined, "x", 0, true, [], () => {}]) {
    const denied = evaluateDelegationPolicy({ approvalGates: { edit: { default: "deny" } } }, input);
    assert.equal(denied.decision, "deny", String(input));
    assert.equal(denied.reasonCode, "policy_denied", String(input));
    const allowed = evaluateDelegationPolicy({}, input);
    assert.equal(allowed.decision, "allow", String(input));
    const resolved = resolveApproval(input);
    assert.equal(resolved.allowed, false, String(input));
    assert.equal(resolved.reasonCode, "invalid_policy", String(input));
  }
  const confirm = { decision: "confirm" };
  assert.equal(resolveApproval({ policy: confirm, interactive: true }).allowed, false, "approved defaults to false");
  assert.equal(resolveApproval({ policy: confirm, interactive: true }).reasonCode, "approval_required");
  assert.equal(resolveApproval({ policy: confirm, approved: true }).allowed, false, "interactive defaults to false");
  assert.equal(resolveApproval({ policy: confirm, approved: true }).reasonCode, "approval_required");
});
