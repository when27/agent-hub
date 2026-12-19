#!/usr/bin/env node
// Command-line front door to the hub, for testing without an MCP client and for
// harnesses that can run shell commands but not MCP servers.
//
//   node bin/hub.js list
//   node bin/hub.js ask deepseek "Explain what src/runner.js does" [--cwd <dir>] [--session <id>] [--as claude] [--read-only]
//   node bin/hub.js ask deepseek --provider lab --model example/v1 "Compare these files"
//   echo "long prompt" | node bin/hub.js ask deepseek -
//   node bin/hub.js panel "Review src/locks.js for races" [--agents codex,deepseek] [--cwd <dir>]
//   node bin/hub.js presets [low|medium|high]
import { callableAgents, commandExists, currentCaller, loadConfig } from "../src/config.js";
import { HubRefusal, askAgent } from "../src/runner.js";
import { killAllChildren } from "../src/workers.js";
import { askPanel, formatPanel } from "../src/panel.js";
import { formatModelCatalog, listModels } from "../src/models.js";
import { agentStatus, panelStatus } from "../src/progress.js";
import { flushLiveFeed } from "../src/live-feed.js";
import { ROLES } from "../src/harness-hub/protocol.js";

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
const skills = ["ask", "panel"].includes(command) && rest.includes("--skills")
  ? (flag("--skills") ?? "").split(",").map(name => name.trim())
  : undefined;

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

function takeSwitch(name) {
  const i = rest.indexOf(name);
  if (i !== -1) rest.splice(i, 1);
  return i !== -1;
}

function cliRole(value) {
  if (value === undefined) return undefined;
  if (!ROLES.includes(value)) {
    console.error(`Invalid --role ${JSON.stringify(value)}. Choose one of: ${ROLES.join(", ")}.`);
    process.exit(2);
  }
  return value;
}

function cliOrigin(as) {
  return { harness: as ? as.toLowerCase() : "terminal" };
}

// On a terminal, say what the helpers are doing every 15 s (stderr, so stdout stays the answer).
function showProgress(describe) {
  if (!process.stderr.isTTY) return () => {};
  const timer = setInterval(() => console.error(`[agent-hub] ${describe()}`), 15000);
  timer.unref();
  return () => clearInterval(timer);
}

