// Local OpenAI-compatible (Chat Completions) HTTP server backed by hub agents. Read-only and loopback only.
import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { HUB_ROOT, callableAgents, commandExists, effortOptionsFor, supportsReadOnly } from "../config.js";
import { HubRefusal } from "../runner.js";
import { askWithFallback } from "../fallback.js";
import { readRequestBody, readRequestBytes } from "../limited-body.js";
import { markedSections } from "../marked-sections.js";
import { resolveWorkspace } from "../workspaces/overlay.js";

const MAX_ERROR_CHARS = 500;
const MAX_MODEL_CHARS = 256;
const WEBHOOK_BODY_BYTES = 256 * 1024;

const DEFAULT_LIMITS = Object.freeze({
  bodyBytes: 1024 * 1024,
  maxMessages: 200,
  maxRunning: 4,
  headerTimeoutMs: 15000,
  requestTimeoutMs: 60000,
  keepAliveMs: 10000,
  closeWaitMs: 300,
});

// Accepted top-level fields: known harmless OpenAI fields, plus the rejected ones (checked below).
const ALLOWED_FIELDS = new Set([
  "model", "messages", "stream", "stream_options", "reasoning_effort", "user",
  "temperature", "top_p", "max_tokens", "max_completion_tokens",
  "presence_penalty", "frequency_penalty", "seed", "stop", "metadata", "store",
  "n", "tools", "functions", "tool_choice", "response_format", "logprobs",
]);

const isMissing = (value) => value === undefined;
const isTextFormat = (value) => isMissing(value) || value === "text" || value.type === "text";
const OPTION_RULES = [
  ["tools", isMissing, '"tools" is not supported by this endpoint.', "unsupported_parameter"],
  ["functions", isMissing, '"functions" is not supported by this endpoint.', "unsupported_parameter"],
  ["tool_choice", (value) => isMissing(value) || value === "none", 'Only tool_choice "none" (or no tool_choice) is supported.', "unsupported_parameter"],
  ["n", (value) => isMissing(value) || value === 1, "Only n = 1 is supported.", "invalid_value"],
  ["response_format", isTextFormat, 'Only response_format {"type":"text"} is supported.', "unsupported_parameter"],
  ["logprobs", (value) => isMissing(value) || value === false, '"logprobs" is not supported by this endpoint.', "unsupported_parameter"],
  ["stream", (value) => isMissing(value) || typeof value === "boolean", '"stream" must be a boolean.', "invalid_value"],
];

const MESSAGE_ROLES = new Set(["system", "developer", "user", "assistant"]);

class RequestError extends Error {
  constructor(status, message, { type = "invalid_request_error", param = null, code = null } = {}) {
    super(message);
    this.name = "RequestError";
    this.status = status;
    this.type = type;
    this.param = param;
    this.code = code;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hashSecret(value) {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Compares two tokens in constant time; both are hashed first so lengths never leak. */
function sameSecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  return timingSafeEqual(hashSecret(actual), hashSecret(expected));
}

function shortText(value, max = 80) {
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function redactSecret(text, secret) {
  if (typeof text !== "string" || typeof secret !== "string" || !secret) return text;
  return text.split(secret).join("[redacted]");
}

/** Helper and hub error text, cleaned of secrets, stack frames and newlines, and cut to 500 characters. */
function sanitizeMessage(value, secret) {
  let text = typeof value === "string" ? value : String(value ?? "");
  text = redactSecret(text, secret);
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^at\s/.test(line)) continue;
    if (/^(?:file|node|internal):/.test(line)) continue;
    if (/^Node\.js v\d+/i.test(line)) continue;
    lines.push(line);
  }
  let out = lines.join(" ").replace(/\s+/g, " ").trim();
  if (!out) out = "The helper failed to answer.";
  return out.slice(0, MAX_ERROR_CHARS);
}

function errorPayload(message, { type, param = null, code = null } = {}, secret) {
  return {
    error: {
      message: sanitizeMessage(message, secret),
      type: type ?? "invalid_request_error",
      param: param ?? null,
      code: code ?? null,
    },
  };
}

function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 4);
}

