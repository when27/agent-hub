#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { startupFolder } from "./file-index.js";
import { createHubServer } from "./hub-server.js";

// Move the whole process, so project lookup and a helper's default folder agree.
try {
  process.chdir(startupFolder());
} catch (err) {
  // A bad folder setting should not take skills and delegation down with it.
  console.error("[agent-hub] staying in " + process.cwd() + ": " + err.message);
}

const { server, mode } = await createHubServer();
await server.connect(new StdioServerTransport());
console.error("[agent-hub] ready in " + mode + " mode");
