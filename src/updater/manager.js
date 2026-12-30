import fs from "node:fs";
import { join, resolve } from "node:path";
import {
  runProgressSubprocess, root, managerHome, notify, realHome, selectNodeCommand, isPrivateRuntime, loadReaModule, reaDryRunMessage,
} from "./platform.js";
import { Transaction, isLocked, lock, read, atomic } from "./transaction.js";
import {
  updateSource, dependencies, dependencyHash, checkRelease, packageMarker, installedVersionMessage,
} from "./source.js";
import { activeServers, fingerprint, isHelperRunning, isUpdateCheckDue } from "./runtime.js";
import { applyCleanup, cleanupMessage, cleanupPlanId, planCleanup } from "./cleanup.js";
import { isRuntimeMode, readRuntimeMode, writeRuntimeMode } from "../runtime-mode.js";
import { launchTerminal } from "./terminal.js";
import { appLocationName, installApp, refreshApp, removeApp, saveAutoLaunch } from "./app.js";
import { disableAutostart } from "./autostart.js";
import { healthChecks, providerEntry } from "./checks.js";

function reportCleanup(ctx, events) {
  const candidates = planCleanup(ctx);
  const planId = cleanupPlanId(candidates);
  for (const item of candidates)
    events.push({ id: "cleanup", message: cleanupMessage(item), status: "planned", planId });
  return candidates.length;
}

