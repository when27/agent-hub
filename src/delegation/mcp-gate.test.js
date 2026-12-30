import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubServer } from "../hub-server.js";

test("MCP ask_* responses preserve approval gate reason codes for foreground and background calls", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "hub-mcp-gate-"));
  const state = join(base, "state");
  const work = join(base, "work");
  mkdirSync(work, { recursive: true });
  mkdirSync(state); // there from the start, so that the hub sees when it is deleted
  const configPath = join(base, "config.json");
  writeFileSync(configPath, JSON.stringify({
    maxInFlight: 3,
    includeSharedSkills: false,
    approvalGates: { edit: { default: "confirm" } },
    agents: {
      fake: {
        enabled: true, command: "node", args: ["{mode}"],
        modeArgs: { edit: ["--rw"], read: ["--ro"] },
      },
    },
  }));
  const previous = {
    config: process.env.AGENT_HUB_CONFIG,
    state: process.env.AGENT_HUB_STATE_DIR,
    caller: process.env.AGENT_HUB_CALLER,
    depth: process.env.AGENT_HUB_DEPTH,
    mode: process.env.AGENT_HUB_MODE,
    window: process.env.AGENT_HUB_WINDOW,
  };
  Object.assign(process.env, {
    AGENT_HUB_CONFIG: configPath,
    AGENT_HUB_STATE_DIR: state,
    AGENT_HUB_CALLER: "claude",
    AGENT_HUB_DEPTH: "0",
    AGENT_HUB_MODE: "full",
    AGENT_HUB_WINDOW: "0",
  });
  t.after(() => {
    for (const [name, value] of Object.entries({
      AGENT_HUB_CONFIG: previous.config,
      AGENT_HUB_STATE_DIR: previous.state,
      AGENT_HUB_CALLER: previous.caller,
      AGENT_HUB_DEPTH: previous.depth,
      AGENT_HUB_MODE: previous.mode,
      AGENT_HUB_WINDOW: previous.window,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* best effort */ }
  });
  const hub = await createHubServer({
    requested: "full",
    depth: 0,
    cwd: work,
    env: { ...process.env },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gate-test", version: "1" });
  await Promise.all([hub.server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close().catch(() => {});
    await hub.closeWorkspace().catch(() => {});
  });
  for (const background of [false, true]) {
    const result = await client.callTool({
      name: "ask_fake",
      arguments: { prompt: "edit the file", cwd: work, ...(background ? { background: true } : {}) },
    });
    assert.equal(result.isError, true, `background=${background}`);
    assert.match(result.content[0].text, /^approval_required: /);
    assert.match(result.content[0].text, /requires interactive approval/);
  }
});
