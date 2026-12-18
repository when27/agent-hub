import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentDepth, readHelperSettings } from "./config.js";
import { findFilesRoot } from "./file-index.js";
import { readHelperJobsGuide } from "./helper-jobs.js";
import { delegationGuide, discoveryGuide, workspaceBrief } from "./skill-context.js";
import { registerSkills } from "./skill-server.js";
import { closeWorkspace, createWorkspaceTools, registerWorkspaceTools } from "./workspace-tools.js";

/**
 * Build the hub MCP server for one connection context. Exported for in-process MCP tests;
 * src/server.js is the stdio entry point.
 */
export async function createHubServer({
  env = process.env,
  requested = env.AGENT_HUB_MODE ?? "full",
  depth = currentDepth(env),
  cwd = process.cwd(),
  config,
  registerAgentTools,
  embeddings,
  stateBase,
  limits,
  staleMs,
  now,
  watch = false,
} = {}) {
  if (!["full", "skills-only"].includes(requested)) {
    throw new Error("AGENT_HUB_MODE must be full or skills-only.");
  }
  // A nested registration may inherit a full-mode setting from the main client.
  const restricted = requested === "skills-only" || depth > 0;
  const caller = String(env.AGENT_HUB_CALLER || "unknown").toLowerCase();
  const findRoot = findFilesRoot({ mode: requested, depth, cwd, env });
  const helperTools = restricted && findRoot ? readHelperSettings(config) : null;
  const workspace = findRoot
    ? createWorkspaceTools({
        mode: restricted ? "helper" : "full",
        root: findRoot,
        env,
        embeddings,
        stateBase,
        limits,
        staleMs,
        now,
        watch,
        ...(helperTools ? { tools: helperTools } : {}),
      })
    : null;
  const instructions = [
    discoveryGuide,
    restricted
      ? (findRoot ? "This connection only serves skills and the read-only workspace tools." : "This connection only serves skills.")
      : delegationGuide,
    restricted ? undefined : readHelperJobsGuide(config, { caller }),
    findRoot
      ? workspaceBrief(helperTools
        ? { management: false, tools: helperTools }
        : { management: true })
      : undefined,
  ].filter(Boolean).join("\n\n");
  const server = new McpServer({ name: "agent-hub", version: "0.1.0" }, { instructions });
  registerSkills(server);
  if (workspace) registerWorkspaceTools(server, workspace);
  if (!restricted) {
    let register = registerAgentTools;
    if (!register) {
      ({ registerAgentTools: register } = await import("./agent-tools.js"));
    }
    register(server);
  }
  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    previousOnClose?.();
    // Close the database and release cached vectors/embedding model when the connection ends.
    closeWorkspace(workspace).catch(() => {});
  };
  return {
    server,
    mode: restricted ? "skills-only" : "full",
    findFiles: Boolean(findRoot),
    findSymbol: Boolean(findRoot),
    semanticSearch: Boolean(findRoot),
    projectIndex: Boolean(workspace?.management),
    closeWorkspace: () => closeWorkspace(workspace),
  };
}
