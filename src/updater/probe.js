import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isAlive } from "../locks.js";

// Usually well under a second. The first start after an install reads thousands of new files, though, and a virus
// scanner looks at each of them. A hub that can't start at all ends at once and doesn't use up this time.
const ANSWER_LIMIT_MS = 120_000;
const KEPT_OUTPUT = 4096;

/** Starts the hub once, the way an agent app does, and checks its tools. */
export async function probe(ctx, { answerLimitMs = ANSWER_LIMIT_MS } = {}) {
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
    stderr: "pipe",
  });
  let output = "";
  transport.stderr.on("data", (chunk) => { output = (output + chunk).slice(-KEPT_OUTPUT); });
  const client = new Client({ name: "agent-hub-doctor", version: "1" });
  const startedAt = performance.now();
  let pid;
  try {
    const connected = client.connect(transport, { timeout: answerLimitMs });
    pid = transport.pid; // a failed connection forgets it
    await connected;
    const { tools } = await client.listTools(undefined, { timeout: answerLimitMs });
    if (
      !tools.some((t) => t.name === "get_skills") ||
      !tools.find((t) => t.name === "project_index")?.inputSchema.properties.allow_large
    )
      throw new Error("Incomplete tool list");
    ctx.report("mcp", "Initialized server and verified " + tools.length + " tools");
  } catch {
    const isTimeUp = performance.now() - startedAt >= answerLimitMs;
    throw new Error("MCP health check failed. " + reason(output, isTimeUp));
  } finally {
    await client.close().catch(() => {});
    await waitForEnd(pid);
  }
}

/** After a failure the client stops the hub without waiting. The recovery that follows moves files which that one has open. */
async function waitForEnd(pid) {
  for (let n = 0; pid && isAlive(pid) && n < 60; n++) await sleep(100);
}

function reason(output, isTimeUp) {
  if (isTimeUp) return "The hub did not answer in time. Close other programs and run repair.";
  // Node.js prints the code around an error first, and the error itself on a line of its own.
  const said = output.split(/\r?\n/).map((line) => line.trim()).find((line) => /^\w*Error\b/.test(line));
  if (!said) return "Verify the Node path and dependencies.";
  if (said.includes("JSON")) return "One of its settings files has wrong syntax."; // that error quotes the file, keys included
  return "The hub said: " + said.slice(0, 160);
}
