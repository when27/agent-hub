import fs from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  root, managerHome, notify, realHome, selectNodeCommand, isPrivateRuntime,
} from "./platform.js";
import { Transaction, lock, read, atomic } from "./transaction.js";
import {
  updateSource, dependencies, dependencyHash, checkRelease, packageMarker, installedVersionMessage,
} from "./source.js";
import { activeServers, fingerprint } from "./runtime.js";
import { isAlive } from "../locks.js";
import { applyCleanup, cleanupMessage, cleanupPlanId, planCleanup } from "./cleanup.js";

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
];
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
    !isPrivateRuntime(saved, home) &&
    !fs.existsSync(saved)
  )
    report("node", "Configured runtime missing. Using current Node instead.", "warning");
  return {
    ...options,
    home,
    dir,
    stateFile,
    previous,
    state,
    report,
    root,
    env: options.env || process.env,
    stateBase: resolve(options.stateBase || process.env.AGENT_HUB_STATE_DIR || root),
    preview:
      !!options.dryRun ||
      options.action === "doctor" ||
      (options.action === "cleanup" && options.confirmed !== true),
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
function busy(base) {
  const folder = join(base, "run");
  return (
    fs.existsSync(folder) &&
    fs.readdirSync(folder).some((name) => isAlive(Number(name.match(/^(\d+)-/)?.[1])))
  );
}
export async function manage(options) {
  if (!actions.includes(options.action)) throw new Error("Unknown action.");
  if (options.only && options.component && options.component !== "skills")
    throw new Error("Use --harness only with client integrations.");
  if (!options.component && Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("The full manager requires Node.js 24 or newer.");
  const preview =
    options.dryRun ||
    ["doctor", "check"].includes(options.action) ||
    (options.action === "cleanup" && options.confirmed !== true);
  const release = preview ? null : lock(managerHome(options.home));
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
  if (ctx.action === "clients") {
    const { installClients, listClients } = await import("./clients.js");
    if (Array.isArray(options.clientIds)) {
      ctx.report("clients", "Client changes are not recorded in the update journal.", "info");
      await installClients(options.clientIds, ctx);
    } else {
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
  if (ctx.action === "cleanup") {
    if (!ctx.confirmed || ctx.preview) {
      if (!reportCleanup(ctx, events)) ctx.report("cleanup", "No old files to clean up");
      return events;
    }
    if (busy(ctx.stateBase))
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
    const marker = packageMarker();
    if (marker?.status === "installing")
      ctx.report("version", "Interrupted package installation. Run agent-hub update to resume.", "warning");
    const message = marker?.status === "installing" ? null : installedVersionMessage(marker);
    if (message) ctx.report("version", message);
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
    if (!ctx.preview && busy(ctx.stateBase) && !ctx.component)
      throw new Error("Agent calls in progress. Retry after they finish.");
    if (!ctx.preview && packageMarker()?.status === "installing" &&
        (ctx.action !== "update" || ctx.local || ctx.component))
      throw new Error("The Agent Hub update was interrupted. Run agent-hub update to resume.");
    started = !ctx.preview;
    await updateSource(ctx, tx);
    const packageEntry = tx.entries.find((e) => e.kind === "package");
    if (!ctx.component && !ctx.uninstall) {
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
      // Re-enter the newly fetched engine with a clean module cache.
      const child = spawnSync(process.execPath, [join(root, "src/updater/phase.js")], {
        input: JSON.stringify({ id: tx.id, options }),
        encoding: "utf8",
        windowsHide: true,
        timeout: 600000,
      });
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
  const file = join(dir, "last-check");
  try {
    if (
      read(join(dir, "notifications")) !== "on" ||
      JSON.parse(read(join(dir, "state.json")) || "{}").uninstalled
    )
      return;
    if (Date.now() - Number(read(file) || 0) < 86400000) return;
    atomic(file, String(Date.now()));
    manage({ action: "check", background: true }).catch(() => {});
  } catch {}
}
