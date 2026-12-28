import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED_MODELS } from "../gemini.js";
import { helperToolsError, fallbackError, harnessHubError } from "../config.js";
import { helperJobsError } from "../helper-jobs.js";
import { approvalGateError, evaluateActionGates, evaluateDelegationPolicy } from "../delegation/policy.js";
import { ACTION_GATES } from "../delegation/action-gates.js";
import { ROLES } from "../harness-hub/protocol.js";
import { helperSkillNames } from "../runner.js";
import { forRounds, damageJson, randomJson } from "../../dev/generated-input.js";
import { readWorkspaces, saveWorkspace, workspaceError, workspacesPath } from "./store.js";
import {
  findWorkspace,
  mergeApprovalGates,
  projectCommands,
  resolveWorkspace,
  workspaceConfig,
} from "./overlay.js";

const root = mkdtempSync(join(tmpdir(), "hub-workspaces-overlay-"));
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
let serial = 0;

function tempDir(prefix = "dir") {
  serial += 1;
  const dir = join(root, `${prefix}-${serial}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function stateDir() {
  serial += 1;
  const dir = join(root, `state-${serial}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function makeAgent(extra = {}) {
  return {
    enabled: true,
    command: "fake-cli",
    args: ["{mode}", "{model}", "{effort}"],
    modeArgs: { edit: ["--edit"], read: ["--read"] },
    modelArgs: ["--model", "{model}"],
    effortArgs: ["--effort", "{effort}"],
    efforts: ["low", "high"],
    model: "fake-default",
    ...extra,
  };
}

function makeConfig(extra = {}) {
  return {
    helperSkills: { edit: ["programming-principles"], read: [] },
    helperTools: ["hybrid_search"],
    jobs: {
      "base-job": { use: "Find code", agent: "fake" },
    },
    defaultTimeoutSec: 600,
    approvalGates: { delete: "allow" },
    readOnlyFallback: { fake: [{ agent: "other" }] },
    editFallback: { fake: [{ agent: "other" }] },
    agents: {
      fake: makeAgent(),
      other: makeAgent(),
      gemini: { enabled: true, provider: "gemini", model: ALLOWED_MODELS[0] },
      dynamic: {
        enabled: true,
        dynamicRoutes: true,
        args: ["{mode}", "{effort}"],
        effortArgs: ["--effort", "{effort}"],
        efforts: ["low", "high"],
        model: "route-default",
      },
      plain: { enabled: true, command: "plain", args: ["{mode}"], modeArgs: { edit: [], read: [] }, model: "plain-default" },
      off: {
        enabled: false,
        command: "off",
        args: ["{mode}", "{model}", "{effort}"],
        modeArgs: { edit: [], read: [] },
        modelArgs: ["--model", "{model}"],
        effortArgs: ["--effort", "{effort}"],
        efforts: ["low"],
      },
    },
    ...extra,
  };
}

function workspaceAt(path, settings = {}, extra = {}) {
  return { path, settings, ...extra };
}

test("the deepest workspace wins and names that only start the same do not match", () => {
  const parent = tempDir("game");
  const child = join(parent, "client");
  const deep = join(child, "web");
  mkdirSync(deep, { recursive: true });
  const workspaces = {
    parent: workspaceAt(parent, { helperTools: ["find_files"] }),
    child: workspaceAt(child, { helperTools: ["text_search"] }),
    deep: workspaceAt(deep, { helperTools: "all" }),
  };
  assert.equal(findWorkspace(workspaces, parent).name, "parent");
  assert.equal(findWorkspace(workspaces, child).name, "child");
  assert.equal(findWorkspace(workspaces, deep).name, "deep");
  assert.equal(findWorkspace(workspaces, join(deep, "src", "missing")).name, "deep");

  const sibling = `${parent}2`;
  mkdirSync(sibling);
  assert.equal(findWorkspace(workspaces, sibling), undefined);
  const dashed = `${parent}-extra`;
  mkdirSync(dashed);
  assert.equal(findWorkspace(workspaces, dashed), undefined);
  assert.equal(findWorkspace(workspaces, join(parent, "..", "unrelated")), undefined);

  const config = makeConfig();
  const result = workspaceConfig(config, workspaces, join(deep, "src", "missing"));
  assert.equal(result.name, "deep");
  assert.equal(result.config.helperTools, "all");
  assert.notEqual(result.config, config);
  assert.deepEqual(config.helperTools, ["hybrid_search"], "the base config is not changed");

  const outside = workspaceConfig(config, workspaces, sibling);
  assert.equal(outside.name, undefined);
  assert.equal(outside.config, config, "without a workspace the same object comes back");
});

test("Windows compares folder paths without case and ignores a trailing separator", { skip: process.platform !== "win32" }, () => {
  const dir = tempDir("CaseDir");
  const workspaces = { game: workspaceAt(dir) };
  assert.equal(findWorkspace(workspaces, dir.toLowerCase()).name, "game");
  assert.equal(findWorkspace(workspaces, dir.toUpperCase()).name, "game");
  assert.equal(findWorkspace(workspaces, `${dir}\\`).name, "game");
  assert.equal(findWorkspace(workspaces, `${dir.toLowerCase()}\\nested`).name, "game");
});

test("a link into a workspace resolves to the real folder", () => {
  const workspaceDir = tempDir("real");
  const inner = join(workspaceDir, "inner");
  mkdirSync(inner);
  const link = join(root, `link-${++serial}`);
  try {
    symlinkSync(inner, link, process.platform === "win32" ? "junction" : "dir");
  } catch {
    if (process.platform === "win32") return;
    throw new Error("could not create link for test");
  }
  const workspaces = { real: workspaceAt(workspaceDir) };
  assert.equal(findWorkspace(workspaces, link).name, "real");
  assert.equal(findWorkspace(workspaces, join(link, "sub")).name, "real");
});

test("a folder whose name starts with two dots still gets its workspace gates", async () => {
  const parent = tempDir("dots");
  const child = join(parent, "..b");
  const dots = join(parent, "...");
  mkdirSync(child, { recursive: true });
  mkdirSync(dots, { recursive: true });
  const config = makeConfig();
  const state = stateDir();
  await saveWorkspace(state, "parent", workspaceAt(parent, {
    approvalGates: { edit: { default: "deny" } },
  }), { config });
  const workspaces = readWorkspaces(state).workspaces;
  assert.equal(findWorkspace(workspaces, child).name, "parent");
  assert.equal(findWorkspace(workspaces, dots).name, "parent");
  const resolved = resolveWorkspace(state, config, child);
  assert.equal(resolved.problem, undefined);
  assert.equal(resolved.name, "parent");
  assert.equal(resolved.config.approvalGates.edit.default, "deny");
});

test("a removed folder still matches without throwing", async () => {
  const dir = tempDir("removed");
  const settings = { helperTools: ["find_files"] };
  const state = stateDir();
  await saveWorkspace(state, "gone", { path: dir, settings }, { config: makeConfig() });
  rmSync(dir, { recursive: true, force: true });
  const workspaces = { gone: workspaceAt(dir, settings) };
  assert.equal(findWorkspace(workspaces, dir).name, "gone");
  assert.equal(findWorkspace(workspaces, join(dir, "sub")).name, "gone");
  const resolved = resolveWorkspace(state, makeConfig(), join(dir, "sub"));
  assert.equal(resolved.problem, undefined);
  assert.equal(resolved.name, "gone");
  assert.deepEqual(resolved.config.helperTools, ["find_files"]);
});

test("projectCommands returns the deepest workspace's commands and never changes the config", async () => {
  const outer = tempDir("outer");
  const child = join(outer, "child");
  const deep = join(child, "deep");
  mkdirSync(deep, { recursive: true });
  const outside = tempDir("outside");
  const state = stateDir();
  const config = makeConfig();

  assert.equal(projectCommands(state, outer), undefined, "without a file");

  await saveWorkspace(state, "outer", workspaceAt(outer, {
    helperTools: ["find_files"],
    prepareCommand: "npm ci",
    testCommand: "npm test",
  }), { config });

  assert.equal(projectCommands(state, outside), undefined, "without a matching workspace");
  assert.deepEqual(projectCommands(state, join(outer, "sub")), {
    path: realpathSync.native(outer), prepare: "npm ci", test: "npm test",
  });

  await saveWorkspace(state, "child", workspaceAt(child, {
    helperTools: ["text_search"],
    prepareCommand: "npm run prepare",
  }), { config });
  assert.equal(projectCommands(state, child), undefined, "only prepareCommand is saved");
  assert.equal(projectCommands(state, deep), undefined, "a deeper workspace without a test command hides the outer one");

  await saveWorkspace(state, "deep", workspaceAt(deep, {
    prepareCommand: "npm run deep-prepare",
    testCommand: "npm run deep-test",
  }), { config });
  assert.deepEqual(projectCommands(state, join(deep, "src", "missing")), {
    path: realpathSync.native(deep), prepare: "npm run deep-prepare", test: "npm run deep-test",
  });
  assert.equal(projectCommands(state, child), undefined);

  const workspaces = readWorkspaces(state).workspaces;
  const applied = workspaceConfig(config, workspaces, deep);
  assert.equal(applied.name, "deep");
  assert.deepEqual(applied.config.helperTools, ["hybrid_search"]);
  assert.equal(Object.hasOwn(applied.config, "prepareCommand"), false);
  assert.equal(Object.hasOwn(applied.config, "testCommand"), false);
  assert.equal(Object.hasOwn(config, "prepareCommand"), false);
  assert.equal(Object.hasOwn(config, "testCommand"), false);
});

test("inputs are never changed: deep-frozen config and workspaces work", async () => {
  const dir = tempDir("frozen");
  const config = deepFreeze(makeConfig());
  const workspaces = deepFreeze({
    one: workspaceAt(dir, {
      helperSkills: { edit: ["a"], read: [] },
      helperTools: ["find_files"],
      jobs: { "base-job": null, added: { use: "Write code", agent: "fake", effort: "high" } },
      defaultTimeoutSec: 42,
      approvalGates: { delete: "deny", edit: { default: "confirm", roles: { auditor: "deny" } } },
      readOnlyFallback: { fake: [{ agent: "other" }] },
      editFallback: { fake: [{ agent: "other" }] },
      agents: { fake: { enabled: false, model: "m2", effort: "low" }, gemini: { enabled: false } },
    }),
  });
  const beforeConfig = JSON.stringify(config);
  const beforeWorkspaces = JSON.stringify(workspaces);
  const state = stateDir();
  await saveWorkspace(state, "one", structuredClone(workspaces.one), { config });
  const merged = mergeApprovalGates(config.approvalGates, { delete: "deny" });
  const applied = workspaceConfig(config, workspaces, dir);
  const resolved = resolveWorkspace(state, config, dir);
  assert.equal(findWorkspace(workspaces, dir).name, "one");
  assert.equal(applied.name, "one");
  assert.equal(resolved.name, "one");
  assert.equal(merged.delete, "deny");
  assert.equal(JSON.stringify(config), beforeConfig);
  assert.equal(JSON.stringify(workspaces), beforeWorkspaces);
});

test("workspaceConfig applies replacements, jobs and agent settings", () => {
  const dir = tempDir("apply");
  const config = makeConfig();
  const job = { use: "Implement", agent: "fake", effort: "high" };
  const settings = {
    helperSkills: { edit: ["testing"], read: ["programming-principles"] },
    helperTools: ["find_files", "text_search"],
    defaultTimeoutSec: 90,
    readOnlyFallback: { fake: [{ agent: "other" }] },
    editFallback: {},
    jobs: { "base-job": null, implement: job },
    agents: {
      fake: { enabled: false, model: "next-model", effort: "low" },
      gemini: { model: ALLOWED_MODELS[0], enabled: false },
      plain: { enabled: false },
    },
  };
  const workspaces = { app: workspaceAt(dir, settings) };
  assert.equal(workspaceError("app", workspaces.app, { config }), undefined);
  const { config: merged, name } = workspaceConfig(config, workspaces, dir);
  assert.equal(name, "app");
  assert.notEqual(merged, config);
  assert.deepEqual(merged.helperSkills, { edit: ["testing"], read: ["programming-principles"] });
  assert.deepEqual(merged.helperTools, ["find_files", "text_search"]);
  assert.equal(merged.defaultTimeoutSec, 90);
  assert.deepEqual(merged.readOnlyFallback, { fake: [{ agent: "other" }] });
  assert.deepEqual(merged.editFallback, {});
  assert.deepEqual(merged.jobs, { implement: job });
  assert.equal(Object.hasOwn(config.jobs, "base-job"), true, "base jobs unchanged");
  assert.equal(merged.agents.fake.enabled, false);
  assert.equal(merged.agents.fake.model, "next-model");
  assert.equal(merged.agents.fake.effort, "low");
  assert.equal(merged.agents.gemini.enabled, false);
  assert.equal(merged.agents.gemini.model, ALLOWED_MODELS[0]);
  assert.equal(merged.agents.off.enabled, false, "a disabled agent stays disabled");
  assert.equal(merged.agents.plain.enabled, false);
  assert.equal(config.agents.fake.enabled, true, "base agent unchanged");

  const rejected = workspaceError("app", workspaceAt(dir, { agents: { off: { enabled: true } } }), { config });
  assert.match(rejected, /only be false/);
  const unvalidated = workspaceConfig(config, { app: workspaceAt(dir, { agents: { off: { enabled: true } } }) }, dir);
  assert.equal(unvalidated.config.agents.off.enabled, false);
});

test("approvalGates only tighten for every rule and role combination", () => {
  const decisions = [undefined, "allow", "confirm", "deny"];
  const rank = { allow: 0, confirm: 1, deny: 2 };
  const mergedRank = (gates, role) => rank[evaluateDelegationPolicy({ approvalGates: gates }, { role, readOnly: false }).decision];
  const gateRank = (gates, gate) => rank[gates?.[gate] ?? "allow"];

  for (const gate of ACTION_GATES) {
    for (const baseValue of decisions) {
      for (const workValue of decisions) {
        const base = baseValue === undefined ? undefined : { [gate]: baseValue };
        const work = workValue === undefined ? undefined : { [gate]: workValue };
        const merged = mergeApprovalGates(base, work);
        assert.equal(approvalGateError({ approvalGates: merged }), undefined, JSON.stringify({ gate, baseValue, workValue }));
        assert.ok(gateRank(merged, gate) >= Math.max(gateRank(base, gate), gateRank(work, gate)),
          JSON.stringify({ gate, baseValue, workValue, merged }));
        for (const interactive of [false, true]) {
          for (const approved of [false, true]) {
            const blocked = (gates) => evaluateActionGates({ approvalGates: gates }, { readOnly: false, interactive, approved }).blocked;
            const b = blocked(base), w = blocked(work), m = blocked(merged);
            if (b.includes(gate) || w.includes(gate)) {
              assert.ok(m.includes(gate), JSON.stringify({ gate, baseValue, workValue, interactive, approved }));
            }
          }
        }
      }
    }
  }

  for (const role of ROLES) {
    for (const baseDefault of decisions) {
      for (const baseRole of decisions) {
        for (const workDefault of decisions) {
          for (const workRole of decisions) {
            const editOf = (def, val) => {
              const edit = {};
              if (def !== undefined) edit.default = def;
              if (val !== undefined) edit.roles = { [role]: val };
              return { edit };
            };
            const base = editOf(baseDefault, baseRole);
            const work = editOf(workDefault, workRole);
            const merged = mergeApprovalGates(base, work);
            assert.equal(approvalGateError({ approvalGates: merged }), undefined);
            for (const askedRole of [role, undefined]) {
              const baseDecision = evaluateDelegationPolicy({ approvalGates: base }, { role: askedRole, readOnly: false }).decision;
              const workDecision = evaluateDelegationPolicy({ approvalGates: work }, { role: askedRole, readOnly: false }).decision;
              const got = evaluateDelegationPolicy({ approvalGates: merged }, { role: askedRole, readOnly: false }).decision;
              assert.ok(rank[got] >= Math.max(rank[baseDecision], rank[workDecision]),
                JSON.stringify({ role, baseDefault, baseRole, workDefault, workRole, askedRole, baseDecision, workDecision, got, merged }));
            }
            assert.equal(evaluateDelegationPolicy({ approvalGates: merged }, { role, readOnly: true }).decision, "allow");
          }
        }
      }
    }
  }
});

test("a broken base approvalGates stays broken and an invalid workspace gate changes nothing", () => {
  const base = { delete: "sometimes" };
  const merged = mergeApprovalGates(base, { delete: "deny" });
  assert.notEqual(approvalGateError({ approvalGates: merged }), undefined);
  assert.equal(evaluateDelegationPolicy({ approvalGates: merged }, { role: "implementor", readOnly: false }).decision, "deny");

  const goodBase = { delete: "confirm" };
  assert.deepEqual(mergeApprovalGates(goodBase, { delete: "bogus" }), goodBase);
  const config = makeConfig({ approvalGates: base });
  const dir = tempDir("broken-gates");
  const applied = workspaceConfig(config, { a: workspaceAt(dir, { approvalGates: { delete: "deny" } }) }, dir);
  assert.notEqual(approvalGateError(applied.config), undefined);
});

test("resolveWorkspace reports broken files, broken entries and stale overrides only where they matter", async () => {
  const dir = tempDir("mine");
  const otherDir = tempDir("other");
  const config = makeConfig();

  const brokenFileState = stateDir();
  mkdirSync(join(brokenFileState, "local"), { recursive: true });
  writeFileSync(workspacesPath(brokenFileState), "{ broken");
  assert.match(resolveWorkspace(brokenFileState, config, dir).problem, /could not be read/);

  const brokenEntryState = stateDir();
  mkdirSync(join(brokenEntryState, "local"), { recursive: true });
  writeFileSync(workspacesPath(brokenEntryState), JSON.stringify({
    version: 1,
    workspaces: { bad: { path: dir, settings: { nope: true } }, good: workspaceAt(otherDir) },
  }));
  const matching = resolveWorkspace(brokenEntryState, config, join(dir, "sub"));
  assert.match(matching.problem, /bad/);

  const otherBrokenState = stateDir();
  mkdirSync(join(otherBrokenState, "local"), { recursive: true });
  writeFileSync(workspacesPath(otherBrokenState), JSON.stringify({
    version: 1,
    workspaces: { bad: { path: otherDir, settings: { nope: true } }, good: workspaceAt(dir) },
  }));
  const unaffected = resolveWorkspace(otherBrokenState, config, join(dir, "sub"));
  assert.equal(unaffected.problem, undefined);
  assert.equal(unaffected.name, "good");

  const noPathState = stateDir();
  mkdirSync(join(noPathState, "local"), { recursive: true });
  writeFileSync(workspacesPath(noPathState), JSON.stringify({
    version: 1,
    workspaces: { bad: { settings: {} }, good: workspaceAt(dir) },
  }));
  assert.match(resolveWorkspace(noPathState, config, dir).problem, /bad/);

  const staleState = stateDir();
  await saveWorkspace(staleState, "stale", workspaceAt(dir, { agents: { fake: { effort: "high", model: "m2" } } }), { config });
  const noAgent = makeConfig();
  delete noAgent.agents.fake;
  // helperJobsError still validates baseJob against a missing agent, but the workspace override is the problem.
  assert.match(resolveWorkspace(staleState, noAgent, dir).problem, /fake/);
  const noEffort = makeConfig();
  noEffort.agents.fake.efforts = ["low"];
  assert.match(resolveWorkspace(staleState, noEffort, dir).problem, /effort/);
  const noModel = makeConfig();
  delete noModel.agents.fake.modelArgs;
  assert.match(resolveWorkspace(staleState, noModel, dir).problem, /model/);

  const changedState = stateDir();
  await saveWorkspace(changedState, "w", workspaceAt(dir, { helperTools: ["find_files"] }), { config });
  assert.deepEqual(resolveWorkspace(changedState, config, dir).config.helperTools, ["find_files"]);
  const file = workspacesPath(changedState);
  const document = JSON.parse(JSON.stringify({
    version: 1,
    workspaces: { w: workspaceAt(dir, { helperTools: ["text_search"] }) },
  }));
  writeFileSync(file, JSON.stringify(document));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(resolveWorkspace(changedState, config, dir).config.helperTools, ["text_search"]);
});

test("random settings are either refused by workspaceError or accepted by the hub's own checks", async () => {
  const dir = tempDir("property");
  const config = deepFreeze(makeConfig());
  const job = { use: "Find code", agent: "fake", effort: "high" };
  const samples = [
    { helperTools: ["find_files"], defaultTimeoutSec: 120 },
    { helperSkills: { edit: [], read: ["a"] }, jobs: { find: job } },
    {
      approvalGates: { delete: "confirm", edit: { default: "deny", roles: { auditor: "confirm" } } },
      readOnlyFallback: { fake: [{ agent: "other" }] },
    },
    { editFallback: { fake: [{ agent: "other" }] }, agents: { fake: { enabled: false, model: "m2", effort: "high" } } },
  ];
  await forRounds(120, (random) => {
    const settings = random.chance(0.7)
      ? damageJson(random, random.pick(samples))
      : randomJson(random);
    const workspace = { path: dir, settings };
    const error = workspaceError(random.chance(0.5) ? "w" : "other-name", workspace, { config });
    if (error !== undefined) {
      assert.equal(typeof error, "string");
      assert.ok(error.length > 0);
      return;
    }
    const applied = workspaceConfig(config, { w: workspace }, dir);
    const next = applied.config;
    assert.equal(helperToolsError(next), undefined, JSON.stringify(settings));
    assert.equal(helperJobsError(next), undefined, JSON.stringify(settings));
    assert.equal(approvalGateError(next), undefined, JSON.stringify(settings));
    assert.equal(fallbackError(next, "readOnlyFallback"), undefined, JSON.stringify(settings));
    assert.equal(fallbackError(next, "editFallback"), undefined, JSON.stringify(settings));
    assert.equal(harnessHubError(next), undefined, JSON.stringify(settings));
    assert.doesNotThrow(() => helperSkillNames(next, false, []), JSON.stringify(settings));
    assert.ok(typeof next.defaultTimeoutSec === "number" && next.defaultTimeoutSec > 0 && next.defaultTimeoutSec <= 5400);
  });
});

test("a call that starts above workspaces has to keep the gates of all of them, and of a broken one it gets none", async () => {
  const parent = tempDir("above");
  const [strict, stricter, other] = ["strict", "deep/stricter", "other"].map((name) => join(parent, name));
  for (const folder of [strict, stricter, other]) mkdirSync(folder, { recursive: true });
  const state = stateDir();
  mkdirSync(join(state, "local"), { recursive: true });
  const save = (workspaces) => writeFileSync(workspacesPath(state), JSON.stringify({ version: 1, workspaces }));
  const config = { ...makeConfig(), approvalGates: { network: "confirm" } };
  const strictOne = { path: strict, settings: { approvalGates: { network: "deny", edit: { roles: { implementor: "deny" } } }, helperTools: ["find_files"] } };
  save({ strict: strictOne, stricter: { path: stricter, settings: { approvalGates: { delete: "deny" } } }, other: { path: other, settings: {} } });

  const above = resolveWorkspace(state, config, parent);
  assert.deepEqual([above.problem, above.name], [undefined, undefined]);
  assert.deepEqual(above.config.approvalGates, { delete: "deny", network: "deny", edit: { roles: { implementor: "deny" } } });
  assert.deepEqual(above.config.helperTools, config.helperTools, "only the gates come from below");
  assert.deepEqual(resolveWorkspace(state, config, join(parent, "deep")).config.approvalGates, { delete: "deny", network: "confirm" });
  assert.equal(resolveWorkspace(state, config, other).config.approvalGates, config.approvalGates);
  assert.deepEqual(config.approvalGates, { network: "confirm" });

  save({ strict: { ...strictOne, settings: { approvalGates: { network: "never" } } } });
  assert.match(resolveWorkspace(state, config, parent).problem, /strict/);
  assert.equal(resolveWorkspace(state, config, parent, { isEditing: false }).problem, undefined, "a reader needs no gates");
  assert.match(resolveWorkspace(state, config, strict, { isEditing: false }).problem, /strict/);
  assert.equal(resolveWorkspace(state, config, other).problem, undefined);
});
