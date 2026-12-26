// Protocol adapters for persistent agent workers. Each adapter turns "send this prompt" into the
// agent's own stdio protocol and reports each finished turn through done({ id, text }).
//
// createProtocol({ agent, cwd, model, sessionId, send, done, fail }) -> { args, start, prompt, receive }
//   args      CLI args for agent.command (no prompt in them; prompts go over stdin)
//   start()   send initialization, if the protocol has any
//   prompt(t) start a turn; queued until the protocol is ready and the previous turn is done
//   receive(e) consume one parsed JSON object from the agent's stdout
//
// Permission policy: no adapter ever approves a request from the agent. Every approval or permission
// request is declined, and any other request the hub does not implement gets an error reply.
import { join } from "node:path";
import { HUB_ROOT, effortArgs, hubArgument, leanPatchArgs } from "./config.js";
import { redact } from "./progress.js";

const CLIENT_INFO = { name: "agent-hub", title: "agent-hub", version: "0.1.0" };
const DENY_MESSAGE = "agent-hub does not grant permission requests. Stay within the permissions you were started with.";

// readOnly: start the agent in its own no-edit mode (Claude plan, agy plan, Codex read-only sandbox,
// dsh read-only preset) instead of its workspace-write mode.
// Workers that can run read-only. dsh's ACP profile has no permission modes and rejects
// --permission-mode, so read-only DeepSeek calls use the one-shot headless CLI instead.
const WORKER_READ_ONLY = new Set(["claude", "antigravity", "codex"]);

/** True when a persistent worker for this agent can be started read-only. */
export function workerSupportsReadOnly(agent) {
  return WORKER_READ_ONLY.has(protocolKind(agent));
}

export function createProtocol({ agent, cwd, model, effort, sessionId, readOnly = false, helperEnv, switchedOff = [], send, done, fail }) {
  const kind = protocolKind(agent);
  // The same mode flags as the one-shot path (agents.config.json modeArgs), when the agent has them.
  const modeFlags = (fallback) => {
    const configured = agent?.modeArgs?.[readOnly ? "read" : "edit"];
    return (Array.isArray(configured) && configured.length ? configured : fallback)
      .map((item) => hubArgument(item, { helperEnv }));
  };
  const ctx = {
    agent,
    cwd: cwd || process.cwd(), model: model || undefined, sessionId: sessionId || undefined,
    // Already checked against agents.config.json efforts by the runner.
    effort: effort || undefined, effortFlags: effort ? effortArgs(agent, effort) : [],
    readOnly: Boolean(readOnly), modeFlags, switchedOff, send, done, fail,
  };
  switch (kind) {
    case "claude": return claudeProtocol(ctx);
    case "antigravity": return agyProtocol(ctx);
    case "codex": return codexProtocol(ctx);
    case "deepseek": return acpProtocol(ctx);
    default: throw new Error(`No worker protocol for agent "${kind}".`);
  }
}

export function protocolKind(agent) {
  const raw = typeof agent === "string" ? agent : agent?.responseFormat || agent?.name || agent?.command;
  const name = String(raw || "").toLowerCase();
  if (name === "agy") return "antigravity";
  if (name === "dsh") return "deepseek";
  return name;
}

/** Shared turn bookkeeping: one turn in flight, later prompts queued, done/fail at most once per turn. */
function turnState({ done, fail }) {
  const s = {
    dead: false,
    busy: false,
    ready: false,
    queue: [],
    startTurn: null, // set by the adapter: (text) => void
    enqueue(text) {
      if (s.dead) return;
      s.queue.push(String(text ?? ""));
      s.pump();
    },
    pump() {
      if (s.dead || s.busy || !s.ready || !s.queue.length) return;
      s.busy = true;
      const text = s.queue.shift();
      try {
        s.startTurn(text);
      } catch (err) {
        s.fail(err);
      }
    },
    finish(id, text) {
      if (s.dead || !s.busy) return;
      s.busy = false;
      done({ id, text });
      s.pump();
    },
    fail(err) {
      if (s.dead) return;
      s.dead = true;
      s.busy = false;
      s.queue.length = 0;
      fail(err instanceof Error ? err : new Error(String(err)));
    },
  };
  return s;
}

function isObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function errorText(err) {
  if (!err) return "unknown error";
  if (typeof err === "string") return err;
  return err.message || err.error?.message || JSON.stringify(err);
}

// --- Claude Code: claude -p with stream-json in and out ---

function claudeProtocol({ model, effortFlags, sessionId, readOnly, modeFlags, send, done, fail }) {
  const s = turnState({ done, fail });
  let id = sessionId;
  let assistantText = "";

  const args = [
    "-p", "--verbose",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    ...modeFlags(readOnly
      ? ["--permission-mode", "plan", "--permission-prompts", "none", "--disallowedTools", "Edit,Write,NotebookEdit,Bash", "--strict-mcp-config"]
      : ["--permission-mode", "acceptEdits"]),
  ];
  if (model) args.push("--model", model);
  args.push(...effortFlags);
  if (sessionId) args.push("--resume", sessionId);

  s.startTurn = (text) => {
    assistantText = "";
    send({ type: "user", message: { role: "user", content: text } });
  };

  return {
    args,
    start() {
      s.ready = true; // claude reads the first user message straight away
    },
    prompt: (text) => s.enqueue(text),
    receive(event) {
      if (s.dead || !isObject(event)) return;
      if (typeof event.session_id === "string" && event.session_id) id = event.session_id;

      switch (event.type) {
        case "assistant": {
          const content = event.message?.content;
          if (Array.isArray(content)) {
            const text = content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("");
            if (text) assistantText = text; // keep the latest assistant text as a fallback answer
          }
          return;
        }
        case "control_request": {
          // Only sent if a permission prompt tool is wired to stdio. Never grant it.
          const requestId = event.request_id;
          if (event.request?.subtype === "can_use_tool") {
            send({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { behavior: "deny", message: DENY_MESSAGE } } });
          } else {
            send({ type: "control_response", response: { subtype: "error", request_id: requestId, error: "agent-hub does not handle this request." } });
          }
          return;
        }
        case "result": {
          if (!s.busy) return;
          if (event.is_error || (event.subtype && event.subtype !== "success")) {
            s.fail(new Error(`claude turn failed (${event.subtype || "error"}): ${typeof event.result === "string" && event.result ? event.result : errorText(event.error)}`));
            return;
          }
          if (!id) return s.fail(new Error("claude finished a turn without reporting a session id."));
          s.finish(id, typeof event.result === "string" ? event.result : assistantText);
          return;
        }
        default:
          return;
      }
    },
  };
}

// --- Antigravity: agy with stream-json in and out ---

// agy reports SUCCESS for a finished turn. Any other status, including ones this hub has never seen,
// is a failure, and so is a turn with no reply: in print mode agy cannot ask anyone for approval, so a
// tool denied by the hub's settings cancels the turn, which used to come back as an empty "answer".
const AGY_OK = new Set(["success", "succeeded", "completed", "done", "ok"]);

/** Why an agy result is not a usable answer, or null when it is. */
export function agyProblem(result) {
  const status = String(result?.status ?? "").toLowerCase();
  const denied = deniedActions(result);
  if (status && !AGY_OK.has(status)) {
    return `agy turn ended with status ${result.status}: ${errorText(result.error ?? result.response)}` +
      (denied ? ` agy denied: ${denied}.` : "");
  }
  if (typeof result?.response !== "string" || !result.response.trim()) {
    return `agy ended the turn without a reply${status ? ` (status ${result.status})` : ""}. ` +
      (denied ? `agy denied: ${denied}. ` : "") +
      "In print mode agy cannot ask anyone for approval, so a tool denied by the hub's settings cancels the turn. " +
      "Use the hub's get_skills and the workspace lookup tools (and files inside the allowed folders), and avoid " +
      "MCP tools and paths the settings deny.";
  }
  return null;
}

