// Turns a harness hook event into the chat report the Harness Hub window understands.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { folderLabel, normalizeSession } from "./harness-hub/protocol.js";
import { sendReport } from "./harness-hub/launch.js";
import { maskKeys } from "./progress.js";

const HUB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ANTIGRAVITY_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max"]);

function nonEmpty(value) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function antigravityEvent(event) {
  return event.hookEventName === "PreInvocation" || event.hookEventName === "Stop"
    || (typeof event.conversationId === "string" && event.hook_event_name === undefined);
}

function harnessOf(event, env) {
  if (antigravityEvent(event)) return "antigravity";
  // Codex started from a Claude Code terminal inherits Claude's variables, so its own field comes first.
  if (event.turn_id !== undefined) return "codex";
  if (env?.CLAUDE_PID || env?.CLAUDECODE || env?.CLAUDE_CODE_SESSION_ID) return "claude";
  if (typeof event.model === "string") return "codex";
  const transcript = nonEmpty(event.transcript_path) ?? nonEmpty(event.transcriptPath);
  if (transcript) {
    if (/[\\/]projects[\\/]/i.test(transcript)) return "claude";
    if (/[\\/]\.codex[\\/]|[\\/]sessions[\\/]/i.test(transcript)) return "codex";
  }
  return undefined;
}

function eventKind(event, harness) {
  if (harness === "antigravity") {
    if (event.hookEventName === "PreInvocation") return event.invocationNum === 0 ? "prompt" : undefined;
    if (event.hookEventName === "Stop") return event.fullyIdle === false ? undefined : "stop";
    return undefined;
  }
  if (event.hook_event_name === "UserPromptSubmit") return "prompt";
  if (event.hook_event_name === "Stop") return "stop";
  return undefined;
}

function claudePid(env) {
  const pid = Number(env?.CLAUDE_PID);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

function claudeEffort(event, env) {
  const level = event.effort && typeof event.effort === "object" ? event.effort.level : undefined;
  return nonEmpty(level) ?? nonEmpty(env?.CLAUDE_EFFORT);
}

function antigravityEffort(model) {
  if (typeof model !== "string") return undefined;
  const match = /-([a-z]+)\s*$/i.exec(model);
  if (!match) return undefined;
  const suffix = match[1].toLowerCase();
  return ANTIGRAVITY_EFFORTS.has(suffix) ? suffix : undefined;
}

/**
 * Build one normalized report for a hook event, or undefined when the event is not reported.
 * Harnesses run hooks through a short-lived shell, so the parent process says nothing about the chat:
 * only Claude Code names its own process. Other chats are matched by their id.
 */
export function buildReport(event, env = process.env) {
  try {
    if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
    const depth = Number.parseInt(env?.AGENT_HUB_DEPTH || "0", 10);
    if (Number.isFinite(depth) && depth > 0) return undefined;
    const at = Date.now();
    const harness = harnessOf(event, env);
    if (!harness) return undefined;
    const kind = eventKind(event, harness);
    if (!kind) return undefined;
    const promptText = kind === "prompt"
      ? (harness === "antigravity" ? event.lastUserInput : event.prompt)
      : undefined;
    const prompt = typeof promptText === "string" && promptText ? maskKeys(promptText) : undefined;
    const raw = {
      harness,
      event: kind,
      folder: folderLabel(event.cwd),
      at,
    };
    if (harness === "antigravity") {
      raw.id = event.conversationId;
      raw.model = event.modelName;
      raw.effort = antigravityEffort(event.modelName);
      raw.transcript = event.transcriptPath;
      if (prompt) raw.prompt = prompt;
    } else if (harness === "claude") {
      raw.id = event.session_id;
      raw.pid = claudePid(env);
      raw.effort = claudeEffort(event, env);
      raw.transcript = event.transcript_path;
      if (prompt) raw.prompt = prompt;
    } else {
      raw.id = event.session_id;
      raw.model = event.model;
      raw.transcript = event.transcript_path;
      if (prompt) raw.prompt = prompt;
    }
    return normalizeSession(raw);
  } catch {
    return undefined;
  }
}

/** Build and send the report for a hook event. Never throws; returns the report when built. */
export async function reportHook(event, options = {}) {
  try {
    const {
      env = process.env, stateDir, send = sendReport, ...sendOptions
    } = options && typeof options === "object" ? options : {};
    const report = buildReport(event, env);
    if (!report) return undefined;
    const dir = stateDir ?? env.AGENT_HUB_STATE_DIR ?? HUB_ROOT;
    await send(dir, report, sendOptions);
    return report;
  } catch {
    return undefined;
  }
}
