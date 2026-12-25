// Turns one parsed CLI output event into transcript item updates for the live window.
// Pure: no I/O, no timers, and an odd event only costs its own items.
import { ROLES, normalizeOrigin } from "./harness-hub/protocol.js";
import { createKeyMasker, maskKeys, redact, toolPhrase } from "./progress.js";

export const LIMITS = Object.freeze({
  prompt: 20000,
  folder: 120,
  doing: 120,
  key: 64,
  text: 16000,
  detail: 500,
  answer: 60000,
  error: 1000,
  items: 400,
  calls: 30,
});

const END_STATUSES = new Set(["done", "failed", "timeout", "cancelled", "stopped"]);
const ITEM_KINDS = new Set(["text", "thinking", "tool", "error"]);
const ITEM_STATES = new Set(["running", "done", "failed"]);

/** Cut text to a limit, ending with an ellipsis when anything was dropped. */
export function cut(value, max) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (!Number.isFinite(max) || max <= 0) return "";
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Apply one item op to an item list, following the hubWindow contract. */
export function applyItem(items, op) {
  if (!op || typeof op !== "object" || typeof op.key !== "string" || !op.key) return undefined;
  const key = cut(op.key, LIMITS.key);
  const kind = ITEM_KINDS.has(op.kind) ? op.kind : undefined;
  const state = ITEM_STATES.has(op.state) ? op.state : undefined;
  const index = items.findIndex((item) => item.key === key);
  if (index === -1) {
    if (!kind) return undefined;
    const item = { key, kind, text: typeof op.text === "string" ? cut(op.text, LIMITS.text) : "" };
    if (state) item.state = state;
    if (typeof op.detail === "string") item.detail = cut(op.detail, LIMITS.detail);
    items.push(item);
    if (items.length > LIMITS.items) items.splice(0, items.length - LIMITS.items);
    return item;
  }
  const item = items[index];
  if (kind) item.kind = kind;
  if (typeof op.text === "string") {
    item.text = op.append === true
      ? cut((item.text ?? "") + op.text, LIMITS.text)
      : cut(op.text, LIMITS.text);
  }
  if (state) item.state = state;
  if (typeof op.detail === "string") item.detail = cut(op.detail, LIMITS.detail);
  return item;
}

/** Keep only known info fields, with the contract limits applied. */
export function normalizeInfo(info) {
  if (!info || typeof info !== "object" || Array.isArray(info)) return undefined;
  const out = {};
  const string = (key, max) => {
    if (!Object.hasOwn(info, key) || typeof info[key] !== "string") return;
    out[key] = cut(info[key], max);
  };
  string("caller", 64);
  string("agent", 64);
  string("title", 120);
  string("folder", LIMITS.folder);
  string("prompt", LIMITS.prompt);
  for (const key of ["model", "effort", "parent", "panel"]) {
    if (!Object.hasOwn(info, key) || info[key] === undefined) continue;
    if (info[key] === null) out[key] = null;
    else if (typeof info[key] === "string") out[key] = cut(info[key], key === "model" ? 120 : key === "effort" ? 40 : 64);
  }
  if (typeof info.readOnly === "boolean") out.readOnly = info.readOnly;
  if (typeof info.started === "number" && Number.isFinite(info.started)) out.started = info.started;
  if (typeof info.resumed === "boolean") out.resumed = info.resumed;
  if (ROLES.includes(info.role)) out.role = info.role;
  if (Number.isSafeInteger(info.pid) && info.pid > 0) out.pid = info.pid;
  const origin = normalizeOrigin(info.origin);
  if (origin) out.origin = origin;
  return out;
}

/** Keep only known end fields, with the contract limits applied. */
export function normalizeEnd(end) {
  if (!end || typeof end !== "object" || Array.isArray(end)) return undefined;
  if (!END_STATUSES.has(end.status)) return undefined;
  const out = { status: end.status };
  if (typeof end.at === "number" && Number.isFinite(end.at)) out.at = end.at;
  if (typeof end.answer === "string") out.answer = cut(end.answer, LIMITS.answer);
  if (typeof end.error === "string") out.error = cut(end.error, LIMITS.error);
  return out;
}

