import { randomUUID } from "node:crypto";
import { setMaxListeners } from "node:events";
import { z } from "zod";
import { HUB_ROOT, callableAgents, commandExists, currentCaller, currentDepth, effortOptions, loadConfig, modelAliasEntries, harnessHubError, fallbackError, hasWorkerChain, presetGuideOptions, sameAgentName } from "./config.js";
import { askWithFallback } from "./fallback.js";
import { HubRefusal, folderSettings, inheritedReadOnly, supportsReadOnly } from "./runner.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { GeminiReader } from "./gemini-client.js";
import { formatModelCatalog, listModels } from "./models.js";
import { WorkerPool, killAllChildren, onShutdown } from "./workers.js";
import {
  MAX_ANTIGRAVITY_RPC_SEC,
  createJobRegistry,
  defaultWaitSec,
  defaultYieldAfterSec,
  formatCancelResult,
  formatStatusResult,
  formatWaitResult,
  formatYieldedJob,
  resolveWaitMs,
  resolveYieldMs,
} from "./async-jobs.js";
import { askBlindBillboard, askPanel, formatBlindBillboardStatus, formatPanel, panelMembers } from "./panel.js";
import { agentStatus, panelStatus, startProgress } from "./progress.js";
import { helperJobsError, helperJobsGuide } from "./helper-jobs.js";
import { presetReplacesJobs } from "./skill-context.js";
import { subHelperError, subHelperNote } from "./sub-helper.js";
import { ROLES, normalizeOrigin } from "./harness-hub/protocol.js";
import { readSettings, updateSettings } from "./harness-hub/settings.js";
import { PRESET_ROLE_SETTING_MAP, presetOverridesFromSettings } from "./pipeline/presets.js";
import {
  BILLBOARD_SLOTS,
  PRESETS,
  PRESET_IDS,
  SEVERITIES,
  VERDICT_DECISIONS,
  acquireFolderLock,
  compileRun,
  formatPresetGuide,
  getPreset,
  getRunStatus,
  heartbeatFolderLock,
  initRun,
  listRuns,
  normalizePreset,
  normalizeRoleOverride,
  preflightPreset,
  readBillboardContext,
  readBillboardNotes,
  readLocks,
  registerProjectRoot,
  releaseFolderLock,
  resolvePreset,
  resolveRunDir,
  roleOverrideError,
  startPatchCycle,
  submitBillboardNote,
  submitDebloatReport,
  submitFinalVerdict,
  submitWorkerReport,
} from "./pipeline/index.js";

import { appRequestTool } from "./connections/mcp.js";
import { createNotifier } from "./connections/notify.js";
import { pluginRoles } from "./plugins/extensions.js";
import { skillNames } from "./skill-server.js";
import { PARTS_ACTIONS, PARTS_DESCRIPTION, READ_ONLY_PARTS_ACTIONS, createPartsActions, partsFields } from "./parts/tools.js";
import { registerTestingTools } from "./testing/tools.js";
import { announcedQueue } from "./work-queue/announce.js";
import { workTool } from "./work-queue/mcp.js";
import { createWorkQueue } from "./work-queue/store.js";
import { readWorkspaces } from "./workspaces/store.js";

export { effortOptions };

/** The MCP model field's description, naming any short aliases and their full IDs. */
export function modelFieldDescription(agent) {
  const base = `Model to use${agent.model ? ` instead of the default, ${agent.model}` : ""}.`;
  const aliases = modelAliasEntries(agent);
  if (!aliases.length) return base;
  const choices = aliases.map(({ alias, id, name }) => `${name ? `${name} (${alias})` : alias} -> ${id}`).join(", ");
  return `${base} Short aliases: ${choices}. ` +
    "Other full model IDs and omitting the field also work.";
}

