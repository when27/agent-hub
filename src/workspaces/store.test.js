import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED_MODELS } from "../gemini.js";
import { helperToolsError, fallbackError } from "../config.js";
import { helperJobsError } from "../helper-jobs.js";
import { approvalGateError } from "../delegation/policy.js";
import {
  MAX_WORKSPACES,
  WORKSPACES_VERSION,
  readWorkspaces,
  readWorkspacesDetailed,
  removeWorkspace,
  saveWorkspace,
  workspaceError,
  workspacesPath,
} from "./store.js";

const root = mkdtempSync(join(tmpdir(), "hub-workspaces-store-"));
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

const BASE_CONFIG = {
  helperSkills: { edit: ["programming-principles"], read: [] },
  helperTools: ["hybrid_search"],
  jobs: {},
  defaultTimeoutSec: 600,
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
};

function workspaceAt(dir, settings = {}, extra = {}) {
  return { path: dir, settings, ...extra };
}

function expectInvalid(name, workspace, pattern, options = { config: BASE_CONFIG }) {
  const error = workspaceError(name, workspace, options);
  assert.equal(typeof error, "string", `expected ${name} to be refused: ${JSON.stringify(workspace)}`);
  if (pattern) assert.match(error, pattern);
  return error;
}

function expectValid(name, workspace, options = { config: BASE_CONFIG }) {
  const error = workspaceError(name, workspace, options);
  assert.equal(error, undefined, `expected valid, got: ${error}`);
}

test("workspace names and workspace shape are validated", () => {
  const dir = tempDir();
  for (const name of ["", "Upper", "-bad", "a_b", "a b", "a".repeat(41), "__proto__"]) {
    expectInvalid(name, workspaceAt(dir), /Workspace name/);
  }
  for (const name of ["a", "a-b", "0game", "a".repeat(40)]) expectValid(name, workspaceAt(dir));

  expectInvalid("a", null, /must be an object/);
  expectInvalid("a", [], /must be an object/);
  expectInvalid("a", { path: dir, extra: 1 }, /unknown key/);
  expectInvalid("a", { settings: {} }, /needs an absolute folder path/);
  expectInvalid("a", { path: "relative/folder", settings: {} }, /absolute folder path/);
  expectInvalid("a", { path: join(root, "missing-folder"), settings: {} }, /does not exist/);
  expectInvalid("a", { path: dir, description: "x".repeat(201), settings: {} }, /description/);
  expectInvalid("a", { path: dir, description: "two\nlines", settings: {} }, /description/);
  expectInvalid("a", { path: dir, description: 7, settings: {} }, /description/);
  expectInvalid("a", { path: dir, settings: [] }, /settings must be an object/);
  expectInvalid("a", { path: dir, settings: { unknown: true } }, /unknown key/);
  expectValid("a", { path: dir, description: "one line", settings: { helperTools: "all" } });
  expectValid("a", { path: dir, description: "", settings: {} });
});

