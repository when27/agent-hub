// Bounded, privacy-preserving tool-call counters for observed helper event streams.
//
// Only counters are kept: no tool arguments, prompts, paths, commands or output. Dedupe
// identities are opaque SHA-256 digests kept in a small bounded window. Event shapes follow
// src/progress.js and src/live-transcript.js: Claude stream-json, Codex exec/app-server,
// Antigravity stream-json, DeepSeek headless JSON and DeepSeek ACP.
import { createHash } from "node:crypto";

export const TOOL_COUNTER_LIMITS = Object.freeze({
  seenIds: 2048,
  pendingKeys: 64,
  callsPerEvent: 256,
});

const MAX_ID_CHARS = 256;
const MAX_NAME_CHARS = 256;

// Explicit namespaced forms only. A bare name that happens to match a hub tool is never
// guessed to be a hub call (clients disagree about names and MCP servers can be renamed).
const HUB_NAMESPACES = [
  /^mcp__agent[-_]?hub__.+$/i,
  /^agent[-_]?hub(?:__|\/|:|\.).+$/i,
  /^mcp\(agent[-_]?hub[/:].+\)$/i,
];
const OTHER_MCP_NAMESPACES = [
  /^mcp__[a-z0-9_.-]+__.+$/i,
  /^mcp\([a-z0-9_.-]+[/:].+\)$/i,
  /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i,
];

// Lowercase, punctuation-insensitive tokens for well-known ordinary coding tools.
// Do not add Agent Hub tool names here: bare hub-looking names must stay "unknown".
const KNOWN_OTHER_TOOLS = new Set([
  "read", "readfile", "viewfile", "notebookread",
  "write", "writefile", "writetofile", "createfile",
  "edit", "editfile", "multiedit", "replacefilecontent", "multireplacefilecontent",
  "sedfile", "notebookedit", "applypatch", "patch",
  "glob", "ls", "listdir", "listdirectory", "listfiles", "findbyname",
  "grep", "grepsearch", "search", "searchcode", "searchfiles",
  "bash", "shell", "runcommand", "powershell", "pwsh", "exec", "execcommand", "commandexecution", "wait", "monitor",
  "joboutput", "joblist", "jobkill", "managetask", "readimage", "toolsearch",
  "executecommand", "cmd", "terminal", "runterminalcmd",
  "websearch", "searchweb", "webfetch", "fetch", "readurl", "readurlcontent", "fetchurl",
  "task", "agent", "subagent", "invokesubagent", "managesubagents", "waitagent", "skill", "todowrite", "todoread",
  "creategoal", "getgoal", "updategoal", "updatefocus", "updatesteps",
  "askuserquestion", "exitplanmode", "enterplanmode", "slashcommand",
  "bashoutput", "killshell", "killbash", "taskoutput", "taskstop", "updateplan",
  "sendmessage", "readlints", "geterrors",
  "filechange", "deletefile", "movefile", "execute", "delete", "move", "think",
  "notifyuser", "askquestion",
]);

function normalizeOtherToken(value) {
  return String(value).toLowerCase().replace(/[\s_-]+/g, "");
}

