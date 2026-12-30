// The three testing tools: plan the tests of a change, run them, and repeat one failure. Planning reads only. A plan, a run or
// a failure has an ID that any connection of this hub can use in the same project; what it stands for is in store.js.
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { evaluateActionGates } from "../delegation/policy.js";
import { isWithinRoot } from "../gemini-files.js";
import { takeSlot } from "../locks.js";
import { isSensitivePath, openRepository, validateBase } from "../safe-git.js";
import { normalizeRelPath } from "../symbol-map.js";
import { resolveWorkspace } from "../workspaces/overlay.js";
import * as cargo from "./cargo/index.js";
import * as node from "./node/index.js";
import { runTargets } from "./run.js";
import { packageFolder, selectTests, testScript } from "./select.js";
import { snapshotChanges, snapshotOf, takeSnapshot } from "./snapshot.js";
import { createStore } from "./store.js";

const DEFAULT_TEST_TIMEOUT_SEC = 600;
const DEFAULT_LIMIT = 30;
// Measured on this repository: two steps find a test that runs the change for 99.6 % of its functions, with 2 % of the suite's time.
const DEFAULT_DEPTH = 2;
const SHOWN_FAILURES = 5;
const MAX_DIAGNOSTIC_CHARS = 8192;
const MAX_LISTED = 20;
const SCHEMA = { schema_version: 1 };

const shortList = (items) => (items.length > MAX_LISTED ? [...items.slice(0, MAX_LISTED), `and ${items.length - MAX_LISTED} more`] : items);
const nameOf = ({ adapter, path, packageName }) => (adapter === cargo.id ? `cargo:${packageName}` : path);

function defaultJobs() {
  return Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
}

/** What to run instead when a plan has gaps. Only a suggestion: a whole suite can be expensive. */
function fallbackFor(readText, targets) {
  const commands = [];
  if (testScript(readText("package.json"))) commands.push("npm test");
  for (const cwd of new Set(targets.filter(({ adapter }) => adapter === cargo.id).map((target) => target.cwd))) {
    commands.push(`cargo test --workspace --manifest-path ${cwd ? `${cwd}/` : ""}Cargo.toml`);
  }
  return commands.length ? commands : undefined;
}

function describePlan(plan, { offset = 0, limit = DEFAULT_LIMIT }) {
  const shown = plan.targets.slice(offset, offset + limit);
  const end = offset + shown.length;
  return {
    ...SCHEMA,
    status: plan.status,
    plan_id: plan.id,
    base: plan.base,
    scope: plan.scope,
    changed_files: plan.changedCount,
    target_count: plan.targets.length,
    targets: shown.map((target) => ({
      target: nameOf(target), reason: target.reason, ...(target.via.length > 2 && { via: target.via.join(" > ") }),
    })),
    ...(end < plan.targets.length && { next_offset: end }),
    ...(plan.farther && { farther_tests: plan.farther }),
    gaps: plan.gaps.slice(0, MAX_LISTED),
    ...(plan.gaps.length > MAX_LISTED && { omitted_gaps: plan.gaps.length - MAX_LISTED }),
    ...(plan.untested.length && { untested: shortList(plan.untested) }),
    ...(plan.fallback && { fallback: plan.fallback }),
  };
}