function codexSessionId(raw) {
  let meta = raw;
  if (typeof meta === "string") {
    try {
      meta = JSON.parse(meta);
    } catch {
      return undefined;
    }
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  for (const key of ["session_id", "thread_id"]) {
    const value = meta[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/** Which chat a call comes from, built once per tool call from the caller and the MCP request. */
export function callOrigin(caller, extra, env = process.env, parentPid = process.ppid) {
  let id;
  if (caller === "claude") {
    id = typeof env.CLAUDE_CODE_SESSION_ID === "string" && env.CLAUDE_CODE_SESSION_ID
      ? env.CLAUDE_CODE_SESSION_ID : undefined;
  } else if (caller === "codex") {
    id = codexSessionId(extra?._meta?.["x-codex-turn-metadata"]);
  }
  return normalizeOrigin({
    harness: caller,
    ...(id ? { id } : {}),
    ...(parentPid ? { pid: parentPid } : {}),
  });
}

const MAX_TIMEOUT_SEC = 5400;
const POLICY_REFUSAL_CODES = new Set(["approval_required", "policy_denied", "invalid_policy"]);

/** Preserve safe policy reason codes for MCP callers while keeping ordinary refusal text unchanged. */
export function refusalText(err, prefix = "") {
  const message = err?.message ?? String(err);
  if (err instanceof HubRefusal && POLICY_REFUSAL_CODES.has(err.code)) return `${err.code}: ${message}`;
  return prefix + message;
}

/** The role parameter: the hub's roles and those of enabled plugins. */
export function roleSchema(roles = []) {
  const added = roles.map(({ id, title, base }) => `${id} (${title}, works as ${base})`).join("; ");
  return z.enum([...ROLES, ...roles.map(({ id }) => id)]).optional().describe(
    "Role contract for the helper: reader, planner, implementor, auditor, test-writer, merger, or debloater. " +
    "Auditor, test-writer, merger, and debloater get focused instructions, all but the merger with a structured JSON handoff; read_only and the normal guards still control permissions." +
    (added ? ` From plugins: ${added.length > 400 ? `${added.slice(0, 399)}…` : added}.` : ""),
  );
}

/** The tools that reach beyond this chat. Each one is offered only when the user has set it up. */
function outsideTools({ stateDir, by, notifier }) {
  const tools = [];
  if (notifier) tools.push(workTool({ queue: announcedQueue(createWorkQueue({ stateDir }), notifier), by }));
  const appRequest = appRequestTool({ stateDir });
  if (appRequest) tools.push(appRequest);
  return tools;
}

/** What the workspaces change for the hub's folder, and which ones exist. */
function workspaceLines(stateDir, active, problem) {
  if (problem) return ["", `[agent-hub workspaces] Calls are refused until this is fixed: ${problem}`];
  const entries = Object.entries(readWorkspaces(stateDir).workspaces);
  if (!entries.length) return [];
  const shown = entries.slice(0, 20).map(([name, { path }]) => `${name} (${path})`).join(", ");
  return [
    "",
    `[agent-hub workspaces] ${active ? `This folder uses the settings of the workspace "${active}".` : "This folder belongs to no workspace."} ` +
      `Pass one of these folders as cwd to use its settings: ${shown}${entries.length > 20 ? ` and ${entries.length - 20} more` : ""}.`,
  ];
}

const PIPELINE_ROLE_PARAMS = [
  ["worker", "worker", 'Preferred worker model override for set_preset ({ agent, model?, effort?, alibaba?, provider?, profile?, label? }) or "default" to reset.'],
  ["reader", "reader", 'Preferred reader model override for set_preset, or "default" to reset.'],
  ["auditor", "auditor", 'Preferred auditor model override for set_preset ({ agent, model?, effort?, alibaba?, provider?, profile?, label? }) or "default" to reset.'],
  ["architect", "architect", 'Preferred architect/planner model override for set_preset, or "default" to reset.'],
  ["orchestrator", "orchestrator", 'Preferred High orchestrator model override for set_preset, or "default" to reset.'],
  ["compiler", "compiler", 'Preferred High compiler/gate model override for set_preset, or "default" to reset.'],
  ["billboard_glm", "billboardGlm", 'High Blind Billboard GLM slot model override for set_preset, or "default" to reset.'],
  ["billboard_qwen", "billboardQwen", 'High Blind Billboard Qwen slot model override for set_preset, or "default" to reset.'],
  ["billboard_opus", "billboardOpus", 'High Blind Billboard Opus slot model override for set_preset, or "default" to reset.'],
  ["billboard_neon", "billboardNeon", 'High Blind Billboard Neon slot model override for set_preset, or "default" to reset.'],
  ["test_writer", "testWriter", 'Preferred Test Writer model override for set_preset, or "default" to reset.'],
  ["debloater", "debloater", 'Preferred Debloater model override for set_preset, or "default" to reset.'],
];

function presetRoleSettings(settings) {
  return Object.fromEntries(Object.values(PRESET_ROLE_SETTING_MAP).map((key) => [key, settings?.[key] ?? null]));
}

export function registerAgentTools(server, {
  config: providedConfig,
  stateDir: providedStateDir,
  workspace,
  listOnly = false,
} = {}) {
  const config = providedConfig ?? loadConfig();
  // Separate MCP clients, but preserve the parent conversation on nested calls.
  const scope = process.env.AGENT_HUB_SCOPE || randomUUID();
  const caller = listOnly ? "unknown" : currentCaller();
  const stateDir = providedStateDir || process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
  // Listing the full connection's tools should not depend on the environment of the process that asks.
  const depth = listOnly ? 0 : currentDepth();
  const readOnly = listOnly ? false : inheritedReadOnly();
  const roleField = roleSchema(pluginRoles(stateDir));

  // Opt-in persistent helper processes, owned by this server and stopped with it.
  const workers = config.workers || {};
  const pool = !listOnly && workers.enabled
    ? new WorkerPool({ idleMs: (workers.idleMinutes ?? 10) * 60000, maxWorkers: workers.maxWorkers ?? 4 })
    : undefined;
  const reader = listOnly ? undefined : new GeminiReader();
  // Aborted on shutdown, so panels stop starting members and running calls stop their helpers.
  const stopping = listOnly ? undefined : new AbortController();
  if (stopping) {
    try { setMaxListeners(0, stopping.signal); } catch { /* older Node fallback */ }
  }
  const jobRegistry = listOnly ? undefined : createJobRegistry({ stoppingSignal: stopping.signal });
  const defaultYieldSec = defaultYieldAfterSec(caller);
  const waitSecDefault = defaultWaitSec(caller);
  const maxRpcSec = caller === "antigravity" ? MAX_ANTIGRAVITY_RPC_SEC : null;
  const hasChain = depth === 0 && hasWorkerChain(() => config);
  const guideOptions = { ...presetGuideOptions(caller, () => config), hasChain };
  const chain = hasChain && !listOnly ? createPartsActions({ config, stateDir, caller, reader, jobRegistry }) : undefined;
  const notifier = depth === 0 && !readOnly && config.workQueue?.enabled === true ? createNotifier({ stateDir }) : undefined;
  const shutdown = listOnly ? undefined : onShutdown(() => {
    stopping.abort();
    notifier?.close();
    chain?.close();
    jobRegistry.close();
    reader.close();
    pool?.close(); // stdin EOF now, forced tree kill after a grace period
    // One-shot helpers may be mid-edit; with the hub gone their folder lock would be cleared while
    // they keep writing, so they stop now.
    killAllChildren();
  });

  const skills = skillNames.describe("Names from the get_skills index that match the assignment. The hub includes their text, plus the index, for each non-Gemini helper; helpers can load more themselves.");
  const backgroundField = z
    .boolean()
    .optional()
    .describe("If true, start the call in the background and return a job_id immediately; wait and retrieve the full result with wait_jobs.");
  const yieldAfterField = z
    .number()
    .int()
    .positive()
    .max(3600)
    .optional()
    .describe(
      defaultYieldSec
        ? `Yield a background job_id if still running after this many seconds so the host MCP client does not time out (default ${defaultYieldSec}s${maxRpcSec ? `, clamped to ${maxRpcSec}s` : ""} for ${caller}).`
        : "Yield a background job_id if still running after this many seconds so long calls can be continued with wait_jobs.",
    );

  server.registerTool(
    "list_agents",
    {
      title: "List hub agents",
      description: "List the agents agent-hub knows about, whether each one can be called from here, and why not if it cannot.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      let settings = config, workspace, workspaceProblem;
      try {
        ({ config: settings, workspace } = folderSettings(config, undefined, { isEditing: false }));
      } catch (err) {
        workspaceProblem = err.message;
      }
      const fallbacks = [["readOnlyFallback", "read-only fallback"], ["editFallback", "editing fallback"]]
        .map(([key, label]) => ({ key, label, problem: fallbackError(settings, key) }));
      const lines = Object.entries(settings.agents).map(([name, agent]) => {
        const reasons = [];
        if (sameAgentName(name, caller)) reasons.push("this is you");
        if (!agent.enabled) reasons.push("disabled in config");
        if (agent.enabled && agent.provider !== "gemini" && !commandExists(agent.command)) reasons.push(`"${agent.command}" not on PATH`);
        if (inheritedReadOnly() && !supportsReadOnly(agent)) reasons.push("no read-only mode, and you were started read-only");
        const status = reasons.length ? `unavailable (${reasons.join(", ")})` : `available as ask_${name}`;
        const subHelper = subHelperNote(agent, name);
        const fallback = fallbacks.filter(({ key, problem }) => !problem && settings[key]?.[name]?.length)
          .map(({ key, label }) => `; ${label}: ${settings[key][name].map((entry) => entry.agent).join(", ")}`).join("");
        return `- ${name} (${agent.title || name}): ${status}${subHelper ? `; ${subHelper}` : ""}${fallback}`;
      });
      if (currentDepth() === 0) {
        lines.push("- ask_panel: ask several of these at once, read-only, answers side by side (or blind_billboard for High preset)");
        lines.push("- pipeline: operation presets (low/medium/high) and High DevOps pipeline locks, diff gate, blind billboard and verdict");
      }
      lines.push("- wait_jobs: long-poll, inspect, or cancel backgrounded or auto-yielded ask_* and ask_panel jobs");
      lines.push("", `You are: ${caller}. Hub depth: ${currentDepth()} of ${settings.maxDepth}.`);
      const savedSettings = readSettings(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT);
      if (savedSettings.preset) {
        const presetGuide = formatPresetGuide(savedSettings.preset, presetOverridesFromSettings(savedSettings), { ...presetGuideOptions(caller, () => settings), hasChain });
        if (presetGuide) lines.push("", `[agent-hub operation preset] ${presetGuide}`);
      }
      if (inheritedReadOnly()) lines.push("You were started read-only, so every call you make is read-only too.");
      const subHelperProblems = Object.entries(settings.agents)
        .map(([name, agent]) => subHelperError(agent, name))
        .filter(Boolean);
      if (subHelperProblems.length) {
        lines.push("", `[agent-hub subHelper] Left out: ${subHelperProblems.join(" ")}`);
      }
      for (const { label, problem } of fallbacks) if (problem) lines.push("", `[agent-hub ${label}] Off: ${problem}`);
      const jobsProblem = helperJobsError(settings);
      if (jobsProblem) {
        lines.push("", `[agent-hub helper jobs] Left out: ${jobsProblem}`);
      } else if (!presetReplacesJobs()) {
        const jobs = helperJobsGuide(settings, {
          caller,
          isInstalled: (agent) => agent?.provider === "gemini" || Boolean(agent?.command && commandExists(agent.command)),
        });
        if (jobs) lines.push("", jobs);
      }
      const harnessHubProblem = harnessHubError(settings);
      if (harnessHubProblem) {
        lines.push("", `[agent-hub harness hub] Off: ${harnessHubProblem}`);
      }
      lines.push(...workspaceLines(stateDir, workspace, workspaceProblem));
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  const modelAgents = Object.keys(config.agents);
  server.registerTool(
    "list_models",
    {
      title: "List agent models",
      description: "List available models, defaults, aliases and effort levels for an agent. Queries supported CLIs on demand. DSH shows hub routes and saved profile models; ask_deepseek can call a saved provider/model pair by passing provider and model. Gemini uses the hub allowlist.",
      inputSchema: {
        agent: (modelAgents.length ? z.enum(modelAgents) : z.string().min(1))
          .describe("Agent name from agents.config.json (for example codex, claude, antigravity, deepseek, qwen, glm, gemini)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ agent }) => {
      try {
        const catalog = await listModels(config, agent);
        return { content: [{ type: "text", text: formatModelCatalog(catalog) }] };
      } catch (err) {
        const prefix = err instanceof HubRefusal ? "" : `agent-hub could not list models for ${agent}: `;
        return { isError: true, content: [{ type: "text", text: prefix + err.message }] };
      }
    },
  );

  for (const [name, agent] of callableAgents(config, caller)) {
    const api = agent.provider === "gemini";
    const canReadOnly = !api && supportsReadOnly(agent);
    const dynamic = !api && Boolean(agent.dynamicRoutes);
    // Under a read-only parent only read-only helpers are offered, and they always run read-only.
    if (readOnly && !api && !canReadOnly) continue;
    const editNote = readOnly
      ? "Runs read-only, because you were started read-only. "
      : canReadOnly
        ? "Can edit workspace files unless you pass read_only, which you should for questions and reviews. " +
          "Only one helper may edit a folder at a time; a second editing call on the same folder is refused. "
        : "Can edit workspace files. Only one helper may edit a folder at a time. ";
    server.registerTool(
      `ask_${name}`,
      {
        title: `Ask ${agent.title || name}`,
        description:
          (api ? `${agent.description} Recent calls share history in this MCP connection. Use fresh to start over. ` : `${agent.description} ` +
          editNote + "Recent calls to this helper resume automatically. Use fresh for unrelated work. Give it context: " +
          "it cannot see this conversation and cannot ask you questions. It may take several minutes. ") +
          `Call list_models with agent "${name}" for available models, defaults and effort levels.` +
          (dynamic ? " For a saved DSH route, pass provider and model (and profile when both profiles define the pair)." : ""),
        inputSchema: {
          prompt: z.string().min(1).describe("The full question or task, with all the context the other agent needs."),
          ...(!api && { skills }),
          cwd: z
            .string()
            .optional()
            .describe("Absolute path of the folder the agent should work in. Defaults to the hub's working folder."),
          fresh: z.boolean().optional().describe("Start a new conversation instead of resuming the recent one."),
          ...(canReadOnly && !readOnly && {
            read_only: z
              .boolean()
              .optional()
              .describe("Run the helper in its no-edit mode, for questions, reviews and explanations. Read-only calls skip the folder edit lock."),
          }),
          ...(!api && { session_id: z
            .string()
            .optional()
            .describe("Continue an earlier session with this agent, if it supports sessions.") }),
          timeout_sec: z.number().int().positive().max(MAX_TIMEOUT_SEC).optional().describe(`Give up after this many seconds (up to ${MAX_TIMEOUT_SEC}; long DeepSeek runs may exceed one hour).`),
          background: backgroundField,
          yield_after_sec: yieldAfterField,
          ...(api ? { model: z.enum(ALLOWED_MODELS).optional().describe(`Default ${agent.model}`) } : dynamic
            ? {
                provider: z.string()
                  .optional()
                  .describe("Saved DSH provider ID from list_models. Pass it with model; omit provider, model and alibaba for the default route."),
                model: z.string()
                  .optional()
                  .describe("Saved DSH model ID from list_models, passed with provider. Omit for the default route."),
                profile: z.enum(["desktop", "headless"])
                  .optional()
                  .describe("Saved DSH profile to read the provider from when provider and model appear in both desktop and headless profiles."),
              }
            : agent.modelArgs
            ? {
                model: z
                  .string()
                  .optional()
                  .describe(modelFieldDescription(agent)),
              }
            : {}),
          ...(agent.alibaba && {
            alibaba: z
              .boolean()
              .optional()
              .describe(`true runs ${agent.alibaba.model} on Alibaba (one-shot, effort ${agent.alibaba.efforts?.join(", ")}). false or omitted keeps native ${agent.model}. Cannot be combined with provider, model or profile.`),
          }),
          ...(dynamic ? {
            effort: z.string()
              .min(1)
              .optional()
              .describe("Reasoning effort. Native and alibaba routes use their configured levels; a saved DSH route accepts only efforts declared by its model in list_models."),
          } : effortOptions(agent) && {
            effort: z
              .enum(effortOptions(agent))
              .optional()
              .describe(`Reasoning effort${agent.effort ? `, instead of the default ${agent.effort}` : ", instead of the CLI's own default"}.`),
          }),
          role: roleField,
        },
        annotations: { openWorldHint: true, readOnlyHint: api || readOnly },
      },
      async ({ prompt, skills, cwd, fresh, session_id, model, effort, alibaba, provider, profile, timeout_sec, background, yield_after_sec, read_only, role }, extra) => {
        const activity = { started: Date.now() };
        const describe = () => agentStatus(name, activity, { cli: !api });
        const stopProgress = startProgress(extra, describe);
        const origin = callOrigin(caller, extra);
        const yieldMs = resolveYieldMs({ background, yieldAfterSec: yield_after_sec, defaultYieldSec, maxYieldSec: maxRpcSec });
        try {
          const outcome = await jobRegistry.startAndAwait({
            label: `ask_${name}`,
            describeStatus: describe,
            yieldMs,
            requestSignal: extra?.signal,
            run: async (signal) => {
              try {
                const answer = await askWithFallback(config, name, {
                  prompt,
                  skills,
                  cwd,
                  scope,
                  fresh,
                  sessionId: session_id,
                  model,
                  effort,
                  alibaba,
                  provider,
                  profile,
                  timeoutSec: timeout_sec,
                  readOnly: read_only,
                  role,
                  origin,
                  activity,
                  pool,
                  reader,
                  signal,
                });
                return { isError: false, text: answer || `(${name} returned no output)` };
              } catch (err) {
                return {
                  isError: true,
                  text: refusalText(err, err instanceof HubRefusal ? "" : `agent-hub could not get an answer from ${name}: `),
                };
              }
            },
          });
          if (outcome.yielded) {
            return { content: [{ type: "text", text: formatYieldedJob(outcome.job) }] };
          }
          return {
            ...(outcome.result.isError && { isError: true }),
            content: [{ type: "text", text: outcome.result.text }],
          };
        } finally {
          stopProgress();
        }
      },
    );
  }

  if (depth === 0 && !readOnly) {
    for (const { name, handler, ...tool } of outsideTools({ stateDir, by: `${caller}-${scope.slice(0, 8)}`, notifier })) {
      server.registerTool(name, tool, handler);
    }
  }

  // One question to several agents at once, read-only, answers side by side. Offered only to agents
  // the user runs directly: helpers the hub started cannot fan out into more panels.
  const panelNames = Object.keys(config.agents).filter((name) => !sameAgentName(name, caller));
  const defaultPanel = panelMembers(config, caller).map((m) => m.name);
  if (depth === 0 && panelNames.length) {
    server.registerTool(
      "ask_panel",
      {
        title: "Ask a panel of agents",
        description:
          "Ask several agents the same question at once and get their answers side by side: second opinions, " +
          "code reviews, comparing approaches. Every member runs read-only, so nobody edits files. " +
          `Default panel: ${defaultPanel.join(", ") || "none available"} (the paid Gemini API reader joins only when named in agents). ` +
          `Up to ${config.panel?.concurrency ?? config.maxInFlight} run at a time. Give full context: members cannot see this ` +
          "conversation or ask you questions. It may take several minutes.",
        inputSchema: {
          prompt: z.string().min(1).describe("The full question, with all the context the agents need."),
          skills,
          agents: z.array(z.enum(panelNames)).min(1).optional().describe("Who to ask. Defaults to the default panel."),
          cwd: z.string().optional().describe("Absolute path of the folder the agents should look at. Defaults to the hub's working folder."),
          fresh: z.boolean().optional().describe("Start new conversations instead of resuming each member's recent read-only one."),
          timeout_sec: z.number().int().positive().max(MAX_TIMEOUT_SEC).optional().describe(`Give up on a member after this many seconds (up to ${MAX_TIMEOUT_SEC}).`),
          background: backgroundField,
          yield_after_sec: yieldAfterField,
          role: roleField,
          blind_billboard: z.boolean().optional().describe("Run the High-preset 4-family Blind Billboard (GLM-5.4, Qwen4-Max, Opus xhigh, Neon high) into run_id without revealing notes until all 4 lock."),
          run_id: z.string().optional().describe("Pipeline run ID under temporary/ (e.g. run_01) when blind_billboard is true."),
        },
        annotations: { openWorldHint: true, readOnlyHint: false },
      },
      async ({ prompt, agents, skills, cwd, fresh, timeout_sec, background, yield_after_sec, role, blind_billboard, run_id }, extra) => {
        const activity = {};
        const describe = () => panelStatus(activity);
        const stopProgress = startProgress(extra, describe);
        const origin = callOrigin(caller, extra);
        const yieldMs = resolveYieldMs({ background, yieldAfterSec: yield_after_sec, defaultYieldSec, maxYieldSec: maxRpcSec });
        try {
          const outcome = await jobRegistry.startAndAwait({
            label: blind_billboard ? "ask_panel_billboard" : "ask_panel",
            describeStatus: describe,
            yieldMs,
            requestSignal: extra?.signal,
            run: async (signal) => {
              try {
                if (blind_billboard) {
                  if (inheritedReadOnly()) {
                    throw new HubRefusal("Blind billboard panels write run state and cannot run in a read-only connection.");
                  }
                  const report = await askBlindBillboard(config, {
                    projectRoot: cwd || process.cwd(),
                    runId: run_id,
                    prompt,
                    skills,
                    fresh,
                    timeoutSec: timeout_sec,
                    pool,
                    reader,
                    caller,
                    activity,
                    role: role ?? "auditor",
                    origin,
                    signal,
                  });
                  const failed = report.attemptedCount > 0 && report.newlyLockedCount === 0 && !report.unlocked;
                  return { isError: failed, text: formatBlindBillboardStatus(report) };
                }
                const results = await askPanel(config, {
                  prompt, agents, skills, cwd, scope, fresh, timeoutSec: timeout_sec, pool, reader, caller, activity,
                  role, origin, signal,
                });
                const text = formatPanel(results);
                return { isError: results.every((r) => r.answer === undefined), text };
              } catch (err) {
                return {
                  isError: true,
                  text: refusalText(err, err instanceof HubRefusal ? "" : "agent-hub could not run the panel: "),
                };
              }
            },
          });
          if (outcome.yielded) {
            return { content: [{ type: "text", text: formatYieldedJob(outcome.job) }] };
          }
          return {
            ...(outcome.result.isError && { isError: true }),
            content: [{ type: "text", text: outcome.result.text }],
          };
        } finally {
          stopProgress();
        }
      },
    );
  }

  server.registerTool(
    "wait_jobs",
    {
      title: "Wait for or manage background hub jobs",
      description:
        "Long-poll, inspect status, or cancel backgrounded or auto-yielded ask_*, ask_panel and test jobs in this connection. " +
        "Returns immediately when matching jobs finish (up to wait_sec). Waiting on a single finished job returns its output directly.",
      inputSchema: {
        job_ids: z.array(z.string().min(1)).optional().describe("Specific job IDs to target. Omit to target all running or unretrieved jobs."),
        action: z.enum(["wait", "status", "cancel"]).optional().describe('What to do: "wait" (default, long-poll until done), "status" (non-blocking summary), or "cancel" (stop running jobs).'),
        mode: z.enum(["any", "all"]).optional().describe('For action "wait": return as soon as "any" target finishes (default) or wait until "all" finish.'),
        wait_sec: z.number().int().positive().max(MAX_TIMEOUT_SEC).optional().describe(`Maximum seconds to wait before returning running status again (default ${waitSecDefault}s). Waiting never stops the underlying job; poll again as needed.`),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ job_ids, action = "wait", mode = "any", wait_sec }, extra) => {
      if (action === "status") {
        const formatted = formatStatusResult(jobRegistry.listStatus({ jobIds: job_ids }));
        return { ...(formatted.isError && { isError: true }), content: [{ type: "text", text: formatted.text }] };
      }
      if (action === "cancel") {
        const formatted = formatCancelResult(await jobRegistry.cancelJobs({ jobIds: job_ids }));
        return { ...(formatted.isError && { isError: true }), content: [{ type: "text", text: formatted.text }] };
      }
      const stopProgress = startProgress(extra, () => jobRegistry.describeWaitProgress(job_ids));
      try {
        const waitMs = resolveWaitMs({ waitSec: wait_sec, defaultSec: waitSecDefault, maxWaitSec: maxRpcSec });
        const res = await jobRegistry.waitJobs({
          jobIds: job_ids,
          mode,
          waitMs,
          requestSignal: extra?.signal,
        });
        const formatted = formatWaitResult({ ...res, requestedIds: job_ids });
        return { ...(formatted.isError && { isError: true }), content: [{ type: "text", text: formatted.text }] };
      } finally {
        stopProgress();
      }
    },
  );

  if (workspace || listOnly) {
    registerTestingTools(server, {
      stateDir, config, isReadOnly: inheritedReadOnly, jobRegistry, defaultYieldSec, maxYieldSec: maxRpcSec, maxTimeoutSec: MAX_TIMEOUT_SEC,
      withProject: (use) => workspace.manager.withProject(use),
    });
  }

  // Operation presets and High single-branch multi-model DevOps pipeline controller (depth 0 only).
  if (depth === 0) {
    const pipelineFinding = z.object({
      location: z.string().min(1),
      issue: z.string().min(1),
      severity: z.enum(SEVERITIES),
      evidence: z.string().min(1),
    });
    const pipelineDecision = z.object({
      id: z.string().optional(),
      sourceSlot: z.enum(BILLBOARD_SLOTS).optional(),
      location: z.string().optional(),
      severity: z.enum(SEVERITIES).optional(),
      decision: z.enum(VERDICT_DECISIONS),
      rationale: z.string().optional(),
      hasEvidence: z.boolean().optional(),
    });
    const pipelineAssignment = z.object({
      workerId: z.string().min(1),
      paths: z.array(z.string().min(1)).min(1),
      task: z.string().optional(),
      owner: z.string().optional(),
    });
    const roleOverrideSchema = z.union([
      z.enum(["default", "none"]),
      z.object({
        agent: z.string().min(1),
        model: z.string().optional(),
        effort: z.string().optional(),
        alibaba: z.boolean().optional(),
        provider: z.string().optional(),
        profile: z.enum(["desktop", "headless"]).optional(),
        label: z.string().optional(),
      }).strict(),
    ]);
    const READ_ONLY_PIPELINE_ACTIONS = new Set(["preset_info", "preflight", "status", "list", "lock_list", "billboard_context", "read_billboard", ...READ_ONLY_PARTS_ACTIONS]);
    server.registerTool(
      "pipeline",
      {
        title: "Operation presets and DevOps pipeline",
        description:
          "Manage operation presets (low/medium/high, unset by default) and the High single-branch DevOps pipeline under temporary/: " +
          "non-overlapping folder locks with TTL/heartbeat, worker reports, safe-git combined.diff gate, 4-family blind billboard " +
          "(blocked until all 4 lock), Opus verdict reconciliation, a debloat step before push, and hard 2-cycle patch cap. Worker counts are capacity (up to N); " +
          "preflight checks configured routes before starting agents." + (hasChain ? PARTS_DESCRIPTION : ""),
        inputSchema: {
          action: z.enum([
            "preset_info", "set_preset", "preflight", "init", "status", "list",
            "lock_acquire", "lock_heartbeat", "lock_release", "lock_list",
            "submit_report", "compile", "billboard_context", "submit_note",
            "read_billboard", "submit_verdict", "submit_debloat", "start_patch_cycle", ...(hasChain ? PARTS_ACTIONS : []),
          ]).describe("Pipeline or preset action to run."),
          cwd: z.string().optional().describe("Absolute project root folder. Defaults to the hub's working folder."),
          preset: z.enum([...PRESET_IDS, "none"]).optional().describe("Preset name for preset_info, set_preset, preflight, or init."),
          ...Object.fromEntries(PIPELINE_ROLE_PARAMS.map(([param, , description]) => [
            param, roleOverrideSchema.optional().describe(description),
          ])),
          run_id: z.string().optional().describe("Run ID under temporary/ (e.g. run_01). Auto-assigned by init if omitted."),
          task_spec: z.string().optional().describe("Master task spec Markdown for init."),
          assignments: z.array(pipelineAssignment).optional().describe("Worker folder ownership assignments for init."),
          worker_id: z.string().optional().describe("Worker ID (worker_01..worker_06) for locks or reports."),
          owner: z.string().optional().describe("Optional lock owner label."),
          paths: z.array(z.string().min(1)).optional().describe("Relative non-overlapping paths for lock_acquire."),
          ttl_ms: z.number().int().positive().optional().describe("Lock TTL in milliseconds (stale-lock timeout)."),
          files_touched: z.array(z.string()).optional().describe("Files modified by the worker for submit_report."),
          requirements_met: z.array(z.string()).optional().describe("Requirements completed for submit_report."),
          requirements_skipped: z.array(z.string()).optional().describe("Requirements skipped for submit_report."),
          commands: z.array(z.object({ command: z.string().min(1), exitCode: z.number().int().optional(), note: z.string().optional() })).optional().describe("Commands run with exit codes for submit_report."),
          assumptions: z.array(z.string()).optional().describe("Known assumptions for submit_report."),
          notes: z.string().optional().describe("Extra notes for submit_report."),
          release_lock: z.boolean().optional().describe("Release worker folder lock on submit_report (default true)."),
          compiled_brief: z.string().optional().describe("Helium compiled_brief.md content for compile."),
          test_output: z.string().optional().describe("Test/typecheck output summary for compile."),
          discrepancies: z.array(z.string()).optional().describe("Worker claim vs diff discrepancies flagged by Helium."),
          base_ref: z.string().optional().describe("Git base ref for compile (default HEAD). Raw combined.diff is always captured via safe-git."),
          slot: z.enum(BILLBOARD_SLOTS).optional().describe("Blind billboard slot: glm, qwen, neon, or opus."),
          model: z.string().optional().describe("Reviewer model label for submit_note."),
          summary: z.string().optional().describe("Summary for submit_note, submit_verdict or submit_debloat."),
          findings: z.array(pipelineFinding).optional().describe("Evidence-gated findings for submit_note."),
          decisions: z.array(pipelineDecision).optional().describe("Reconciliation decisions (accept/reject/defer) for submit_verdict."),
          approve_push: z.boolean().optional().describe("Approve in submit_verdict (refused if accepted blockers remain); submit_debloat then clears the push."),
          reason: z.string().optional().describe("Reason for start_patch_cycle."),
          blockers: z.array(z.string()).optional().describe("Remaining blocking issues for start_patch_cycle / escalation."),
          ...(hasChain ? partsFields : {}),
        },
      },
      async (args, extra) => {
        const stateDir = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
        const root = args.cwd || process.cwd();
        const needRunDir = () => {
          if (!args.run_id) throw new HubRefusal("Pass run_id (e.g. run_01).");
          return resolveRunDir(root, args.run_id);
        };
        try {
          if (inheritedReadOnly() && !READ_ONLY_PIPELINE_ACTIONS.has(args.action)) {
            throw new HubRefusal(`pipeline action "${args.action}" writes state and cannot run in a read-only connection.`);
          }
          const answer = await chain?.handle(args, { origin: callOrigin(caller, extra), signal: extra?.signal });
          if (answer) return { ...(answer.isError && { isError: true }), content: [{ type: "text", text: answer.text }] };
          let payload;
          switch (args.action) {
            case "preset_info": {
              const saved = readSettings(stateDir);
              const active = saved.preset ?? null;
              const overrides = presetOverridesFromSettings(saved);
              const roleSettings = presetRoleSettings(saved);
              if (args.preset && args.preset !== "none") {
                payload = {
                  active,
                  ...roleSettings,
                  preset: resolvePreset(args.preset, overrides),
                  guide: formatPresetGuide(args.preset, overrides, guideOptions),
                };
              } else {
                payload = {
                  active,
                  ...roleSettings,
                  resolvedPreset: active ? resolvePreset(active, overrides) : null,
                  guide: active ? formatPresetGuide(active, overrides, guideOptions) : null,
                  presets: PRESETS,
                };
              }
              break;
            }
            case "set_preset": {
              if (args.preset === undefined && PIPELINE_ROLE_PARAMS.every(([param]) => args[param] === undefined)) {
                throw new HubRefusal('Pass preset ("low", "medium", "high", or "none") and/or role overrides.');
              }
              const patch = {};
              if (args.preset !== undefined) {
                const normalized = normalizePreset(args.preset);
                if (normalized === undefined) throw new HubRefusal("preset must be low, medium, high, or none.");
                patch.preset = normalized;
              }
              for (const [param, role] of PIPELINE_ROLE_PARAMS) {
                const supplied = args[param];
                if (supplied === undefined) continue;
                const raw = supplied === "default" || supplied === "none" ? null : supplied;
                const err = roleOverrideError(raw, param);
                if (err) throw new HubRefusal(err);
                patch[PRESET_ROLE_SETTING_MAP[role]] = normalizeRoleOverride(raw);
              }
              const saved = await updateSettings(stateDir, patch);
              const overrides = presetOverridesFromSettings(saved);
              payload = {
                preset: saved.preset,
                ...presetRoleSettings(saved),
                resolvedPreset: saved.preset ? resolvePreset(saved.preset, overrides) : null,
                guide: saved.preset ? formatPresetGuide(saved.preset, overrides, guideOptions) : null,
              };
              break;
            }
            case "preflight": {
              const saved = readSettings(stateDir);
              const chosen = args.preset === "none" ? null : (args.preset ?? saved.preset ?? null);
              payload = preflightPreset(config, chosen, presetOverridesFromSettings(saved), {
                caller,
                readOnly: inheritedReadOnly(),
              });
              break;
            }
            case "init": {
              if (args.preset === "none") throw new HubRefusal('Choose preset "low", "medium", or "high" to initialize a run.');
              const chosenPreset = args.preset ?? readSettings(stateDir).preset;
              if (!chosenPreset) {
                throw new HubRefusal('No active preset is set. Pass preset ("low", "medium", or "high") or call set_preset first.');
              }
              payload = initRun(root, {
                runId: args.run_id,
                preset: chosenPreset,
                taskSpec: args.task_spec,
                assignments: args.assignments ?? [],
                lockTtlMs: args.ttl_ms,
              });
              try { registerProjectRoot(stateDir, root); } catch { /* discovery hint is best-effort */ }
              break;
            }
            case "status": {
              if (!args.run_id) throw new HubRefusal("Pass run_id for status.");
              payload = getRunStatus(root, args.run_id);
              break;
            }
            case "list": {
              payload = { runs: listRuns(root) };
              break;
            }
            case "lock_acquire": {
              payload = acquireFolderLock(needRunDir(), {
                workerId: args.worker_id,
                paths: args.paths,
                owner: args.owner ?? "",
                ...(args.ttl_ms !== undefined && { ttlMs: args.ttl_ms }),
              });
              break;
            }
            case "lock_heartbeat": {
              payload = heartbeatFolderLock(needRunDir(), {
                workerId: args.worker_id,
                ...(args.ttl_ms !== undefined && { ttlMs: args.ttl_ms }),
              });
              break;
            }
            case "lock_release": {
              payload = releaseFolderLock(needRunDir(), { workerId: args.worker_id });
              break;
            }
            case "lock_list": {
              payload = readLocks(needRunDir());
              break;
            }
            case "submit_report": {
              if (!args.run_id) throw new HubRefusal("Pass run_id for submit_report.");
              payload = submitWorkerReport(root, args.run_id, {
                workerId: args.worker_id,
                filesTouched: args.files_touched ?? [],
                requirementsMet: args.requirements_met ?? [],
                requirementsSkipped: args.requirements_skipped ?? [],
                commands: args.commands ?? [],
                assumptions: args.assumptions ?? [],
                notes: args.notes ?? "",
                releaseLock: args.release_lock ?? true,
              });
              break;
            }
            case "compile": {
              if (!args.run_id) throw new HubRefusal("Pass run_id for compile.");
              payload = await compileRun(root, args.run_id, {
                compiledBrief: args.compiled_brief,
                testOutput: args.test_output ?? "",
                discrepancies: args.discrepancies ?? [],
                baseRef: args.base_ref ?? "HEAD",
              });
              try { registerProjectRoot(stateDir, root); } catch { /* discovery hint is best-effort */ }
              break;
            }
            case "billboard_context": {
              payload = readBillboardContext(needRunDir());
              break;
            }
            case "submit_note": {
              payload = submitBillboardNote(needRunDir(), {
                slot: args.slot,
                model: args.model ?? "",
                summary: args.summary ?? "",
                findings: args.findings ?? [],
              });
              break;
            }
            case "read_billboard": {
              payload = readBillboardNotes(needRunDir());
              break;
            }
            case "submit_verdict": {
              payload = submitFinalVerdict(needRunDir(), {
                summary: args.summary ?? "",
                decisions: args.decisions ?? [],
                approvePush: Boolean(args.approve_push),
              });
              if (getRunStatus(root, args.run_id).stage === "debloat") {
                payload = { ...payload, stage: "debloat", next: "Approved. Run the preset's debloater (role debloater), apply what is worth it, rerun the checks, then call submit_debloat to clear the push." };
              }
              break;
            }
            case "submit_debloat": {
              if (!args.run_id) throw new HubRefusal("Pass run_id for submit_debloat.");
              payload = submitDebloatReport(root, args.run_id, {
                summary: args.summary,
                filesTouched: args.files_touched ?? [],
                commands: args.commands ?? [],
              });
              break;
            }
            case "start_patch_cycle": {
              payload = startPatchCycle(needRunDir(), {
                reason: args.reason ?? "",
                blockers: args.blockers ?? [],
              });
              break;
            }
          }
          return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
        } catch (err) {
          return { isError: true, content: [{ type: "text", text: err?.message || String(err) }] };
        }
      },
    );
  }

  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    previousOnClose?.();
    shutdown?.();
  };
}
