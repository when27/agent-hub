import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubRefusal, askAgent } from "../runner.js";
import {
  DelegationError,
  DelegationRefusal,
  MAX_TIMEOUT_SEC,
  PREVIEW_ADVISORY,
  estimateDelegation,
  formatDelegationPreview,
  prepareDelegation,
  publicPreview,
} from "./prepare.js";

const root = mkdtempSync(join(tmpdir(), "hub-delegation-"));
const work = join(root, "work");
mkdirSync(work, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const PROMPT_MARKER = "PROMPT-ONLY-MARKER-7f3a";

function makeAgent(extra = {}) {
  return {
    enabled: true,
    command: "hubfake",
    promptVia: "stdin",
    args: ["{mode}", "--json"],
    modeArgs: { edit: ["--rw"], read: ["--ro"] },
    ...extra,
  };
}

function makeConfig(agents = { fake: makeAgent() }, extra = {}) {
  return {
    maxDepth: 2,
    maxInFlight: 50,
    defaultTimeoutSec: 30,
    maxOutputChars: 60000,
    editLocks: true,
    includeSharedSkills: false,
    agents,
    ...extra,
  };
}

function baseOptions(overrides = {}) {
  return {
    prompt: "do the task",
    cwd: work,
    caller: "claude",
    depth: 0,
    inheritedReadOnly: false,
    ...overrides,
  };
}

function makeEnv(overrides = {}) {
  const log = [];
  const env = {
    commandExists(command) { log.push(["commandExists", command]); return true; },
    realpath(path) { log.push(["realpath", path]); return path; },
    resolveDshRoute: async (selector) => {
      log.push(["resolveDshRoute", selector]);
      return { ok: false, message: "No saved DSH route in test." };
    },
    indexedSkills() { log.push(["indexedSkills"]); return ["programming-principles", "testing"]; },
    coreRules() { log.push(["coreRules"]); return ""; },
    now() { log.push(["now"]); return 1700000000123; },
    ...overrides,
  };
  return { env, log };
}

async function refusal(promise, pattern) {
  let caught;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, "expected a DelegationRefusal but the call resolved");
  assert.ok(caught instanceof DelegationRefusal, `expected DelegationRefusal, got ${caught?.name}: ${caught?.message}`);
  assert.equal(caught.name, "DelegationRefusal");
  assert.equal(typeof caught.message, "string");
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

test("dry-run rejects regular files as cwd and unsupported Gemini models", async () => {
  const notFolder = join(root, "not-a-folder.txt");
  writeFileSync(notFolder, "not a directory");
  const cfg = makeConfig();
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ cwd: notFolder }), makeEnv().env),
    /is not a directory\. Pass an existing folder as cwd\.$/,
  );
  const apiConfig = makeConfig({
    gemini: { enabled: true, provider: "gemini", model: "not-supported" },
  });
  await refusal(
    prepareDelegation(apiConfig, "gemini", baseOptions({}), makeEnv().env),
    /Gemini reader model "not-supported" is not supported/,
  );
  const validApi = makeConfig({
    gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite" },
  });
  const allowed = await prepareDelegation(validApi, "gemini", baseOptions({}), makeEnv().env);
  assert.equal(publicPreview(allowed).ready, true);
});

test("the production default command check is filesystem-only and resolves an executable by path", async () => {
  const name = process.platform === "win32" ? "pure-fake-cli.exe" : "pure-fake-cli";
  const executable = join(root, name);
  writeFileSync(executable, "file contents are not executed by preparation");
  try { chmodSync(executable, 0o755); } catch { /* Windows has no executable bit */ }
  const cfg = makeConfig({ fake: makeAgent({ command: executable }) });
  const env = {
    env: { ...process.env, PATH: "", PATHEXT: ".EXE;.CMD" },
    realpath: (path) => path,
    resolveDshRoute: async () => ({ ok: false, message: "No saved DSH route in test." }),
    indexedSkills: () => [],
    coreRules: () => "",
  };
  const decision = await prepareDelegation(cfg, "fake", baseOptions({}), env);
  assert.equal(publicPreview(decision).agent, "fake");
  assert.equal(publicPreview(decision).ready, true);
});

function withAlibaba(extra = {}) {
  return makeAgent({
    title: "Dual Route",
    model: "native-model",
    args: ["{effort}", "{mode}", "{model}", "--json"],
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
    alibaba: {
      model: "alibaba-model",
      args: ["--route", "{effort}", "{mode}", "{model}", "--json"],
      modelArgs: ["--route-model", "{model}"],
      effortArgs: ["--effort", "{effort}"],
      efforts: ["low", "medium", "high", "max"],
    },
    ...extra,
  });
}

function dynamicAgent(extra = {}) {
  return makeAgent({
    title: "Dynamic DSH",
    responseFormat: "dsh",
    model: "deepseek-flash",
    args: ["--profile", "headless", "--patch", "{hubRoot}/dsh/headless.patch.yml", "{effort}", "{mode}", "--json", "{session}", "-"],
    modeArgs: { edit: ["--permission-mode", "workspace-write"], read: ["--permission-mode", "read-only"] },
    effortArgs: ["--patch", "{hubRoot}/dsh/effort/{effort}.patch.yml"],
    efforts: ["low", "high", "max"],
    dynamicRoutes: true,
    ...extra,
  });
}

function savedRouteResolution() {
  return {
    ok: true,
    route: {
      profile: "desktop",
      provider: {
        provider: "lab",
        apiKeyEnv: "LAB_KEY_SHOULD_NOT_LEAK",
        api: "openai-responses",
        baseURL: "https://lab.invalid/secret-endpoint",
        apiKey: "sk-inline-should-not-leak",
        settings: { headerSecret: "header-should-not-leak" },
      },
      model: {
        id: "model-a",
        name: "Model A",
        efforts: ["low", "turbo"],
        settings: { note: "model-setting" },
      },
      endpoint: "endpoint-hash-should-not-leak",
    },
  };
}