function describeRun(run, { offset = 0 } = {}) {
  const shown = run.failures.slice(offset, offset + SHOWN_FAILURES);
  const maxChars = Math.floor(MAX_DIAGNOSTIC_CHARS / Math.max(1, shown.length));
  const end = offset + shown.length;
  const skipped = run.parts.flatMap((part) => part.skipped);
  return {
    ...SCHEMA,
    run_id: run.id,
    ...(run.planId && { plan_id: run.planId }),
    status: run.status,
    ...(run.reason && { reason: run.reason }),
    scope: "selected_tests",
    duration_ms: run.durationMs,
    counts: run.counts,
    failures: shown.map(({ part, programs, message, ...failure }, index) => ({
      ...failure,
      message: message?.length > maxChars ? `${message.slice(0, maxChars)}…` : message,
      replay_id: `replay_${run.id.slice(4)}_${offset + index}`,
    })),
    ...(end < run.failures.length && { next_offset: end, omitted_failures: run.failures.length - end }),
    ...(run.changed?.length && { changed: shortList(run.changed) }),
    ...(run.parts.some(({ missing }) => missing.length) && { not_run: shortList(run.parts.flatMap(({ missing }) => missing)) }),
    ...(skipped.length && { only_skipped_tests: shortList(skipped) }),
    ...(run.parts.some(({ leftBehind }) => leftBehind) && {
      note: run.parts.some(({ mayStillRun }) => mayStillRun)
        ? "A test left a program running, and it may still run. Only the hub's native files can stop it on Windows." : "A test left a program running. It was stopped.",
    }),
    ...(run.parts.length > 1 && {
      parts: run.parts.map(({ adapter, cwd, packageName, status, reason, counts }) => ({
        part: packageName ? `cargo:${packageName}` : `${adapter}:${cwd || "."}`, status, ...(reason && { reason }), counts,
      })),
    }),
    ...(run.parts.some(({ output }) => output) && { output: run.parts.map(({ output }) => output).filter(Boolean).join("\n---\n").slice(-MAX_DIAGNOSTIC_CHARS / 2) }),
    ...(run.farther && { farther_tests_not_run: run.farther }),
    ...(run.gaps?.length && { gaps: run.gaps.slice(0, MAX_LISTED) }),
  };
}

