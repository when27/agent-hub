// On-demand model discovery shared by the MCP list_models tool and `node bin/hub.js models <agent>`.
import { findClaudeAppCommand, isNewerVersion } from "./claude-app.js";
import { dshProfiles, formatDshProfiles } from "./dsh-models.js";
import { spawn } from "cross-spawn";
import { HUB_ROOT, commandExists, effortOptions, hubEnv, modelAliasEntries } from "./config.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { HubRefusal } from "./runner.js";
import { killTree, trackChild } from "./workers.js";

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15000;
export const DEFAULT_DISCOVERY_MAX_BYTES = 4 * 1024 * 1024;

const CLAUDE_DISCOVERY_ARGS = Object.freeze([
  "-p", "--safe-mode",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--disable-slash-commands",
]);

const CLAUDE_INITIALIZE_REQUEST = JSON.stringify({
  type: "control_request",
  request_id: "catalog",
  request: { subtype: "initialize" },
}) + "\n";

/** Parse `agy models` tab-separated output (`id\tdisplayName`) into model entries. */
export function parseAgyModels(stdout) {
  if (typeof stdout !== "string") return null;
  const models = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const id = parts[0].trim();
    if (!id) continue;
    if (parts.length >= 2) {
      const name = parts.slice(1).join("\t").trim();
      models.push(name ? { id, name } : { id });
    } else if (!/\s/.test(id)) {
      models.push({ id });
    }
  }
  return models.length ? models : null;
}

/** Parse `codex debug models` JSON output, keeping `visibility === "list"` entries and reasoning levels. */
export function parseCodexModels(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(data?.models)) return null;
  return data.models
    .filter((m) => m && typeof m === "object" && m.visibility === "list" && typeof m.slug === "string" && m.slug)
    .map((m) => {
      const name = typeof m.display_name === "string" && m.display_name
        ? m.display_name
        : (typeof m.name === "string" && m.name ? m.name : undefined);
      const rawLevels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
      const efforts = rawLevels
        .map((lvl) => (typeof lvl === "string" ? lvl : (lvl?.effort ?? lvl?.level ?? lvl?.value)))
        .filter((lvl) => typeof lvl === "string" && lvl);
      return {
        id: m.slug,
        ...(name ? { name } : {}),
        ...(efforts.length ? { efforts } : {}),
      };
    });
}

/** The answer to the initialize request in `claude` stream-json output, when it lists models. */
function claudeAnswer(stdout) {
  if (typeof stdout !== "string" || !stdout.trim()) return null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== "{") continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type !== "control_response") continue;
    const answer = obj?.response?.response;
    if (!Array.isArray(answer?.models)) continue;
    const version = /^\d+\.\d+\.\d+/.exec(answer.claude_code_version)?.[0] ?? "";
    return { version, models: answer.models.filter((m) => m && typeof m === "object" && typeof m.value === "string" && m.value) };
  }
  return null;
}

function claudeModel(m, id = m.value) {
  const name = typeof m.displayName === "string" && m.displayName ? m.displayName : undefined;
  const efforts = Array.isArray(m.supportedEffortLevels)
    ? m.supportedEffortLevels.filter((lvl) => typeof lvl === "string" && lvl)
    : [];
  return {
    id,
    ...(name ? { name } : {}),
    ...(efforts.length ? { efforts } : {}),
  };
}

/** Parse `claude` stream-json NDJSON output, reading only `type: "control_response"` model entries. */
export function parseClaudeModels(stdout) {
  return claudeAnswer(stdout)?.models.map((m) => claudeModel(m)) ?? null;
}

/**
 * What the newer Claude Code of the Claude app knows and the `claude` command does not: the models by their full ID,
 * because the command decides itself what an alias such as "opus" means, and a note for the user.
 */
export function newerClaudeModels(commandOutput, appOutput) {
  const command = claudeAnswer(commandOutput);
  const app = claudeAnswer(appOutput);
  if (!command?.version || !app?.version || !isNewerVersion(app.version, command.version)) return null;
  const known = new Set(command.models.flatMap((m) => [m.value, m.resolvedModel]));
  const models = [];
  for (const m of app.models) {
    const id = typeof m.resolvedModel === "string" && m.resolvedModel ? m.resolvedModel : m.value;
    if (m.value === "default" || !id.startsWith("claude-") || known.has(id)) continue;
    known.add(id);
    models.push(claudeModel(m, id));
  }
  if (!models.length) return null;
  const note = `Your claude command is version ${command.version}, and the Claude app already has ${app.version}. `
    + "Its newer models are listed by their full name. Short names such as opus mean them too once the command is up to date. Harness Hub updates it when it opens.";
  return { models, note };
}

