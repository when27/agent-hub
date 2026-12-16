import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function probe(ctx) {
  const transport = new StdioClientTransport({
    command: ctx.nodeCommand,
    args: [join(ctx.root, "src", "server.js")],
    cwd: ctx.root,
    env: {
      AGENT_HUB_MANAGER_PROBE: "1",
      AGENT_HUB_CALLER: "manager",
      AGENT_HUB_DEPTH: "0",
      AGENT_HUB_MODE: "full",
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "agent-hub-doctor", version: "1" });
  try {
    await client.connect(transport, { timeout: 10000 });
    const { tools } = await client.listTools(undefined, { timeout: 10000 });
    if (
      !tools.some((t) => t.name === "get_skills") ||
      !tools.find((t) => t.name === "project_index")?.inputSchema.properties.allow_large
    )
      throw new Error("Incomplete tool list");
    ctx.report("mcp", "Initialized server and verified " + tools.length + " tools");
  } catch {
    throw new Error("MCP health check failed. Verify the Node path and dependencies.");
  } finally {
    await client.close().catch(() => {});
  }
}
