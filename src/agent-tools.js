import { randomUUID } from "node:crypto";
import { z } from "zod";
import { callableAgents, commandExists, currentCaller, currentDepth, effortOptions, loadConfig, modelAliasEntries, harnessHubError } from "./config.js";
import { HubRefusal, askAgent, inheritedReadOnly, supportsReadOnly } from "./runner.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { GeminiReader } from "./gemini-client.js";
import { formatModelCatalog, listModels } from "./models.js";
import { WorkerPool, callSignal, killAllChildren, onShutdown } from "./workers.js";
import { askPanel, formatPanel, panelMembers } from "./panel.js";
import { agentStatus, panelStatus, startProgress } from "./progress.js";
import { helperJobsError, helperJobsGuide } from "./helper-jobs.js";
import { subHelperError, subHelperNote } from "./sub-helper.js";
import { ROLES, normalizeOrigin } from "./harness-hub/protocol.js";

import { skillNames } from "./skill-server.js";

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

const roleField = z.enum(ROLES).optional().describe("Label only.");

export function registerAgentTools(server) {
  const config = loadConfig();
  // Separate MCP clients, but preserve the parent conversation on nested calls.
  const scope = process.env.AGENT_HUB_SCOPE || randomUUID();
  const caller = currentCaller();

  // Opt-in persistent helper processes, owned by this server and stopped with it.
  const workers = config.workers || {};
  const pool = workers.enabled
    ? new WorkerPool({ idleMs: (workers.idleMinutes ?? 10) * 60000, maxWorkers: workers.maxWorkers ?? 4 })
    : undefined;
  const reader = new GeminiReader();
  // Aborted on shutdown, so panels stop starting members and running calls stop their helpers.
  const stopping = new AbortController();
  const shutdown = onShutdown(() => {
    stopping.abort();
    reader.close();
    pool?.close(); // stdin EOF now, forced tree kill after a grace period
    // One-shot helpers may be mid-edit; with the hub gone their folder lock would be cleared while
    // they keep writing, so they stop now.
    killAllChildren();
  });

  const skills = skillNames.describe("Names from the get_skills index that match the assignment. The hub includes their text, plus the index, for each non-Gemini helper; helpers can load more themselves.");

  server.registerTool(
    "list_agents",
    {
      title: "List hub agents",
      description: "List the agents agent-hub knows about, whether each one can be called from here, and why not if it cannot.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const lines = Object.entries(config.agents).map(([name, agent]) => {
        const reasons = [];
        if (name === caller) reasons.push("this is you");
        if (!agent.enabled) reasons.push("disabled in config");
        if (agent.enabled && agent.provider !== "gemini" && !commandExists(agent.command)) reasons.push(`"${agent.command}" not on PATH`);
        if (inheritedReadOnly() && !supportsReadOnly(agent)) reasons.push("no read-only mode, and you were started read-only");
        const status = reasons.length ? `unavailable (${reasons.join(", ")})` : `available as ask_${name}`;
        const subHelper = subHelperNote(agent, name);
        return `- ${name} (${agent.title || name}): ${status}${subHelper ? `; ${subHelper}` : ""}`;
      });
      if (currentDepth() === 0) lines.push("- ask_panel: ask several of these at once, read-only, answers side by side");
      lines.push("", `You are: ${caller}. Hub depth: ${currentDepth()} of ${config.maxDepth}.`);
      if (inheritedReadOnly()) lines.push("You were started read-only, so every call you make is read-only too.");
      const subHelperProblems = Object.entries(config.agents)
        .map(([name, agent]) => subHelperError(agent, name))
        .filter(Boolean);
      if (subHelperProblems.length) {
        lines.push("", `[agent-hub subHelper] Left out: ${subHelperProblems.join(" ")}`);
      }
      const jobsProblem = helperJobsError(config);
      if (jobsProblem) {
        lines.push("", `[agent-hub helper jobs] Left out: ${jobsProblem}`);
      } else {
        const jobs = helperJobsGuide(config, {
          caller,
          isInstalled: (agent) => agent?.provider === "gemini" || Boolean(agent?.command && commandExists(agent.command)),
        });
        if (jobs) lines.push("", jobs);
      }
      const harnessHubProblem = harnessHubError(config);
      if (harnessHubProblem) {
        lines.push("", `[agent-hub harness hub] Off: ${harnessHubProblem}`);
      }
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
    if (inheritedReadOnly() && !api && !canReadOnly) continue;
    const editNote = inheritedReadOnly()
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
          ...(canReadOnly && !inheritedReadOnly() && {
            read_only: z
              .boolean()
              .optional()
              .describe("Run the helper in its no-edit mode, for questions, reviews and explanations. Read-only calls skip the folder edit lock."),
          }),
          ...(!api && { session_id: z
            .string()
            .optional()
            .describe("Continue an earlier session with this agent, if it supports sessions.") }),
          timeout_sec: z.number().int().positive().max(3600).optional().describe("Give up after this many seconds."),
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
        annotations: { openWorldHint: true, readOnlyHint: api || inheritedReadOnly() },
      },
      async ({ prompt, skills, cwd, fresh, session_id, model, effort, alibaba, provider, profile, timeout_sec, read_only, role }, extra) => {
        const activity = { started: Date.now() };
        const stopProgress = startProgress(extra, () => agentStatus(name, activity, { cli: !api }));
        const origin = callOrigin(caller, extra);
        try {
          const answer = await askAgent(config, name, {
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
            signal: callSignal(stopping.signal, extra),
          });
          return { content: [{ type: "text", text: answer || `(${name} returned no output)` }] };
        } catch (err) {
          const prefix = err instanceof HubRefusal ? "" : `agent-hub could not get an answer from ${name}: `;
          return { isError: true, content: [{ type: "text", text: prefix + err.message }] };
        } finally {
          stopProgress();
        }
      },
    );
  }

  // One question to several agents at once, read-only, answers side by side. Offered only to agents
  // the user runs directly: helpers the hub started cannot fan out into more panels.
  const panelNames = Object.keys(config.agents).filter((name) => name !== caller);
  const defaultPanel = panelMembers(config, caller).map((m) => m.name);
  if (currentDepth() === 0 && panelNames.length) {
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
          timeout_sec: z.number().int().positive().max(3600).optional().describe("Give up on a member after this many seconds."),
          role: roleField,
        },
        annotations: { openWorldHint: true, readOnlyHint: true },
      },
      async ({ prompt, agents, skills, cwd, fresh, timeout_sec, role }, extra) => {
        const activity = {};
        const stopProgress = startProgress(extra, () => panelStatus(activity));
        const origin = callOrigin(caller, extra);
        try {
          const results = await askPanel(config, {
            prompt, agents, skills, cwd, scope, fresh, timeoutSec: timeout_sec, pool, reader, caller, activity,
            role, origin,
            signal: callSignal(stopping.signal, extra),
          });
          const text = formatPanel(results);
          return { ...(results.every((r) => r.answer === undefined) && { isError: true }), content: [{ type: "text", text }] };
        } catch (err) {
          const prefix = err instanceof HubRefusal ? "" : "agent-hub could not run the panel: ";
          return { isError: true, content: [{ type: "text", text: prefix + err.message }] };
        } finally {
          stopProgress();
        }
      },
    );
  }

  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    previousOnClose?.();
    shutdown();
  };
}
