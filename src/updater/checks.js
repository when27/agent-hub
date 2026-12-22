import fs from "node:fs";
import { appStatus } from "./app.js";
import { formatBytes, planCleanup } from "./cleanup.js";

const TWO_GB = 2 * 1024 * 1024 * 1024;

function checkNode(ctx) {
  const configured = ctx.nodeCommand ?? process.execPath;
  const nodePath = configured === "node" ? process.execPath : configured;
  let present = false;
  try {
    present = fs.statSync(nodePath).isFile();
  } catch {
    present = false;
  }
  if (!present) {
    return {
      status: "warning",
      message: `Node.js was not found at ${nodePath}. Install Node.js or run agent-hub update to restore it, then restart your apps.`,
    };
  }
  // Only this process knows its version. Another program is not started just to ask for one.
  if (nodePath !== process.execPath) {
    return { status: "info", message: `Node.js for the apps is at ${nodePath}. This check runs on ${process.version}.` };
  }
  return { status: "info", message: `Node.js ${process.version} at ${nodePath}` };
}

async function checkGit(ctx) {
  const { commandExists } = await import("../config.js");
  const exists = ctx.commandExists ?? ((command) => commandExists(command));
  if (await exists("git")) return { status: "info", message: "Git was found on PATH." };
  return {
    status: "warning",
    message: "Git was not found. High pipeline runs and changed_symbols need it. Install Git and restart your apps.",
  };
}

function checkDisk(ctx) {
  const statfs = ctx.statfsSync ?? fs.statfsSync;
  const info = statfs(ctx.root);
  const freeBytes = Number(info?.bavail) * Number(info?.bsize);
  if (!Number.isFinite(freeBytes) || freeBytes < 0) throw new Error("Invalid disk statistics.");
  const formatted = formatBytes(freeBytes);
  if (freeBytes < TWO_GB) {
    return {
      status: "warning",
      message: `${formatted} free on the drive of Agent Hub. Less than 2 GB is left. Run agent-hub cleanup to remove old files.`,
    };
  }
  return { status: "info", message: `${formatted} free on the drive of Agent Hub` };
}

async function checkConfig(ctx) {
  const { loadConfig, harnessHubError, helperToolsError, readOnlyFallbackError } = await import("../config.js");
  const { evaluateDelegationPolicy } = await import("../delegation/policy.js");
  let config;
  try {
    if (ctx.config !== undefined) {
      config = ctx.config;
    } else {
      const envPath = typeof ctx.env?.AGENT_HUB_CONFIG === "string"
        ? ctx.env.AGENT_HUB_CONFIG.trim()
        : "";
      const path = ctx.configPath ?? (envPath || undefined);
      config = path ? loadConfig(path) : loadConfig();
    }
  } catch {
    return {
      status: "warning",
      message: "Agent Hub configuration (agents.config.json) could not be read. Make sure it is a JSON object, then restart your apps.",
    };
  }
  const toolsError = helperToolsError(config);
  if (toolsError) {
    return {
      status: "warning",
      message: 'helperTools in agents.config.json is invalid. Use "all" or a list of lookup tool names, then restart your apps.',
    };
  }
  const settingError = harnessHubError(config) ?? readOnlyFallbackError(config);
  if (settingError) return { status: "warning", message: `${settingError} Fix it, then restart your apps.` };
  const policy = evaluateDelegationPolicy(config, { readOnly: false });
  if (policy?.reasonCode === "invalid_policy") {
    return {
      status: "warning",
      message: `Approval policy is invalid: ${policy.reason} Fix agents.config.json, then restart your apps.`,
    };
  }
  return { status: "info", message: "Agent Hub configuration is valid." };
}

function checkCleanup(ctx) {
  const candidates = planCleanup(ctx);
  if (!candidates.length) return null;
  const bytes = candidates.reduce((total, item) => total + (Number.isFinite(item.bytes) ? item.bytes : 0), 0);
  const count = candidates.length;
  return {
    status: "info",
    message: `${count} old ${count === 1 ? "file" : "files"} (${formatBytes(bytes)}) can be removed with agent-hub cleanup`,
  };
}

function checkApp(ctx) {
  const platform = ctx.platform ?? process.platform;
  if (platform !== "win32") return null;
  const status = appStatus({ home: ctx.home, root: ctx.root, platform });
  if (!status?.supported) return null;
  if (!status.installed) {
    return { status: "info", message: "The Harness Hub app is not installed. Run agent-hub app install to add it to the Start menu." };
  }
  if (!status.current) {
    return { status: "warning", message: "The Start menu still opens the manager. Run agent-hub app install to replace it with Harness Hub." };
  }
  return { status: "info", message: "The Harness Hub app is installed." };
}

const CHECKS = [
  {
    id: "node",
    run: checkNode,
    warning: "The Node.js check failed. Run agent-hub update or reinstall Node.js.",
  },
  {
    id: "git",
    run: checkGit,
    warning: "The Git check failed. Install Git and restart your apps.",
  },
  {
    id: "disk",
    run: checkDisk,
    warning: "The disk space check failed. Check free space on the drive with Agent Hub, or run agent-hub cleanup.",
  },
  {
    id: "config",
    run: checkConfig,
    warning: "The Agent Hub configuration check failed. Check agents.config.json and restart your apps.",
  },
  {
    id: "cleanup",
    run: checkCleanup,
    warning: "The old files check failed. Run agent-hub cleanup to see whether old files can be removed.",
  },
  {
    id: "app",
    run: checkApp,
    warning: "The Harness Hub app check failed. Run agent-hub app install.",
  },
];

/** Extra doctor checks. Never throws: a failed check becomes a warning for that check only. */
export async function healthChecks(ctx = {}) {
  const results = [];
  for (const check of CHECKS) {
    try {
      const result = await check.run(ctx);
      if (!result) continue;
      results.push({
        id: check.id,
        message: result.message,
        status: result.status === "warning" ? "warning" : "info",
      });
    } catch {
      results.push({ id: check.id, message: check.warning, status: "warning" });
    }
  }
  return results;
}
