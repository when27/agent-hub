#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHubServer } from "./hub-server.js";

const { server, mode } = await createHubServer();
await server.connect(new StdioServerTransport());
console.error("[agent-hub] ready in " + mode + " mode");