/** agy lists what it refused in result.denied_actions, e.g. [{ action: "command", display_name: "Bash" }]. */
function deniedActions(result) {
  const list = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
  const names = list.filter(isObject).map((d) => [d.action, d.display_name].filter(Boolean).join(" ")).filter(Boolean);
  return [...new Set(names)].slice(0, 5).join(", ");
}

// The first line of a tool error, so a refusal says what was refused and why, without dumping output.
function toolError(step) {
  const message = step?.tool_info?.error?.message;
  if (typeof message !== "string" || !message.trim()) return "";
  const line = redact(message.trim().split(/\r?\n/)[0].trim());
  return line.length > 200 ? line.slice(0, 200) + "…" : line;
}

// agy's plan mode is only a prompt: it still writes files. The deny rules in the read-only settings
// are what actually stop it (verified live: write_file and edit_file fail with "Matches user-configured
// deny rule"). Both modes use Turbo (toolPermission: "always-proceed"): tools run without approval
// unless a deny rule matches, and edit mode has no terminal sandbox.
// Both settings files are expanded from agy/*.settings.json templates (src/agy-settings.js).
const AGY_FALLBACK = {
  read: ["--mode", "plan", "--settings", "{agySettings:read-only}"],
  edit: ["--mode", "accept-edits", "--settings", "{agySettings:edit}"],
};

/**
 * Follows the step_update events of one agy turn. A finished turn ends with an agent_response step
 * holding the answer. When agy stops right after tool steps instead (a shell command denied in
 * read-only mode does this), its result still says SUCCESS but its response is the sentence it wrote
 * before the tools ran, so that must not pass as the answer.
 */
export function agyTurnTracker() {
  let lastTool = -1;
  let toolsSinceReply = false;
  let refused = [];
  return {
    step(step) {
      if (!isObject(step)) return;
      const index = Number.isInteger(step.step_index) ? step.step_index : Infinity;
      if (step.step_type === "tool") {
        lastTool = Math.max(lastTool, Number.isFinite(index) ? index : lastTool);
        toolsSinceReply = true;
        if (/^(error|denied|cancel|fail|reject)/i.test(String(step.state ?? ""))) {
          const why = toolError(step);
          refused.push(String(step.tool_name || "a tool") + (why ? ` (${why})` : ""));
        }
      } else if (step.step_type === "agent_response" && index > lastTool) {
        toolsSinceReply = false;
        refused = [];
      }
    },
    problem() {
      if (!toolsSinceReply) return null;
      return refused.length
        ? `agy stopped after ${[...new Set(refused)].slice(0, 3).join("; ")} was refused or failed, without writing a final answer. ` +
          "In read-only mode shell commands and writes are blocked by the hub's deny rules; in edit mode tools run " +
          "without approval (Turbo). Credential stores and anything else matched by a deny rule are refused. " +
          "Use get_skills and the workspace lookup tools."
        : "agy stopped after a tool call without writing a final answer.";
    },
  };
}

function agyProtocol({ model, effortFlags, sessionId, readOnly, modeFlags, send, done, fail }) {
  const s = turnState({ done, fail });
  let id = sessionId;
  let tracker = agyTurnTracker();

  const args = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    ...modeFlags(readOnly ? AGY_FALLBACK.read : AGY_FALLBACK.edit),
  ];
  if (model) args.push("--model", model);
  args.push(...effortFlags);
  if (sessionId) args.push("--conversation", sessionId);

  s.startTurn = (text) => {
    tracker = agyTurnTracker();
    send({ event: "user", message: { content: text } });
  };

  return {
    args,
    start() {
      s.ready = true;
    },
    prompt: (text) => s.enqueue(text),
    receive(event) {
      if (s.dead || !isObject(event)) return;
      if (typeof event.conversation_id === "string" && event.conversation_id) id = event.conversation_id;

      if (event.event === "error") {
        s.fail(new Error(`agy error: ${errorText(event.error ?? event.message)}`));
        return;
      }
      if (event.event === "step_update" && s.busy) tracker.step(event.step_update);
      if (event.event !== "result" || !s.busy) return;

      const result = isObject(event.result) ? event.result : {};
      if (typeof result.conversation_id === "string" && result.conversation_id) id = result.conversation_id;
      const problem = agyProblem(result) ?? tracker.problem();
      if (problem) return s.fail(new Error(problem));
      if (!id) return s.fail(new Error("agy finished a turn without reporting a conversation id."));
      s.finish(id, result.response);
    },
  };
}