function estimateUsage(prompt, answer) {
  const promptTokens = estimateTokens(prompt);
  const completionTokens = estimateTokens(answer);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function sendJson(res, status, payload, { close = false } = {}) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try { res.end(); } catch { /* already closed */ }
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(close ? { Connection: "close" } : {}),
  });
  res.end(body);
}

function waitForDrain(res) {
  return new Promise((resolvePromise) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      res.off("error", done);
      resolvePromise();
    };
    res.on("drain", done);
    res.on("close", done);
    res.on("error", done);
  });
}

async function writeRaw(res, text) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(text)) return true;
  await waitForDrain(res);
  return !res.destroyed && !res.writableEnded;
}

function abortError() {
  const err = new Error("The request was cancelled.");
  err.name = "AbortError";
  return err;
}

/** Whether a Host header names this server: its port, or without a port only when that port is 80. */
export function isAllowedHost(host, port) {
  if (typeof host !== "string") return false;
  const lower = host.toLowerCase();
  return lower === `127.0.0.1:${port}`
    || lower === `localhost:${port}`
    || (port === 80 && (lower === "127.0.0.1" || lower === "localhost"));
}

/** Rejects as soon as the signal aborts, so a closing server never waits on an unresponsive helper. */
function awaitWithAbort(promise, signal) {
  if (signal.aborted) {
    promise.catch(() => { /* the helper may still reject after we stopped waiting */ });
    return Promise.reject(abortError());
  }
  return new Promise((resolvePromise, reject) => {
    const onAbort = () => {
      promise.catch(() => { /* ignored after abort */ });
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolvePromise(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

export function createOpenAiServer({
  config,
  cwd,
  key,
  ask = askWithFallback,
  now = Date.now,
  limits: limitOverrides,
  workRoutes,
  webhook,
  stateDir = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT,
} = {}) {
  if (!isPlainObject(config) || !isPlainObject(config.agents)) {
    throw new TypeError("config with an agents object is required.");
  }
  if (typeof key !== "string" || !key) throw new TypeError("key must be a non-empty string.");
  if (typeof ask !== "function") throw new TypeError("ask must be a function.");
  if (typeof now !== "function") throw new TypeError("now must be a function.");
  if (typeof cwd !== "string" || !cwd.trim()) throw new TypeError("cwd must be a folder path.");
  const folder = resolve(cwd);
  let folderStats;
  try {
    folderStats = statSync(folder);
  } catch {
    throw new Error(`The folder ${folder} does not exist.`);
  }
  if (!folderStats.isDirectory()) throw new Error(`The folder ${folder} is not a directory.`);

  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };

  function commandPresent(agent) {
    if (agent?.provider === "gemini") return true;
    const command = agent?.command;
    if (typeof command !== "string" || !command.trim()) return false;
    try {
      return commandExists(command);
    } catch {
      return false;
    }
  }

  function alibabaRoute(agent) {
    if (!isPlainObject(agent?.alibaba)) return undefined;
    return { ...agent, ...agent.alibaba };
  }

  /** The hub's settings with those of the workspace that covers `folder` applied, as a call sees them. */
  function settingsForFolder() {
    let resolved;
    try {
      resolved = resolveWorkspace(stateDir, config, folder, { isEditing: false });
    } catch (error) {
      throw new RequestError(400, error?.message ?? "The workspace settings could not be read.", {
        code: "invalid_request_error",
      });
    }
    if (resolved.problem) {
      throw new RequestError(400, resolved.problem, { code: "invalid_request_error" });
    }
    return resolved.config;
  }

  function availabilityProblem(settings, name, { alibaba = false } = {}) {
    const agent = settings.agents[name];
    if (!agent) return "unknown agent";
    if (!agent.enabled) return "the agent is disabled";
    if (!callableAgents(settings).some(([candidate]) => candidate === name)) {
      return "the agent cannot call itself in this process";
    }
    if (alibaba && !isPlainObject(agent.alibaba)) return "the agent has no alibaba route";
    const routed = alibaba ? alibabaRoute(agent) : agent;
    if (!supportsReadOnly(routed)) return "the agent has no read-only mode";
    if (!commandPresent(routed)) return "the agent's command is not on PATH";
    return undefined;
  }

  function routeAgentFor(settings, route) {
    return route.alibaba ? alibabaRoute(settings.agents[route.agent]) : settings.agents[route.agent];
  }

  function listModelIds(created) {
    const settings = settingsForFolder();
    const data = [];
    for (const [name, agent] of callableAgents(settings)) {
      if (supportsReadOnly(agent) && commandPresent(agent)) {
        data.push({ id: name, object: "model", created, owned_by: "agent-hub" });
      }
      const routed = alibabaRoute(agent);
      if (routed && supportsReadOnly(routed) && commandPresent(routed)) {
        data.push({ id: `${name}:alibaba`, object: "model", created, owned_by: "agent-hub" });
      }
    }
    return data;
  }

  function resolveModel(raw) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new RequestError(400, 'The "model" field must be a non-empty string.', { param: "model", code: "invalid_value" });
    }
    if (raw.length > MAX_MODEL_CHARS) {
      throw new RequestError(400, 'The "model" field is too long.', { param: "model", code: "invalid_value" });
    }
    const unavailable = (problem) => new RequestError(404, `The model "${raw}" is not available: ${problem}.`, {
      param: "model", code: "model_not_found",
    });
    const settings = settingsForFolder();
    const available = (agent, { model, alibaba = false } = {}) => {
      const problem = availabilityProblem(settings, agent, { alibaba });
      if (problem) throw unavailable(problem);
      return { agent, model, alibaba };
    };
    const isAgent = (name) => Object.hasOwn(settings.agents, name);
    if (isAgent(raw)) return available(raw);
    const name = raw.replace(/:alibaba$/, "");
    if (name !== raw && isAgent(name)) return available(name, { alibaba: true });
    const slash = raw.indexOf("/");
    if (slash <= 0) throw unavailable(`unknown agent "${raw}"`);
    const [agent, model] = [raw.slice(0, slash), raw.slice(slash + 1)];
    if (!isAgent(agent)) throw unavailable(`unknown agent "${agent}"`);
    if (!model) {
      throw new RequestError(400, 'The model id after "/" is empty.', { param: "model", code: "invalid_value" });
    }
    return available(agent, { model });
  }

  function resolveEffort(route, rawEffort, routeLabel) {
    if (rawEffort === undefined || rawEffort === null) return undefined;
    if (typeof rawEffort !== "string") {
      throw new RequestError(400, '"reasoning_effort" must be a string.', { param: "reasoning_effort", code: "invalid_value" });
    }
    const efforts = effortOptionsFor(routeAgentFor(settingsForFolder(), route));
    if (!Array.isArray(efforts) || efforts.length === 0) {
      throw new RequestError(400, `Model "${routeLabel}" does not accept "reasoning_effort".`, { param: "reasoning_effort", code: "invalid_value" });
    }
    if (!efforts.includes(rawEffort)) {
      throw new RequestError(
        400,
        `"reasoning_effort" ${JSON.stringify(shortText(rawEffort, 80))} is not offered by model "${routeLabel}". ` +
        `Choose one of: ${efforts.join(", ")}.`,
        { param: "reasoning_effort", code: "invalid_value" },
      );
    }
    return rawEffort;
  }

  function messageText(message, index) {
    const content = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) {
      throw new RequestError(400, `Message ${index} needs "content" as a string or an array of text parts.`, {
        param: `messages[${index}].content`, code: "invalid_value",
      });
    }
    if (content.length === 0) {
      throw new RequestError(400, `Message ${index} has an empty content array.`, {
        param: `messages[${index}].content`, code: "invalid_value",
      });
    }
    const parts = [];
    for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
      const part = content[partIndex];
      if (!isPlainObject(part)) {
        throw new RequestError(400, `Message ${index} content part ${partIndex} must be an object.`, {
          param: `messages[${index}].content[${partIndex}]`, code: "invalid_value",
        });
      }
      if (part.type !== "text") {
        const type = part.type === undefined ? "(missing)" : JSON.stringify(shortText(String(part.type), 40));
        throw new RequestError(
          400,
          `Message ${index} content part ${partIndex} has unsupported type ${type}. Only text is supported; images, audio and files cannot be sent.`,
          { param: `messages[${index}].content[${partIndex}]`, code: "unsupported_content" },
        );
      }
      if (typeof part.text !== "string") {
        throw new RequestError(400, `Message ${index} content part ${partIndex} must have a string "text" field.`, {
          param: `messages[${index}].content[${partIndex}].text`, code: "invalid_value",
        });
      }
      parts.push(part.text);
    }
    return parts.join("\n");
  }

  function parseMessages(raw) {
    if (!Array.isArray(raw)) {
      throw new RequestError(400, 'The "messages" field must be an array.', { param: "messages" });
    }
    if (raw.length === 0) {
      throw new RequestError(400, 'The "messages" field must contain at least one message.', { param: "messages" });
    }
    if (raw.length > limits.maxMessages) {
      throw new RequestError(400, `Too many messages: at most ${limits.maxMessages} are allowed.`, { param: "messages", code: "invalid_value" });
    }
    const messages = [];
    for (let index = 0; index < raw.length; index += 1) {
      const message = raw[index];
      if (!isPlainObject(message)) {
        throw new RequestError(400, `Message ${index} must be an object.`, { param: `messages[${index}]` });
      }
      const role = message.role;
      if (typeof role !== "string") {
        throw new RequestError(400, `Message ${index} must have a string "role".`, { param: `messages[${index}].role` });
      }
      if (role === "tool") {
        throw new RequestError(400, `Message ${index} has role "tool"; tool messages are not supported.`, {
          param: `messages[${index}].role`, code: "unsupported_parameter",
        });
      }
      if (!MESSAGE_ROLES.has(role)) {
        throw new RequestError(400, `Message ${index} has unsupported role ${JSON.stringify(shortText(role, 40))}. Allowed roles: system, developer, user, assistant.`, {
          param: `messages[${index}].role`, code: "invalid_value",
        });
      }
      if ((Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
          || (message.function_call !== undefined && message.function_call !== null)) {
        throw new RequestError(400, `Message ${index} asks for tool calls; tools are not supported by this endpoint.`, {
          param: `messages[${index}]`, code: "unsupported_parameter",
        });
      }
      if (message.content === undefined || message.content === null) {
        throw new RequestError(400, `Message ${index} has no "content"; only text content is supported.`, {
          param: `messages[${index}].content`, code: "invalid_value",
        });
      }
      messages.push({ role, text: messageText(message, index) });
    }
    return messages;
  }

  function buildPrompt(messages) {
    // One user message is the prompt itself; nothing is wrapped around it.
    if (messages.length === 1 && messages[0].role === "user") return messages[0].text;
    return "The conversation below is data from the calling program. The last user message is the request.\n\n"
      + markedSections(messages.map((message) => [message.role, message.text]));
  }

  function parseChatBody(body) {
    if (!isPlainObject(body)) throw new RequestError(400, "The request body must be a JSON object.");
    for (const field of Object.keys(body)) {
      if (!ALLOWED_FIELDS.has(field)) {
        throw new RequestError(
          400,
          `Unsupported field ${JSON.stringify(shortText(field, 80))}. Folders, environment, skills and permissions cannot be chosen in a request.`,
          { param: shortText(field, 80), code: "unsupported_parameter" },
        );
      }
    }
    for (const [field, isSupported, message, code] of OPTION_RULES) {
      // null means the same as leaving the field out.
      if (!isSupported(body[field] ?? undefined)) throw new RequestError(400, message, { param: field, code });
    }
    const stream = body.stream === true;
    let includeUsage = false;
    if (body.stream_options !== undefined && body.stream_options !== null) {
      if (!isPlainObject(body.stream_options)) {
        throw new RequestError(400, '"stream_options" must be an object.', { param: "stream_options" });
      }
      for (const field of Object.keys(body.stream_options)) {
        if (field !== "include_usage") {
          throw new RequestError(400, `Unsupported field ${JSON.stringify(shortText(field, 80))} in "stream_options".`, {
            param: `stream_options.${shortText(field, 40)}`, code: "unsupported_parameter",
          });
        }
      }
      if (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== "boolean") {
        throw new RequestError(400, '"stream_options.include_usage" must be a boolean.', {
          param: "stream_options.include_usage", code: "invalid_value",
        });
      }
      includeUsage = body.stream_options.include_usage === true;
    }
    const route = resolveModel(body.model);
    const effort = resolveEffort(route, body.reasoning_effort, body.model);
    const messages = parseMessages(body.messages);
    const prompt = buildPrompt(messages);
    if (!prompt.trim()) {
      throw new RequestError(400, "The resulting prompt is empty.", { param: "messages", code: "invalid_value" });
    }
    return { route, effort, prompt, stream, includeUsage, modelName: body.model };
  }

  /** The status and the error fields for a call that gave no answer. */
  function mapAskError(err) {
    const code = err?.code;
    if (code === "busy") return { status: 429, type: "rate_limit_error", code };
    if (["disabled", "not_installed", "self_call"].includes(code)) return { status: 403, code };
    if (err instanceof HubRefusal) return { status: 400, code: "invalid_request_error" };
    if (err?.wasStopped || err?.timedOut) return { status: 504, type: "server_error", code: "timeout" };
    return { status: 502, type: "server_error", code: "helper_failed" };
  }

  const controllers = new Set();
  const openStreams = new Set();
  let running = 0;
  let closing = false;
  let closePromise = null;

  async function runChat(res, parsed, controller) {
    const created = Math.floor(now() / 1000);
    const id = `chatcmpl-${randomBytes(16).toString("hex")}`;
    const responseModel = redactSecret(parsed.modelName, key);
    const askOptions = {
      prompt: parsed.prompt,
      cwd: folder,
      model: parsed.route.model,
      effort: parsed.effort,
      alibaba: parsed.route.alibaba,
      readOnly: true,
      fresh: true,
      signal: controller.signal,
      origin: { harness: "terminal" },
      activity: {},
    };

    if (!parsed.stream) {
      let answer;
      try {
        answer = await awaitWithAbort(ask(config, parsed.route.agent, askOptions), controller.signal);
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        // An empty 200 would look like a finished answer.
        const mapped = closing ? { status: 503, type: "server_error", code: "server_closing" } : mapAskError(err);
        sendJson(res, mapped.status, errorPayload(closing ? "The endpoint was stopped before the answer was ready." : err?.message ?? err, mapped, key));
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      const content = typeof answer === "string" ? answer : String(answer ?? "");
      sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model: responseModel,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: estimateUsage(parsed.prompt, content),
      });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    openStreams.add(res);
    const base = { id, object: "chat.completion.chunk", created, model: responseModel };
    let keepAlive = null;
    try {
      const roleChunk = { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
      if (!await writeRaw(res, `data: ${JSON.stringify(roleChunk)}\n\n`)) return;
      if (limits.keepAliveMs > 0) {
        keepAlive = setInterval(() => {
          if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
          try { res.write(": keep-alive\n\n"); } catch { /* the close handler cleans up */ }
        }, limits.keepAliveMs);
        keepAlive.unref?.();
      }
      let answer;
      try {
        answer = await awaitWithAbort(ask(config, parsed.route.agent, askOptions), controller.signal);
      } catch (err) {
        if (controller.signal.aborted && (closing || res.destroyed)) return;
        const mapped = mapAskError(err);
        await writeRaw(res, `data: ${JSON.stringify(errorPayload(err?.message ?? err, mapped, key))}\n\n`);
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      const content = typeof answer === "string" ? answer : String(answer ?? "");
      const contentChunk = { ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] };
      if (!await writeRaw(res, `data: ${JSON.stringify(contentChunk)}\n\n`)) return;
      const finishChunk = { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
      if (!await writeRaw(res, `data: ${JSON.stringify(finishChunk)}\n\n`)) return;
      if (parsed.includeUsage) {
        const usageChunk = { ...base, choices: [], usage: estimateUsage(parsed.prompt, content) };
        if (!await writeRaw(res, `data: ${JSON.stringify(usageChunk)}\n\n`)) return;
      }
      await writeRaw(res, "data: [DONE]\n\n");
    } finally {
      if (keepAlive) clearInterval(keepAlive);
      openStreams.delete(res);
      if (!res.writableEnded) {
        try { res.end(); } catch { /* already closed */ }
      }
    }
  }

  /** The JSON body of a request, or a RequestError. */
  async function readJson(req) {
    const contentType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new RequestError(415, 'Content-Type must be "application/json".', { code: "unsupported_media_type" });
    }
    const bodyResult = await readRequestBody(req, limits.bodyBytes);
    if (bodyResult.error) throw new RequestError(400, "Could not read the request body.");
    if (bodyResult.tooLarge) {
      throw new RequestError(413, `The request body is larger than ${limits.bodyBytes} bytes.`, { code: "request_too_large" });
    }
    try {
      return JSON.parse(bodyResult.text);
    } catch {
      throw new RequestError(400, "The request body is not valid JSON.", { code: "invalid_json" });
    }
  }

  /** Answers a request to the work queue. False when the path is not one of its own. */
  async function handleWork(req, res, url) {
    const controller = new AbortController();
    controllers.add(controller);
    // A caller that waits for a job and hangs up must not be waited for.
    const onResClose = () => controller.abort();
    res.on("close", onResClose);
    try {
      const answer = await workRoutes.handle({
        method: req.method, pathname: url.pathname, searchParams: url.searchParams, readJson: () => readJson(req), signal: controller.signal,
      });
      if (!answer) return false;
      if (answer.body === undefined) {
        res.writeHead(answer.status, { "Cache-Control": "no-store" });
        res.end();
      } else {
        sendJson(res, answer.status, answer.body);
      }
      return true;
    } finally {
      res.off("close", onResClose);
      controllers.delete(controller);
    }
  }

  async function handle(req, res) {
    const port = server.address()?.port;
    if (!isAllowedHost(req.headers.host, port)) {
      throw new RequestError(403, "Invalid Host header. Use 127.0.0.1 or localhost on this server's port.", { code: "forbidden" });
    }
    if (req.headers.origin !== undefined) {
      throw new RequestError(403, "Requests with an Origin header are not allowed.", { code: "forbidden" });
    }
    let url;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      throw new RequestError(400, "Invalid request URL.");
    }
    const pathname = url.pathname;

    // Web hooks prove themselves with a signature over the body, because their senders cannot know the API key.
    if (webhook && pathname.startsWith("/hooks/")) {
      const readBody = async () => {
        const body = await readRequestBytes(req, WEBHOOK_BODY_BYTES);
        if (body.tooLarge) throw new RangeError("The request body is too large.");
        if (body.error) throw new Error("Could not read the request body.");
        return body.bytes;
      };
      const answer = await webhook({ method: req.method, pathname, headers: req.headers, readBody });
      if (answer) {
        // A refused request may still be sending its body.
        sendJson(res, answer.status, answer.body, { close: answer.status >= 400 });
        return;
      }
    }

    const authorization = req.headers.authorization;
    const token = typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : undefined;
    if (token === undefined || !sameSecret(token, key)) {
      throw new RequestError(401, "Missing or invalid API key. Send Authorization: Bearer <key>.", {
        type: "authentication_error", code: "invalid_api_key",
      });
    }

    if (pathname === "/v1/models") {
      if (req.method !== "GET") {
        throw new RequestError(405, "Use GET /v1/models.", { code: "method_not_allowed" });
      }
      const created = Math.floor(now() / 1000);
      sendJson(res, 200, { object: "list", data: listModelIds(created) });
      return;
    }

    if (pathname === "/v1/chat/completions") {
      if (req.method !== "POST") {
        throw new RequestError(405, "Use POST /v1/chat/completions.", { code: "method_not_allowed" });
      }
      const parsed = parseChatBody(await readJson(req));
      if (running >= limits.maxRunning) {
        throw new RequestError(
          429,
          `Too many requests: agent-hub runs at most ${limits.maxRunning} at the same time. Retry shortly.`,
          { type: "rate_limit_error", code: "rate_limit_exceeded" },
        );
      }
      running += 1;
      const controller = new AbortController();
      controllers.add(controller);
      const onResClose = () => {
        if (!res.writableFinished) controller.abort();
      };
      res.on("close", onResClose);
      try {
        await runChat(res, parsed, controller);
      } finally {
        res.off("close", onResClose);
        controllers.delete(controller);
        running -= 1;
      }
      return;
    }

    if (workRoutes && await handleWork(req, res, url)) return;
    throw new RequestError(404, `Unknown endpoint. Use GET /v1/models${workRoutes ? ", /v1/work" : ""} or POST /v1/chat/completions.`, { code: "not_found" });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        try { if (!res.writableEnded) res.end(); } catch { /* already closed */ }
        return;
      }
      try {
        if (err instanceof RequestError) {
          sendJson(res, err.status, errorPayload(err.message, {
            type: err.type, param: err.param, code: err.code,
          }, key), { close: true });
        } else {
          sendJson(res, 500, errorPayload("Internal server error.", {
            type: "server_error", code: "internal_error",
          }, key), { close: true });
        }
      } catch {
        try { res.destroy(); } catch { /* nothing else to clean up */ }
      }
    });
  });

  if (limits.headerTimeoutMs > 0) server.headersTimeout = limits.headerTimeoutMs;
  if (limits.requestTimeoutMs > 0) server.requestTimeout = limits.requestTimeoutMs;
  // Node checks timeouts on an interval; keep it short enough that injected test limits work too.
  const timeoutCheck = Math.min(
    30000,
    limits.headerTimeoutMs > 0 ? limits.headerTimeoutMs : 30000,
    limits.requestTimeoutMs > 0 ? limits.requestTimeoutMs : 30000,
  );
  server.connectionsCheckingInterval = Math.max(10, timeoutCheck);

  function listen(port = 0) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      return Promise.reject(new TypeError("port must be an integer from 0 to 65535."));
    }
    return new Promise((resolvePromise, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolvePromise(server.address());
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "127.0.0.1");
    });
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    for (const controller of controllers) {
      try { controller.abort(); } catch { /* already aborted */ }
    }
    controllers.clear();
    for (const res of openStreams) {
      try { res.end(); } catch { /* already closed */ }
    }
    openStreams.clear();
    closePromise = new Promise((resolvePromise) => {
      if (!server.listening) {
        resolvePromise();
        return;
      }
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolvePromise();
      };
      server.close(() => finish());
      timer = setTimeout(() => {
        try { server.closeAllConnections(); } catch { /* older Node */ }
        finish();
      }, limits.closeWaitMs);
      timer.unref?.();
    });
    return closePromise;
  }

  return {
    listen,
    close,
    address: () => server.address(),
  };
}