test("every settings key accepts its valid form and refuses bad values", () => {
  const dir = tempDir();
  const ws = (settings) => workspaceAt(dir, settings);

  expectValid("w", ws({ helperSkills: { edit: ["programming-principles"], read: [] } }));
  expectValid("w", ws({ helperSkills: {} }));
  expectInvalid("w", ws({ helperSkills: { edits: [] } }), /helperSkills/);
  expectInvalid("w", ws({ helperSkills: { edit: "programming-principles" } }), /helperSkills/);
  expectInvalid("w", ws({ helperSkills: [] }), /helperSkills/);

  expectValid("w", ws({ helperTools: "all" }));
  expectValid("w", ws({ helperTools: ["find_files", "hybrid_search"] }));
  for (const bad of [[], ["no_such_tool"], "some", null, 3]) {
    expectInvalid("w", ws({ helperTools: bad }), /helperTools/);
  }

  const job = { use: "Find code", agent: "fake", effort: "high" };
  expectValid("w", ws({ jobs: { find: job } }));
  expectValid("w", ws({ jobs: { find: null } }));
  expectInvalid("w", ws({ jobs: [] }), /jobs/);
  expectInvalid("w", ws({ jobs: { find: "no" } }), /job/);
  expectInvalid("w", ws({ jobs: { find: { ...job, agent: "ghost" } } }), /unknown|agent/);
  expectInvalid("w", ws({ jobs: { find: { ...job, effort: "max" } } }), /effort/);
  expectInvalid("w", ws({ jobs: { find: { ...job, extra: 1 } } }), /unknown key/);
  const tooMany = Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`job${index}`, job]));
  expectInvalid("w", ws({ jobs: tooMany }), /at most 6/);

  expectValid("w", ws({ defaultTimeoutSec: 60 }));
  expectValid("w", ws({ defaultTimeoutSec: 5400 }));
  for (const bad of [0, -1, 5400.1, "30", null, true, Number.NaN, Number.POSITIVE_INFINITY]) {
    expectInvalid("w", ws({ defaultTimeoutSec: bad }), /defaultTimeoutSec/);
  }

  expectValid("w", ws({ approvalGates: { delete: "deny", edit: { default: "confirm", roles: { auditor: "deny" } } } }));
  expectValid("w", ws({ approvalGates: { push: "confirm" } }));
  expectInvalid("w", ws({ approvalGates: { shell: "deny" } }), /approvalGates/);
  expectInvalid("w", ws({ approvalGates: { delete: "sometimes" } }), /approvalGates/);
  expectInvalid("w", ws({ approvalGates: { edit: { default: "no" } } }), /approvalGates/);
  expectInvalid("w", ws({ approvalGates: { edit: { roles: { nobody: "deny" } } } }), /approvalGates/);

  expectValid("w", ws({ readOnlyFallback: { fake: [{ agent: "other" }] } }));
  expectInvalid("w", ws({ readOnlyFallback: "no" }), /readOnlyFallback/);
  expectInvalid("w", ws({ readOnlyFallback: { ghost: [{ agent: "other" }] } }), /readOnlyFallback/);
  expectInvalid("w", ws({ readOnlyFallback: { fake: { agent: "other" } } }), /readOnlyFallback/);
  expectInvalid("w", ws({ readOnlyFallback: { fake: [{ agent: "ghost" }] } }), /readOnlyFallback/);
  expectInvalid("w", ws({ readOnlyFallback: { fake: [{ agent: "fake" }] } }), /replace itself/);

  expectValid("w", ws({ editFallback: { fake: [{ agent: "other" }] } }));
  expectInvalid("w", ws({ editFallback: { fake: [{ agent: "gemini" }] } }), /cannot edit files/);
  expectInvalid("w", ws({ editFallback: { fake: "no" } }), /editFallback/);

  expectValid("w", ws({ agents: { fake: { enabled: false, model: "next-model", effort: "high" } } }));
  expectValid("w", ws({ agents: { gemini: { model: ALLOWED_MODELS[0], enabled: false } } }));
  expectValid("w", ws({ agents: { off: { enabled: false } } }));
  expectValid("w", ws({ agents: { dynamic: { effort: "low" } } }));
  expectInvalid("w", ws({ agents: [] }), /agents/);
  expectInvalid("w", ws({ agents: { ghost: { enabled: false } } }), /not in the current config/);
  expectInvalid("w", ws({ agents: { fake: [] } }), /agents\.fake/);
  expectInvalid("w", ws({ agents: { fake: { extra: 1 } } }), /unknown key/);
  expectInvalid("w", ws({ agents: { fake: { enabled: true } } }), /only be false/);
  expectInvalid("w", ws({ agents: { off: { enabled: true } } }), /only be false/);
  expectInvalid("w", ws({ agents: { fake: { enabled: "false" } } }), /only be false/);
  expectInvalid("w", ws({ agents: { fake: { model: "" } } }), /model/);
  expectInvalid("w", ws({ agents: { fake: { model: "has space" } } }), /model/);
  expectInvalid("w", ws({ agents: { fake: { model: 5 } } }), /model/);
  expectInvalid("w", ws({ agents: { plain: { model: "x" } } }), /no model option/);
  expectInvalid("w", ws({ agents: { dynamic: { model: "x" } } }), /saved DSH route/);
  expectInvalid("w", ws({ agents: { gemini: { model: "not-allowed" } } }), /allowed Gemini/);
  expectInvalid("w", ws({ agents: { fake: { effort: "max" } } }), /allows: low, high/);
  expectInvalid("w", ws({ agents: { plain: { effort: "low" } } }), /no effort setting/);
  expectInvalid("w", ws({ agents: { dynamic: { effort: "max" } } }), /allows: low, high/);
});

