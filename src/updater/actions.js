/**
 * What the manager does besides installing. Each action gets the run (`ctx`), the events that it adds to, and the options
 * as they were given. None of them needs the journal of an install, because they change one small thing or only read.
 */
import { join } from "node:path";
import { appLocationName, installApp, removeApp, saveAutoLaunch } from "./app.js";
import { applyCleanup, cleanupMessage, cleanupPlanId, planCleanup } from "./cleanup.js";
import { loadReaModule, notify, reaDryRunMessage } from "./platform.js";
import { isHelperRunning } from "./runtime.js";
import { checkRelease, reportRelease } from "./source.js";
import { launchTerminal } from "./terminal.js";
import { atomic } from "./transaction.js";
import { isRuntimeMode, readRuntimeMode, writeRuntimeMode } from "../runtime-mode.js";

const RUNTIME_LABELS = Object.freeze({
  auto: "Auto (native when available)",
  js: "JavaScript (browser window and JavaScript search)",
  rust: "Rust (native window and native search)",
});

/** Lists the old files that can go and returns how many there are. */
export function reportCleanup(ctx, events) {
  const candidates = planCleanup(ctx);
  const planId = cleanupPlanId(candidates);
  for (const item of candidates)
    events.push({ id: "cleanup", message: cleanupMessage(item), status: "planned", planId });
  return candidates.length;
}

async function check(ctx) {
  const result = await checkRelease({ fetch: ctx.fetch });
  reportRelease(ctx, result);
  if (ctx.background && result.available) notify();
}

async function rea(ctx, events) {
  const reaAction = ctx.reaAction ?? "status";
  const reaModule = await loadReaModule();
  if (reaModule === null) throw new Error("REA support is not in this minimal copy.");
  const { runReaCommand, REA_CREDIT, isReaLockHeld } = reaModule;
  if (ctx.preview && !["status", "check", "identify"].includes(reaAction)) {
    events.push({ id: "rea", message: reaDryRunMessage(reaAction, ctx.version), status: "planned", credit: REA_CREDIT });
    return;
  }
  events.push(...await runReaCommand({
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
  }));
}

async function showClients(ctx, events) {
  const { listClients } = await import("./clients.js");
  for (const client of await listClients(ctx)) {
    const parts = [client.installed ? `${client.title} installed` : `${client.title} not installed`];
    if (client.installed) parts.push(`sign in: ${client.signIn}`);
    else if (client.canInstall) parts.push("available to install");
    else parts.push(`install from ${client.docs}`);
    events.push({ id: client.id, message: parts.join("; "), status: "info" });
  }
}

async function clients(ctx, events) {
  if (ctx.clientUpdate !== true && !Array.isArray(ctx.clientIds)) return showClients(ctx, events);
  if (ctx.due) {
    const { runDueClientUpdates } = await import("./auto-update.js");
    // A helper that is running keeps its app in use. The open window starts this again when it is done.
    const canRun = ctx.clientIds?.length > 0 || !isHelperRunning(ctx.stateBase);
    if (!ctx.preview && canRun) await runDueClientUpdates(ctx, ctx.clientIds);
    return;
  }
  const { installClients, updateClients } = await import("./clients.js");
  ctx.report("clients", "Client changes are not recorded in the update journal.", "info");
  if (ctx.clientUpdate !== true) {
    await installClients(ctx.clientIds, ctx);
    return;
  }
  const results = await updateClients(ctx.clientIds ?? [], ctx);
  if (!results.length) ctx.report("clients", "No agent apps are installed.");
}

async function terminal(ctx, events, options) {
  const result = await launchTerminal({
    dir: options.projectsDir || ctx.root, // not ctx.projectsDir: only a folder that was asked for now
    platform: ctx.platform,
    env: ctx.env,
    exists: ctx.exists,
    statSync: ctx.statSync,
    spawnImpl: ctx.spawnImpl,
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
}

function cleanup(ctx, events) {
  if (ctx.preview) { // also without a confirmation
    if (!reportCleanup(ctx, events)) ctx.report("cleanup", "No old files to clean up");
    return;
  }
  if (isHelperRunning(ctx.stateBase))
    throw new Error("Agent calls in progress. Retry after they finish.");
  const result = applyCleanup(ctx);
  if (result.changed) {
    ctx.report("cleanup", "The list changed. Nothing was removed. Preview cleanup again.", "warning");
    return;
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
}

/** The choice of a setting that is only on or off. */
function isOn(ctx) {
  if (!["on", "off"].includes(ctx.setting)) throw new Error(`Use ${ctx.action} on or off.`);
  return ctx.setting === "on";
}

function notifications(ctx) {
  isOn(ctx);
  ctx.report("notifications", ctx.setting);
  if (!ctx.preview) atomic(join(ctx.dir, "notifications"), ctx.setting);
}

function autolaunch(ctx) {
  const on = isOn(ctx);
  if (!ctx.preview) saveAutoLaunch(ctx.dir, on);
  ctx.report("autolaunch", on
    ? "The manager opens when Claude Code, Codex, Antigravity or DeepSeek starts."
    : "The manager no longer opens by itself.", ctx.preview ? "planned" : "info");
}

async function autoupdate(ctx) {
  const on = isOn(ctx);
  if (!ctx.preview) {
    const { saveAutoUpdate } = await import("./auto-update.js");
    saveAutoUpdate(ctx.dir, on);
  }
  ctx.report("autoupdate", on
    ? "The agent apps are updated when Harness Hub opens. One that is in use gets its turn when you close it."
    : "The agent apps are no longer updated by themselves.", ctx.preview ? "planned" : "info");
}

async function app(ctx) {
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

function variant(ctx, events) {
  if (!isRuntimeMode(ctx.setting)) throw new Error("Use variant auto, js or rust.");
  const mode = ctx.setting;
  const say = (message, status, restartRequired) => events.push({ id: "variant", message, status, mode, restartRequired });
  if (ctx.preview) {
    say(`Would save runtime variant: ${RUNTIME_LABELS[mode]}.`, "planned", false);
    return;
  }
  const previous = readRuntimeMode(ctx.stateBase);
  try {
    writeRuntimeMode(ctx.stateBase, mode);
  } catch {
    throw new Error("Could not save the runtime variant. Check that the Agent Hub state folder is writable.");
  }
  if (previous === mode) say(`Runtime variant is already ${RUNTIME_LABELS[mode]}.`, "info", false);
  else say(`Runtime variant saved: ${RUNTIME_LABELS[mode]}. Restart open agent apps and the Harness Hub window to load it.`, "info", true);
}

/** Actions that have nothing to do with the state of an install, so they run at any time. */
export const freeActions = { check, rea, clients, terminal, cleanup };

/** Settings. They wait until an install that was cut off is put right. */
export const settingActions = { notifications, autolaunch, autoupdate, app, variant };