/** Classify a tool name as "hub", "other" or "unknown". Never throws. */
export function classifyToolName(name) {
  try {
    if (typeof name !== "string") return "unknown";
    const raw = name.trim().slice(0, MAX_NAME_CHARS);
    if (!raw) return "unknown";
    for (const pattern of HUB_NAMESPACES) if (pattern.test(raw)) return "hub";
    for (const pattern of OTHER_MCP_NAMESPACES) if (pattern.test(raw)) return "other";
    if (KNOWN_OTHER_TOOLS.has(normalizeOtherToken(raw))) return "other";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/** Classify a Codex MCP invocation item with server and tool names. Never throws. */
export function classifyCodexMcp(item) {
  const server = typeof item.server === "string" ? item.server.trim().slice(0, MAX_NAME_CHARS) : "";
  const tool = typeof item.tool === "string" ? item.tool.trim().slice(0, MAX_NAME_CHARS) : "";
  if (server) {
    if (/^agent[-_]?hub$/i.test(server)) return "hub";
    if (tool && classifyToolName(tool) === "hub") return "hub";
    return "other";
  }
  return classifyToolName(tool);
}

/** Classify an Antigravity call. Its MCP calls share one tool name and carry the server as a quoted text. */
export function classifyAntigravityCall(name, args) {
  if (name !== "call_mcp_tool") return classifyToolName(name);
  const unquote = (value) => (typeof value === "string" ? value.replace(/^"|"$/g, "") : undefined);
  return classifyCodexMcp({ server: unquote(args?.ServerName), tool: unquote(args?.ToolName) });
}

function codexMcpIdentity(item) {
  const server = typeof item?.server === "string" ? item.server.trim().slice(0, MAX_NAME_CHARS) : "";
  const tool = typeof item?.tool === "string" ? item.tool.trim().slice(0, MAX_NAME_CHARS) : "";
  return digest(`codex:mcp:${server}\u0000${tool}`);
}

export function scalarId(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, MAX_ID_CHARS) : "";
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function firstId(...values) {
  for (const value of values) {
    const id = scalarId(value);
    if (id) return id;
  }
  return "";
}

export function digest(key) {
  return createHash("sha256").update(key).digest("base64url").slice(0, 22);
}

function pendingKeyForName(scope, name) {
  if (typeof name !== "string") return "";
  const raw = name.trim().slice(0, MAX_NAME_CHARS);
  if (!raw) return "";
  const token = normalizeOtherToken(raw).slice(0, 64) || raw.slice(0, 64);
  return digest(`${scope}:anon:${token}`);
}

const KIND = new Map([
  ["claude", "claude"],
  ["codex", "codex"],
  ["agy", "antigravity"],
  ["antigravity", "antigravity"],
  ["dsh", "deepseek"],
  ["deepseek", "deepseek"],
]);

/** The agent behind a response format or worker kind: both "agy" and "antigravity" are antigravity. */
export function normalizeKind(kind) {
  return typeof kind === "string" ? KIND.get(kind.trim().toLowerCase()) : undefined;
}

function detectKind(event) {
  if (event.event === "step_update") return "antigravity";
  if (event.method === "session/update") return "deepseek";
  if (event.method === "item/started" || event.method === "item/completed") return "codex";
  if (event.type === "item.started" || event.type === "item.completed") return "codex";
  if (event.type === "assistant") return "claude";
  if (event.type === "tool_call" || event.type === "tool_result") return "deepseek";
  return undefined;
}

function collectClaude(event, ops) {
  if (event.type !== "assistant") return;
  const content = event.message?.content;
  if (!Array.isArray(content)) return;
  for (let index = 0; index < content.length && ops.length < TOOL_COUNTER_LIMITS.callsPerEvent; index += 1) {
    const block = content[index];
    if (!block || typeof block !== "object" || Array.isArray(block) || block.type !== "tool_use") continue;
    const bucket = classifyToolName(block.name);
    const id = firstId(block.id);
    if (id) ops.push({ op: "identified", bucket, key: digest(`claude:tool_use:${id}`) });
    else ops.push({ op: "count", bucket });
  }
}

const CODEX_TOOL_TYPES = new Map([
  ["command_execution", "command_execution"],
  ["commandExecution", "command_execution"],
  ["file_change", "file_change"],
  ["fileChange", "file_change"],
  ["mcp_tool_call", "mcp_tool_call"],
  ["mcpToolCall", "mcp_tool_call"],
  ["web_search", "web_search"],
  ["webSearch", "web_search"],
  ["collab_tool_call", "sub_agent"],
  ["collabAgentToolCall", "sub_agent"],
  ["dynamicToolCall", "dynamic_tool"],
  ["imageView", "image_view"],
  ["imageGeneration", "image_generation"],
]);
// Everything else counts as an unknown tool: editFallback must not take a new kind of tool for "nothing was done".
const CODEX_TEXT_TYPES = new Set([
  "agent_message", "reasoning", "todo_list", "error",
  "agentMessage", "userMessage", "hookPrompt", "plan", "contextCompaction", "enteredReviewMode", "exitedReviewMode",
]);

function collectCodex(event, ops) {
  let item;
  let completed;
  if (event.type === "item.started" || event.type === "item.completed") {
    item = event.item;
    completed = event.type === "item.completed";
  } else if (event.method === "item/started" || event.method === "item/completed") {
    item = event.params?.item;
    completed = event.method === "item/completed";
  } else {
    return;
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return;
  if (typeof item.type !== "string" || CODEX_TEXT_TYPES.has(item.type)) return;
  const type = CODEX_TOOL_TYPES.get(item.type) ?? "unknown";
  const bucket = type === "mcp_tool_call" ? classifyCodexMcp(item) : type === "unknown" ? "unknown" : "other";
  const id = firstId(item.id, item.itemId);
  if (!completed && id) {
    ops.push({ op: "identified", bucket, key: digest(`codex:item:${id}`) });
    return;
  }
  // Anonymous starts only pair with a completion for the same kind, bucket and MCP identity.
  const pendingKey = digest(`codex:${type}:${bucket}:${type === "mcp_tool_call" ? codexMcpIdentity(item) : ""}`);
  if (!completed) {
    ops.push({ op: "start", bucket, pendingKey });
    return;
  }
  if (id) ops.push({ op: "identifiedFinish", bucket, key: digest(`codex:item:${id}`), pendingKey });
  else ops.push({ op: "finish", bucket, pendingKey });
}

const TOOL_STEP_END = /^(?:DONE|COMPLETE(?:D)?|SUCCESS|ERROR|DENIED|CANCEL(?:LED|ED)?|FAIL(?:ED|URE)?|REJECT(?:ED)?)$/;

function collectAntigravity(event, ops) {
  if (event.event !== "step_update") return;
  const step = event.step_update;
  if (!step || typeof step !== "object" || Array.isArray(step) || step.step_type !== "tool") return;
  const name = step.tool_name ?? step.name ?? step.tool;
  const bucket = classifyAntigravityCall(name, step.tool_info?.parameters);
  const id = firstId(step.step_id, step.stepId, step.id, step.step_index, step.stepIndex);
  if (id) {
    ops.push({ op: "identified", bucket, key: digest(`antigravity:step:${id}`) });
    return;
  }
  const pendingKey = pendingKeyForName("antigravity", name);
  if (!pendingKey) return; // no id, index or tool name: not identifiable
  const state = typeof step.state === "string" ? step.state.trim().toUpperCase() : "";
  if (TOOL_STEP_END.test(state)) ops.push({ op: "finish", bucket, pendingKey });
  else ops.push({ op: "start", bucket, pendingKey });
}

function acpNameOf(update) {
  return update.tool ?? update.name ?? update.title;
}

function collectAcpUpdate(update, ops) {
  if (!update || typeof update !== "object" || Array.isArray(update)) return;
  const updateType = update.sessionUpdate;
  if (updateType !== "tool_call" && updateType !== "tool_call_update") return;
  const bucket = classifyToolName(acpNameOf(update));
  const id = firstId(update.toolCallId, update.tool_call_id, update.callId, update.id);
  if (id) {
    ops.push({ op: "identified", bucket, key: digest(`acp:call:${id}`) });
    return;
  }
  const pendingKey = digest("acp:anon");
  if (updateType === "tool_call") {
    ops.push({ op: "start", bucket, pendingKey });
    return;
  }
  const name = acpNameOf(update);
  const identifiable = typeof name === "string" && name.trim() !== "";
  ops.push({ op: "maybeFinish", bucket, pendingKey, identifiable });
}

function collectDeepSeek(event, ops) {
  if (event.method === "session/update") {
    collectAcpUpdate(event.params?.update, ops);
    return;
  }
  if (event.type !== "tool_call") return;
  const bucket = classifyToolName(event.tool ?? event.name);
  const id = firstId(event.callId, event.call_id, event.id);
  if (id) ops.push({ op: "identified", bucket, key: digest(`dsh:call:${id}`) });
  else ops.push({ op: "count", bucket });
}

function collect(kind, event, ops) {
  if (kind === "claude") collectClaude(event, ops);
  else if (kind === "codex") collectCodex(event, ops);
  else if (kind === "antigravity") collectAntigravity(event, ops);
  else if (kind === "deepseek") collectDeepSeek(event, ops);
}

/** One counter per helper call. Only integer buckets and bounded opaque dedupe keys are kept. */
export function createToolCounter() {
  const counts = { hub: 0, other: 0, unknown: 0 };
  const seen = new Set();
  const pending = new Map();

  const remember = (key) => {
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > TOOL_COUNTER_LIMITS.seenIds) seen.delete(seen.values().next().value);
    return true;
  };

  const bumpPending = (key) => {
    if (!key) return;
    const current = pending.get(key);
    if (current === undefined) {
      if (pending.size >= TOOL_COUNTER_LIMITS.pendingKeys) return;
      pending.set(key, 1);
    } else {
      pending.set(key, current + 1);
    }
  };

  const consumePending = (key) => {
    if (!key) return false;
    const current = pending.get(key);
    if (!current) return false;
    if (current <= 1) pending.delete(key);
    else pending.set(key, current - 1);
    return true;
  };

  const increment = (bucket) => {
    if (bucket === "hub" || bucket === "other" || bucket === "unknown") counts[bucket] += 1;
    else counts.unknown += 1;
  };

  const commit = (op) => {
    switch (op.op) {
      case "count":
        increment(op.bucket);
        break;
      case "identified":
        if (remember(op.key)) increment(op.bucket);
        break;
      case "identifiedFinish":
        if (seen.has(op.key)) return;
        if (consumePending(op.pendingKey)) {
          remember(op.key);
        } else {
          remember(op.key);
          increment(op.bucket);
        }
        break;
      case "start":
        increment(op.bucket);
        bumpPending(op.pendingKey);
        break;
      case "finish":
        if (!consumePending(op.pendingKey)) increment(op.bucket);
        break;
      case "maybeFinish":
        if (!consumePending(op.pendingKey) && op.identifiable) increment(op.bucket);
        break;
      default:
        break;
    }
  };

  return {
    /** Observe one parsed helper output event for `kind`. Never throws. */
    observe(kind, event) {
      try {
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        const normalized = normalizeKind(kind) ?? detectKind(event);
        if (!normalized) return;
        const ops = [];
        collect(normalized, event, ops);
        for (const op of ops) commit(op);
      } catch {
        // Malformed or hostile events must never break a call or leak into the counters.
      }
    },
    /** Return a fresh plain object with only the three integer counts. */
    snapshot() {
      return { hub: counts.hub, other: counts.other, unknown: counts.unknown };
    },
  };
}