function textOf(value, depth = 0) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (depth > 4) return "";
  if (Array.isArray(value)) {
    return value.map((part) => textOf(part, depth + 1)).filter(Boolean).join("\n");
  }
  if (typeof value === "object") {
    for (const key of ["text", "message", "result", "output", "delta", "content"]) {
      if (typeof value[key] === "string") return value[key];
      if (value[key] && typeof value[key] === "object") {
        const nested = textOf(value[key], depth + 1);
        if (nested) return nested;
      }
    }
    if (typeof value.error === "string") return value.error;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function firstString(event, keys) {
  if (!event || typeof event !== "object") return "";
  for (const key of keys) if (typeof event[key] === "string") return event[key];
  return "";
}

/** The text of a list of strings, or of parts with a text field. */
function listText(value) {
  if (!Array.isArray(value)) return "";
  return value.map((part) => (typeof part === "string" ? part : part?.text)).filter((part) => typeof part === "string" && part).join("\n\n");
}

function chunkText(event) {
  const direct = firstString(event, ["text", "delta", "content"]);
  if (direct) return direct;
  if (event?.content && typeof event.content === "object") return textOf(event.content);
  if (event?.message && typeof event.message === "object") return textOf(event.message.content);
  return "";
}

function normalizeKind(kind) {
  const name = String(kind ?? "").toLowerCase();
  if (name === "agy" || name === "antigravity") return "antigravity";
  if (name === "dsh" || name === "deepseek") return "deepseek";
  if (name === "claude") return "claude";
  if (name === "codex") return "codex";
  return undefined;
}

function detectKind(event) {
  if (!event || typeof event !== "object") return undefined;
  if (event.event === "step_update" || event.event === "result" || event.event === "error") return "antigravity";
  if (event.method === "session/update") return "deepseek";
  if (event.method === "item/started" || event.method === "item/completed" || event.method === "item/agentMessage/delta") return "codex";
  if (["tool_call", "tool_result", "thinking", "text", "final", "status"].includes(event.type)) return "deepseek";
  if (["assistant", "user", "system"].includes(event.type)) return "claude";
  if (["item.started", "item.completed", "thread.started", "turn.completed", "turn.failed", "error"].includes(event.type)) return "codex";
  if (event.type === "result") return "claude";
  return undefined;
}

/** One transcript translator per hub call. */
export function createLiveTranscript({ limits = LIMITS } = {}) {
  let seq = 0;
  const toolKeys = new Map();
  const messageKeys = new Map();
  const toolTexts = new Map();
  const lengths = new Map();
  const maskers = new Map(); // items whose text still arrives in pieces: key -> { kind, masker }
  const released = []; // what a masker held back until its item ended
  let streamKind = null;
  let streamKey = null;

  const nextKey = (prefix) => {
    seq += 1;
    return cut(`${prefix}${seq}`, limits.key);
  };

  const mapped = (map, prefix, id) => {
    const external = id === undefined || id === null ? undefined : String(id).slice(0, 200);
    if (external !== undefined && map.has(external)) return map.get(external);
    const key = nextKey(prefix);
    if (external !== undefined) {
      map.set(external, key);
      if (map.size > 800) map.delete(map.keys().next().value);
    }
    return key;
  };

  const pruneLengths = () => {
    while (lengths.size > 800) lengths.delete(lengths.keys().next().value);
  };

  const maskedCut = (text) => cut(maskKeys(text), limits.text);

  const appendMasked = (key, kind, text) => {
    const used = lengths.get(key) ?? 0;
    const remaining = limits.text - used;
    if (remaining <= 0 || !text) return undefined;
    let out = text;
    if (text.length > remaining) out = text.slice(0, remaining - 1) + "…";
    lengths.set(key, used + out.length);
    pruneLengths();
    return { key, kind, text: out, append: true };
  };

  const appendTo = (key, kind, raw) => {
    if (typeof raw !== "string" || !raw) return undefined;
    if (!maskers.has(key)) {
      maskers.set(key, { kind, masker: createKeyMasker() });
      if (maskers.size > 800) maskers.delete(maskers.keys().next().value);
    }
    return appendMasked(key, kind, maskers.get(key).masker.add(raw));
  };

  /** No more pieces come for this item: let go of what its masker held back. */
  const releaseItem = (key) => {
    const open = maskers.get(key);
    maskers.delete(key);
    const op = open && appendMasked(key, open.kind, open.masker.end());
    if (op) released.push(op);
  };

  const streamPiece = (kind, prefix, raw) => {
    if (typeof raw !== "string" || !raw) return undefined;
    if (streamKind !== kind || !streamKey) {
      resetStream();
      streamKind = kind;
      streamKey = nextKey(prefix);
      lengths.set(streamKey, 0);
    }
    return appendTo(streamKey, kind, raw);
  };

  const resetStream = () => {
    if (streamKey) releaseItem(streamKey);
    streamKind = null;
    streamKey = null;
  };

  const setProse = (kind, prefix, raw, externalId) => {
    if (typeof raw !== "string" || !raw) return undefined;
    const key = externalId !== undefined ? mapped(messageKeys, prefix, externalId) : nextKey(prefix);
    const text = maskedCut(raw);
    lengths.set(key, text.length);
    pruneLengths();
    return { key, kind, text, append: false };
  };

  const phrase = (name, args) => {
    let text;
    try {
      text = toolPhrase(String(name ?? ""), args);
    } catch {
      text = "using a tool";
    }
    return cut(redact(text), limits.text);
  };

  const detail = (value) => {
    const flat = textOf(value).replace(/\s+/g, " ").trim();
    return flat ? cut(redact(flat), limits.detail) : undefined;
  };

  const toolStart = (key, name, args, extra = {}) => {
    const text = phrase(name, args);
    toolTexts.set(key, text);
    if (toolTexts.size > 800) toolTexts.delete(toolTexts.keys().next().value);
    return { key, kind: "tool", text, state: "running", ...extra };
  };

  const genericPhrase = (text) => ["reading a file", "writing a file", "editing a file", "listing files",
    "searching files", "running a command", "fetching a page", "using a tool"].includes(text)
    || /^using [^ ()]+$/.test(text);

  const toolFinish = (key, name, args, { state, detail: rawDetail, text } = {}) => {
    const candidate = text ?? phrase(name, args);
    const stored = toolTexts.get(key);
    const chosen = stored && genericPhrase(candidate) ? stored : candidate;
    toolTexts.set(key, chosen);
    const op = { key, kind: "tool", state: state ?? "done", text: chosen };
    if (rawDetail !== undefined && rawDetail !== null) {
      const clean = detail(rawDetail);
      if (clean) op.detail = clean;
    }
    return op;
  };

  const errorOp = (raw) => setProse("error", "e", textOf(raw) || "error");

  const handleClaude = (event) => {
    const ops = [];
    if (event.type === "assistant") {
      const content = event.message?.content;
      if (!Array.isArray(content)) return ops;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text) {
          resetStream();
          const op = setProse("text", "t", block.text);
          if (op) ops.push(op);
        } else if (block.type === "thinking") {
          resetStream();
          const text = typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
          const op = setProse("thinking", "h", text);
          if (op) ops.push(op);
        } else if (block.type === "tool_use") {
          resetStream();
          ops.push(toolStart(mapped(toolKeys, "c", block.id), block.name, block.input));
        }
      }
      return ops;
    }
    if (event.type === "user") {
      const content = event.message?.content;
      if (!Array.isArray(content)) return ops;
      for (const block of content) {
        if (block?.type !== "tool_result") continue;
        resetStream();
        const key = mapped(toolKeys, "c", block.tool_use_id);
        const failed = block.is_error === true;
        const raw = block.content ?? block.error;
        const clean = detail(raw);
        const op = { key, kind: "tool", state: failed ? "failed" : "done" };
        if (clean) op.detail = clean;
        ops.push(op);
      }
      return ops;
    }
    return ops;
  };

  const handleAntigravity = (event) => {
    const ops = [];
    if (event.event === "error") {
      const op = errorOp(event.error ?? event.message);
      if (op) ops.push(op);
      return ops;
    }
    if (event.event === "result") {
      resetStream();
      return ops;
    }
    if (event.event !== "step_update") return ops;
    const step = event.step_update;
    if (!step || typeof step !== "object") return ops;
    if (step.step_type === "agent_response") {
      resetStream();
      return ops;
    }
    if (step.step_type !== "tool") return ops;
    resetStream();
    const index = step.step_index;
    const id = index !== undefined && index !== null ? `step:${index}` : `tool:${step.tool_name}`;
    const key = mapped(toolKeys, "c", id);
    const name = step.tool_name;
    const args = step.tool_info?.parameters;
    const state = String(step.state ?? "").toUpperCase();
    if (state === "DONE") {
      ops.push(toolFinish(key, name, args, { state: "done", detail: step.tool_info?.output }));
    } else if (/^(?:ERROR|DENIED|CANCEL|FAIL|REJECT)/.test(state)) { // the states src/protocols.js knows
      const reason = step.tool_info?.error?.message ?? step.tool_info?.output ?? "failed";
      ops.push(toolFinish(key, name, args, { state: "failed", detail: reason }));
    } else if (state === "ACTIVE") {
      ops.push(toolStart(key, name, args));
    }
    return ops;
  };

  const handleDeepseek = (event) => {
    const ops = [];
    if (event.method === "session/update") {
      const update = event.params?.update;
      if (!update || typeof update !== "object") return ops;
      switch (update.sessionUpdate) {
        case "tool_call": {
          resetStream();
          const key = mapped(toolKeys, "c", update.toolCallId ?? update.tool_call_id);
          ops.push(toolStart(key, update.title ?? update.tool ?? update.name, update.rawInput ?? update.input));
          return ops;
        }
        case "tool_call_update": {
          resetStream();
          const key = mapped(toolKeys, "c", update.toolCallId ?? update.tool_call_id);
          const status = String(update.status ?? "");
          const state = status === "failed" ? "failed" : status === "completed" ? "done" : "running";
          const clean = detail(update.error ?? update.content ?? update.rawOutput ?? update.result);
          const op = { key, kind: "tool", state };
          if (clean) op.detail = clean;
          ops.push(op);
          return ops;
        }
        case "agent_message_chunk": {
          const op = streamPiece("text", "t", chunkText(update));
          if (op) ops.push(op);
          return ops;
        }
        case "agent_thought_chunk": {
          const op = streamPiece("thinking", "h", chunkText(update));
          if (op) ops.push(op);
          return ops;
        }
        default:
          return ops;
      }
    }
    switch (event.type) {
      case "tool_call": {
        resetStream();
        const key = mapped(toolKeys, "c", event.callId ?? event.id);
        ops.push(toolStart(key, event.tool ?? event.name, event.input ?? event.args));
        return ops;
      }
      case "tool_result": {
        resetStream();
        const key = mapped(toolKeys, "c", event.callId ?? event.id);
        const failed = event.is_error === true || event.status === "failed" || Boolean(event.error);
        const op = { key, kind: "tool", state: failed ? "failed" : "done" };
        const clean = detail(event.error ?? event.result ?? event.output);
        if (clean) op.detail = clean;
        ops.push(op);
        return ops;
      }
      case "thinking": {
        const op = streamPiece("thinking", "h", chunkText(event));
        if (op) ops.push(op);
        return ops;
      }
      case "text": {
        const op = streamPiece("text", "t", chunkText(event));
        if (op) ops.push(op);
        return ops;
      }
      case "error": {
        const op = errorOp(event.error ?? event.message);
        if (op) ops.push(op);
        return ops;
      }
      case "final":
        resetStream();
        return ops;
      default:
        return ops;
    }
  };

  const codexType = (item) => {
    const raw = item?.type;
    const aliases = {
      commandExecution: "command_execution",
      fileChange: "file_change",
      mcpToolCall: "mcp_tool_call",
      webSearch: "web_search",
      agentMessage: "agent_message",
    };
    return aliases[raw] ?? raw;
  };

  const codexFailed = (item) => item.status === "failed" || item.status === "declined" || Boolean(item.error);

  const codexItem = (item, completed) => {
    if (!item || typeof item !== "object") return [];
    const ops = [];
    const type = codexType(item);
    const externalId = item.id ?? item.itemId;
    if (type === "command_execution") {
      resetStream();
      const key = mapped(toolKeys, "c", externalId);
      const args = { command: item.command ?? item.CommandLine ?? "" };
      if (!completed) {
        ops.push(toolStart(key, "command_execution", args));
      } else {
        // codex exec uses snake_case, its app-server camelCase.
        const exit = item.exit_code ?? item.exitCode;
        const failed = (typeof exit === "number" && exit !== 0) || codexFailed(item);
        ops.push(toolFinish(key, "command_execution", args, {
          state: failed ? "failed" : "done",
          detail: item.error ?? item.aggregated_output ?? item.aggregatedOutput ?? item.output,
        }));
      }
      return ops;
    }
    if (type === "file_change") {
      resetStream();
      const key = mapped(toolKeys, "c", externalId);
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map((change) => (typeof change === "string" ? change : change?.path)).filter(Boolean);
      const args = paths.length ? { paths } : {};
      if (!completed) {
        ops.push(toolStart(key, "edit", args));
      } else {
        const failed = codexFailed(item);
        ops.push(toolFinish(key, "edit", args, {
          state: failed ? "failed" : "done",
          detail: item.error ?? item.message,
        }));
      }
      return ops;
    }
    if (type === "mcp_tool_call") {
      resetStream();
      const key = mapped(toolKeys, "c", externalId);
      const name = [item.server, item.tool].filter(Boolean).join("/") || "mcp tool";
      let args = item.arguments ?? item.input;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { args = {}; }
      }
      if (!completed) {
        ops.push(toolStart(key, name, args));
      } else {
        const failed = codexFailed(item);
        ops.push(toolFinish(key, name, args, {
          state: failed ? "failed" : "done",
          detail: item.error ?? item.result ?? item.output,
        }));
      }
      return ops;
    }
    if (type === "web_search") {
      resetStream();
      const key = mapped(toolKeys, "c", externalId);
      const args = { query: item.query ?? item.query_text ?? item.queryText };
      if (!completed) ops.push(toolStart(key, "web_search", args));
      else ops.push(toolFinish(key, "web_search", args, {
        state: item.error ? "failed" : "done",
        detail: item.error ?? item.output ?? item.result,
      }));
      return ops;
    }
    if (type === "reasoning") {
      const raw = firstString(item, ["text", "summary", "content"]) || listText(item.summary) || listText(item.content);
      if (!raw) return ops;
      const key = mapped(messageKeys, "h", externalId);
      ops.push({ key, kind: "thinking", text: maskedCut(raw), append: false });
      return ops;
    }
    if (type === "agent_message") {
      const raw = typeof item.text === "string" ? item.text : "";
      if (!raw) return ops;
      const key = mapped(messageKeys, "t", externalId);
      maskers.delete(key); // the whole text replaces its pieces
      ops.push({ key, kind: "text", text: maskedCut(raw), append: false });
      return ops;
    }
    return ops;
  };

  const handleCodex = (event) => {
    const ops = [];
    if (event.type === "item.started" || event.type === "item.completed") {
      return codexItem(event.item, event.type === "item.completed");
    }
    if (event.method === "item/started" || event.method === "item/completed") {
      return codexItem(event.params?.item, event.method === "item/completed");
    }
    if (event.method === "item/agentMessage/delta") {
      const params = event.params ?? {};
      const piece = typeof params.delta === "string" ? params.delta
        : typeof params.text === "string" ? params.text : "";
      if (!piece) return ops;
      const key = mapped(messageKeys, "t", params.itemId ?? params.item_id);
      const op = appendTo(key, "text", piece);
      if (op) ops.push(op);
      return ops;
    }
    if (event.type === "error" || event.type === "turn.failed") {
      const op = errorOp(event.message ?? event.error?.message ?? event.error ?? event.turn?.error);
      if (op) ops.push(op);
      return ops;
    }
    return ops;
  };

  const handlers = { claude: handleClaude, antigravity: handleAntigravity, deepseek: handleDeepseek, codex: handleCodex };

  const event = (kind, rawEvent) => {
    let ops = [];
    try {
      if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) return [];
      ops = handlers[normalizeKind(kind) ?? detectKind(rawEvent)]?.(rawEvent) ?? [];
    } catch { /* an event in an unknown form shows nothing */ }
    return [...released.splice(0), ...ops];
  };

  /** The call is over: what was held back of texts that never got an end of their own. */
  const finish = () => {
    for (const key of [...maskers.keys()]) releaseItem(key);
    return released.splice(0);
  };

  return { event, finish };
}