export const actions = [
  "install",
  "update",
  "repair",
  "doctor",
  "cleanup",
  "uninstall",
  "rollback",
  "check",
  "notifications",
  "clients",
  "variant",
  "terminal",
  "autolaunch",
  "autoupdate",
  "app",
  "rea",
];
const RUNTIME_LABELS = Object.freeze({
  auto: "Auto (native when available)",
  js: "JavaScript (browser window and JavaScript search)",
  rust: "Rust (native window and native search)",
});
function isPreview(options) {
  if (options.dryRun) return true;
  if (options.action === "check") return true;
  if (options.action === "doctor") return !options.add;
  return options.action === "cleanup" && options.confirmed !== true;
}
function context(options, events) {
  const home = realHome(options.home);
  const dir = managerHome(home);
  const stateFile = join(dir, "state.json");
  const previous = JSON.parse(read(stateFile) || "{}");
  if (previous.schema > 1) throw new Error("Manager data requires a newer updater.");
  const state = { schema: 1, components: {}, harnesses: {}, ...structuredClone(previous) };
  const report = (
    id,
    message,
    status = /^skipped (MCP|lifecycle|profile desktop)/i.test(message) ? "warning" : "info",
  ) => events.push({ id, message, status });
  const saved = previous.nodeCommand;
  const nodeCommand = selectNodeCommand({ requested: options.nodeCommand, saved, home });
  if (
    saved &&
    saved !== "node" &&
    saved !== nodeCommand &&
    !options.nodeCommand &&
    options.provider === undefined && // only the entry is wanted
    !isPrivateRuntime(saved, home) &&
    !fs.existsSync(saved)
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
function recover(ctx, tx, manual) {
  const file = fs.existsSync(tx.path) ? tx.path : join(ctx.dir, "last");
  tx.load(file);
  return tx.rollback(ctx.preview).then((count) => {
    if (manual && tx.entries.some(e => e.kind === "package"))
      ctx.report("rollback", "Rollback keeps the installed Agent Hub version and its dependencies.", "warning");
    ctx.report("rollback", count + " changes " + (ctx.preview ? "to restore" : "restored"));
    if (!ctx.preview) {
      fs.unlinkSync(file);
      tx.discardArtifacts();
    }
    if (!manual) ctx.report("manager", "Recovered interrupted transaction");
  });
}
async function changeApp(ctx) {
  if (!["install", "remove"].includes(ctx.setting)) throw new Error("Use app install or remove.");
  const place = appLocationName(ctx.platform ?? process.platform);
  const install = ctx.setting === "install";
  if (ctx.preview) {
    ctx.report("app", install ? `Would add Harness Hub to the ${place}.` : `Would remove Harness Hub from the ${place}.`, "planned");
    return;
  }
  if (!install) {
    ctx.report("app", await removeApp(ctx) ? `Removed Harness Hub from the ${place}.` : `Harness Hub is not in the ${place}.`);
    return;
  }
  const { exe, shortcut } = await installApp(ctx);
  if (shortcut) {
    ctx.report("app", (ctx.platform ?? process.platform) === "win32"
      ? "Added Harness Hub to the Start menu. To pin it, open it, right-click its taskbar icon and choose Pin to taskbar."
      : `Added Harness Hub to the ${place}.`);
  } else {
    ctx.report("app", `Could not add the ${place} entry. Another program may already use the name Harness Hub there. Open ` + exe + " instead.", "warning");
  }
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
  if (!options.component && Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("The full manager requires Node.js 24 or newer.");
  // Background external CLI updates (clients) never touch the Agent Hub install or transaction
  // journal, so they use their own lock and never block an Agent Hub self-update, while still
  // staying out when a manager transaction is already running.
  const dir = managerHome(options.home);
  if (!isPreview(options) && options.action === "clients" && isLocked(dir, "manager.lock")) {
    throw new Error("Another update is running.");
  }
  const lockFile = options.action === "clients" ? "clients.lock" : "manager.lock";
  const release = isPreview(options) ? null : lock(dir, lockFile);
  try {
    return await runManager(options);
  } finally {
    release?.();
  }
}
async function runManager(options) {
  const events = [];
  const ctx = context(options, events);
  if (ctx.action === "check") {
    const result = await checkRelease({ fetch: ctx.fetch });
    if (result.warning) ctx.report("source", result.warning, "warning");
    else if (result.available) ctx.report("source", result.message ?? "Update available", "available");
    else ctx.report("source", result.message ?? "Up to date", "info");
    if (options.background && result.available) notify();
    return events;
  }
  if (options.due && !(ctx.action === "clients" && options.clientUpdate === true)) throw new Error("--due only works with clients update.");
  if (ctx.action === "rea") {
    const reaAction = ctx.reaAction ?? "status";
    const reaModule = await loadReaModule();
    if (reaModule === null) throw new Error("REA support is not in this minimal copy.");
    const { runReaCommand, REA_CREDIT, isReaLockHeld } = reaModule;
    if (ctx.preview && !["status", "check", "identify"].includes(reaAction)) {
      return [{
        id: "rea",
        message: reaDryRunMessage(reaAction, ctx.version),
        status: "planned",
        credit: REA_CREDIT,
      }];
    }
    return runReaCommand({
      stateDir: ctx.stateBase,
      action: reaAction,
      version: ctx.version,
      pin: ctx.pin === true,
      autoUpdate: ctx.autoUpdate,
      clients: ctx.clients,
      force: ctx.force === true,
      filePath: ctx.filePath,
      projectDir: ctx.projectsDir,
      launcher: ctx.reaLauncher,
      registry: ctx.reaRegistry,
      nodeVersion: ctx.nodeVersion,
      now: ctx.now,
      env: ctx.env,
      home: ctx.home,
      isBusy: () => isHelperRunning(ctx.stateBase) || isReaLockHeld(ctx.stateBase),
      dryRun: ctx.preview === true,
    });
  }
  if (ctx.action === "clients") {
    if (options.clientUpdate === true || Array.isArray(options.clientIds)) {
      if (options.due) {
        const { runDueClientUpdates } = await import("./auto-update.js");
        // A helper that is running keeps its app in use. The open window starts this again when it is done.
        const canRun = options.clientIds?.length > 0 || !isHelperRunning(ctx.stateBase);
        if (!ctx.preview && canRun) await runDueClientUpdates(ctx, options.clientIds);
        return events;
      }
      const { installClients, listClients, updateClients } = await import("./clients.js");
      ctx.report("clients", "Client changes are not recorded in the update journal.", "info");
      if (options.clientUpdate === true) {
        const results = await updateClients(options.clientIds ?? [], ctx);
        if (!results.length) ctx.report("clients", "No agent apps are installed.");
      } else {
        await installClients(options.clientIds, ctx);
      }
    } else {
      const { listClients } = await import("./clients.js");
      for (const client of await listClients(ctx)) {
        const parts = [client.installed ? `${client.title} installed` : `${client.title} not installed`];
        if (client.installed) parts.push(`sign in: ${client.signIn}`);
        else if (client.canInstall) parts.push("available to install");
        else parts.push(`install from ${client.docs}`);
        events.push({ id: client.id, message: parts.join("; "), status: "info" });
      }
    }
    return events;
  }
  if (ctx.action === "terminal") {
    const result = await launchTerminal({
      dir: options.projectsDir || ctx.root,
      platform: options.platform,
      env: ctx.env,
      exists: options.exists,
      statSync: options.statSync,
      spawnImpl: options.spawnImpl,
      dryRun: ctx.preview,
    });
    ctx.report(
      "terminal",
      ctx.preview
        ? `Would open a terminal window in ${result.dir}.`
        : `Opened a terminal window in ${result.dir}.`,
      ctx.preview ? "planned" : "info",
    );
    events[events.length - 1].folder = result.dir;
    return events;
  }
  if (ctx.action === "cleanup") {
    if (!ctx.confirmed || ctx.preview) {
      if (!reportCleanup(ctx, events)) ctx.report("cleanup", "No old files to clean up");
      return events;
    }
    if (isHelperRunning(ctx.stateBase))
      throw new Error("Agent calls in progress. Retry after they finish.");
    const result = applyCleanup(ctx);
    if (result.changed) {
      ctx.report("cleanup", "The list changed. Nothing was removed. Preview cleanup again.", "warning");
      return events;
    }
    if (!result.removed.length && !result.failed.length)
      ctx.report("cleanup", "No old files to clean up");
    for (const item of result.removed)
      ctx.report("cleanup", "Removed " + cleanupMessage(item), "info");
    for (const failure of result.failed)
      ctx.report(
        "cleanup",
        "Could not remove " + cleanupMessage(failure.candidate) + " " + failure.message,
        "warning",
      );
    return events;
  }
  if (ctx.action === "doctor") {
    if (options.provider !== undefined) {
      const result = await providerEntry(ctx);
      ctx.report("provider", result.message, result.status);
      return events;
    }
    const marker = packageMarker();
    if (marker?.status === "installing")
      ctx.report("version", "Interrupted package installation. Run agent-hub update to resume.", "warning");
    const message = marker?.status === "installing" ? null : installedVersionMessage(marker);
    if (message) ctx.report("version", message);
    for (const check of await healthChecks(ctx)) ctx.report(check.id, check.message, check.status);
  }
  const tx = new Transaction(ctx.dir);
  let started = false;
  try {
    if (ctx.action === "rollback") {
      await recover(ctx, tx, true);
      return events;
    }
    if (fs.existsSync(tx.path)) {
      if (ctx.action === "repair" && !ctx.preview) {
        await recover(ctx, tx, false);
        return events;
      }
      if (!ctx.preview) throw new Error("Interrupted update. Run repair to recover first.");
      ctx.report("manager", "Interrupted transaction. Run repair.", "warning");
    }
    if (ctx.action === "notifications") {
      if (!["on", "off"].includes(options.setting)) throw new Error("Use notifications on or off.");
      ctx.report("notifications", options.setting);
      if (!ctx.preview) atomic(join(ctx.dir, "notifications"), options.setting);
      return events;
    }
    if (ctx.action === "autolaunch") {
      if (!["on", "off"].includes(options.setting)) throw new Error("Use autolaunch on or off.");
      const on = options.setting === "on";
      if (!ctx.preview) saveAutoLaunch(ctx.dir, on);
      ctx.report("autolaunch", on
        ? "The manager opens when Claude Code, Codex, Antigravity or DeepSeek starts."
        : "The manager no longer opens by itself.", ctx.preview ? "planned" : "info");
      return events;
    }
    if (ctx.action === "autoupdate") {
      if (!["on", "off"].includes(options.setting)) throw new Error("Use autoupdate on or off.");
      const on = options.setting === "on";
      if (!ctx.preview) {
        const { saveAutoUpdate } = await import("./auto-update.js");
        saveAutoUpdate(ctx.dir, on);
      }
      ctx.report("autoupdate", on
        ? "The agent apps are updated when Harness Hub opens. One that is in use gets its turn when you close it."
        : "The agent apps are no longer updated by themselves.", ctx.preview ? "planned" : "info");
      return events;
    }
    if (ctx.action === "app") {
      await changeApp(ctx);
      return events;
    }
    if (ctx.action === "variant") {
      if (!isRuntimeMode(options.setting)) throw new Error("Use variant auto, js or rust.");
      const mode = options.setting;
      const previous = readRuntimeMode(ctx.stateBase);
      if (ctx.preview) {
        ctx.report("variant", `Would save runtime variant: ${RUNTIME_LABELS[mode]}.`, "planned");
        events[events.length - 1].mode = mode;
        events[events.length - 1].restartRequired = false;
        return events;
      }
      try {
        writeRuntimeMode(ctx.stateBase, mode);
      } catch {
        throw new Error("Could not save the runtime variant. Check that the Agent Hub state folder is writable.");
      }
      const changed = previous !== mode;
      ctx.report(
        "variant",
        changed
          ? `Runtime variant saved: ${RUNTIME_LABELS[mode]}. Restart open agent apps and the Harness Hub window to load it.`
          : `Runtime variant is already ${RUNTIME_LABELS[mode]}.`,
      );
      events[events.length - 1].mode = mode;
      events[events.length - 1].restartRequired = changed;
      return events;
    }
    if (!ctx.preview && isHelperRunning(ctx.stateBase) && !ctx.component)
      throw new Error("Agent calls in progress. Retry after they finish.");
    if (!ctx.preview && packageMarker()?.status === "installing" &&
        (ctx.action !== "update" || ctx.local || ctx.component))
      throw new Error("The Agent Hub update was interrupted. Run agent-hub update to resume.");
    started = !ctx.preview;
    await updateSource(ctx, tx);
    const packageEntry = tx.entries.find((e) => e.kind === "package");
    if (!ctx.component && !ctx.uninstall) {
      ctx.progress("Checking packages…", 66);
      let ready;
      try {
        ready = dependencies(ctx, tx);
      } catch (error) {
        if (!packageEntry) throw error;
        throw new Error("The Agent Hub update installed the app. Close clients and run agent-hub repair. " + error.message);
      }
      if (!ready) {
        ctx.report("manager", "Dependency installation required before remaining checks", "warning");
        return events;
      }
    }
    if (packageEntry || tx.entries.some((e) => e.kind === "source")) {
      ctx.progress("Updating integrations…", 72);
      // Re-enter the newly fetched engine with a clean module cache.
      const phaseOptions = { ...options };
      delete phaseOptions.onProgress;
      delete phaseOptions.phaseTimeoutMs;
      delete phaseOptions.phaseKillGraceMs;
      const child = await runPhaseSubprocess(
        join(root, "src/updater/phase.js"),
        JSON.stringify({ id: tx.id, options: phaseOptions }),
        ctx.progress,
        {
          timeoutMs: options.phaseTimeoutMs,
          killGraceMs: options.phaseKillGraceMs,
        },
      );
      if (child.timedOut && !child.exited) {
        // Do not run rollback while the reconciliation child may still be writing the transaction.
        started = false;
        throw new Error(
          "Update reconciliation timed out and is still stopping. Preserve the manager journal and run agent-hub repair once it finishes.",
        );
      }
      tx.load();
      if (child.status !== 0)
        throw new Error(
          packageEntry
            ? "The Agent Hub update installed the new release but could not finish integration. Run repair to finish."
            : "New release failed reconciliation. Reverting update.",
        );
      events.push(...JSON.parse(child.stdout));
      if (packageEntry) {
        const version = packageEntry.after?.version;
        events.push({
          id: "source",
          status: "info",
          message:
            (version ? `Updated to Agent Hub ${version}.` : "Agent Hub updated.") +
            " Restart open agent apps and shells to load the new version.",
        });
      }
    } else await phase(ctx, tx);
    if (!ctx.preview) tx.commit();
    if (!ctx.preview && ctx.uninstall && !ctx.only && !ctx.component) {
      const place = appLocationName(ctx.platform ?? process.platform);
      try {
        if (await removeApp(ctx))
          ctx.report("app", `Removed Harness Hub from the ${place}.`);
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
    if (!ctx.preview && ["install", "update"].includes(ctx.action) && !ctx.uninstall) {
      try {
        reportCleanup(ctx, events);
      } catch {}
    }
    return events;
  } catch (error) {
    if (started && fs.existsSync(tx.path)) {
      try {
        await recover(ctx, tx, false);
      } catch {
        throw new Error(
          "Rollback incomplete. Preserve the manager journal and run repair after resolving file conflicts.",
        );
      }
    }
    throw error;
  }
}
function runPhaseSubprocess(
  scriptPath,
  stdinPayload,
  onProgress,
  { timeoutMs = 540_000, killGraceMs = 5_000 } = {},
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