// --- JSON-RPC over JSON lines (Codex app-server omits the jsonrpc header; ACP requires it) ---

function rpcPeer({ send, jsonrpc, onRequest, onNotification, onFail }) {
  let nextId = 1;
  const pending = new Map();
  const frame = (msg) => (jsonrpc ? { jsonrpc: "2.0", ...msg } : msg);

  return {
    request(method, params, onResult) {
      const id = nextId++;
      pending.set(id, { method, onResult });
      send(frame({ id, method, params }));
    },
    notify(method, params) {
      send(frame(params === undefined ? { method } : { method, params }));
    },
    respond(id, result) {
      send(frame({ id, result }));
    },
    respondError(id, code, message) {
      send(frame({ id, error: { code, message } }));
    },
    receive(msg) {
      if (!isObject(msg)) return;
      const hasId = msg.id !== undefined && msg.id !== null;
      if (typeof msg.method === "string") {
        if (hasId) onRequest(msg);
        else onNotification(msg);
        return;
      }
      if (!hasId) return;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error !== undefined) {
        onFail(new Error(`${entry.method} failed: ${errorText(msg.error)}`), entry.method, msg.error);
      } else {
        entry.onResult(msg.result ?? null);
      }
    },
  };
}

// --- Codex: codex app-server over stdio ---

function codexProtocol({ cwd, model, effort, sessionId, readOnly, switchedOff, send, done, fail }) {
  const s = turnState({ done, fail });
  let threadId = sessionId;
  let turnId = null;
  let finalText = null;
  let lastText = null;

  const threadSettings = () => {
    // Read-only never asks for approval, so nothing (not even the auto reviewer) can widen the sandbox.
    const p = readOnly
      ? { cwd, sandbox: "read-only", approvalPolicy: "never" }
      : { cwd, sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
    if (model) p.model = model;
    return p;
  };

  const rpc = rpcPeer({
    send,
    jsonrpc: false,
    onFail: (err) => s.fail(err),
    onRequest(msg) {
      // Codex asks the client for approvals; never grant them.
      const m = msg.method;
      if (m === "execCommandApproval" || m === "applyPatchApproval") {
        rpc.respond(msg.id, { decision: "denied" });
      } else if (/requestApproval$/.test(m)) {
        rpc.respond(msg.id, { decision: "decline" });
      } else {
        rpc.respondError(msg.id, -32601, `agent-hub does not handle ${m}.`);
      }
    },
    onNotification(msg) {
      const p = isObject(msg.params) ? msg.params : {};
      if (p.threadId && threadId && p.threadId !== threadId) return;
      if (msg.method === "item/completed") {
        const item = p.item;
        if (!s.busy || !isObject(item) || item.type !== "agentMessage" || typeof item.text !== "string") return;
        if (turnId && p.turnId && p.turnId !== turnId) return;
        lastText = item.text;
        if (item.phase === "final_answer") finalText = item.text;
      } else if (msg.method === "turn/completed") {
        if (!s.busy) return;
        const turn = isObject(p.turn) ? p.turn : {};
        if (turnId && turn.id && turn.id !== turnId) return;
        const status = String(turn.status ?? "completed");
        if (status !== "completed") {
          s.fail(new Error(`codex turn ${status}: ${errorText(turn.error)}`));
          return;
        }
        s.finish(threadId, finalText ?? lastText);
      }
    },
  });

  s.startTurn = (text) => {
    turnId = null;
    finalText = null;
    lastText = null;
    // app-server takes effort per turn (it carries over to later turns); config.toml applies without it.
    rpc.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }], ...(effort && { effort }) }, (result) => {
      if (isObject(result?.turn) && result.turn.id) turnId = result.turn.id;
    });
  };

  return {
    args: ["app-server", ...switchedOff],
    start() {
      rpc.request("initialize", { clientInfo: CLIENT_INFO }, () => {
        rpc.notify("initialized");
        const onThread = (result) => {
          const id = result?.thread?.id ?? result?.threadId;
          if (!id) return s.fail(new Error("codex did not return a thread id."));
          threadId = id;
          s.ready = true;
          s.pump();
        };
        if (sessionId) rpc.request("thread/resume", { threadId: sessionId, ...threadSettings() }, onThread);
        else rpc.request("thread/start", threadSettings(), onThread);
      });
    },
    prompt: (text) => s.enqueue(text),
    receive(event) {
      if (!s.dead) rpc.receive(event);
    },
  };
}

