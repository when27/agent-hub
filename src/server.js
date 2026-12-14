#!/usr/bin/env node
// agent-hub MCP server (stdio). Any agent that speaks MCP can start it and get one
// ask_<agent> tool per other agent, plus list_agents.
//
// Each agent registers this server with AGENT_HUB_CALLER set to its own name
// (claude, antigravity, deepseek, codex) so it is not offered a tool that calls itself.
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { callableAgents, commandExists, currentCaller, currentDepth, loadConfig } from "./config.js";
import { HubRefusal, askAgent } from "./runner.js";
import { ALLOWED_MODELS } from "./gemini.js";
import { GeminiReader } from "./gemini-client.js";
import { WorkerPool } from "./workers.js";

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
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  reader.close();
  pool?.close(); // stdin EOF now, forced tree kill after a grace period
  // Exit once the workers are gone; leave anyway if something keeps the loop alive.
  setTimeout(() => process.exit(0), 10000).unref();
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, shutdown);

const server = new McpServer({ name: "agent-hub", version: "0.1.0" });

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
      const status = reasons.length ? `unavailable (${reasons.join(", ")})` : `available as ask_${name}`;
      return `- ${name} (${agent.title || name}): ${status}`;
    });
    lines.push("", `You are: ${caller}. Hub depth: ${currentDepth()} of ${config.maxDepth}.`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  },
);

for (const [name, agent] of callableAgents(config, caller)) {
  const api = agent.provider === "gemini";
  server.registerTool(
    `ask_${name}`,
    {
      title: `Ask ${agent.title || name}`,
      description:
        api ? `${agent.description} Recent calls share history in this MCP connection. Use fresh to start over.` : `${agent.description} ` +
        "Can edit workspace files. Recent calls to this helper resume automatically. Use fresh for unrelated work. Give it context: " +
        "it cannot see this conversation and cannot ask you questions. It may take several minutes.",
      inputSchema: {
        prompt: z.string().min(1).describe("The full question or task, with all the context the other agent needs."),
        cwd: z
          .string()
          .optional()
          .describe("Absolute path of the folder the agent should work in. Defaults to the hub's working folder."),
        fresh: z.boolean().optional().describe("Start a new conversation instead of resuming the recent one."),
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
      },
      annotations: { openWorldHint: true, readOnlyHint: api },
    },
    async ({ prompt, cwd, fresh, session_id, model, timeout_sec }) => {
      try {
        const answer = await askAgent(config, name, {
          prompt,
          cwd,
          scope,
          fresh,
          sessionId: session_id,
          model,
          timeoutSec: timeout_sec,
          pool,
          reader,
        });
        return { content: [{ type: "text", text: answer || `(${name} returned no output)` }] };
      } catch (err) {
        const prefix = err instanceof HubRefusal ? "" : `agent-hub could not get an answer from ${name}: `;
        return { isError: true, content: [{ type: "text", text: prefix + err.message }] };
      }
    },
  );
}

const previousOnClose = server.server.onclose;
server.server.onclose = () => {
  previousOnClose?.();
  shutdown();
};
await server.connect(new StdioServerTransport());
// stdout carries the protocol; anything for humans goes to stderr.
console.error(`[agent-hub] ready as caller=${caller} depth=${currentDepth()} workers=${pool ? pool.maxWorkers : "off"}`);