test("prepareCommand and testCommand take 1 to 500 trimmed characters without control characters", () => {
  const dir = tempDir();
  const ws = (settings) => workspaceAt(dir, settings);
  for (const key of ["prepareCommand", "testCommand"]) {
    expectValid("w", ws({ [key]: "x" }));
    expectValid("w", ws({ [key]: "npm test" }));
    expectValid("w", ws({ [key]: "x".repeat(500) }));
    expectInvalid("w", ws({ [key]: "x".repeat(501) }), new RegExp(key));
    for (const bad of ["", "   ", "\t", "two\nlines", "x\u007fy", 5, null, true, [], {}]) {
      expectInvalid("w", ws({ [key]: bad }), new RegExp(key));
    }
  }
});

test("old workspace files without command keys stay valid", () => {
  const dir = tempDir();
  const state = stateDir();
  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(workspacesPath(state), JSON.stringify({
    version: WORKSPACES_VERSION,
    workspaces: { old: { path: dir, settings: { helperTools: "all" } } },
  }));
  const read = readWorkspaces(state);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.workspaces.old.settings, { helperTools: "all" });
});

test("a byte order mark at the start of the file is ignored when reading and saving", async () => {
  const markedDir = tempDir("marked");
  const otherDir = tempDir("other");
  const state = stateDir();
  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(workspacesPath(state), `\ufeff${JSON.stringify({
    version: WORKSPACES_VERSION,
    workspaces: { marked: workspaceAt(markedDir) },
  })}`);
  const read = readWorkspaces(state);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.workspaces.marked, workspaceAt(markedDir));
  await saveWorkspace(state, "other", workspaceAt(otherDir), { config: BASE_CONFIG });
  assert.deepEqual(Object.keys(readWorkspaces(state).workspaces).sort(), ["marked", "other"]);
});

test("duplicate folders are refused, nested folders and the workspace limit are handled", () => {
  const parent = tempDir("parent");
  const child = join(parent, "child");
  mkdirSync(child);
  expectInvalid("b", workspaceAt(parent), /already used/, {
    config: BASE_CONFIG,
    others: { a: workspaceAt(parent) },
  });
  expectValid("b", workspaceAt(child), { config: BASE_CONFIG, others: { a: workspaceAt(parent) } });
  expectValid("a", workspaceAt(parent), { config: BASE_CONFIG, others: { a: workspaceAt(parent) } });

  const others = Object.fromEntries(Array.from({ length: MAX_WORKSPACES }, (_, index) => [
    `w${index}`, workspaceAt(join(root, `fake-${index}`)),
  ]));
  expectInvalid("extra", workspaceAt(parent), /At most 100/, { config: BASE_CONFIG, others });
  expectValid("w0", workspaceAt(parent), { config: BASE_CONFIG, others });
});

test("save, read and remove round-trip through the file and keep real paths", async () => {
  const dir = tempDir("project");
  const state = stateDir();
  const settings = { helperTools: ["find_files"], agents: { fake: { effort: "high" } } };
  const input = deepFreeze({ path: dir, description: "one", settings });
  const saved = await saveWorkspace(state, "game", input, { config: BASE_CONFIG });
  assert.equal(saved.path, realpathSync.native(dir));
  assert.equal(saved.description, "one");
  assert.deepEqual(saved.settings, settings);
  const file = JSON.parse(readFileSync(workspacesPath(state), "utf8"));
  assert.equal(file.version, WORKSPACES_VERSION);
  assert.deepEqual(file.workspaces.game, saved);

  const read = readWorkspaces(state);
  assert.deepEqual(read.problems, []);
  assert.equal(read.workspaces.game.path, realpathSync.native(dir));
  assert.deepEqual(readWorkspaces(stateDir()), { workspaces: {}, problems: [] });

  await removeWorkspace(state, "game");
  assert.deepEqual(readWorkspaces(state).workspaces, {});
  await assert.rejects(removeWorkspace(state, "game"), /not defined/);

  const missing = join(root, "not-there-xyz");
  const freshState = stateDir();
  await assert.rejects(saveWorkspace(freshState, "x", { path: missing, settings: {} }, { config: BASE_CONFIG }), /does not exist/);
  assert.equal(existsSync(workspacesPath(freshState)), false);
});