function snapshotEnv(names) {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

function restoreEnv(saved) {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

test("native editing decision resolves model, effort, role and skills, and previews only allowlisted fields", async () => {
  const prompt = `Inspect the fixture. ${PROMPT_MARKER}`;
  const cfg = makeConfig({
    fake: makeAgent({
      title: "Fake Helper",
      model: "default-model",
      args: ["{mode}", "{model}", "{effort}", "--json"],
      modelArgs: ["--model", "{model}"],
      modelAliases: { fast: { id: "full-model-id", name: "Fast" } },
      effortArgs: ["--effort", "{effort}"],
      efforts: ["low", "high"],
      effort: "low",
    }),
  }, { includeSharedSkills: true, helperSkills: { edit: ["programming-principles"], read: [] } });
  const { env, log } = makeEnv();
  const before = readdirSync(root, { recursive: true }).sort();
  const decision = await prepareDelegation(cfg, "fake", baseOptions({
    prompt,
    model: "fast",
    effort: "high",
    skills: ["testing"],
  }), env);

  assert.equal(decision.agentName, "fake");
  assert.deepEqual(decision.effectiveAgent, { name: "fake", title: "Fake Helper", kind: "cli", oneShot: false });
  assert.equal(decision.routeKind, "native");
  assert.equal(decision.api, false);
  assert.equal(decision.readOnly, false);
  assert.equal(decision.callRole, "implementor");
  assert.equal(decision.roleContract, undefined);
  assert.equal(decision.model, "full-model-id");
  assert.equal(decision.effort, "high");
  assert.equal(decision.prompt, prompt);
  assert.deepEqual(decision.skills, ["testing"]);
  assert.equal(decision.cwd, work);
  assert.equal(decision.timeoutSec, 30);
  assert.equal(decision.timeoutMs, 30000);
  assert.equal(decision.policy.decision, "allow");
  assert.equal(decision.policy.reasonCode, "policy_allow");
  assert.equal(decision.policy.allowedWithoutApproval, true);
  assert.equal(typeof decision.policy.reason, "string");
  assert.equal(decision.preparedAt, 1700000000123);
  assert.equal(Object.hasOwn(decision, "willExecute"), false);
  assert.deepEqual(log.map(([name]) => name), ["commandExists", "coreRules", "indexedSkills", "realpath", "now"]);
  assert.deepEqual(log[0], ["commandExists", "hubfake"]);
  assert.deepEqual(log[3], ["realpath", work]);

  const preview = publicPreview(decision);
  assert.deepEqual(Object.keys(preview).sort(), [
    "access", "actions", "advisory", "agent", "cwd", "effort", "model", "policy", "ready",
    "requiresApproval", "role", "routeKind", "skills", "timeoutSec", "willExecute",
  ].sort());
  assert.equal(preview.agent, "fake");
  assert.equal(preview.routeKind, "native");
  assert.equal(preview.model, "full-model-id");
  assert.equal(preview.effort, "high");
  assert.equal(preview.role, "implementor");
  assert.equal(preview.access, "can edit");
  assert.deepEqual(preview.skills, ["testing"]);
  assert.equal(preview.cwd, work);
  assert.equal(preview.timeoutSec, 30);
  assert.deepEqual(preview.policy, {
    decision: "allow",
    reasonCode: "policy_allow",
    reason: decision.policy.reason,
  });
  assert.equal(preview.ready, true);
  assert.equal(preview.requiresApproval, false);
  assert.equal(preview.willExecute, false);
  assert.equal(preview.advisory, PREVIEW_ADVISORY);
  const serialized = JSON.stringify(preview);
  for (const forbidden of [PROMPT_MARKER, "hubfake", "--model", "--effort", "--json", "programming-principles"]) {
    assert.ok(!serialized.includes(forbidden), `preview leaked ${forbidden}`);
  }
  preview.skills.push("mutated-preview");
  assert.deepEqual(decision.skills, ["testing"], "preview skills must be a copy");

  const formatted = formatDelegationPreview(preview);
  assert.match(formatted, /^Agent Hub delegation preview \(dry run; no command was run\)/);
  assert.match(formatted, /Agent: fake \(native\)/);
  assert.match(formatted, /Model: full-model-id/);
  assert.match(formatted, /Effort: high/);
  assert.match(formatted, /Role: implementor/);
  assert.match(formatted, /Access: can edit/);
  assert.match(formatted, /Skills: testing/);
  assert.match(formatted, new RegExp(`Folder: ${work.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(formatted, /Timeout: 30s/);
  assert.match(formatted, /Policy: allow \(policy_allow\):/);
  assert.match(formatted, /Ready: yes/);
  assert.match(formatted, /Approval: not required/);
  assert.match(formatted, /Will execute: no/);
  assert.match(formatted, /Advisory: No command was run/);
  assert.ok(!formatted.includes(PROMPT_MARKER) && !formatted.includes("hubfake"));
  // Even when handed the full decision, the formatter only reads allowlisted preview fields.
  const fromDecision = formatDelegationPreview(decision);
  assert.ok(!fromDecision.includes(PROMPT_MARKER));
  assert.ok(!fromDecision.includes("hubfake"));
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before, "preparation must not write files");
});

test("approval gates surface in decisions and previews; read-only and API calls stay ungated", async () => {
  const { env } = makeEnv();
  const confirmCfg = makeConfig({ fake: makeAgent() }, { approvalGates: { edit: { default: "confirm" } } });
  const confirm = await prepareDelegation(confirmCfg, "fake", baseOptions({ prompt: "edit task" }), env);
  assert.equal(confirm.policy.decision, "confirm");
  assert.equal(confirm.policy.reasonCode, "approval_required");
  assert.equal(confirm.policy.allowedWithoutApproval, false);
  assert.equal(confirm.policy.reason, "This editing call requires approval before it can run.");
  const confirmPreview = publicPreview(confirm);
  assert.equal(confirmPreview.ready, true);
  assert.equal(confirmPreview.requiresApproval, true);
  assert.equal(confirmPreview.willExecute, false);
  assert.deepEqual(confirmPreview.policy, {
    decision: "confirm",
    reasonCode: "approval_required",
    reason: confirm.policy.reason,
  });
  const confirmText = formatDelegationPreview(confirmPreview);
  assert.match(confirmText, /Policy: confirm \(approval_required\): This editing call requires approval/);
  assert.match(confirmText, /Ready: yes/);
  assert.match(confirmText, /Approval: required \(interactive confirmation\)/);

  const denyCfg = makeConfig({ fake: makeAgent() }, { approvalGates: { edit: { default: "deny" } } });
  const deny = await prepareDelegation(denyCfg, "fake", baseOptions({ prompt: "edit task" }), env);
  assert.equal(deny.policy.decision, "deny");
  assert.equal(deny.policy.reasonCode, "policy_denied");
  assert.equal(deny.policy.allowedWithoutApproval, false);
  const denyPreview = publicPreview(deny);
  assert.equal(denyPreview.ready, false);
  assert.equal(denyPreview.requiresApproval, false);
  const denyText = formatDelegationPreview(denyPreview);
  assert.match(denyText, /Policy: deny \(policy_denied\):/);
  assert.match(denyText, /Ready: no/);
  assert.match(denyText, /Approval: blocked/);

  const invalidCfg = makeConfig({ fake: makeAgent() }, { approvalGates: { edit: { default: "sometimes" } } });
  const invalid = await prepareDelegation(invalidCfg, "fake", baseOptions({ prompt: "edit task" }), env);
  assert.equal(invalid.policy.decision, "deny");
  assert.equal(invalid.policy.reasonCode, "invalid_policy");
  assert.equal(invalid.policy.allowedWithoutApproval, false);
  assert.match(invalid.policy.reason, /approvalGates\.edit\.default/);
  assert.match(invalid.policy.reason, /Editing calls are denied until this is fixed\./);
  const invalidPreview = publicPreview(invalid);
  assert.equal(invalidPreview.ready, false);
  assert.equal(invalidPreview.requiresApproval, false);
  assert.match(formatDelegationPreview(invalidPreview), /Approval: blocked/);

  // Role-specific tightening applies to the inferred/effective role, and cannot loosen global rules.
  const rolesCfg = makeConfig({ fake: makeAgent() }, {
    approvalGates: { edit: { default: "allow", roles: { auditor: "confirm", "test-writer": "deny", implementor: "allow" } } },
  });
  const auditor = await prepareDelegation(rolesCfg, "fake", baseOptions({ prompt: "edit", role: "auditor" }), env);
  assert.equal(auditor.callRole, "auditor");
  assert.equal(auditor.policy.decision, "confirm");
  const testWriter = await prepareDelegation(rolesCfg, "fake", baseOptions({ prompt: "edit", role: "test-writer" }), env);
  assert.equal(testWriter.callRole, "test-writer");
  assert.equal(testWriter.policy.decision, "deny");
  const globalConfirm = makeConfig({ fake: makeAgent() }, {
    approvalGates: { edit: { default: "confirm", roles: { implementor: "allow" } } },
  });
  const notLoosened = await prepareDelegation(globalConfirm, "fake", baseOptions({ prompt: "edit", role: "implementor" }), env);
  assert.equal(notLoosened.policy.decision, "confirm");
  // A forged role label falls back to the restrictive default instead of bypassing it.
  const forged = await prepareDelegation(denyCfg, "fake", baseOptions({ prompt: "edit", role: "admin" }), env);
  assert.equal(forged.callRole, "implementor");
  assert.equal(forged.policy.decision, "deny");

  // Read-only editing agent: policy not applied at all.
  const readOnly = await prepareDelegation(denyCfg, "fake", baseOptions({ prompt: "audit the change", readOnly: true }), env);
  assert.equal(readOnly.readOnly, true);
  assert.equal(readOnly.callRole, "auditor");
  assert.equal(readOnly.policy.decision, "allow");
  assert.equal(readOnly.policy.reasonCode, "not_editing");
  assert.equal(readOnly.policy.allowedWithoutApproval, true);
  const readPreview = publicPreview(readOnly);
  assert.equal(readPreview.access, "read-only");
  assert.equal(readPreview.ready, true);
  assert.equal(readPreview.requiresApproval, false);
  assert.match(formatDelegationPreview(readPreview), /Approval: not required/);

  // API reader: forced read-only and never gated by an editing deny.
  const apiCfg = makeConfig({ gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite" } }, {
    approvalGates: { edit: { default: "deny" } },
  });
  const apiLog = [];
  const apiEnv = makeEnv();
  apiEnv.env.commandExists = (command) => { apiLog.push(command); return true; };
  const api = await prepareDelegation(apiCfg, "gemini", baseOptions({ prompt: "explain this" }), apiEnv.env);
  assert.equal(api.readOnly, true);
  assert.equal(api.policy.decision, "allow");
  assert.equal(api.policy.reasonCode, "not_editing");
  assert.deepEqual(apiLog, [], "API calls never check CLI command availability");
  assert.equal(publicPreview(api).access, "read-only");
});

test("helper role inference, contracts and read-only capability follow effective access", async () => {
  const cfg = makeConfig();
  const { env } = makeEnv();
  const cases = [
    [{ readOnly: true, prompt: "audit the diff" }, "auditor", /Role contract — Auditor/],
    [{ readOnly: true, prompt: "plan the migration" }, "planner", undefined],
    [{ readOnly: true, prompt: "explain this" }, "reader", undefined],
    [{ prompt: "edit the file" }, "implementor", undefined],
    [{ prompt: "write tests", role: "test-writer" }, "test-writer", /Role contract — Test Writer/],
    [{ prompt: "simplify", role: "debloater", readOnly: true }, "debloater", /Role contract — Debloater/],
    [{ prompt: "edit", role: "auditor" }, "auditor", /Role contract — Auditor/],
  ];
  for (const [options, role, contract] of cases) {
    const decision = await prepareDelegation(cfg, "fake", baseOptions(options), env);
    assert.equal(decision.callRole, role, JSON.stringify(options));
    if (contract) {
      assert.equal(typeof decision.roleContract, "string");
      assert.match(decision.roleContract, contract);
    } else {
      assert.equal(decision.roleContract, undefined);
    }
  }
  assert.equal((await prepareDelegation(cfg, "fake", baseOptions({ prompt: "audit", role: "planner" }), env)).callRole, "planner");
  assert.equal((await prepareDelegation(cfg, "fake", baseOptions({ prompt: "audit", role: "not-a-role" }), env)).callRole, "implementor");
  assert.equal((await prepareDelegation(cfg, "fake", baseOptions({ prompt: "audit", role: "not-a-role", readOnly: true }), env)).callRole, "auditor");

  const noRead = makeAgent({ title: "Edit Only", args: ["--json"], modeArgs: undefined });
  const noReadCfg = makeConfig({ fake: noRead });
  await refusal(
    prepareDelegation(noReadCfg, "fake", baseOptions({ readOnly: true }), env),
    /^Edit Only has no read-only mode in agents\.config\.json \(needs "\{mode\}" in args and modeArgs\.read\)\.$/,
  );
  await refusal(
    prepareDelegation(noReadCfg, "fake", baseOptions({ inheritedReadOnly: true }), env),
    /^Edit Only has no read-only mode in agents\.config\.json \(needs "\{mode\}" in args and modeArgs\.read\), and this request comes from a read-only helper\.$/,
  );
  const inherited = await prepareDelegation(makeConfig(), "fake", baseOptions({ inheritedReadOnly: true, prompt: "audit the diff" }), env);
  assert.equal(inherited.readOnly, true);
  assert.equal(inherited.callRole, "auditor");
  assert.equal(inherited.policy.decision, "allow");
  assert.equal(inherited.policy.reasonCode, "not_editing");

  const saved = snapshotEnv(["AGENT_HUB_READ_ONLY"]);
  try {
    process.env.AGENT_HUB_READ_ONLY = "1";
    const options = baseOptions({ prompt: "hello" });
    delete options.inheritedReadOnly;
    const fromProcess = await prepareDelegation(makeConfig(), "fake", options, makeEnv().env);
    assert.equal(fromProcess.readOnly, true);
    assert.equal(fromProcess.callRole, "reader");
  } finally {
    restoreEnv(saved);
  }
});

test("Gemini API calls are forced read-only and refuse skills, sessions and invalid selectors", async () => {
  const geminiCfg = makeConfig({
    gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite", title: "Paid Reader" },
  }, { approvalGates: { edit: { default: "deny" } }, includeSharedSkills: true });
  const { env, log } = makeEnv();
  const prompt = `Please audit this. ${PROMPT_MARKER}`;
  const decision = await prepareDelegation(geminiCfg, "gemini", baseOptions({ prompt }), env);
  assert.equal(decision.api, true);
  assert.equal(decision.readOnly, true);
  assert.equal(decision.routeKind, "api");
  assert.equal(decision.callRole, "auditor");
  assert.equal(decision.model, "gemini-3.5-flash-lite");
  assert.equal(decision.effectiveAgent.kind, "api");
  assert.equal(decision.policy.decision, "allow");
  assert.equal(decision.policy.reasonCode, "not_editing");
  assert.equal(log.some(([name]) => name === "commandExists"), false);
  assert.ok(log.some(([name]) => name === "coreRules"));
  assert.equal(log.some(([name]) => name === "indexedSkills"), false);
  const preview = publicPreview(decision);
  assert.equal(preview.routeKind, "api");
  assert.equal(preview.access, "read-only");
  assert.equal(preview.ready, true);
  assert.equal(preview.requiresApproval, false);
  assert.ok(!JSON.stringify(preview).includes(PROMPT_MARKER));
  assert.ok(!formatDelegationPreview(preview).includes(PROMPT_MARKER));

  await refusal(
    prepareDelegation(geminiCfg, "gemini", baseOptions({ prompt, skills: ["testing"] }), env),
    /^The Gemini API reader does not accept skills; it gets the core rules only\.$/,
  );
  await refusal(
    prepareDelegation(geminiCfg, "gemini", baseOptions({ prompt, sessionId: "sess-1" }), env),
    /^Gemini uses automatic in-memory MCP conversations only\.$/,
  );
  await refusal(
    prepareDelegation(geminiCfg, "gemini", baseOptions({ prompt, provider: "lab" }), env),
    /^Paid Reader does not accept provider or profile selectors\.$/,
  );
  const forced = await prepareDelegation(geminiCfg, "gemini", baseOptions({ prompt, readOnly: false, fresh: true }), env);
  assert.equal(forced.readOnly, true, "API calls are forced read-only even when readOnly is false");
});

test("the estimate counts the note about switched-off actions of the route that is used", async () => {
  const claude = { responseFormat: "claude", modeArgs: { edit: ["--permission-mode", "acceptEdits"], read: [] } };
  // Only the native route has options of its own that would undo the limits.
  const dual = withAlibaba({ ...claude, args: ["{mode}", "--tools", "Bash", "{model}"] });
  dual.alibaba.args = ["{mode}", "{model}"];
  const agents = { dual };
  const { env } = makeEnv();
  const options = baseOptions({ alibaba: true, readOnly: false });
  const open = makeConfig(agents);
  const gated = { ...makeConfig(agents), approvalGates: { network: "deny" } };
  const notes = async (config) => estimateDelegation(config, await prepareDelegation(config, "dual", options, env)).notesTokens;
  assert.ok(await notes(gated) > await notes(open), "the note is part of what is sent");
});

test("alibaba routing layers its route and validates route-specific model and effort", async () => {
  const cfg = makeConfig({ dual: withAlibaba() });
  const { env } = makeEnv();
  const routed = await prepareDelegation(cfg, "dual", baseOptions({ alibaba: true, effort: "medium" }), env);
  assert.equal(routed.routeKind, "alibaba");
  assert.equal(routed.alibaba, true);
  assert.equal(routed.model, "alibaba-model");
  assert.equal(routed.effort, "medium");
  assert.equal(routed.effectiveAgent.oneShot, true);
  assert.equal(routed.effectiveAgent.title, "Dual Route");
  assert.equal(publicPreview(routed).routeKind, "alibaba");

  const native = await prepareDelegation(cfg, "dual", baseOptions({ alibaba: false, effort: "high" }), env);
  assert.equal(native.routeKind, "native");
  assert.equal(native.alibaba, undefined);
  assert.equal(native.model, "native-model");
  assert.equal(native.effort, "high");
  assert.equal(native.effectiveAgent.oneShot, false);
  const omitted = await prepareDelegation(cfg, "dual", baseOptions({}), env);
  assert.equal(omitted.routeKind, "native");
  assert.equal(omitted.model, "native-model");
  assert.equal(omitted.effort, null);

  await refusal(
    prepareDelegation(cfg, "dual", baseOptions({ alibaba: true, effort: "xhigh" }), env),
    /^Dual Route does not take effort "xhigh"\. Choose one of: low, medium, high, max\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "dual", baseOptions({ effort: "medium" }), env),
    /^Dual Route does not take effort "medium"\. Choose one of: low, high\.$/,
  );
  for (const alibaba of ["true", "false", 1, 0, null, {}, []]) {
    await refusal(prepareDelegation(cfg, "dual", baseOptions({ alibaba }), env), /^alibaba must be true or false\.$/);
  }
  await refusal(
    prepareDelegation(makeConfig(), "fake", baseOptions({ alibaba: true }), env),
    /^This agent has no alibaba option\.$/,
  );
  const harmlessFalse = await prepareDelegation(makeConfig(), "fake", baseOptions({ alibaba: false }), env);
  assert.equal(harmlessFalse.routeKind, "native");
});

test("native model and effort options are validated only through the route's own settings", async () => {
  const cfg = makeConfig({ fake: makeAgent({ title: "Fixed CLI", model: "fixed-model" }) });
  const { env } = makeEnv();
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ model: "other" }), env),
    /^Fixed CLI has no model option; it always runs fixed-model\.$/,
  );
  await refusal(
    prepareDelegation(makeConfig({ fake: makeAgent({ title: "No Default" }) }), "fake", baseOptions({ model: "other" }), env),
    /^No Default has no model option; it always runs its CLI's default model\.$/,
  );
  const withModel = makeAgent({
    title: "Model CLI",
    model: "default-model",
    args: ["{mode}", "{model}", "--json"],
    modelArgs: ["--model", "{model}"],
    modelAliases: { opus: { id: "claude-opus-5-5", name: "Opus" }, broken: 42 },
  });
  const modelCfg = makeConfig({ fake: withModel });
  assert.equal((await prepareDelegation(modelCfg, "fake", baseOptions({ model: "opus" }), env)).model, "claude-opus-5-5");
  assert.equal((await prepareDelegation(modelCfg, "fake", baseOptions({ model: "claude-other" }), env)).model, "claude-other");
  assert.equal((await prepareDelegation(modelCfg, "fake", baseOptions({}), env)).model, "default-model");
  assert.equal((await prepareDelegation(modelCfg, "fake", baseOptions({ model: "broken" }), env)).model, "broken");
  assert.equal((await prepareDelegation(modelCfg, "fake", baseOptions({ model: "toString" }), env)).model, "toString");

  const effortAgent = makeAgent({
    title: "Effort CLI",
    args: ["{mode}", "{effort}", "--json"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
  });
  const effortCfg = makeConfig({ fake: effortAgent });
  assert.equal((await prepareDelegation(effortCfg, "fake", baseOptions({ effort: "high" }), env)).effort, "high");
  assert.equal((await prepareDelegation(effortCfg, "fake", baseOptions({}), env)).effort, null);
  await refusal(
    prepareDelegation(effortCfg, "fake", baseOptions({ effort: "ultra" }), env),
    /^Effort CLI does not take effort "ultra"\. Choose one of: low, high\.$/,
  );
  await refusal(
    prepareDelegation(effortCfg, "fake", baseOptions({ effort: "--dangerously-skip-permissions" }), env),
    /^Effort CLI does not take effort "--dangerously-skip-permissions"\. Choose one of: low, high\.$/,
  );
  const noEffortSlot = makeAgent({ title: "No Slot", args: ["{mode}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low"] });
  await refusal(
    prepareDelegation(makeConfig({ fake: noEffortSlot }), "fake", baseOptions({ effort: "low" }), env),
    /^No Slot has no effort setting in agents\.config\.json \(needs effortArgs, efforts and \{effort\} in args\)\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ effort: "high" }), env),
    /^Fixed CLI has no effort setting in agents\.config\.json/,
  );
  const withDefault = makeAgent({
    title: "Default Effort",
    effort: "low",
    args: ["{mode}", "{effort}", "--json"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
  });
  assert.equal((await prepareDelegation(makeConfig({ fake: withDefault }), "fake", baseOptions({}), env)).effort, "low");
  await refusal(
    prepareDelegation(makeConfig({ fake: { ...withDefault, effort: "turbo" } }), "fake", baseOptions({}), env),
    /^Default Effort does not take effort "turbo"\./,
  );
  assert.equal((await prepareDelegation(makeConfig({ fake: withDefault }), "fake", baseOptions({ effort: "" }), env)).effort, "low");
});

test("saved DSH route decisions use the injected resolver without patches, endpoints or credentials", async () => {
  const savedState = snapshotEnv(["AGENT_HUB_STATE_DIR"]);
  const stateDir = join(root, "state-dsh-must-not-exist");
  process.env.AGENT_HUB_STATE_DIR = stateDir;
  try {
    const { env, log } = makeEnv();
    env.resolveDshRoute = async (selector) => {
      log.push(["resolveDshRoute", selector]);
      return savedRouteResolution();
    };
    const cfg = makeConfig({ fake: dynamicAgent() }, { includeSharedSkills: true, helperSkills: { edit: [], read: [] } });
    const before = readdirSync(root, { recursive: true }).sort();
    const decision = await prepareDelegation(cfg, "fake", baseOptions({
      prompt: `run ${PROMPT_MARKER}`,
      skills: ["testing"],
      provider: "lab",
      model: "model-a",
      effort: "turbo",
      profile: "desktop",
    }), env);
    assert.equal(decision.routeKind, "saved-dsh");
    assert.equal(decision.api, false);
    assert.equal(decision.readOnly, false);
    assert.equal(decision.provider, "lab");
    assert.equal(decision.profile, "desktop");
    assert.equal(decision.model, "model-a");
    assert.equal(decision.effort, "turbo");
    assert.equal(decision.dynamicEffort, "turbo");
    assert.deepEqual(decision.dynamicRoute, { profile: "desktop", provider: "lab", model: "model-a", effort: "turbo" });
    assert.equal(decision.effectiveAgent.responseFormat, "dsh");
    assert.deepEqual(log.filter(([name]) => name === "resolveDshRoute"), [
      ["resolveDshRoute", { provider: "lab", model: "model-a", profile: "desktop" }],
    ]);
    for (const secret of [
      "LAB_KEY_SHOULD_NOT_LEAK",
      "https://lab.invalid",
      "sk-inline-should-not-leak",
      "header-should-not-leak",
      "endpoint-hash-should-not-leak",
      "apiKeyEnv",
      "baseURL",
      "apiKey",
      "https://",
      "endpoint-hash",
      "model-setting",
    ]) {
      assert.ok(!JSON.stringify(decision).includes(secret), `decision leaked ${secret}`);
    }
    const preview = publicPreview(decision);
    assert.equal(preview.routeKind, "saved-dsh");
    assert.equal(preview.provider, "lab");
    assert.equal(preview.profile, "desktop");
    assert.equal(preview.model, "model-a");
    assert.equal(preview.effort, "turbo");
    assert.deepEqual(Object.keys(preview).sort(), [
      "access", "actions", "advisory", "agent", "cwd", "effort", "model", "policy", "provider", "profile",
      "ready", "requiresApproval", "role", "routeKind", "skills", "timeoutSec", "willExecute",
    ].sort());
    const serialized = JSON.stringify(preview);
    for (const forbidden of [PROMPT_MARKER, "hubfake", "--permission-mode", "--profile", "LAB_KEY", "https://", "endpoint", "apiKey", "--patch"]) {
      assert.ok(!serialized.includes(forbidden), `preview leaked ${forbidden}`);
    }
    const text = formatDelegationPreview(preview);
    assert.match(text, /Agent: fake \(saved-dsh\)/);
    assert.match(text, /Provider: lab/);
    assert.match(text, /Profile: desktop/);
    assert.match(text, /Model: model-a/);
    assert.match(text, /Effort: turbo/);
    assert.ok(!text.includes(PROMPT_MARKER) && !text.includes("https://") && !text.includes("LAB_KEY"));
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before, "no files may be written during preparation");
    assert.equal(existsSync(stateDir), false, "no generated DSH patch directory may be created");
  } finally {
    restoreEnv(savedState);
  }
});

test("saved DSH route selectors fail closed before execution checks", async () => {
  const cfg = makeConfig({ fake: dynamicAgent(), plain: makeAgent() });
  const { env, log } = makeEnv();
  env.resolveDshRoute = async (selector) => {
    log.push(["resolveDshRoute", selector]);
    return {
      ok: false,
      message: 'No saved DSH provider/model pair matches provider "missing" and model "model-a" in the desktop or headless profile.',
    };
  };
  for (const options of [{ model: "model-a" }, { provider: "lab" }, { profile: "desktop" }]) {
    await refusal(
      prepareDelegation(cfg, "fake", baseOptions(options), env),
      /^Pass provider and model together to call a saved DSH route\.$/,
    );
  }
  assert.equal(log.filter(([name]) => name === "resolveDshRoute").length, 0);
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "model-a", profile: "acp" }), env),
    /^profile must be "desktop" or "headless"\.$/,
  );
  assert.equal(log.filter(([name]) => name === "resolveDshRoute").length, 0);
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ provider: "missing", model: "model-a" }), env),
    /^No saved DSH provider\/model pair matches provider "missing" and model "model-a"/,
  );
  assert.equal(log.filter(([name]) => name === "resolveDshRoute").length, 1);
  assert.equal(log.some(([name]) => name === "commandExists" || name === "realpath"), false);
  for (const alibaba of [true, false]) {
    await refusal(
      prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "model-a", alibaba }), env),
      /^Choose either alibaba or provider\/model\/profile selectors, not both\.$/,
    );
  }
  for (const options of [{ provider: "lab" }, { profile: "desktop" }, { provider: "lab", model: "model-a" }]) {
    await refusal(
      prepareDelegation(cfg, "plain", baseOptions(options), env),
      /^plain does not accept provider or profile selectors\.$/,
    );
  }
  env.resolveDshRoute = async () => { throw new Error("resolver-internal-secret"); };
  const thrown = await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "model-a" }), env),
    /^Could not resolve the saved DSH route\.$/,
  );
  assert.ok(!thrown.message.includes("resolver-internal-secret"));
  for (const resolution of [
    { ok: true },
    { ok: true, route: {} },
    { ok: true, route: { provider: { provider: "lab" }, model: { id: "model-a" } } },
    { ok: true, route: { provider: { provider: "lab", baseURL: "https://secret.invalid" }, model: { id: "model-a", efforts: "low" } } },
  ]) {
    env.resolveDshRoute = async () => resolution;
    const malformed = await refusal(
      prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "model-a" }), env),
      /^Could not resolve the saved DSH route\.$/,
    );
    assert.ok(!malformed.message.includes("secret.invalid"));
  }
  env.resolveDshRoute = async () => savedRouteResolution();
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "model-a", effort: "xhigh" }), env),
    /^Saved DSH model "lab\/model-a" does not declare effort "xhigh"\. Choose one of: low, turbo\.$/,
  );
  env.resolveDshRoute = async () => ({
    ok: true,
    route: { profile: "desktop", provider: { provider: "lab" }, model: { id: "noeff", efforts: [] } },
  });
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "noeff", effort: "low" }), env),
    /^Saved DSH model "lab\/noeff" does not declare effort "low"\. Omit effort\.$/,
  );
  const noEffort = await prepareDelegation(cfg, "fake", baseOptions({ provider: "lab", model: "noeff" }), env);
  assert.equal(noEffort.effort, null);
  assert.equal(noEffort.dynamicEffort, null);
  assert.deepEqual(noEffort.dynamicRoute, { profile: "desktop", provider: "lab", model: "noeff" });
  env.resolveDshRoute = async () => savedRouteResolution();
  const defaultEffort = await prepareDelegation(
    makeConfig({ fake: dynamicAgent({ effort: "low" }) }),
    "fake",
    baseOptions({ provider: "lab", model: "model-a" }),
    env,
  );
  assert.equal(defaultEffort.effort, "low");
  assert.equal(defaultEffort.dynamicEffort, "low");
});

test("self-call and depth guards follow askAgent's rules", async () => {
  const cfg = makeConfig({ fake: makeAgent(), other: makeAgent() });
  const { env } = makeEnv();
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ caller: "fake", depth: 1, readOnly: true }), env),
    /^fake cannot call itself through the hub\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "other", baseOptions({ caller: "fake", depth: 1, readOnly: true, allowSelfCall: true }), env),
    /^Self-delegation can only call the same agent\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ caller: "fake", depth: 1, allowSelfCall: true }), env),
    /^Self-delegation is only allowed for read-only calls\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ caller: "fake", depth: 0, readOnly: true, allowSelfCall: true }), env),
    /^Self-delegation is only allowed from a depth-1 helper\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ caller: "fake", depth: 1, readOnly: true, allowSelfCall: "yes" }), env),
    /^allowSelfCall must be true or false\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ caller: "fake", depth: 1, readOnly: false, allowSelfCall: true }), env),
    /^Self-delegation is only allowed for read-only calls\.$/,
  );
  const allowed = await prepareDelegation(cfg, "fake", baseOptions({
    caller: "fake", depth: 1, readOnly: true, allowSelfCall: true, role: "auditor",
  }), env);
  assert.equal(allowed.readOnly, true);
  assert.equal(allowed.callRole, "auditor");
  assert.equal(allowed.policy.reasonCode, "not_editing");
  const upperCfg = makeConfig({ Fake: makeAgent() });
  await refusal(
    prepareDelegation(upperCfg, "Fake", baseOptions({ caller: "fake", depth: 1, readOnly: true }), env),
    /^Fake cannot call itself through the hub\.$/,
  );
  const upperAllowed = await prepareDelegation(upperCfg, "Fake", baseOptions({
    caller: "FAKE", depth: 1, readOnly: true, allowSelfCall: true,
  }), env);
  assert.equal(upperAllowed.readOnly, true);
  // Caller and depth can come from the injected environment, normalized like currentCaller/currentDepth.
  const envValues = { ...makeEnv().env, caller: "FAKE", depth: "1", inheritedReadOnly: true };
  const fromEnv = await prepareDelegation(cfg, "fake", { prompt: "q", cwd: work, allowSelfCall: true }, envValues);
  assert.equal(fromEnv.readOnly, true);
  const { env: plainEnv } = makeEnv();
  await refusal(
    prepareDelegation(makeConfig({ fake: makeAgent() }, { maxDepth: 2 }), "fake", baseOptions({ depth: 2 }), plainEnv),
    /^Refused: this request is already 2 hub hops deep \(maxDepth 2\)\. Answer it yourself instead of delegating again\.$/,
  );
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ depth: 5 }), plainEnv),
    /already 5 hub hops deep \(maxDepth 2\)/,
  );
  const depthOne = await prepareDelegation(cfg, "fake", baseOptions({ depth: 1 }), plainEnv);
  assert.equal(depthOne.policy.decision, "allow");
});

test("unknown agent, helperTools, disabled agent, prompt, session and cancellation guards fail closed", async () => {
  const { env } = makeEnv();
  await refusal(
    prepareDelegation(makeConfig(), "nobody", baseOptions({}), env),
    /^Unknown agent "nobody"\.$/,
  );
  for (const helperTools of ["bad", [], ["text_search", "not_a_tool"]]) {
    const cfg = makeConfig({ fake: makeAgent() }, { helperTools });
    await refusal(prepareDelegation(cfg, "fake", baseOptions({}), env), /helperTools/);
  }
  await refusal(
    prepareDelegation(makeConfig({ fake: makeAgent({ title: "Disabled CLI", enabled: false }) }), "fake", baseOptions({}), env),
    /^Disabled CLI is disabled in agents\.config\.json\.$/,
  );
  for (const prompt of ["", "   ", "\n\t ", undefined, null, 0, 5, {}]) {
    await refusal(
      prepareDelegation(makeConfig(), "fake", baseOptions({ prompt }), env),
      /^The prompt is empty\.$/,
    );
  }
  await refusal(
    prepareDelegation(makeConfig(), "fake", baseOptions({ fresh: true, sessionId: "sess-1" }), env),
    /^Choose either fresh or session_id\.$/,
  );
  const withSession = await prepareDelegation(makeConfig(), "fake", baseOptions({ sessionId: "sess-marker" }), env);
  const withFresh = await prepareDelegation(makeConfig(), "fake", baseOptions({ fresh: true }), env);
  assert.equal(withSession.policy.decision, "allow");
  assert.equal(withFresh.policy.decision, "allow");
  assert.ok(!JSON.stringify(withSession).includes("sess-marker"), "session ids are not echoed in the decision");
  await refusal(
    prepareDelegation(makeConfig(), "fake", baseOptions({ signal: AbortSignal.abort() }), env),
    /^The call to fake was cancelled before it started\.$/,
  );
  const coded = new DelegationError("no", "approval_required");
  assert.ok(coded instanceof DelegationRefusal);
  assert.equal(coded.message, "no");
  assert.equal(coded.code, "approval_required");
});

test("command availability, cwd realpath and timeout limits are checked without executing", async () => {
  const cfg = makeConfig({ fake: makeAgent({ title: "Fake CLI" }) });
  const made = makeEnv();
  made.env.commandExists = (command) => { made.log.push(["commandExists", command]); return false; };
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({}), made.env),
    /^"hubfake" is not on PATH, so Fake CLI cannot be called yet\.$/,
  );
  assert.deepEqual(made.log, [["commandExists", "hubfake"]]);

  const missingCwd = join(root, "does-not-exist");
  const noCwd = makeEnv();
  noCwd.env.realpath = (path) => { noCwd.log.push(["realpath", path]); throw new Error("ENOENT"); };
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ cwd: missingCwd }), noCwd.env),
    /does not exist\. Pass an existing cwd\.$/,
  );
  assert.deepEqual(noCwd.log.filter(([name]) => name === "realpath"), [["realpath", missingCwd]]);

  const canonical = makeEnv();
  canonical.env.realpath = (path) => { canonical.log.push(["realpath", path]); return "C:\\canonical\\folder"; };
  canonical.env.isDirectory = () => true;
  const canonicalDecision = await prepareDelegation(cfg, "fake", baseOptions({ cwd: work }), canonical.env);
  assert.equal(canonicalDecision.cwd, "C:\\canonical\\folder");
  assert.deepEqual(canonical.log.filter(([name]) => name === "realpath"), [["realpath", work]]);

  const empty = makeEnv();
  empty.env.realpath = () => "";
  await refusal(
    prepareDelegation(cfg, "fake", baseOptions({ cwd: work }), empty.env),
    /does not exist\. Pass an existing cwd\.$/,
  );

  const defaultCwd = makeEnv();
  defaultCwd.env.realpath = (path) => { defaultCwd.log.push(["realpath", path]); return "/canonical/cwd"; };
  defaultCwd.env.isDirectory = () => true;
  const options = baseOptions({});
  delete options.cwd;
  const fromDefault = await prepareDelegation(cfg, "fake", options, defaultCwd.env);
  assert.equal(fromDefault.cwd, "/canonical/cwd");
  assert.deepEqual(defaultCwd.log.filter(([name]) => name === "realpath"), [["realpath", process.cwd()]]);

  for (const timeoutSec of [0, -1, NaN, Infinity, -Infinity, 5400.0001, "30", true, {}, []]) {
    await refusal(
      prepareDelegation(cfg, "fake", baseOptions({ timeoutSec }), makeEnv().env),
      /^timeoutSec must be a positive finite number of seconds up to 5400\.$/,
    );
  }
  const max = await prepareDelegation(cfg, "fake", baseOptions({ timeoutSec: MAX_TIMEOUT_SEC }), makeEnv().env);
  assert.equal(MAX_TIMEOUT_SEC, 5400);
  assert.equal(max.timeoutSec, 5400);
  assert.equal(max.timeoutMs, 5400000);
  const fraction = await prepareDelegation(cfg, "fake", baseOptions({ timeoutSec: 1.5 }), makeEnv().env);
  assert.equal(fraction.timeoutMs, 1500);
  const customDefault = makeConfig({ fake: makeAgent() }, { defaultTimeoutSec: 45 });
  assert.equal((await prepareDelegation(customDefault, "fake", baseOptions({}), makeEnv().env)).timeoutMs, 45000);
  const rawConfig = { maxDepth: 2, agents: { fake: makeAgent() } };
  const fallbackDefault = await prepareDelegation(rawConfig, "fake", baseOptions({}), makeEnv().env);
  assert.equal(fallbackDefault.timeoutSec, 600);
  assert.equal(fallbackDefault.timeoutMs, 600000);
  const badDefault = makeConfig({ fake: makeAgent() }, { defaultTimeoutSec: 6000 });
  await refusal(prepareDelegation(badDefault, "fake", baseOptions({}), makeEnv().env), /^timeoutSec must be a positive finite number/);
  assert.equal((await prepareDelegation(badDefault, "fake", baseOptions({ timeoutSec: 30 }), makeEnv().env)).timeoutSec, 30);
});

test("shared skills validation catches bad floors and unknown picks without expanding prompts", async () => {
  const { env, log } = makeEnv();
  const base = makeConfig({ fake: makeAgent() }, {
    includeSharedSkills: true,
    helperSkills: { edit: ["programming-principles"], read: [] },
  });
  const decision = await prepareDelegation(base, "fake", baseOptions({ skills: ["testing", "testing"] }), env);
  assert.deepEqual(decision.skills, ["testing"]);
  assert.ok(log.some(([name]) => name === "indexedSkills"));
  assert.equal(log.some(([name]) => name === "coreRules"), true);

  const readFloorCfg = makeConfig({ fake: makeAgent() }, {
    includeSharedSkills: true,
    helperSkills: { read: ["missing-read-skill"], edit: [] },
  });
  const editing = await prepareDelegation(readFloorCfg, "fake", baseOptions({}), makeEnv().env);
  assert.equal(editing.policy.decision, "allow", "the read floor does not apply to an editing call");
  await refusal(
    prepareDelegation(readFloorCfg, "fake", baseOptions({ readOnly: true }), makeEnv().env),
    /^Shared skills: Missing or unknown skill: missing-read-skill$/,
  );
  for (const helperSkills of [
    { edit: "programming-principles" },
    { edits: ["programming-principles"] },
    ["programming-principles"],
    { edit: 5 },
  ]) {
    await refusal(
      prepareDelegation(makeConfig({ fake: makeAgent() }, { includeSharedSkills: true, helperSkills }), "fake", baseOptions({}), makeEnv().env),
      /^helperSkills in agents\.config\.json must be an object whose only keys are edit and read, each an array of skill names\.$/,
    );
  }
  await refusal(
    prepareDelegation(
      makeConfig({ fake: makeAgent() }, { includeSharedSkills: true, helperSkills: { edit: ["no-such-skill"] } }),
      "fake",
      baseOptions({}),
      makeEnv().env,
    ),
    /^Shared skills: Missing or unknown skill: no-such-skill$/,
  );
  await refusal(
    prepareDelegation(base, "fake", baseOptions({ skills: ["../outside"] }), makeEnv().env),
    /^Shared skills: Missing or unknown skill: \.\.\/outside$/,
  );
  await refusal(
    prepareDelegation(base, "fake", baseOptions({ skills: ["core"] }), makeEnv().env),
    /^Shared skills: core is always included; it is not loaded by name\.$/,
  );
  const broken = makeEnv();
  broken.env.coreRules = () => { throw new Error("core rules too long"); };
  await refusal(
    prepareDelegation(base, "fake", baseOptions({}), broken.env),
    /^Shared skills: core rules too long$/,
  );
  const brokenIndex = makeEnv();
  brokenIndex.env.indexedSkills = () => { throw new Error("index unreadable"); };
  await refusal(
    prepareDelegation(base, "fake", baseOptions({}), brokenIndex.env),
    /^Shared skills: index unreadable$/,
  );

  const disabledCfg = makeConfig({ fake: makeAgent() }, {
    includeSharedSkills: false,
    helperSkills: { edit: ["no-such-skill"] },
  });
  await refusal(
    prepareDelegation(disabledCfg, "fake", baseOptions({ skills: ["testing"] }), makeEnv().env),
    /^Shared skills are disabled in the hub configuration\.$/,
  );
  const notConsulted = makeEnv();
  const offDecision = await prepareDelegation(disabledCfg, "fake", baseOptions({}), notConsulted.env);
  assert.equal(offDecision.policy.decision, "allow");
  assert.equal(notConsulted.log.some(([name]) => name === "indexedSkills" || name === "coreRules"), false);
});

test("prepareDelegation writes nothing and calls only read-only injected checks", async () => {
  const savedState = snapshotEnv(["AGENT_HUB_STATE_DIR"]);
  const stateDir = join(root, "state-zero-side-effects");
  process.env.AGENT_HUB_STATE_DIR = stateDir;
  try {
    const before = readdirSync(root, { recursive: true }).sort();
    const made = makeEnv();
    made.env.resolveDshRoute = async (selector) => {
      made.log.push(["resolveDshRoute", selector]);
      return savedRouteResolution();
    };
    const cfg = makeConfig({ fake: dynamicAgent() });
    const decision = await prepareDelegation(cfg, "fake", baseOptions({
      provider: "lab", model: "model-a", effort: "turbo",
    }), made.env);
    assert.equal(decision.routeKind, "saved-dsh");
    assert.deepEqual(made.log.map(([name]) => name), ["resolveDshRoute", "commandExists", "realpath", "now"]);
    assert.deepEqual(made.log[0], ["resolveDshRoute", { provider: "lab", model: "model-a", profile: undefined }]);
    assert.deepEqual(made.log[1], ["commandExists", "hubfake"]);
    assert.deepEqual(made.log[2], ["realpath", work]);
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
    assert.equal(existsSync(stateDir), false, "no state, log, lock, session or patch directory may be created");
  } finally {
    restoreEnv(savedState);
  }
});

test("publicPreview and formatDelegationPreview handle defaults and neutralize control characters", () => {
  assert.throws(() => publicPreview(null), TypeError);
  const preview = publicPreview({
    agentName: "fake",
    routeKind: "native",
    model: null,
    effort: null,
    callRole: "implementor",
    readOnly: false,
    skills: ["ok\nInjected: yes"],
    cwd: "/work",
    timeoutSec: 30,
    policy: { decision: "confirm", reasonCode: "approval_required", reason: "needs approval", allowedWithoutApproval: false },
    prompt: "SECRET-PROMPT",
  });
  assert.deepEqual(preview, {
    agent: "fake",
    routeKind: "native",
    model: null,
    effort: null,
    role: "implementor",
    access: "can edit",
    skills: ["ok\nInjected: yes"],
    cwd: "/work",
    timeoutSec: 30,
    policy: { decision: "confirm", reasonCode: "approval_required", reason: "needs approval" },
    actions: { blocked: [], ask: [] },
    ready: true,
    requiresApproval: true,
    willExecute: false,
    advisory: PREVIEW_ADVISORY,
  });
  const text = formatDelegationPreview(preview);
  assert.match(text, /Model: \(default\)/);
  assert.match(text, /Effort: \(default\)/);
  assert.match(text, /Approval: required \(interactive confirmation\)/);
  assert.ok(!text.split("\n").includes("Injected: yes"));
  assert.ok(!text.includes("SECRET-PROMPT"));
  const empty = publicPreview({
    agentName: "fake", routeKind: "native", callRole: "reader", readOnly: true, skills: [],
    cwd: "/work", timeoutSec: 30, policy: { decision: "deny", reasonCode: "policy_denied", reason: "nope" },
  });
  assert.equal(empty.ready, false);
  assert.equal(empty.requiresApproval, false);
  assert.equal(formatDelegationPreview(empty).includes("Skills: (none)"), true);
});

test("prepareDelegation refusal messages match askAgent on the shared guards", async (t) => {
  const saved = snapshotEnv([
    "AGENT_HUB_CALLER", "AGENT_HUB_DEPTH", "AGENT_HUB_READ_ONLY", "DSH_HOME", "AGENT_HUB_STATE_DIR",
  ]);
  t.after(() => restoreEnv(saved));
  delete process.env.AGENT_HUB_CALLER;
  delete process.env.AGENT_HUB_DEPTH;
  delete process.env.AGENT_HUB_READ_ONLY;

  const bothRefuse = async (cfg, name, options, pattern) => {
    const prepareOptions = {
      ...options,
      caller: process.env.AGENT_HUB_CALLER || "unknown",
      depth: Number.parseInt(process.env.AGENT_HUB_DEPTH || "0", 10) || 0,
      inheritedReadOnly: process.env.AGENT_HUB_READ_ONLY === "1",
    };
    let runnerError;
    let prepareError;
    try {
      await askAgent(cfg, name, options);
    } catch (err) {
      runnerError = err;
    }
    try {
      await prepareDelegation(cfg, name, prepareOptions);
    } catch (err) {
      prepareError = err;
    }
    assert.ok(runnerError instanceof HubRefusal, `askAgent did not refuse with HubRefusal: ${runnerError?.message}`);
    assert.ok(prepareError instanceof DelegationRefusal, `prepareDelegation did not refuse: ${prepareError?.message}`);
    assert.equal(prepareError.message, runnerError.message);
    assert.equal(prepareError.code, runnerError.code, runnerError.message);
    if (pattern) assert.match(runnerError.message, pattern);
  };

  const nodeAgent = (extra = {}) => makeAgent({ command: "node", ...extra });
  const plainCfg = makeConfig({ fake: nodeAgent() });
  await bothRefuse(plainCfg, "nobody", { prompt: "q", cwd: work }, /Unknown agent "nobody"/);
  await bothRefuse(makeConfig({ fake: nodeAgent() }, { helperTools: "bad" }), "fake", { prompt: "q", cwd: work }, /helperTools/);
  await bothRefuse(makeConfig({ dual: withAlibaba({ command: "node" }) }), "dual", { prompt: "q", cwd: work, alibaba: "true" }, /alibaba must be true or false/);
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: work, provider: "lab" }, /does not accept provider or profile selectors/);
  const dynamicNodeCfg = makeConfig({ fake: dynamicAgent({ command: "node" }) });
  await bothRefuse(dynamicNodeCfg, "fake", { prompt: "q", cwd: work, provider: "lab", model: "model-a", alibaba: true }, /Choose either alibaba or provider\/model\/profile selectors/);
  await bothRefuse(dynamicNodeCfg, "fake", { prompt: "q", cwd: work, provider: "lab", model: "model-a", alibaba: false }, /Choose either alibaba or provider\/model\/profile selectors/);
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: work, alibaba: true }, /has no alibaba option/);
  await bothRefuse(makeConfig({ fake: nodeAgent({ title: "Off CLI", enabled: false }) }), "fake", { prompt: "q", cwd: work }, /Off CLI is disabled in agents\.config\.json/);

  process.env.AGENT_HUB_CALLER = "fake";
  process.env.AGENT_HUB_DEPTH = "1";
  const selfCfg = makeConfig({ fake: nodeAgent(), other: nodeAgent() });
  await bothRefuse(selfCfg, "fake", { prompt: "q", cwd: work, readOnly: true }, /cannot call itself through the hub/);
  await bothRefuse(selfCfg, "other", { prompt: "q", cwd: work, readOnly: true, allowSelfCall: true }, /Self-delegation can only call the same agent/);
  await bothRefuse(selfCfg, "fake", { prompt: "q", cwd: work, allowSelfCall: true }, /Self-delegation is only allowed for read-only calls/);
  await bothRefuse(selfCfg, "fake", { prompt: "q", cwd: work, allowSelfCall: "yes" }, /allowSelfCall must be true or false/);
  process.env.AGENT_HUB_DEPTH = "0";
  await bothRefuse(selfCfg, "fake", { prompt: "q", cwd: work, readOnly: true, allowSelfCall: true }, /Self-delegation is only allowed from a depth-1 helper/);
  delete process.env.AGENT_HUB_CALLER;
  delete process.env.AGENT_HUB_DEPTH;

  await bothRefuse(plainCfg, "fake", { prompt: "   ", cwd: work }, /The prompt is empty/);
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: work, fresh: true, sessionId: "s1" }, /Choose either fresh or session_id/);
  await bothRefuse(makeConfig({ fake: nodeAgent({ title: "Fixed CLI", model: "fixed-model" }) }), "fake", { prompt: "q", cwd: work, model: "other" }, /has no model option; it always runs fixed-model/);
  const geminiCfg = makeConfig({ gemini: { enabled: true, provider: "gemini", model: "gemini-3.5-flash-lite" } }, { includeSharedSkills: true });
  await bothRefuse(geminiCfg, "gemini", { prompt: "q", cwd: work, skills: ["testing"] }, /does not accept skills/);
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: work, skills: ["testing"] }, /Shared skills are disabled/);
  const noReadCfg = makeConfig({ fake: nodeAgent({ title: "Edit Only", args: ["--json"], modeArgs: undefined }) });
  await bothRefuse(noReadCfg, "fake", { prompt: "q", cwd: work, readOnly: true }, /has no read-only mode/);
  process.env.AGENT_HUB_DEPTH = "2";
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: work }, /already 2 hub hops deep \(maxDepth 2\)/);
  delete process.env.AGENT_HUB_DEPTH;
  await bothRefuse(geminiCfg, "gemini", { prompt: "q", cwd: work, sessionId: "s1" }, /automatic in-memory MCP conversations only/);
  await bothRefuse(makeConfig({ fake: nodeAgent({ command: "definitely-missing-agent-xyz" }) }), "fake", { prompt: "q", cwd: work }, /is not on PATH/);
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: join(root, "missing-parity-folder") }, /does not exist\. Pass an existing cwd/);
  const effortCfg = makeConfig({
    fake: nodeAgent({ title: "Effort CLI", args: ["{mode}", "{effort}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low", "high"] }),
  });
  await bothRefuse(effortCfg, "fake", { prompt: "q", cwd: work, effort: "ultra" }, /does not take effort "ultra"/);
  const noEffortSlot = makeConfig({
    fake: nodeAgent({ title: "No Slot", args: ["{mode}", "--json"], effortArgs: ["--effort", "{effort}"], efforts: ["low"] }),
  });
  await bothRefuse(noEffortSlot, "fake", { prompt: "q", cwd: work, effort: "low" }, /\{effort\} in args/);
  const badFloorCfg = makeConfig({ fake: nodeAgent() }, { includeSharedSkills: true, helperSkills: { edit: "programming-principles" } });
  await bothRefuse(badFloorCfg, "fake", { prompt: "q", cwd: work }, /^helperSkills in agents\.config\.json must be an object/);
  const unknownSkillCfg = makeConfig({ fake: nodeAgent() }, { includeSharedSkills: true, helperSkills: { edit: ["no-such-skill"] } });
  await bothRefuse(unknownSkillCfg, "fake", { prompt: "q", cwd: work }, /^Shared skills: Missing or unknown skill: no-such-skill$/);
  await bothRefuse(plainCfg, "fake", { prompt: "q", cwd: work, signal: AbortSignal.abort() }, /cancelled before it started/);

  // Saved DSH route failures against a real temporary DSH profile snapshot (read-only resolver).
  const dshHome = join(root, "dsh-home-parity");
  mkdirSync(join(dshHome, "profiles", "desktop"), { recursive: true });
  writeFileSync(join(dshHome, "profiles", "desktop", "cordis.patch.yml"), `- id: llm-pi-ai
  config:
    providers:
      lab:
        apiKeyEnv: LAB_KEY
        api: openai-responses
        baseURL: https://lab.invalid/v1
        models:
          - id: model-a
            name: Model A
            reasoningEfforts: { low: low, turbo: Turbo }
          - id: noeff
            name: No Effort
      unsafe:
        apiKey: INLINE_SECRET_SHOULD_NOT_LEAK
        api: openai-responses
        baseURL: https://unsafe.invalid/v1
        models:
          - id: forbidden
`);
  process.env.DSH_HOME = dshHome;
  const dynamicRealCfg = makeConfig({ fake: dynamicAgent({ command: "node" }) });
  await bothRefuse(dynamicRealCfg, "fake", { prompt: "q", cwd: work, provider: "lab", model: "model-a", profile: "acp" }, /profile must be "desktop" or "headless"/);
  await bothRefuse(dynamicRealCfg, "fake", { prompt: "q", cwd: work, model: "model-a" }, /Pass provider and model together/);
  await bothRefuse(dynamicRealCfg, "fake", { prompt: "q", cwd: work, provider: "missing", model: "model-a" }, /No saved DSH provider\/model pair matches/);
  await bothRefuse(dynamicRealCfg, "fake", { prompt: "q", cwd: work, provider: "lab", model: "model-a", effort: "xhigh" }, /does not declare effort "xhigh"/);
  await bothRefuse(dynamicRealCfg, "fake", { prompt: "q", cwd: work, provider: "unsafe", model: "forbidden" }, /not supported for routing/);

  // Successful preparation with the real resolver reads the saved route but never writes patch files.
  const stateDir = join(root, "state-parity-no-write");
  process.env.AGENT_HUB_STATE_DIR = stateDir;
  const prepared = await prepareDelegation(dynamicRealCfg, "fake", baseOptions({
    provider: "lab", model: "model-a", effort: "turbo", profile: "desktop",
  }));
  assert.equal(prepared.routeKind, "saved-dsh");
  assert.equal(prepared.provider, "lab");
  assert.equal(prepared.profile, "desktop");
  assert.equal(prepared.model, "model-a");
  assert.equal(prepared.effort, "turbo");
  assert.deepEqual(prepared.dynamicRoute, { profile: "desktop", provider: "lab", model: "model-a", effort: "turbo" });
  const preparedJson = JSON.stringify(prepared);
  assert.ok(!preparedJson.includes("https://lab.invalid"));
  assert.ok(!preparedJson.includes("INLINE_SECRET_SHOULD_NOT_LEAK"));
  assert.ok(!preparedJson.includes("LAB_KEY"));
  assert.equal(existsSync(stateDir), false);
});