if (command === "list") {
  const callable = new Set(callableAgents(config).map(([name]) => name));
  for (const [name, agent] of Object.entries(config.agents)) {
    const onPath = agent.provider === "gemini" ? "API" : commandExists(agent.command) ? "on PATH" : "NOT on PATH";
    const state = callable.has(name) ? "callable" : name === currentCaller() ? "self" : "disabled";
    console.log(`${name.padEnd(12)} ${state.padEnd(9)} ${agent.command ?? agent.title} (${onPath})`);
  }
} else if (command === "models") {
  const [agentName] = rest;
  if (!agentName || rest.length > 1) {
    console.error("Usage: node bin/hub.js models <agent>");
    process.exit(2);
  }
  try {
    console.log(formatModelCatalog(await listModels(config, agentName)));
  } catch (err) {
    console.error(err instanceof HubRefusal ? err.message : `Error: ${err.message}`);
    process.exit(1);
  }
} else if (command === "presets") {
  const [presetName, ...extra] = rest;
  if (extra.length) {
    console.error("Usage: node bin/hub.js presets [low|medium|high]");
    process.exit(2);
  }
  try {
    const { PRESETS, getPreset, formatPresetGuide } = await import("../src/pipeline/presets.js");
    const names = Array.isArray(PRESETS) ? PRESETS.map((preset) => preset.id ?? preset.name) : Object.keys(PRESETS);
    if (!presetName) {
      for (const name of names) {
        const preset = getPreset(name);
        const summary = preset?.summary ?? preset?.label ?? "";
        console.log(`${name.padEnd(8)} ${summary}`.trimEnd());
      }
    } else if (!names.includes(presetName)) {
      console.error(`Unknown preset ${JSON.stringify(presetName)}. Choose one of: ${names.join(", ")}.`);
      process.exit(2);
    } else {
      console.log(formatPresetGuide(getPreset(presetName)));
    }
  } catch (err) {
    console.error(err instanceof HubRefusal ? err.message : `Error: ${err.message}`);
    process.exit(1);
  }
} else if (command === "ask") {
  const as = flag("--as");
  if (as) process.env.AGENT_HUB_CALLER = as;
  const role = cliRole(flag("--role"));
  const origin = cliOrigin(as);
  const cwd = flag("--cwd");
  const fresh = takeSwitch("--fresh");
  const readOnly = takeSwitch("--read-only");
  const alibaba = takeSwitch("--alibaba") || undefined;
  const sessionId = flag("--session");
  const model = flag("--model");
  const provider = flag("--provider");
  const profile = flag("--profile");
  const effort = flag("--effort");
  const timeout = flag("--timeout");
  const timeoutSec = timeout ? Number(timeout) : undefined;
  const [agentName, ...words] = rest;
  let prompt = words.join(" ");
  if (prompt === "-" || (!prompt && !process.stdin.isTTY)) prompt = await readStdin();

  if (!agentName || !prompt.trim()) {
    console.error('Usage: node bin/hub.js ask <agent> "<prompt>" [--skills a,b] [--role <role>] [--cwd <dir>] [--model <name>] [--provider <id>] [--profile <desktop|headless>] [--session <id>] [--as <caller>]');
    process.exit(2);
  }
  const activity = { started: Date.now() };
  const stop = showProgress(() => agentStatus(agentName, activity, { cli: config.agents[agentName]?.provider !== "gemini" }));
  try {
    console.log(await askAgent(config, agentName, {
      prompt, skills, cwd, fresh, sessionId, model, effort, alibaba, provider, profile, timeoutSec, readOnly, activity, role, origin,
    }));
  } catch (err) {
    console.error(err instanceof HubRefusal ? err.message : `Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    stop();
  }
} else if (command === "panel") {
  const as = flag("--as");
  if (as) process.env.AGENT_HUB_CALLER = as;
  const role = cliRole(flag("--role"));
  const origin = cliOrigin(as);
  const cwd = flag("--cwd");
  const agents = flag("--agents")?.split(",").map((a) => a.trim()).filter(Boolean);
  const timeout = flag("--timeout");
  const fresh = takeSwitch("--fresh");
  let prompt = rest.join(" ");
  if (prompt === "-" || (!prompt && !process.stdin.isTTY)) prompt = await readStdin();
  if (!prompt.trim()) {
    console.error('Usage: node bin/hub.js panel "<question>" [--agents a,b] [--skills a,b] [--role <role>] [--cwd <dir>] [--as <caller>]');
    process.exit(2);
  }
  const activity = {};
  const stop = showProgress(() => panelStatus(activity));
  try {
    const results = await askPanel(config, {
      prompt, agents, skills, cwd, fresh, caller: currentCaller(), activity, role, origin,
      timeoutSec: timeout ? Number(timeout) : undefined,
      onAnswer: (r) => console.error(`[agent-hub] ${r.name} ${r.answer !== undefined ? "answered" : "could not answer"} (${Math.round(r.ms / 1000)}s)`),
    });
    console.log(formatPanel(results));
    if (results.every((r) => r.answer === undefined)) process.exitCode = 1;
  } catch (err) {
    console.error(err instanceof HubRefusal ? err.message : `Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    stop();
  }
} else {
  console.log(`agent-hub CLI

  node bin/hub.js list                         show agents and whether they can be called
  node bin/hub.js models <agent>               show available models, defaults and efforts for an agent
  node bin/hub.js presets [low|medium|high]    show the pipeline operation presets or one preset's details
  node bin/hub.js ask <agent> "<prompt>"       ask one agent and print its answer
      --cwd <dir>       folder the agent works in
      --fresh           start a new conversation
      --read-only       run the agent in its no-edit mode (skips the folder edit lock)
      --alibaba         run deepseek on the Alibaba route (deepseek-v4.1-flash-1214) instead of native DeepSeek
      --skills a,b      preload skills from the index by name (not for the Gemini API)
      --role <role>     label the helper node: ${ROLES.join(", ")}
      --session <id>    continue an earlier session
      --model <name>    use this model instead of the agent's default (agents with modelArgs), or with --provider for a saved DSH route
      --provider <id>   saved DSH provider ID from list_models (deepseek; requires --model)
      --profile <name>  saved DSH profile desktop or headless when the provider/model pair is ambiguous
      --effort <level>  reasoning effort, one of the agent's efforts in agents.config.json
      --as <caller>     who is asking (default: $AGENT_HUB_CALLER or "unknown")
      --timeout <sec>   give up after this many seconds
  node bin/hub.js panel "<question>"           ask several agents at once, read-only, answers side by side
      --agents a,b      who to ask (default: every other agent with a read-only mode, Gemini API excluded)
      --skills, --role, --cwd, --fresh, --as, --timeout as for ask (the timeout applies to each member)
  Use "-" as the prompt to read it from stdin.`);
}

// One-shot CLI calls have no later exit hook: give the live window a chance to receive the end.
await flushLiveFeed(1500);