/** A failure without what differs between two runs of the same code: temporary paths, addresses and durations. */
function signature({ kind, message = "" }) {
  return `${kind}\n${message
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s"'`]*[\\/])?(?:te?mp|T)[\\/][^\s"'`]*/gi, "<temporary path>")
    .replace(/0x[0-9a-f]+/gi, "<address>")
    .replace(/\b\d+(?:\.\d+)?\s?ms\b/g, "<time>")}`;
}

/**
 * withProject(use) opens the index of the active project and calls use() with what project.js describes. config is the hub's
 * own; isReadOnly says whether this connection must not start programs of the project.
 */
export function createTesting({ stateDir, config, isReadOnly = () => false, withProject, openGit = openRepository }) {
  /** Why this connection must not run the project's code, or undefined. */
  function blockedReason(root) {
    if (isReadOnly()) return "This connection was started read-only.";
    const { config: settings, problem } = resolveWorkspace(stateDir, config, root);
    if (problem) return problem;
    const { blocked } = evaluateActionGates(settings, { readOnly: false });
    return blocked.length ? `approvalGates (${blocked.join(", ")}) switch off commands here. Run the tests yourself.` : undefined;
  }

  async function planTests({ base: rawBase, scope = "working_tree", paths = [], depth = DEFAULT_DEPTH }) {
    const base = validateBase(rawBase);
    if (scope === "branch" && base === "HEAD") throw new Error('scope "branch" needs base, for example "main".');
    return withProject(async ({ root, graphWith, files, readText, isNamed }) => {
      const repository = await openGit(root);
      let entries, snapshot;
      try {
        // First the snapshot: a file that changes from here on makes the plan stale instead of slipping past the selection.
        snapshot = await takeSnapshot(repository, root);
        // Against HEAD, a repository without a commit counts as one without files.
        entries = await repository.changedEntries(base === "HEAD" ? await repository.commitBefore() : await repository.resolveBase(base));
      } finally {
        repository.close();
      }
      if (scope === "branch" && Object.keys(snapshot.files).length) {
        throw new Error('The working tree has uncommitted changes, so a result would not belong to the commits of this branch. Use scope "working_tree", which includes them.');
      }
      const wanted = paths.map(normalizeRelPath);
      const isWanted = (path) => !wanted.length || wanted.some((prefix) => path === prefix || path.startsWith(`${prefix.replace(/\/+$/, "")}/`));
      const inScope = entries.filter(({ oldPath, newPath }) => [oldPath, newPath].some((path) => path && isWanted(path)));
      const isShown = (path) => !path || (!isSensitivePath(path) && isNamed(path));
      const visible = inScope.filter(({ oldPath, newPath }) => isShown(oldPath) && isShown(newPath));
      const all = new Set([...files, ...visible.map(({ newPath }) => newPath).filter(Boolean)]);
      for (const { oldPath, newPath } of visible) if (oldPath && oldPath !== newPath) all.delete(oldPath);
      const graph = await graphWith(visible.map(({ newPath }) => newPath).filter(Boolean));
      const { targets, gaps, untested, farther } = selectTests({ graph, files: all, readText, entries: visible, depth });
      if (visible.length < inScope.length) gaps.push({ reason: "private_or_ignored", count: inScope.length - visible.length });
      const status = !inScope.length ? "no_changes" : !targets.length ? "no_matches" : gaps.length ? "partial" : "ready";
      return createStore({ stateDir, root }).save("plan", {
        status, base, scope, depth, targets, gaps, untested, farther, snapshot, changedCount: inScope.length,
        fallback: ["partial", "no_matches"].includes(status) ? fallbackFor(readText, targets) : undefined,
      });
    });
  }

  /** Runs targets once, alone in this project, and keeps the result. */
  async function execute({ root, targets, jobs, timeoutSec, signal, onPart, watch, ...facts }) {
    const blocked = blockedReason(root);
    if (blocked) return { ...SCHEMA, status: "blocked", reason: "not_allowed", detail: blocked };
    const store = createStore({ stateDir, root });
    const slot = await takeSlot({
      lockDir: join(stateDir, "locks"), slotDir: join(stateDir, "locks", "tests", store.key), max: 1, callId: "tests", info: { kind: "tests" },
    });
    if (!slot.release) return { ...SCHEMA, status: "blocked", reason: "run_in_progress", detail: "Another test run is active in this project. Wait for it to end." };
    try {
      const before = await snapshotOf(root);
      const changed = facts.expected ? snapshotChanges(facts.expected, before) : [];
      if (changed.length) return { ...SCHEMA, status: "error", reason: facts.staleReason, changed: shortList(changed), detail: facts.staleDetail };
      const outside = targets.filter((target) => ![target.cwd, target.path].every((path) => isInside(root, path)));
      if (outside.length) return { ...SCHEMA, status: "error", reason: "outside_project", targets: shortList(outside.map(nameOf)), detail: "These lead out of the project through a link, or are gone. Nothing ran." };
      const started = performance.now();
      const result = await runTargets(targets, { root, jobs, signal, timeoutMs: timeoutSec * 1000, watch, onPart });
      const drift = snapshotChanges(before, await snapshotOf(root));
      // A file that changed during the run: nobody can say which version passed.
      const outcome = drift.length && result.status === "passed" ? { status: "incomplete", reason: "workspace_changed" } : {};
      const gaps = [...(facts.gaps ?? []), ...(before ? [] : [{ reason: "changes_not_checked" }])];
      return store.save("run", {
        ...result, ...outcome, targets, jobs, changed: drift, gaps, snapshot: before, planId: facts.planId, replayOf: facts.replayOf, farther: facts.farther,
        runtime: process.version, durationMs: Math.round(performance.now() - started),
      });
    } finally {
      slot.release();
    }
  }

  const answer = (outcome, describe) => (outcome.id ? describe(outcome) : outcome);

  return {
    async affectedTests({ plan_id: planId, offset, limit, ...args }) {
      const plan = planId
        ? await withProject(({ root }) => createStore({ stateDir, root }).read("plan", planId))
        : await planTests(args);
      return describePlan(plan, { offset, limit });
    },

    async runTests({ plan_id: planId, targets: names, run_id: runId, offset, jobs = defaultJobs(), timeout_sec: timeoutSec = DEFAULT_TEST_TIMEOUT_SEC }, { signal, onPart } = {}) {
      if ([planId, names, runId].filter((value) => value !== undefined).length !== 1) {
        throw new Error("Pass exactly one of plan_id, targets or run_id.");
      }
      const { root, found } = await withProject(({ root, files, readText }) => ({ root, found: names && findTargets(names, files, readText) }));
      const store = createStore({ stateDir, root });
      if (runId) return describeRun(store.read("run", runId), { offset });
      const plan = planId && store.read("plan", planId);
      if (plan && !plan.targets.length) return { ...SCHEMA, status: "incomplete", reason: "no_tests_executed", plan_id: planId, detail: "This plan has no tests.", gaps: plan.gaps };
      return answer(await execute({
        root, targets: plan ? plan.targets : found, jobs, timeoutSec, signal, onPart,
        planId, gaps: plan?.gaps, farther: plan?.farther, expected: plan?.snapshot, staleReason: "stale_plan", staleDetail: "Files changed since this plan was made. Call affected_tests again.",
      }), describeRun);
    },

    async replayFailure({ replay_id: replayId, mode = "exact", timeout_sec: timeoutSec = DEFAULT_TEST_TIMEOUT_SEC }, { signal, onPart } = {}) {
      const [, runKey, index] = /^replay_([0-9a-f]{12})_(\d{1,4})$/.exec(replayId) ?? [];
      if (!runKey) throw new Error(`"${replayId}" is not a replay ID. run_tests gives one for each failure.`);
      const { root, original, failure, targets } = await withProject(({ root, files, readText }) => {
        const original = createStore({ stateDir, root }).read("run", `run_${runKey}`);
        const failure = original.failures[Number(index)];
        if (!failure) throw new Error(`${original.id} has no failure ${index}.`);
        const part = original.parts[failure.part];
        // Looked up again, because the project may have changed since.
        return { root, original, failure, targets: findTargets([part.packageName ? `cargo:${part.packageName}` : failure.path], files, readText) };
      });
      const isExact = mode === "exact";
      if (isExact && (!original.snapshot || original.changed.length || original.runtime !== process.version)) {
        const why = !original.snapshot ? "this folder is in no Git repository" : original.changed.length ? "files changed during the original run" : `it ran with Node.js ${original.runtime}`;
        return { ...SCHEMA, status: "error", reason: "not_repeatable", detail: `An exact replay is not possible: ${why}. Use mode "current".` };
      }
      const run = await execute({
        root, targets, jobs: original.jobs, timeoutSec, signal, onPart, watch: failure, replayOf: replayId,
        ...(isExact && { expected: original.snapshot, staleReason: "workspace_changed", staleDetail: 'Files changed since that run. Use mode "current" to test the code as it is now.' }),
      });
      return answer(run, () => ({
        ...describeRun(run),
        replay_of: replayId,
        comparison: compareFailure(failure, run),
        ...(!isExact && original.snapshot && { changed_since: shortList(snapshotChanges(original.snapshot, run.snapshot)) }),
      }));
    },
  };
}

/**
 * What a repeated run says about one earlier failure. One green repeat is no proof that a flaky test is fixed. A test that was
 * skipped, renamed or never reached says nothing at all.
 */
export function compareFailure(original, run) {
  const same = run.failures.filter(({ test, path }) => test === original.test && path === original.path);
  if (same.some((failure) => signature(failure) === signature(original))) return "same_failure";
  if (same.length) return "different_failure";
  const isAboutTheFile = original.kind !== "test" && original.test === original.path; // it could not load, or a hook of the whole file failed
  const didRun = isAboutTheFile || run.parts.some(({ watchedRan }) => watchedRan);
  return didRun && ["passed", "failed"].includes(run.status) ? "did_not_recur" : "unclear";
}

/** Whether a project path still exists and really lies in the project: a folder on the way can be a link by now. */
function isInside(root, path) {
  try {
    return isWithinRoot(fs.realpathSync.native(root), fs.realpathSync.native(join(root, path)));
  } catch {
    return false;
  }
}

/** Turns names such as "src/a.test.js" or "cargo:search-engine" into targets. Only tests the project really has count. */
function findTargets(names, files, readText) {
  const { workspaces } = names.some((name) => name.startsWith("cargo:"))
    ? cargo.readWorkspaces({ files: [...files], readText }) : { workspaces: [] };
  const found = new Map();
  for (const raw of names) {
    const evidence = { reason: "requested", distance: 0, via: [raw] };
    if (raw.startsWith("cargo:")) {
      const packages = workspaces.flatMap((workspace) => workspace.packages.map((item) => ({ ...item, cwd: workspace.dir })))
        .filter(({ name }) => name === raw.slice(6));
      if (packages.length !== 1) throw new Error(`${packages.length ? "Several packages are" : "No package is"} called "${raw.slice(6)}" in the Cargo workspaces of this project.`);
      found.set(raw, { adapter: cargo.id, packageName: packages[0].name, path: packages[0].dir, cwd: packages[0].cwd, ...evidence });
      continue;
    }
    const path = normalizeRelPath(raw);
    if (!files.has(path) || !node.isRunnable(path, readText(path) ?? "")) {
      throw new Error(`"${raw}" is not a test file that node --test can run. Pass project paths such as "src/a.test.js", or "cargo:PACKAGE".`);
    }
    found.set(path, { adapter: node.id, path, cwd: packageFolder(path, files), ...evidence });
  }
  return [...found.values()];
}
