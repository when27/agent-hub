import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { freeActions, reportCleanup, settingActions } from "./actions.js";
import { runProgressSubprocess, root, managerHome, realHome, selectNodeCommand, isPrivateRuntime } from "./platform.js";
import { Transaction, isLocked, lock, read, atomic } from "./transaction.js";
import { updateSource, dependencies, dependencyHash, packageMarker, installedVersionMessage } from "./source.js";
import { activeServers, fingerprint, isHelperRunning, isUpdateCheckDue } from "./runtime.js";
import { appLocationName, refreshApp, removeApp } from "./app.js";
import { disableAutostart } from "./autostart.js";
import { healthChecks, providerEntry } from "./checks.js";
import { failureText, forgetFailure, lastFailure, noteFailure } from "./failure.js";

/** The actions that change settings of agent apps or files of the hub, and that can be cut off halfway. */
const JOURNALED = ["install", "update", "repair", "uninstall", "rollback"];
export const actions = [...JOURNALED, "doctor", ...Object.keys(freeActions), ...Object.keys(settingActions)];
function isPreview(options) {
  if (options.dryRun) return true;
  if (options.action === "check") return true;
  if (options.action === "doctor") return !options.add;
  return options.action === "cleanup" && options.confirmed !== true;
}
/** What the manager noted about the last run: an empty object before the first one, null when the notes are damaged. */
function readState(file) {
  const text = read(file);
  if (text === null) return {};
  const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  try {
    const state = JSON.parse(text);
    const isWhole = isMap(state) &&
      ["components", "harnesses"].every((key) => state[key] === undefined || isMap(state[key])) &&
      ["selected", "disabled"].every((key) => state[key] === undefined || Array.isArray(state[key]));
    return isWhole ? state : null;
  } catch {
    return null;
  }
}
function context(options, events) {
  const home = realHome(options.home);
  const dir = managerHome(home);
  const stateFile = join(dir, "state.json");
  const saved = readState(stateFile);
  const previous = saved ?? {};
  if (previous.schema > 1) throw new Error("Manager data requires a newer updater.");
  const state = { schema: 1, components: {}, harnesses: {}, ...structuredClone(previous) };
  const report = (
    id,
    message,
    status = /^skipped (MCP|lifecycle|profile desktop)/i.test(message) ? "warning" : "info",
  ) => events.push({ id, message, status });
  if (saved === null)
    report("manager", "The manager's notes were damaged. The next install, update or repair writes them again.", "warning");
  const savedNode = previous.nodeCommand;
  const nodeCommand = selectNodeCommand({ requested: options.nodeCommand, saved: savedNode, home });
  if (
    savedNode &&
    savedNode !== "node" &&
    savedNode !== nodeCommand &&
    !options.nodeCommand &&
    options.provider === undefined && // only the entry is wanted
    !isPrivateRuntime(savedNode, home) &&
    !fs.existsSync(savedNode)
  )
    report("node", "Configured runtime missing. Using current Node instead.", "warning");
  const progress = (stage, percent = null) => {
    if (typeof options.onProgress !== "function") return;
    const text = typeof stage === "string" ? stage.trim().slice(0, 120) : "";
    if (!text) return;
    const pct = Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : null;
    try {
      options.onProgress({ stage: text, percent: pct });
    } catch { /* progress reporting never breaks an update */ }
  };
  return {
    ...options,
    home,
    dir,
    stateFile,
    previous,
    state,
    report,
    progress,
    root: options.root || root,
    env: options.env || process.env,
    stateBase: resolve(
      options.stateBase ||
        (typeof options.env?.AGENT_HUB_STATE_DIR === "string" && options.env.AGENT_HUB_STATE_DIR.trim()) ||
        process.env.AGENT_HUB_STATE_DIR ||
        options.root ||
        root,
    ),
    preview: isPreview(options),
    uninstall: options.action === "uninstall",
    nodeCommand,
    projectsDir: options.projectsDir || previous.projectsDir || process.env.AGENT_HUB_PROJECTS_DIR,
    restarts: new Set(),
  };
}
export async function phase(ctx, tx) {
  const { reconcile } = await import("./components.js");
  await reconcile(ctx, tx);
  const version = fingerprint();
  if (ctx.uninstall && !ctx.only && !ctx.component) {
    ctx.state.harnesses = {};
    ctx.state.uninstalled = true;
  }
  if (!ctx.uninstall && !ctx.component) ctx.state.uninstalled = false;
  if (!ctx.component) {
    ctx.state.version = version;
    ctx.state.nodeCommand = ctx.nodeCommand;
    if (ctx.projectsDir) ctx.state.projectsDir = ctx.projectsDir;
  }
  // Here and not after the commit, because after an update only this part runs the new version.
  if (!ctx.preview && !ctx.uninstall && !ctx.component) {
    try {
      if ((await refreshApp(ctx))?.shortcut === false) {
        ctx.report("app", `Another program uses the name of Harness Hub in the ${appLocationName(ctx.platform)}, so its entry was left alone.`, "warning");
      }
    } catch {
      ctx.report("app", "Could not renew the Harness Hub app. Close Harness Hub and run agent-hub repair.", "warning");
    }
  }
  for (const id of ctx.restarts) (ctx.state.changedAt ??= {})[id] = Date.now();
  for (const server of activeServers(ctx.dir)) {
    if (server.version !== version || server.started < ctx.state.changedAt?.[server.caller])
      ctx.restarts.add(server.caller);
    else ctx.report(server.caller, "Running current server");
  }
  if (ctx.previous.version && ctx.previous.version !== version)
    for (const id of Object.keys(ctx.state.harnesses)) ctx.restarts.add(id);
  for (const id of ctx.restarts) {
    const pending = ctx.preview && ctx.tasks.some((task) => task.id === id);
    ctx.report(id, pending ? "Restart after applying changes" : "Restart client to reload", "restart");
  }
  if (!ctx.preview) {
    const before = read(ctx.stateFile);
    tx.write(ctx.stateFile, before, JSON.stringify(ctx.state, null, 2) + "\n");
  }
}
/**
 * Takes the last run back. A person who asks for that decides about newer changes, so they stop it. After a run that was
 * cut off, or that failed, they stay: otherwise one edited file would block every later run.
 */
