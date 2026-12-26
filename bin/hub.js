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
import { HUB_ROOT, callableAgents, commandExists, currentCaller, currentDepth, loadConfig } from "../src/config.js";
import { askWithFallback, unavailableReason } from "../src/fallback.js";
import { canPromptForApproval, resolveApproval } from "../src/delegation/policy.js";
import { HubRefusal, folderSettings, pluginRole } from "../src/runner.js";
import { killAllChildren } from "../src/workers.js";
import { askPanel, formatPanel } from "../src/panel.js";
import { formatModelCatalog, listModels } from "../src/models.js";
import { agentStatus, panelStatus } from "../src/progress.js";
import { flushLiveFeed } from "../src/live-feed.js";
import { ROLES } from "../src/harness-hub/protocol.js";
import { pluginRoles } from "../src/plugins/extensions.js";
import { readWorkspaces } from "../src/workspaces/store.js";

const [command, ...rest] = process.argv.slice(2);
// Ctrl+C (or a kill) must take the helper with it: its edit lock dies with this process, and a
// helper left running would keep editing an unlocked folder.
let stopGently; // set by a command that has to finish something first; a second signal ends it at once
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (stopGently) {
      const stop = stopGently;
      stopGently = undefined;
      stop();
      return;
    }
    killAllChildren();
    process.exit(130);
  });
}

const config = loadConfig();
const stateDir = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
const skills = ["ask", "panel"].includes(command) && rest.includes("--skills")
  ? (flag("--skills") ?? "").split(",").map(name => name.trim())
  : undefined;

function flag(name) {
  const i = rest.indexOf(name);
  if (i === -1) return undefined;
  const value = rest[i + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error(`Missing value for ${name}.`);
    process.exit(2);
  }
  rest.splice(i, 2);
  return value;
}

function canAsk() {
  return canPromptForApproval({
    stdinTTY: process.stdin.isTTY === true,
    stdoutTTY: process.stdout.isTTY === true,
    stderrTTY: process.stderr.isTTY === true,
    depth: currentDepth(),
  });
}

async function askYesNo(question) {
  const { createInterface } = await import("node:readline/promises");
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(?:es)?$/i.test((await terminal.question(question)).trim());
  } finally {
    terminal.close();
  }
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
  const roles = [...ROLES, ...pluginRoles(stateDir).map(({ id }) => id)];
  if (!roles.includes(value)) {
    console.error(`Invalid --role ${JSON.stringify(value)}. Choose one of: ${roles.join(", ")}.`);
    process.exit(2);
  }
  return value;
}

function callFolder(cwd, workspace) {
  if (workspace === undefined) return cwd;
  const { workspaces, problems } = readWorkspaces(stateDir);
  if (cwd === undefined && Object.hasOwn(workspaces, workspace)) return workspaces[workspace].path;
  console.error(cwd !== undefined ? "Choose either --cwd or --workspace."
    : [`Unknown workspace ${JSON.stringify(workspace)}.`, ...problems].join(" "));
  process.exit(2);
}

function cliOrigin(as) {
  return { harness: as ? as.toLowerCase() : "terminal" };
}

// These change the hub's own settings or start work beside the running call. A helper that used them would get around
// the limits of the call it belongs to, such as its depth and its read-only mode.
const OWN_COMMANDS = {
  plugins: async (args) => (await import("../src/plugins/cli.js")).pluginsCommand(args, { stateDir }),
  history: async (args) => (await import("../src/history/cli.js")).historyCommand(args, { config, stateDir, ask: askWithFallback, askYesNo }),
  workspaces: async (args) => (await import("../src/workspaces/cli.js")).workspacesCommand(args, { config, stateDir }),
  triggers: async (args) => (await import("../src/triggers/cli.js")).triggersCommand(args, { config, stateDir }),
  connections: async (args) => (await import("../src/connections/cli.js")).connectionsCommand(args, { stateDir }),
  remotes: async (args) => (await import("../src/remotes/cli.js")).remotesCommand(args, {
    config, stateDir, askYesNo: canAsk() ? askYesNo : undefined,
  }),
  work: async (args) => {
    const { workCommand } = await import("../src/work-queue/cli.js");
    const { createNotifier } = await import("../src/connections/notify.js");
    const notifier = createNotifier({ stateDir, log: (line) => console.error(`[agent-hub] ${line}`) });
    try {
      return await workCommand(args, { stateDir, notifier });
    } finally {
      await notifier.close();
    }
  },
  parts: async (args) => {
    const { partsCommand } = await import("../src/parts/cli.js");
    const stop = new AbortController();
    stopGently = () => stop.abort(); // the run can go on later
    try {
      return await partsCommand(args, { config, stateDir, signal: stop.signal });
    } finally {
      stopGently = undefined;
    }
  },
};