/** Run a short, bounded CLI probe in a trusted working directory without project hooks. */
export function runDiscoveryProbe(command, args, {
  cwd = HUB_ROOT,
  env = hubEnv(),
  stdin = null,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  maxBytes = DEFAULT_DISCOVERY_MAX_BYTES,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let tooLarge = false;
    let stdout = "";
    let bytes = 0;
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch {
      return resolve({ ok: false, reason: "CLI discovery failed to start" });
    }

    trackChild(child, { isBrief: true });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      finish({ ok: false, reason: `CLI discovery timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (tooLarge || settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        tooLarge = true;
        killTree(child);
        finish({ ok: false, reason: "CLI discovery output exceeded limit" });
        return;
      }
      stdout += chunk;
    });
    // Drain stderr without retaining raw CLI output so the child never blocks on a full pipe.
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.on("error", () => finish({ ok: false, reason: "CLI discovery failed to start" }));
    child.on("close", (exitCode) => {
      if (timedOut || tooLarge) return;
      if (exitCode !== 0) {
        return finish({ ok: false, exitCode, reason: `CLI discovery exited with code ${exitCode ?? "unknown"}` });
      }
      finish({ ok: true, stdout });
    });

    if (stdin != null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

function discoverySpec(agent) {
  if (agent.responseFormat === "agy" || agent.command === "agy") {
    return { args: ["models"], stdin: null, parse: parseAgyModels };
  }
  if (agent.responseFormat === "codex" || agent.command === "codex") {
    return { args: ["debug", "models"], stdin: null, parse: parseCodexModels };
  }
  if (agent.responseFormat === "claude" || agent.command === "claude") {
    return { args: [...CLAUDE_DISCOVERY_ARGS], stdin: CLAUDE_INITIALIZE_REQUEST, parse: parseClaudeModels };
  }
  return null;
}

function fallbackModels(agent, aliases) {
  const seen = new Set();
  const models = [];
  if (agent.model) {
    seen.add(agent.model);
    models.push({ id: agent.model, default: true });
  }
  for (const entry of aliases) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push({ id: entry.id, ...(entry.name ? { name: entry.name } : {}) });
  }
  return models;
}

/**
 * Discover available models, defaults, aliases and effort levels for one configured agent.
 * Throws HubRefusal when `agentName` is unknown.
 */
export async function listModels(config, agentName, options = {}) {
  const agent = config?.agents?.[agentName];
  if (!agent || !Object.hasOwn(config.agents, agentName)) {
    const known = Object.keys(config?.agents || {});
    throw new HubRefusal(`Unknown agent "${agentName}".${known.length ? ` Known agents: ${known.join(", ")}.` : ""}`);
  }

  const aliases = modelAliasEntries(agent);
  const efforts = effortOptions(agent.alibaba ? { ...agent, alibaba: undefined } : agent) || [];
  const selectable = agent.provider === "gemini" || Boolean(agent.modelArgs?.length) || Boolean(agent.dynamicRoutes);
  const base = {
    agent: agentName,
    title: agent.title || agentName,
    enabled: Boolean(agent.enabled),
    selectable,
    ...(agent.dynamicRoutes ? { dynamicRoutes: true } : {}),
    defaultModel: agent.model || null,
    defaultEffort: agent.effort || null,
    efforts,
    aliases,
    ...(agent.alibaba ? {
      alibaba: {
        model: agent.alibaba.model,
        efforts: Array.isArray(agent.alibaba.efforts) ? agent.alibaba.efforts : [],
      },
    } : {}),
  };

  if (agent.provider === "gemini") {
    return {
      ...base,
      source: "configured",
      fallback: false,
      models: ALLOWED_MODELS.map((id) => ({ id, default: id === agent.model })),
    };
  }

  if (agent.responseFormat === "dsh" || (agent.command === "dsh" && !agent.modelArgs?.length)) {
    return {
      ...base,
      source: "configured",
      fallback: false,
      profiles: await dshProfiles(options.env?.DSH_HOME),
      models: agent.model ? [{ id: agent.model, default: true }] : [],
    };
  }

  const fallback = (unavailableReason) => ({
    ...base, source: "fallback", fallback: true, unavailableReason,
    models: fallbackModels(agent, aliases),
  });
  if (!agent.enabled) return fallback("agent is disabled");
  const spec = discoverySpec(agent);
  if (!spec) return fallback("live discovery is not configured for this CLI");
  const checkCommand = options.commandExists ?? commandExists;
  if (!options.probe && !checkCommand(agent.command)) return fallback(`"${agent.command}" is not on PATH`);

  const probe = options.probe ?? runDiscoveryProbe;
  const ask = (command) => probe(command, spec.args, {
    cwd: options.cwd ?? HUB_ROOT,
    env: options.env ?? hubEnv(),
    stdin: spec.stdin,
    timeoutMs: options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS,
    maxBytes: options.maxBytes ?? DEFAULT_DISCOVERY_MAX_BYTES,
  });
  // With a `probe` of its own, a test decides about the app's copy as well and never starts the real one.
  const findAppCommand = options.findClaudeApp ?? (options.probe ? () => null : findClaudeAppCommand);
  const appCommand = spec.parse === parseClaudeModels ? findAppCommand(options.env ? { env: options.env } : {}) : null;
  const [result, appResult] = await Promise.all([ask(agent.command), appCommand ? ask(appCommand) : null]);

  if (!result?.ok) return fallback(result?.reason || "CLI discovery failed");
  const parsed = spec.parse(result.stdout);
  if (!parsed?.length) return fallback("could not parse CLI model list");
  const newer = appResult?.ok ? newerClaudeModels(result.stdout, appResult.stdout) : null;
  if (newer) parsed.splice(parsed[0].id === "default" ? 1 : 0, 0, ...newer.models);

  for (const model of parsed) {
    if (model.id === agent.model) model.default = true;
    // CLI catalogs can include modes unavailable through the hub.
    if (model.efforts) model.efforts = model.efforts.filter(level => efforts.includes(level));
    if (agent.responseFormat === "agy") {
      const suffix = model.id.split("-").at(-1);
      if (efforts.includes(suffix)) model.efforts = [suffix];
    }
  }
  return { ...base, source: "live", fallback: false, models: parsed, ...(newer ? { note: newer.note } : {}) };
}

/** Format a model catalog returned by `listModels` into readable text for MCP and CLI output. */
export function formatModelCatalog(catalog) {
  const lines = [`${catalog.agent} (${catalog.title})${catalog.enabled ? "" : " [disabled]"}`];
  if (catalog.fallback) {
    lines.push(`Live model discovery unavailable (${catalog.unavailableReason}). Showing configured fallback/defaults:`);
  } else if (catalog.source === "live") {
    lines.push("Source: live CLI discovery");
  } else {
    lines.push("Source: hub configuration");
  }
  if (catalog.note) lines.push(`Note: ${catalog.note}`);

  if (!catalog.selectable) {
    lines.push("Model selection: not supported (fixed by configuration; omit model).");
  }
  lines.push(`Default model: ${catalog.defaultModel || "CLI default (omit model)"}`);
  if (catalog.dynamicRoutes) {
    lines.push('Saved DSH routes: pass provider and model to ask_deepseek (optional profile "desktop" or "headless" when both profiles define the pair). Efforts come from the model\'s declared reasoningEfforts.');
  }

  if (catalog.aliases?.length) {
    const aliasText = catalog.aliases
      .map((a) => `${a.alias} -> ${a.id}${a.name ? ` (${a.name})` : ""}`)
      .join(", ");
    lines.push(`Configured aliases: ${aliasText}`);
  } else if (catalog.agent === "claude") {
    lines.push("CLI aliases: opus, sonnet (pass through to Claude CLI), or any full model ID.");
  } else if (catalog.selectable && catalog.source !== "configured") {
    lines.push("Free-form model IDs: any valid model ID is accepted; omit model for the default.");
  }

  if (catalog.models?.length) {
    lines.push("Models:");
    for (const m of catalog.models) {
      const label = m.name && m.name !== m.id ? ` (${m.name})` : "";
      const def = m.default || m.id === catalog.defaultModel ? " [default]" : "";
      const eff = m.efforts?.length ? ` — efforts: ${m.efforts.join(", ")}` : "";
      lines.push(`- ${m.id}${label}${def}${eff}`);
    }
  } else {
    lines.push("Models: none listed (omit model to use the CLI default, or pass a full model ID).");
  }

  if (catalog.efforts?.length) {
    lines.push(`Accepted effort values: ${catalog.efforts.join(", ")} (default: ${catalog.defaultEffort || "CLI default"})`);
  } else {
    lines.push("Accepted effort values: none");
  }

  if (catalog.alibaba) {
    const alibabaEfforts = catalog.alibaba.efforts?.length ? catalog.alibaba.efforts.join(", ") : "none";
    lines.push(`Alibaba route (alibaba: true / --alibaba): ${catalog.alibaba.model} (one-shot; efforts: ${alibabaEfforts}; cannot be combined with provider, model or profile)`);
  }

  if (catalog.profiles) lines.push(...formatDshProfiles(catalog.profiles));
  return lines.join("\n");
}