async function recover(ctx, tx, manual) { // returns the names of what stayed
  const file = fs.existsSync(tx.path) ? tx.path : join(ctx.dir, "last");
  tx.load(file);
  const kept = [];
  const count = await tx.rollback(ctx.preview, manual ? null : kept);
  if (manual && tx.entries.some(e => e.kind === "package"))
    ctx.report("rollback", "Rollback keeps the installed Agent Hub version and its dependencies.", "warning");
  ctx.report("rollback", count + " changes " + (ctx.preview ? "to restore" : "restored"));
  for (const name of kept) ctx.report("rollback", `Left ${name} as it is, because it changed since then.`, "warning");
  if (!ctx.preview) {
    fs.unlinkSync(file);
    tx.discardArtifacts();
  }
  if (!manual) ctx.report("manager", "Recovered interrupted transaction");
  return kept;
}
/** An error ends the run without its other messages, and by then the journal that knew these files is gone. */
function withKeptFiles(error, kept) {
  if (!kept.length) return error;
  return new Error(`${failureText(error).replace(/[^.!?]$/, "$&.")} Left as they are, because they changed meanwhile: ${kept.join(", ")}.`);
}
export async function manage(options) {
  if (!actions.includes(options.action)) throw new Error("Unknown action.");
  if (options.only && options.component && options.component !== "skills")
    throw new Error("Use --harness only with client integrations.");
  if (options.add && options.provider === undefined)
    throw new Error("Use --add with --provider ollama or --provider lmstudio.");
  if (options.profile !== undefined && options.provider === undefined)
    throw new Error("Use --profile with --provider ollama or --provider lmstudio.");
  if (options.profile !== undefined && !["desktop", "headless"].includes(options.profile))
    throw new Error("Use --profile headless or --profile desktop.");
  if (options.due && !(options.action === "clients" && options.clientUpdate === true))
    throw new Error("--due only works with clients update.");
  if (!options.component && Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("The full manager requires Node.js 24 or newer.");
  // Background external CLI updates (clients) never touch the Agent Hub install or transaction
  // journal, so they use their own lock and never block an Agent Hub self-update, while still
  // staying out when a manager transaction is already running.
  const dir = managerHome(options.home);
  if (!isPreview(options) && options.action === "clients" && isLocked(dir, "manager.lock")) {
    throw new Error("Another update is running.");
  }
  const locks = [];
  try {
    if (!isPreview(options)) {
      locks.push(lock(dir, options.action === "clients" ? "clients.lock" : "manager.lock"));
      // Two hub folders have notes of their own, but they write the same settings of the same agent apps.
      if (options.action !== "clients") locks.push(lock(dirname(dir)));
    }
    return await runNoted(options, dir);
  } finally {
    for (const release of locks.reverse()) release();
  }
}
/** Remembers why an action failed until one succeeds. */
async function runNoted(options, dir) {
  if (isPreview(options) || !JOURNALED.includes(options.action)) return runManager(options);
  let events;
  try {
    events = await runManager(options);
  } catch (error) {
    noteFailure(dir, options.action, error);
    throw error;
  }
  forgetFailure(dir);
  return events;
}
async function runManager(options) {
  const events = [];
  const ctx = context(options, events);
  const free = freeActions[ctx.action];
  if (free) {
    await free(ctx, events, options);
    return events;
  }
  if (ctx.action === "doctor") {
    if (options.provider !== undefined) {
      const result = await providerEntry(ctx);
      ctx.report("provider", result.message, result.status);
      return events;
    }
    await reportHealth(ctx);
  }
  const tx = new Transaction(ctx.dir);
  const wasCutOff = fs.existsSync(tx.path);
  const isJournaled = JOURNALED.includes(ctx.action);
  // The parts that run on their own touch nothing that a call uses. A recovery and a rollback can touch everything.
  const canDisturbCalls = isJournaled && (wasCutOff || !ctx.component || ctx.action === "rollback");
  if (!ctx.preview && canDisturbCalls && isHelperRunning(ctx.stateBase))
    throw new Error("Agent calls in progress. Retry after they finish.");
  if (ctx.action === "rollback") {
    await recover(ctx, tx, true);
    return events;
  }
  if (wasCutOff && ctx.preview) ctx.report("manager", "Interrupted transaction. Run repair.", "warning");
  else if (wasCutOff && !isJournaled) throw new Error("Interrupted update. Run repair to recover first.");
  else if (wasCutOff) {
    const kept = await recover(ctx, tx, false);
    // The recovery can bring back the notes that this run began with, so it starts again from them.
    try {
      return [...events, ...await runManager(options)];
    } catch (error) {
      throw withKeptFiles(error, kept);
    }
  }
  const change = settingActions[ctx.action];
  if (change) {
    await change(ctx, events);
    return events;
  }
  if (!ctx.preview && packageMarker()?.status === "installing" && (ctx.action !== "update" || ctx.local || ctx.component))
    throw new Error("The Agent Hub update was interrupted. Run agent-hub update to resume.");
  try {
    await applyChanges(ctx, tx, options, events);
  } catch (error) {
    if (ctx.preview || error.isStillWriting || !fs.existsSync(tx.path)) throw error;
    throw withKeptFiles(error, await undoFailedRun(ctx, tx));
  }
  if (ctx.preview) return events;
  if (ctx.uninstall && !ctx.only && !ctx.component) await removeAppAndAutostart(ctx);
  if (["install", "update"].includes(ctx.action)) {
    try {
      reportCleanup(ctx, events);
    } catch {
      ctx.report("cleanup", "Could not look for old files. Run agent-hub cleanup.", "warning");
    }
  }
  return events;
}
/** What `doctor` says beyond the plan of a repair, which it shows, too. */
async function reportHealth(ctx) {
  const marker = packageMarker();
  if (marker?.status === "installing")
    ctx.report("version", "Interrupted package installation. Run agent-hub update to resume.", "warning");
  const message = marker?.status === "installing" ? null : installedVersionMessage(marker);
  if (message) ctx.report("version", message);
  const failure = lastFailure(ctx.dir);
  if (failure) ctx.report("manager", failure, "warning");
  for (const check of await healthChecks(ctx)) ctx.report(check.id, check.message, check.status);
}
/** The code first, then its packages, then the agent apps. Each step goes into the journal before it changes anything. */
async function applyChanges(ctx, tx, options, events) {
  await updateSource(ctx, tx);
  const packageEntry = tx.entries.find((e) => e.kind === "package");
  if (!ctx.component && !ctx.uninstall) {
    ctx.progress("Checking packages…", 66);
    let isReady;
    try {
      isReady = dependencies(ctx, tx);
    } catch (error) {
      if (!packageEntry) throw error;
      throw new Error("The Agent Hub update installed the app. Close clients and run agent-hub repair. " + error.message);
    }
    if (!isReady) { // only in a preview
      ctx.report("manager", "Dependency installation required before remaining checks", "warning");
      return;
    }
  }
  const hasNewCode = packageEntry || tx.entries.some((e) => e.kind === "source");
  if (hasNewCode) await finishInNewCode(ctx, tx, options, events, packageEntry);
  else await phase(ctx, tx);
  if (!ctx.preview) tx.commit();
}
/** Lets the code that was just installed do the rest, in a process that has not loaded the old one. */
async function finishInNewCode(ctx, tx, options, events, packageEntry) {
  ctx.progress("Updating integrations…", 72);
  const { onProgress, phaseTimeoutMs, phaseKillGraceMs, ...phaseOptions } = options;
  const child = await runPhaseSubprocess(
    join(root, "src/updater/phase.js"),
    JSON.stringify({ id: tx.id, options: phaseOptions }),
    ctx.progress,
    { timeoutMs: phaseTimeoutMs, killGraceMs: phaseKillGraceMs },
  );
  if (child.timedOut && !child.exited) {
    // Taking the changes back now would collide with the process that is still making them.
    throw Object.assign(new Error(
      "Update reconciliation timed out and is still stopping. Preserve the manager journal and run agent-hub repair once it finishes.",
    ), { isStillWriting: true });
  }
  tx.load();
  if (child.status !== 0) {
    const reason = phaseError(child.stdout);
    throw new Error(
      (packageEntry
        ? "The Agent Hub update installed the new release but could not finish integration. Run repair to finish."
        : "New release failed reconciliation. Reverting update.") + (reason ? " " + reason : ""),
    );
  }
  events.push(...JSON.parse(child.stdout));
  if (packageEntry) {
    const version = packageEntry.after?.version;
    ctx.report("source", (version ? `Updated to Agent Hub ${version}.` : "Agent Hub updated.") +
      " Restart open agent apps and shells to load the new version.");
  }
}
/** Why the new code failed. Releases up to 1.1.1 don't say it. */
function phaseError(stdout) {
  try {
    const { error } = JSON.parse(stdout);
    return typeof error === "string" ? error : "";
  } catch {
    return "";
  }
}
async function undoFailedRun(ctx, tx) {
  try {
    return await recover(ctx, tx, false);
  } catch {
    throw new Error("Rollback incomplete. Preserve the manager journal and run repair after resolving file conflicts.");
  }
}
/** What an uninstall takes away besides the entries in the agent apps. */
async function removeAppAndAutostart(ctx) {
  const place = appLocationName(ctx.platform ?? process.platform);
  try {
    if (await removeApp(ctx)) ctx.report("app", `Removed Harness Hub from the ${place}.`);
  } catch {
    ctx.report("app", `Could not remove Harness Hub from the ${place}. Close it and run agent-hub app remove.`, "warning");
  }
  try {
    const { removed } = await disableAutostart({
      platform: ctx.platform, home: ctx.home, env: ctx.env, root: ctx.root, runner: ctx.autostartRunner,
    });
    if (removed.length) ctx.report("autostart", "Removed the startup entry for agent-hub serve.");
  } catch (error) {
    ctx.report("autostart", `The startup entry for agent-hub serve is still there. ${error.message}`, "warning");
  }
}
function runPhaseSubprocess(
  scriptPath,
  stdinPayload,
  onProgress,
  { timeoutMs = 20 * 60_000, killGraceMs = 5_000 } = {}, // it downloads the native files and starts the hub once
) {
  return runProgressSubprocess({
    args: [scriptPath],
    stdinPayload,
    timeoutMs,
    killGraceMs,
    forwardSignals: true,
    onProgress: (progress) => onProgress(progress.stage, progress.percent),
  });
}

export async function resumePhase({ id, options }) {
  const events = [];
  const ctx = context(options, events);
  const tx = new Transaction(ctx.dir).load();
  if (tx.id !== id || JSON.parse(read(join(ctx.dir, "manager.lock"))).pid !== process.ppid)
    throw new Error("Invalid update handoff.");
  ctx.state.lockHash = dependencyHash();
  await phase(ctx, tx);
  return events;
}
export function backgroundCheck() {
  const dir = managerHome();
  if (!isUpdateCheckDue(dir)) return;
  try {
    atomic(join(dir, "last-check"), String(Date.now()));
    manage({ action: "check", background: true }).catch(() => {});
  } catch {}
}
