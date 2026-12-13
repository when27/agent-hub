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
import { HUB_ROOT } from "./config.js";

const CLIENT_INFO = { name: "agent-hub", title: "agent-hub", version: "0.1.0" };
const DENY_MESSAGE = "agent-hub does not grant permission requests. Stay within the workspace-write policy.";

export function createProtocol({ agent, cwd, model, sessionId, send, done, fail }) {
  const kind = protocolKind(agent);
  const ctx = { cwd: cwd || process.cwd(), model: model || undefined, sessionId: sessionId || undefined, send, done, fail };
  switch (kind) {
    case "claude": return claudeProtocol(ctx);
    case "antigravity": return agyProtocol(ctx);
    case "codex": return codexProtocol(ctx);
    case "deepseek": return acpProtocol(ctx);
    default: throw new Error(`No worker protocol for agent "${kind}".`);
  }
}

function protocolKind(agent) {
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
      done({ id, text: text ?? "" });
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

function claudeProtocol({ model, sessionId, send, done, fail }) {
  const s = turnState({ done, fail });
  let id = sessionId;
  let assistantText = "";

  const args = [
    "-p", "--verbose",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--permission-mode", "acceptEdits",
  ];
  if (model) args.push("--model", model);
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

const AGY_FAILED = new Set(["error", "failed", "failure", "cancelled", "canceled", "timeout", "timed_out", "aborted"]);

function agyProtocol({ model, sessionId, send, done, fail }) {
  const s = turnState({ done, fail });
  let id = sessionId;

  const args = [
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--mode", "accept-edits",
  ];
  if (model) args.push("--model", model);
  if (sessionId) args.push("--conversation", sessionId);

  s.startTurn = (text) => send({ event: "user", message: { content: text } });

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
      if (event.event !== "result" || !s.busy) return;

      const result = isObject(event.result) ? event.result : {};
      if (typeof result.conversation_id === "string" && result.conversation_id) id = result.conversation_id;
      const status = String(result.status ?? "").toLowerCase();
      if (AGY_FAILED.has(status)) {
        s.fail(new Error(`agy turn ${status}: ${errorText(result.error ?? result.response)}`));
        return;
      }
      if (!id) return s.fail(new Error("agy finished a turn without reporting a conversation id."));
      s.finish(id, typeof result.response === "string" ? result.response : "");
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

function codexProtocol({ cwd, model, sessionId, send, done, fail }) {
  const s = turnState({ done, fail });
  let threadId = sessionId;
  let turnId = null;
  let finalText = null;
  let lastText = "";

  const threadSettings = () => {
    const p = { cwd, sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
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
    lastText = "";
    rpc.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] }, (result) => {
      if (isObject(result?.turn) && result.turn.id) turnId = result.turn.id;
    });
  };

  return {
    args: ["app-server"],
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

function acpProtocol({ cwd, model, sessionId, send, done, fail }) {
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

  // After session/new or session/load: pick the workspace-write mode and the model, then accept prompts.
  const configure = (result) => {
    const steps = [];
    const modes = result?.modes;
    if (isObject(modes) && Array.isArray(modes.availableModes) && modes.currentModeId !== WORKSPACE_WRITE_MODE) {
      if (modes.availableModes.some((m) => m?.id === WORKSPACE_WRITE_MODE)) {
        steps.push((next) => rpc.request("session/set_mode", { sessionId: acpSession, modeId: WORKSPACE_WRITE_MODE }, next));
      }
    }
    const models = result?.models;
    if (model && models?.currentModelId !== model) {
      if (isObject(models) && Array.isArray(models.availableModels) && models.availableModels.length &&
          !models.availableModels.some((m) => m?.modelId === model)) {
        return s.fail(new Error(`dsh does not offer model "${model}".`));
      }
      steps.push((next) => rpc.request("session/set_model", { sessionId: acpSession, modelId: model }, next));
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
    args: [
      "--profile", "acp",
      "--patch", join(HUB_ROOT, "dsh", "headless.patch.yml"),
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
