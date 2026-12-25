import fs from "node:fs";
import net from "node:net";
import { appStatus } from "./app.js";
import { formatBytes, planCleanup } from "./cleanup.js";
import { findLocalModelServers } from "./local-models.js";
import { autoUpdateOn, describeAutoUpdate } from "./auto-update.js";
import { DEFAULT_API_PORT } from "../openai-api/key.js";

const TWO_GB = 2 * 1024 * 1024 * 1024;
// What DeepSeek Harness calls the two programs. It wants a key for every provider, but they accept any.
const LOCAL_PROVIDERS = {
  ollama: { title: "Ollama", apiKeyEnv: "OLLAMA_API_KEY" },
  lmstudio: { title: "LM Studio", apiKeyEnv: "LMSTUDIO_API_KEY" },
};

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
  const { loadConfig, harnessHubError, helperToolsError, fallbackError } = await import("../config.js");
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
  const settingError = harnessHubError(config) ?? fallbackError(config, "readOnlyFallback") ?? fallbackError(config, "editFallback");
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

/** Listens on the port for a moment. Nothing connects to it. */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function checkPort(ctx) {
  if (await (ctx.isPortFree ?? isPortFree)(DEFAULT_API_PORT)) return null;
  return {
    status: "info",
    message: `Port ${DEFAULT_API_PORT} is in use, by agent-hub serve or another program. Use agent-hub serve --port N if it does not start.`,
  };
}

async function checkLocalModels(ctx) {
  const servers = await (ctx.findLocalModelServers ?? findLocalModelServers)({ env: ctx.env });
  return servers.filter((server) => server.state !== "off").map(({ title, port, state, models }) => {
    if (state === "other") return { status: "info", message: `Port ${port}, where ${title} usually listens, is used by another program.` };
    const provider = Object.keys(LOCAL_PROVIDERS).find((id) => LOCAL_PROVIDERS[id].title === title);
    const save = `run agent-hub doctor --provider ${provider} for an entry that you can paste into DeepSeek Harness`;
    if (!models.length) return { status: "info", message: `${title} is running on port ${port} but has no models. Download one with it, then ${save}.` };
    const count = models.length === 1 ? "1 model" : `${models.length} models`;
    const names = models.slice(0, 5).join(", ") + (models.length > 5 ? ` and ${models.length - 5} more` : "");
    return {
      status: "info",
      message: `${title} is running on port ${port} with ${count}: ${names}. To use them through the hub, ${save}. Then agent-hub models deepseek lists them.`,
    };
  });
}

/** For `doctor --provider`: the model server on this computer as a provider for a DeepSeek Harness profile. */
export async function providerEntry(ctx) {
  const id = String(ctx.provider).toLowerCase().replace("-", "");
  if (!Object.hasOwn(LOCAL_PROVIDERS, id)) throw new Error("Use --provider ollama or --provider lmstudio.");
  const { title, apiKeyEnv } = LOCAL_PROVIDERS[id];
  const servers = await (ctx.findLocalModelServers ?? findLocalModelServers)({ env: ctx.env });
  const server = servers.find((found) => found.title === title);
  const again = `then run agent-hub doctor --provider ${id} again.`;
  if (server?.state !== "running") return { status: "warning", message: `${title} does not answer on this computer. Start it, ${again}` };
  if (!server.models.length) return { status: "warning", message: `${title} has no models. Download one with it, ${again}` };
  return {
    status: "info",
    message: `# Paste this into profiles/headless/cordis.patch.yml in the folder of DeepSeek Harness (${ctx.env?.DSH_HOME || "~/.dsh"}),
# or into profiles/desktop/cordis.patch.yml for its app. Then set the variable ${apiKeyEnv} to any text:
# ${title} does not check it, but DeepSeek Harness wants one.
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      ${id}:
        apiKeyEnv: ${apiKeyEnv}
        api: openai-completions
        baseURL: ${server.url}
        models:
${[...new Set(server.models)].map((name) => `          - id: ${JSON.stringify(name)}`).join("\n")}`,
  };
}

function checkAutoUpdate(ctx) {
  const text = autoUpdateOn(ctx.dir) && describeAutoUpdate(ctx.dir);
  return text ? { status: "info", message: `Automatic updates of the agent apps. ${text}` } : null;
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
  {
    id: "port",
    run: checkPort,
    warning: "The port check failed. Run doctor again.",
  },
  {
    id: "local-models",
    run: checkLocalModels,
    warning: "The check for Ollama and LM Studio failed. Run doctor again.",
  },
  {
    id: "autoupdate",
    run: checkAutoUpdate,
    warning: "The result of the last automatic update could not be read.",
  },
];

/** Extra doctor checks. Never throws: a failed check becomes a warning for that check only. */
export async function healthChecks(ctx = {}) {
  const results = [];
  for (const check of CHECKS) {
    try {
      const found = await check.run(ctx);
      for (const { message, status } of [found ?? []].flat()) results.push({ id: check.id, message, status: status === "warning" ? "warning" : "info" });
    } catch {
      results.push({ id: check.id, message: check.warning, status: "warning" });
    }
  }
  return results;
}
