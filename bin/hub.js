#!/usr/bin/env node
// Command-line front door to the hub, for testing without an MCP client and for
// harnesses that can run shell commands but not MCP servers.
//
//   node bin/hub.js list
//   node bin/hub.js ask deepseek "Explain what src/runner.js does" [--cwd <dir>] [--session <id>] [--as claude] [--read-only]
//   echo "long prompt" | node bin/hub.js ask deepseek -
import { callableAgents, commandExists, currentCaller, loadConfig } from "../src/config.js";
import { HubRefusal, askAgent } from "../src/runner.js";
import { killAllChildren } from "../src/workers.js";

// Ctrl+C (or a kill) must take the helper with it: its edit lock dies with this process, and a
// helper left running would keep editing an unlocked folder.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    killAllChildren();
    process.exit(130);
  });
}

const [command, ...rest] = process.argv.slice(2);
const config = loadConfig();

function flag(name) {
  const i = rest.indexOf(name);
  if (i === -1) return undefined;
  const [, value] = rest.splice(i, 2);
  return value;
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

if (command === "list") {
  const callable = new Set(callableAgents(config).map(([name]) => name));
  for (const [name, agent] of Object.entries(config.agents)) {
    const onPath = agent.provider === "gemini" ? "API" : commandExists(agent.command) ? "on PATH" : "NOT on PATH";
    const state = callable.has(name) ? "callable" : name === currentCaller() ? "self" : "disabled";
    console.log(`${name.padEnd(12)} ${state.padEnd(9)} ${agent.command ?? agent.title} (${onPath})`);
  }
} else if (command === "ask") {
  const as = flag("--as");
  if (as) process.env.AGENT_HUB_CALLER = as;
  const cwd = flag("--cwd");
  const fresh = rest.includes("--fresh");
  if (fresh) rest.splice(rest.indexOf("--fresh"), 1);
  const readOnly = rest.includes("--read-only");
  if (readOnly) rest.splice(rest.indexOf("--read-only"), 1);
  const sessionId = flag("--session");
  const model = flag("--model");
  const timeout = flag("--timeout");
  const timeoutSec = timeout ? Number(timeout) : undefined;
  const [agentName, ...words] = rest;
  let prompt = words.join(" ");
  if (prompt === "-" || (!prompt && !process.stdin.isTTY)) prompt = await readStdin();

  if (!agentName || !prompt.trim()) {
    console.error('Usage: node bin/hub.js ask <agent> "<prompt>" [--cwd <dir>] [--session <id>] [--as <caller>]');
    process.exit(2);
  }
  try {
    console.log(await askAgent(config, agentName, { prompt, cwd, fresh, sessionId, model, timeoutSec, readOnly }));
  } catch (err) {
    console.error(err instanceof HubRefusal ? err.message : `Error: ${err.message}`);
    process.exit(1);
  }
} else {
  console.log(`agent-hub CLI

  node bin/hub.js list                         show agents and whether they can be called
  node bin/hub.js ask <agent> "<prompt>"       ask one agent and print its answer
      --cwd <dir>       folder the agent works in
      --fresh           start a new conversation
      --read-only       run the agent in its no-edit mode (skips the folder edit lock)
      --session <id>    continue an earlier session
      --model <name>    use this model instead of the agent's default (agents with modelArgs)
      --as <caller>     who is asking (default: $AGENT_HUB_CALLER or "unknown")
      --timeout <sec>   give up after this many seconds
  Use "-" as the prompt to read it from stdin.`);
}