// --- DeepSeek Harness: dsh speaking ACP (Agent Client Protocol) over stdio ---

const ACP_PROTOCOL_VERSION = 1;
const WORKSPACE_WRITE_MODE = "workspace-write";
const READ_ONLY_MODE = "read-only";

// dsh encodes [provider, model] in a select value. Send the original string back verbatim.
function modelPair(value) {
  if (typeof value !== "string") return;
  try {
    const pair = JSON.parse(value);
    if (Array.isArray(pair) && pair.length === 2 && pair.every(part => typeof part === "string" && part)) return pair;
  } catch {
    // Ignore malformed entries in the advertised choices.
  }
}

function modelValue(option, model) {
  const [provider, current] = modelPair(option.currentValue) ?? [];
  if (current === model) return option.currentValue;
  let fallback;
  for (const group of Array.isArray(option.options) ? option.options : []) {
    for (const choice of Array.isArray(group?.options) ? group.options : [group]) {
      const pair = modelPair(choice?.value);
      if (pair?.[1] !== model) continue;
      if (pair[0] === provider) return choice.value;
      fallback ??= choice.value;
    }
  }
  return fallback;
}

function acpProtocol({ agent, cwd, model, effort, sessionId, readOnly, send, done, fail }) {
  const wantedMode = readOnly ? READ_ONLY_MODE : WORKSPACE_WRITE_MODE;
  const s = turnState({ done, fail });
  let acpSession = null;
  let chunks = [];

  const rpc = rpcPeer({
    send,
    jsonrpc: true,
    onFail: (err) => s.fail(err),
    onRequest(msg) {
      if (msg.method === "session/request_permission") {
        // Never approve: pick a reject option, or cancel when the agent offers none.
        const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
        const reject = options.find((o) => o?.kind === "reject_once") || options.find((o) => o?.kind === "reject_always");
        rpc.respond(msg.id, {
          outcome: reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" },
        });
        return;
      }
      // We advertise no fs or terminal capabilities, so every other client method is unsupported.
      rpc.respondError(msg.id, -32601, `agent-hub does not handle ${msg.method}.`);
    },
    onNotification(msg) {
      if (msg.method !== "session/update" || !s.busy) return; // updates during session/load replay history
      const p = isObject(msg.params) ? msg.params : {};
      if (acpSession && p.sessionId && p.sessionId !== acpSession) return;
      const update = p.update;
      if (!isObject(update) || update.sessionUpdate !== "agent_message_chunk") return;
      const content = update.content;
      if (isObject(content) && content.type === "text" && typeof content.text === "string") chunks.push(content.text);
    },
  });

  // After session/new or session/load: pick the permission mode and the model, then accept prompts.
  // Read-only must be confirmed; never fall back to whatever mode the session happens to be in.
  // dsh 1.x's ACP profile reports no session modes and rejects --permission-mode, so read-only
  // DeepSeek calls never come here: the runner sends them to the one-shot headless CLI instead
  // (see WORKER_READ_ONLY). This check stays as the backstop.
  const configure = (result) => {
    const steps = [];
    const modes = result?.modes;
    const offered = isObject(modes) && Array.isArray(modes.availableModes) && modes.availableModes.some((m) => m?.id === wantedMode);
    if (readOnly && !offered && modes?.currentModeId !== READ_ONLY_MODE) {
      return s.fail(new Error("dsh did not offer its read-only mode, so the read-only request was not run."));
    }
    if (isObject(modes) && modes.currentModeId !== wantedMode && offered) {
      steps.push((next) => rpc.request("session/set_mode", { sessionId: acpSession, modeId: wantedMode }, next));
    }
    const options = Array.isArray(result?.configOptions) ? result.configOptions : [];
    const modelOption = options.find(o => o?.category === "model") ?? options.find(o => o?.id === "model");
    const models = result?.models;
    if (model && modelOption) {
      const value = modelValue(modelOption, model);
      if (!value || typeof modelOption.id !== "string" || !modelOption.id) {
        return s.fail(new Error(`dsh does not offer model "${model}".`));
      }
      if (value !== modelOption.currentValue) {
        steps.push((next) => rpc.request("session/set_config_option", { sessionId: acpSession, configId: modelOption.id, value }, next));
      }
    } else if (model && models?.currentModelId !== model) {
      if (!Array.isArray(models?.availableModels) || !models.availableModels.some((m) => m?.modelId === model)) {
        return s.fail(new Error(`dsh does not offer model "${model}".`));
      }
      steps.push((next) => rpc.request("session/set_model", { sessionId: acpSession, modelId: model }, next));
    }
    // ACP sessions ignore the headless effort patch; they offer effort as a session config option
    // (verified live: id reasoning_effort, category thought_level, values off/low/high/max).
    if (effort) {
      const option = options.find((o) => isObject(o) && o.category === "thought_level") ??
        options.find((o) => isObject(o) && o.id === "reasoning_effort");
      const values = Array.isArray(option?.options) ? option.options.map((o) => o?.value) : [];
      // Never run at an effort other than the one asked for.
      if (!option || !values.includes(effort)) {
        return s.fail(new Error(`dsh did not offer reasoning effort "${effort}" for this session.`));
      }
      if (option.currentValue !== effort) {
        steps.push((next) => rpc.request("session/set_config_option", { sessionId: acpSession, configId: option.id, value: effort }, next));
      }
    }
    const runSteps = () => {
      const step = steps.shift();
      if (step) return step(runSteps);
      s.ready = true;
      s.pump();
    };
    runSteps();
  };

  s.startTurn = (text) => {
    chunks = [];
    rpc.request("session/prompt", { sessionId: acpSession, prompt: [{ type: "text", text }] }, (result) => {
      const stopReason = result?.stopReason ?? "end_turn";
      const text = chunks.join("");
      if (stopReason === "end_turn") s.finish(acpSession, text);
      else s.fail(new Error(`dsh stopped the turn (${stopReason}).`));
    });
  };

  return {
    inTurn: () => s.busy,
    args: [
      "--profile", "acp",
      "--patch", join(HUB_ROOT, "dsh", "headless.patch.yml"),
      ...leanPatchArgs(agent),
    ],
    start() {
      rpc.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: CLIENT_INFO,
      }, (result) => {
        if (result?.protocolVersion !== undefined && result.protocolVersion !== ACP_PROTOCOL_VERSION) {
          return s.fail(new Error(`dsh speaks ACP version ${result.protocolVersion}, agent-hub needs ${ACP_PROTOCOL_VERSION}.`));
        }
        if (sessionId) {
          const caps = result?.agentCapabilities;
          const resume = caps?.sessionCapabilities?.resume;
          if (!resume && !caps?.loadSession) {
            return s.fail(new Error("dsh cannot load an existing session."));
          }
          acpSession = sessionId;
          rpc.request(resume ? "session/resume" : "session/load", { sessionId, cwd, mcpServers: [] }, configure);
        } else {
          rpc.request("session/new", { cwd, mcpServers: [] }, (res) => {
            if (!res?.sessionId) return s.fail(new Error("dsh did not return a session id."));
            acpSession = res.sessionId;
            configure(res);
          });
        }
      });
    },
    prompt: (text) => s.enqueue(text),
    receive(event) {
      if (!s.dead) rpc.receive(event);
    },
  };
}
