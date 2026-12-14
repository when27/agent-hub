#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { currentDepth } from "./config.js";
import { delegationGuide, discoveryGuide } from "./skill-context.js";
import { registerSkills } from "./skill-server.js";

const requested = process.env.AGENT_HUB_MODE ?? "full";
if (!["full", "skills-only"].includes(requested)) {
  throw new Error("AGENT_HUB_MODE must be full or skills-only.");
}
// A nested registration may inherit a full-mode setting from the main client.
const restricted = requested === "skills-only" || currentDepth() > 0;
const server = new McpServer({ name: "agent-hub", version: "0.1.0" }, {
  instructions: discoveryGuide + (restricted ? " This connection only serves skills." : " " + delegationGuide),
});
registerSkills(server);
if (!restricted) {
  const { registerAgentTools } = await import("./agent-tools.js");
  registerAgentTools(server);
}
await server.connect(new StdioServerTransport());
console.error("[agent-hub] ready in " + (restricted ? "skills-only" : "full") + " mode");