// On a terminal, say what the helpers are doing every 15 s (stderr, so stdout stays the answer).
function showProgress(describe) {
  if (!process.stderr.isTTY) return () => {};
  const timer = setInterval(() => console.error(`[agent-hub] ${describe()}`), 15000);
  timer.unref();
  return () => clearInterval(timer);
}

if (Object.hasOwn(OWN_COMMANDS, command)) {
  if (currentDepth() > 0) {
    console.error(`"agent-hub ${command}" is for the user and the main chat, not for a helper that the hub started.`);
    process.exitCode = 1;
  } else {
    process.exitCode = await OWN_COMMANDS[command](rest);
  }
} else if (command === "inspect") {
  const { inspectCommand } = await import("../src/file-inspect/cli.js");
  process.exitCode = inspectCommand(rest, { stateDir });
} else if (command === "list") {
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
} else if (command === "stats") {
  const usage = "Usage: node bin/hub.js stats [--computer] [--since 1h|24h|7d|30d|all] [--json]";
  const json = takeSwitch("--json");
  const computer = takeSwitch("--computer");
  // Reading every chat log on the computer takes a while, so that report starts with a week.
  const since = flag("--since") ?? (computer ? "7d" : "all");
  if (rest.length) {
    console.error(usage);
    process.exit(2);
  }
  try {
    const { formatStatsReport, parseSince, readCallMetrics } = await import("../src/metrics/report.js");
    const now = Date.now();
    parseSince(since, { now });
    let report;
    if (computer) {
      const { collectComputerStats, formatComputerStats } = await import("../src/metrics/computer.js");
      const stats = await collectComputerStats({ since, now });
      report = json ? stats : formatComputerStats(stats);
    } else {
      const summary = readCallMetrics({ stateDir, since, now });
      report = json ? summary : formatStatsReport(summary);
    }
    console.log(json ? JSON.stringify(report, null, 2) : report);
  } catch (err) {
    console.error(err?.message || String(err));
    process.exitCode = 1;
  }
} else if (command === "presets") {
  const { presetsCommand } = await import("../src/pipeline/cli.js");
  const { estimateNotes } = await import("../src/delegation/prepare.js");
  process.exitCode = await presetsCommand(rest, {
    config, caller: currentCaller(), stateDir,
    estimateRole: (role) => estimateNotes(config, {
      agentName: role.agent, readOnly: role.access === "read-only", role: role.role === "worker" ? "implementor" : role.role,
    }),
  });
} else if (command === "serve") {
  const { serveCommand, serveAutostartCommand } = await import("../src/openai-api/cli.js");
  if (rest[0] === "autostart") {
    process.exitCode = await serveAutostartCommand(rest.slice(1), {
      stateDir, cwd: process.cwd(), root: HUB_ROOT,
    });
  } else {
    const controller = new AbortController();
    stopGently = () => controller.abort();
    const options = { config, stateDir, cwd: process.cwd(), signal: controller.signal };
    try {
      if (process.env.AGENT_HUB_SERVE_AUTOSTART === "1") {
        const { rotateServeLog, serveLogStreams } = await import("../src/updater/autostart.js");
        try {
          rotateServeLog(HUB_ROOT);
        } catch {
          // A log that cannot be rotated must not keep the endpoint from starting.
        }
        Object.assign(options, { ...serveLogStreams(HUB_ROOT), autostart: true, root: HUB_ROOT });
      }
      process.exitCode = await serveCommand(rest, options);
    } finally {
      stopGently = undefined;
    }
  }
} else if (command === "ask") {
  const as = flag("--as");
  if (as) process.env.AGENT_HUB_CALLER = as;
  const role = cliRole(flag("--role"));
  const origin = cliOrigin(as);
  const cwd = callFolder(flag("--cwd"), flag("--workspace"));
  const fresh = takeSwitch("--fresh");
  const readOnly = takeSwitch("--read-only");
  const dryRun = takeSwitch("--dry-run");
  const json = takeSwitch("--json");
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
    console.error('Usage: node bin/hub.js ask <agent> "<prompt>" [--skills a,b] [--role <role>] [--cwd <dir> | --workspace <name>] [--model <name>] [--provider <id>] [--profile <desktop|headless>] [--session <id>] [--as <caller>] [--read-only] [--dry-run] [--json]');
    process.exit(2);
  }
  const activity = { started: Date.now() };
  let stop = () => {};
  try {
    const { estimateDelegation, prepareDelegation, publicPreview, formatDelegationPreview } = await import("../src/delegation/prepare.js");
    const { config: settings } = folderSettings(config, cwd, { isEditing: !readOnly });
    const { role: baseRole, note: roleNote } = pluginRole(role);
    let decision;
    try {
      decision = await prepareDelegation(settings, agentName, {
        prompt, skills, cwd, fresh, sessionId, model, effort, alibaba, provider, profile, timeoutSec, readOnly, role: baseRole, roleNote,
        // A real call also finds programs added to the saved Windows PATH after this shell started, as askAgent does.
      }, dryRun ? undefined : { commandExists });
    } catch (error) {
      // askAgent refuses an agent that cannot be called for the same reason, and a read-only call may have a fallback.
      if (dryRun || !unavailableReason(error)) throw error;
    }
    const preview = decision && publicPreview(decision, dryRun ? estimateDelegation(settings, decision) : undefined);
    if (dryRun) {
      console.log(json ? JSON.stringify(preview, null, 2) : formatDelegationPreview(preview));
      if (!preview.ready) process.exitCode = 1;
    } else {
      const interactive = canAsk();
      const approval = { interactive, approved: false, actions: false };
      if (interactive && decision?.policy.decision === "confirm") {
        approval.approved = await askYesNo(`Approve editing call to ${agentName} as ${preview.role}? [y/N] `);
      }
      const gate = decision ? resolveApproval({ policy: decision.policy, ...approval }) : { allowed: true };
      if (interactive && gate.allowed && decision?.actions.ask.length) {
        const names = { delete: "delete files", network: "use the network", push: "contact Git servers" };
        approval.actions = await askYesNo(
          `May ${agentName} ${decision.actions.ask.map((name) => names[name]).join(", ")} in this call? Without a yes that is switched off. [y/N] `,
        );
      }
      if (!gate.allowed) {
        console.error(`${gate.reasonCode}: ${gate.message}`);
        process.exitCode = 1;
      } else {
        // Started only now, so progress lines never write over the approval question.
        stop = showProgress(() => agentStatus(agentName, activity, { cli: config.agents[agentName]?.provider !== "gemini" }));
        console.log(await askWithFallback(config, agentName, {
          prompt, skills, cwd, fresh, sessionId, model, effort, alibaba, provider, profile, timeoutSec, readOnly, activity, role, origin,
          ...(interactive ? { approval } : {}),
        }));
      }
    }
  } catch (err) {
    console.error(err instanceof HubRefusal || err?.name === "DelegationRefusal" ? err.message : `Error: ${err.message}`);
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
  node bin/hub.js presets export               print the selected preset and role overrides as portable JSON
  node bin/hub.js presets templates [id]       list the ready-made presets, or print one as portable JSON
  node bin/hub.js presets preview [level] [--json]
                                               show which roles a preset would start, in which order, without starting any
  node bin/hub.js presets validate <source>    check a portable preset and its routes without applying it
  node bin/hub.js presets import <source> --dry-run|--apply
                                               preview or explicitly apply a portable preset; <source> is a JSON file,
                                               an https:// link to one, or template:<id>
  node bin/hub.js stats [--since 24h|7d|all] [--json]
                                               show observed helper tool-call and execution statistics
  node bin/hub.js stats --computer [--since 7d] [--json]
                                               count tool calls in the chat logs of Claude, Codex, Antigravity and
                                               DeepSeek Harness on this computer (only names of tools are read)
  node bin/hub.js serve [--port 8791] [--cwd <dir>]
                                               offer the agents to other programs as a local, read-only
                                               OpenAI-compatible endpoint until you press Ctrl+C
  node bin/hub.js serve autostart on|off|status [--port N] [--cwd DIR] [--no-start] [--json]
                                               start serve, the work queue and the triggers with the computer,
                                               remove that startup entry, or show it
  node bin/hub.js work <list|show|add|take|finish|release|cancel|clear>
                                               the queue of jobs that other programs and triggers hand in
  node bin/hub.js triggers <list|add|enable|disable|remove|test>
                                               start jobs at set times, after file or Git changes, or by web hook
  node bin/hub.js connections <list|add|remove|test|call>
                                               programs the hub may call or send notifications to
  node bin/hub.js workspaces <list|show|add|set|unset|remove|which|run>
                                               projects with settings of their own; ask several at once
  node bin/hub.js remotes <list|add|remove|test|ask>
                                               agent-hub on other computers, in WSL or in containers
  node bin/hub.js plugins <list|show|check|add|enable|disable|remove|new>
                                               skills, roles, file formats and presets from a folder of yours
  node bin/hub.js history <on|off|status|list|show|compare|replay|undo|remove>
                                               keep, compare, repeat and undo helper calls (off until you turn it on)
  node bin/hub.js parts [--all] [--json]       list the runs of parts of this project
  node bin/hub.js parts run ID [--json]        drive a run until it is ready or has a question
  node bin/hub.js parts land ID [--yes]        bring a finished run into the project (asks y/N first)
  node bin/hub.js parts end ID [--discard]     delete a run and its copies
  node bin/hub.js inspect <file> [entry]       show what is in an archive, database, document or game file
  node bin/hub.js ask <agent> "<prompt>"       ask one agent and print its answer
      --cwd <dir>       folder the agent works in
      --workspace <name> the folder of a workspace instead of --cwd
      --fresh           start a new conversation
      --read-only       run the agent in its no-edit mode (skips the folder edit lock)
      --dry-run         preview route, access, policy, named files and estimated tokens without running anything (--json for JSON)
      --alibaba         run deepseek on the Alibaba route (deepseek-v4.1-flash-1214) instead of native DeepSeek
      --skills a,b      preload skills from the index by name (not for the Gemini API)
      --role <role>     helper role and contract: ${ROLES.join(", ")},
                        or one of an enabled plugin
      --session <id>    continue an earlier session
      --model <name>    use this model instead of the agent's default (agents with modelArgs), or with --provider for a saved DSH route
      --provider <id>   saved DSH provider ID from list_models (deepseek; requires --model)
      --profile <name>  saved DSH profile desktop or headless when the provider/model pair is ambiguous
      --effort <level>  reasoning effort, one of the agent's efforts in agents.config.json
      --as <caller>     who is asking (default: $AGENT_HUB_CALLER or "unknown")
      --timeout <sec>   give up after this many seconds (up to 5400)
  Editing calls may ask for your approval, or run without deleting files, network or Git servers, when approvalGates
  is set in agents.config.json.
  node bin/hub.js panel "<question>"           ask several agents at once, read-only, answers side by side
      --agents a,b      who to ask (default: every other agent with a read-only mode, Gemini API excluded)
      --skills, --role, --cwd, --fresh, --as, --timeout as for ask (the timeout applies to each member)
  Use "-" as the prompt to read it from stdin.`);
}

// One-shot CLI calls have no later exit hook: give the live window a chance to receive the end.
await flushLiveFeed(1500);
