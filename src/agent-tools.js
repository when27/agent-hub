import { randomUUID } from "node:crypto";
import { z } from "zod";
import { callableAgents, commandExists, currentCaller, currentDepth, loadConfig } from "./config.js";
import { HubRefusal, askAgent, inheritedReadOnly, supportsReadOnly } from "./runner.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { GeminiReader } from "./gemini-client.js";
import { WorkerPool, killAllChildren } from "./workers.js";
import { askPanel, formatPanel, panelMembers } from "./panel.js";
import { agentStatus, panelStatus, startProgress } from "./progress.js";

import { skillNames } from "./skill-server.js";

/** The effort values a tool offers for this agent, or undefined when it has no effort setting. */
export function effortOptions(agent) {
  const values = Array.isArray(agent.effortArgs) && agent.effortArgs.length && agent.args?.includes("{effort}") && Array.isArray(agent.efforts)
    ? agent.efforts.filter((value) => typeof value === "string" && value) : [];
  return values.length ? values : undefined;
}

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
  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    stopping.abort();
    reader.close();
    pool?.close(); // stdin EOF now, forced tree kill after a grace period
    // One-shot helpers may be mid-edit; with the hub gone their folder lock would be cleared while
    // they keep writing, so they stop now.
    killAllChildren();
    // Exit once the workers are gone; leave anyway if something keeps the loop alive.
    setTimeout(() => process.exit(0), 10000).unref();
  }
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, shutdown);

  const skills = skillNames.describe("Names from the get_skills index that match the assignment. The hub includes their text, plus the index, for each non-Gemini helper; helpers can load more themselves.");

  // A tool call ends when the client cancels it (notifications/cancelled) or the hub shuts down.
  function callSignal(extra) {
    return extra?.signal ? AbortSignal.any([stopping.signal, extra.signal]) : stopping.signal;
  }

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
        return `- ${name} (${agent.title || name}): ${status}`;
      });
      if (currentDepth() === 0) lines.push("- ask_panel: ask several of these at once, read-only, answers side by side");
      lines.push("", `You are: ${caller}. Hub depth: ${currentDepth()} of ${config.maxDepth}.`);
      if (inheritedReadOnly()) lines.push("You were started read-only, so every call you make is read-only too.");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  for (const [name, agent] of callableAgents(config, caller)) {
    const api = agent.provider === "gemini";
    const canReadOnly = !api && supportsReadOnly(agent);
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
          api ? `${agent.description} Recent calls share history in this MCP connection. Use fresh to start over.` : `${agent.description} ` +
          editNote + "Recent calls to this helper resume automatically. Use fresh for unrelated work. Give it context: " +
          "it cannot see this conversation and cannot ask you questions. It may take several minutes.",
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
          ...(api ? { model: z.enum(ALLOWED_MODELS).optional().describe(`Default ${agent.model}`) } : agent.modelArgs
            ? {
                model: z
                  .string()
                  .optional()
                  .describe(`Model to use${agent.model ? ` instead of the default, ${agent.model}` : ""}.`),
              }
            : {}),
          ...(effortOptions(agent) && {
            effort: z
              .enum(effortOptions(agent))
              .optional()
              .describe(`Reasoning effort${agent.effort ? `, instead of the default ${agent.effort}` : ", instead of the CLI's own default"}.`),
          }),
        },
        annotations: { openWorldHint: true, readOnlyHint: api || inheritedReadOnly() },
      },
      async ({ prompt, skills, cwd, fresh, session_id, model, effort, timeout_sec, read_only }, extra) => {
        const activity = { started: Date.now() };
        const stopProgress = startProgress(extra, () => agentStatus(name, activity, { cli: !api }));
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
            timeoutSec: timeout_sec,
            readOnly: read_only,
            activity,
            pool,
            reader,
            signal: callSignal(extra),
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
        },
        annotations: { openWorldHint: true, readOnlyHint: true },
      },
      async ({ prompt, agents, skills, cwd, fresh, timeout_sec }, extra) => {
        const activity = {};
        const stopProgress = startProgress(extra, () => panelStatus(activity));
        try {
          const results = await askPanel(config, {
            prompt, agents, skills, cwd, scope, fresh, timeoutSec: timeout_sec, pool, reader, caller, activity,
            signal: callSignal(extra),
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