test("two parallel saves both survive, and links resolve to their real folder", async () => {
  const first = tempDir("first");
  const second = tempDir("second");
  const state = stateDir();
  await Promise.all([
    saveWorkspace(state, "first", { path: first, settings: {} }, { config: BASE_CONFIG }),
    saveWorkspace(state, "second", { path: second, settings: {} }, { config: BASE_CONFIG }),
  ]);
  const { workspaces, problems } = readWorkspaces(state);
  assert.deepEqual(problems, []);
  assert.deepEqual(Object.keys(workspaces).sort(), ["first", "second"]);
  assert.equal(workspaces.first.path, realpathSync.native(first));

  const link = join(root, "link-to-first");
  try {
    symlinkSync(first, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (process.platform === "win32") return;
    throw error;
  }
  const linkState = stateDir();
  const saved = await saveWorkspace(linkState, "linked", { path: link, settings: {} }, { config: BASE_CONFIG });
  assert.equal(saved.path, realpathSync.native(first));
  await assert.rejects(saveWorkspace(state, "duplicate", { path: first, settings: {} }, { config: BASE_CONFIG }), /already used/);
});

test("a broken file is never overwritten and a broken entry is reported", async () => {
  const state = stateDir();
  const file = workspacesPath(state);
  mkdirSync(join(state, "local"), { recursive: true });
  writeFileSync(file, "{ not json");
  assert.match(readWorkspaces(state).problems[0], /could not be read/);
  await assert.rejects(saveWorkspace(state, "a", { path: tempDir(), settings: {} }, { config: BASE_CONFIG }), /was not changed|not changed/);
  assert.equal(readFileSync(file, "utf8"), "{ not json");
  await assert.rejects(removeWorkspace(state, "a"), /not changed/);

  const dir = tempDir("entry-dir");
  const mixed = stateDir();
  mkdirSync(join(mixed, "local"), { recursive: true });
  writeFileSync(workspacesPath(mixed), JSON.stringify({
    version: 1,
    workspaces: {
      good: workspaceAt(dir),
      broken: { path: dir, settings: { unknownKey: true } },
    },
  }));
  const read = readWorkspaces(mixed);
  assert.ok(Object.hasOwn(read.workspaces, "good"));
  assert.equal(Object.hasOwn(read.workspaces, "broken"), false);
  assert.ok(read.problems.some((problem) => /broken/.test(problem) && /unknown key/.test(problem)));
  const detail = readWorkspacesDetailed(mixed);
  assert.equal(detail.broken.length, 1);
  assert.equal(detail.broken[0].name, "broken");
  await assert.rejects(saveWorkspace(mixed, "third", { path: dir, settings: {} }, { config: BASE_CONFIG }), /was not changed/);
  await assert.rejects(removeWorkspace(mixed, "broken"), /not changed/);

  for (const document of [null, [], { version: 2, workspaces: {} }, { version: 1, workspaces: [] }, { version: 1, workspaces: {}, extra: 1 }]) {
    const bad = stateDir();
    mkdirSync(join(bad, "local"), { recursive: true });
    writeFileSync(workspacesPath(bad), JSON.stringify(document));
    const result = readWorkspaces(bad);
    assert.deepEqual(result.workspaces, {});
    assert.equal(result.problems.length, 1, JSON.stringify(document));
  }
});

test("workspaceError and helper checks agree on the valid values", () => {
  const dir = tempDir();
  const candidate = workspaceAt(dir, {
    helperSkills: { edit: ["a"], read: ["b"] },
    helperTools: "all",
    jobs: { find: { use: "Find code", agent: "fake", effort: "high" } },
    defaultTimeoutSec: 45,
    approvalGates: { delete: "confirm" },
    readOnlyFallback: { fake: [{ agent: "other" }] },
    editFallback: { fake: [{ agent: "other" }] },
    agents: { fake: { enabled: false, model: "m2", effort: "low" } },
  });
  expectValid("candidate", candidate);
  const merged = {
    ...BASE_CONFIG,
    ...candidate.settings,
    jobs: candidate.settings.jobs,
    agents: { ...BASE_CONFIG.agents, fake: { ...BASE_CONFIG.agents.fake, ...candidate.settings.agents.fake } },
  };
  assert.equal(helperToolsError(merged), undefined);
  assert.equal(helperJobsError(merged), undefined);
  assert.equal(approvalGateError(merged), undefined);
  assert.equal(fallbackError(merged, "readOnlyFallback"), undefined);
  assert.equal(fallbackError(merged, "editFallback"), undefined);
});
