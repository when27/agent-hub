// Progress reporting: what each helper is doing, for MCP progress notifications.
//
// An activity object is shared between the hub and a running call:
//   last     time the helper last printed anything
//   doing    short description of its latest step ("running: npm test"), from describeEvent
//   started  when the call started; panels set it per member, with finished/failed when done
//   pid      process id of the helper (its tree root), for tests and diagnostics
// Runners fill it in by passing every parsed output event through noteEvent().
import { createToolCounter } from "./metrics/tool-counter.js";

// AGENT_HUB_PROGRESS_MS shortens the interval (the smoke test uses it); never below 250 ms.
const wantedEvery = Number(process.env.AGENT_HUB_PROGRESS_MS);
const PROGRESS_EVERY_MS = Number.isFinite(wantedEvery) && wantedEvery >= 250 ? wantedEvery : 15000;
const MAX_DOING = 120;

function seconds(ms) {
  return Math.max(0, Math.round(ms / 1000));
}

export function clip(text) {
  const flat = String(text).slice(0, MAX_DOING * 4).replace(/\s+/g, " ").trim();
  return flat.length > MAX_DOING ? flat.slice(0, MAX_DOING - 1) + "…" : flat;
}

const URL_LOGIN = /(https?:\/\/)[^\s/@]+@/gi;
const KEY_STARTS = ["sk", "ghp", "gho", "ghs", "github_pat", "xoxa", "xoxb", "xoxp", "xoxr", "xoxs", "AIza"];
const TOKEN = new RegExp(`\\b(?:${KEY_STARTS.join("|")})[-_A-Za-z0-9]{12,}`, "g");

// Prose (prompts, replies, thinking) only loses URLs with logins and obvious tokens.
export function maskKeys(text) {
  return String(text).replace(URL_LOGIN, "$1").replace(TOKEN, "***");
}

const KEY_START = new RegExp(`\\b(?:${KEY_STARTS.join("|")})`);
const HALF_KEY_START = new RegExp(
  `\\b(?:${KEY_STARTS.flatMap((start) => [...start].slice(1).map((_, i) => start.slice(0, i + 1))).join("|")})$`);
const OPEN_LOGIN = /(?:https?:\/\/[^\s/@]*|h(?:t(?:t(?:p(?:s?(?::\/?)?)?)?)?)?)$/i;
const HELD_KEY_CHARS = 40; // of each end of a long key: enough to count as one, and to see an address that begins there
const HELD_LOGIN_CHARS = 2000; // no address has a longer login

/** Where a key begins that could go on after the end of `text`, or the length of `text`. */
function openKeyAt(text) {
  let start = text.length;
  while (start > 0 && /[-_A-Za-z0-9]/.test(text[start - 1])) start -= 1;
  const word = text.slice(start);
  const at = KEY_START.test(word) ? word.search(KEY_START) : word.search(HALF_KEY_START);
  return at < 0 ? text.length : start + at;
}

/**
 * maskKeys for text that arrives in pieces, where a key can be split over two of them. `add` returns what can be shown and
 * holds back an ending that may still turn into a key. `end` returns the rest.
 */
export function createKeyMasker() {
  let held = "";
  let before = " "; // stands for what was let through last, "_" for a word: the "sk-" of "task-" does not begin a key
  const release = (text, end) => {
    const shown = maskKeys(text.slice(0, end)).slice(1);
    before = /\w/.test(text[end - 1]) ? "_" : " ";
    return shown;
  };
  return {
    add(piece) {
      const text = before + held + piece;
      const keyAt = openKeyAt(text);
      const loginAt = text.search(OPEN_LOGIN);
      const isLoginOpen = loginAt >= 0 && loginAt < keyAt && text.length - loginAt <= HELD_LOGIN_CHARS;
      // The "http" can itself be the end of a key, and a key is never let through in part.
      const end = isLoginOpen ? openKeyAt(text.slice(0, loginAt)) : keyAt;
      held = text.slice(end);
      if (!isLoginOpen && held.length > 2 * HELD_KEY_CHARS) held = held.slice(0, HELD_KEY_CHARS) + held.slice(-HELD_KEY_CHARS);
      return release(text, end);
    },
    end() {
      const text = before + held;
      held = "";
      return release(text, text.length);
    },
  };
}

// Progress messages show commands and URLs a helper runs. They go to the calling agent, which sees
// the answer anyway, but obvious credentials are masked so they do not end up in client logs.
export function redact(text) {
  return String(text)
    .replace(URL_LOGIN, "$1") // user:password@host
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, "$1?…") // query strings carry tokens
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 ***")
    .replace(/\b([\w-]*(?:key|token|secret|passw(?:or)?d|pwd|credential)[\w-]*)(\s*[=:]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi, "$1$2***")
    .replace(TOKEN, "***");
}

/**
 * While a call runs, send MCP progress notifications when the client asked for them with a
 * progressToken. `describe()` builds the message each time. Clients that reset their request timeout
 * on progress then keep long tasks alive.
 */
export function startProgress(extra, describe, everyMs = PROGRESS_EVERY_MS) {
  const token = extra?._meta?.progressToken;
  if (token == null || typeof extra?.sendNotification !== "function") return () => {};
  const started = Date.now();
  const timer = setInterval(() => {
    const progress = seconds(Date.now() - started);
    extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress, message: describe(progress) } })
      .catch(() => { /* the client went away; the call itself reports the outcome */ });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function outputAge(activity, now) {
  return activity.last ? `last output ${seconds(now - activity.last)}s ago` : "no output yet";
}

/** "codex is working: 45s so far, running: npm test, last output 3s ago." */
export function agentStatus(name, activity, { cli = true, now = Date.now() } = {}) {
  const parts = [];
  if (activity.started) parts.push(`${seconds(now - activity.started)}s so far`);
  if (activity.doing) parts.push(activity.doing);
  if (Number.isFinite(activity.deadline)) parts.push(`${seconds(Math.max(0, activity.deadline - now))}s remaining`);
  if (cli) parts.push(outputAge(activity, now));
  return `${name} is working${parts.length ? ": " + parts.join(", ") : ""}.`;
}

/** "Panel: 2 of 4 done (1 failed). Waiting on deepseek (reading src/x.js, last output 3s ago)." */
export function panelStatus(activity, now = Date.now()) {
  const members = Object.entries(activity.members || {});
  const done = members.filter(([, a]) => a.finished);
  const failed = done.filter(([, a]) => a.failed).length;
  const waiting = members.filter(([, a]) => !a.finished).map(([name, a]) => {
    if (!a.started) return `${name} (queued)`;
    const remaining = Number.isFinite(a.deadline) ? `${seconds(Math.max(0, a.deadline - now))}s remaining` : undefined;
    return `${name} (${[a.doing, remaining, outputAge(a, now)].filter(Boolean).join(", ")})`;
  });
  return `Panel: ${done.length} of ${members.length} done${failed ? ` (${failed} failed)` : ""}.` +
    (waiting.length ? ` Waiting on ${waiting.join(", ")}.` : "");
}

/** Record one parsed output event from a helper of the given kind. Never throws. */
export function noteEvent(activity, kind, event) {
  if (!activity) return;
  activity.last = Date.now();
  try {
    if (!activity.toolCounter) activity.toolCounter = createToolCounter();
    activity.toolCounter.observe(kind, event);
    activity.tokenCounter?.observe(kind, event);
  } catch { /* statistics must never break a call */ }
  if (activity.live && typeof activity.live.event === "function") {
    try { activity.live.event(kind, event); } catch { /* the live view must never break a call */ }
  }
  try {
    const doing = describeEvent(kind, event);
    if (doing) activity.doing = clip(redact(String(doing).slice(0, MAX_DOING * 4)));
  } catch { /* an odd event only costs its description */ }
}

// --- what is it doing? Event shapes below were captured from the real CLIs (claude 2.1.346
// stream-json, agy 1.5.27 stream-json, codex 0.177.4 exec --json and app-server, dsh headless --json
// and ACP). Anything unrecognised is ignored, so a format change only loses detail. ---

const KIND = new Map([["agy", "antigravity"], ["dsh", "deepseek"]]);

export function shortPath(p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join("/");
}

// codex wraps commands as: "C:\...\powershell.exe" -Command 'Get-ChildItem'
export function shortCommand(command) {
  const text = Array.isArray(command) ? command.join(" ") : String(command ?? "");
  const wrapped = text.match(/-(?:Command|c|lc)\s+(['"])([\s\S]*)\1\s*$/);
  return (wrapped ? wrapped[2] : text).trim();
}

const READ = /^(read|read_file|view_file|notebookread)$/i;
const WRITE = /^(write|write_file|write_to_file|create_file)$/i;
const EDIT = /^(edit|edit_file|multiedit|replace_file_content|multi_replace_file_content|sed_file|notebookedit|notebook_edit|apply_patch)$/i;
const LIST = /^(glob|ls|list_dir|find_by_name|list_files)$/i;
const SEARCH = /^(grep|grep_search|search|search_code)$/i;
const SHELL = /^(bash|shell|run_command|powershell|exec_command|command_execution)$/i;

export function toolPhrase(name, rawInput) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  const tool = String(name ?? "a tool");
  const path = input.file_path ?? input.path ?? input.Path ?? input.AbsolutePath ?? input.notebook_path ?? input.SearchPath;
  const command = input.command ?? input.CommandLine ?? input.cmd;
  const pattern = input.pattern ?? input.Pattern ?? input.query ?? input.Query;
  const paths = Array.isArray(input.paths) ? input.paths.filter((item) => typeof item === "string" && item).map(shortPath) : [];
  if (READ.test(tool)) return path ? `reading ${shortPath(path)}` : "reading a file";
  if (WRITE.test(tool)) return path ? `writing ${shortPath(path)}` : "writing a file";
  if (EDIT.test(tool)) return paths.length ? `editing ${paths.join(", ")}` : path ? `editing ${shortPath(path)}` : "editing a file";
  if (LIST.test(tool)) return pattern ? `listing files (${pattern})` : path ? `listing ${shortPath(path)}` : "listing files";
  if (SEARCH.test(tool)) return pattern ? `searching for ${pattern}` : "searching files";
  if (SHELL.test(tool)) return command ? `running: ${shortCommand(command)}` : "running a command";
  if (/web_?search|search_web/i.test(tool)) return pattern ? `searching the web: ${pattern}` : "searching the web";
  if (/fetch|read_url/i.test(tool)) return input.url ? `fetching ${input.url}` : "fetching a page";
  const detail = path ? shortPath(path) : command ? shortCommand(command) : pattern;
  return `using ${tool}${detail ? ` (${detail})` : ""}`;
}

function codexItem(item, completed) {
  switch (item?.type) {
    case "command_execution": case "commandExecution":
      return completed ? undefined : `running: ${shortCommand(item.command)}`;
    case "file_change": case "fileChange": {
      const paths = (Array.isArray(item.changes) ? item.changes : []).map((c) => c?.path).filter(Boolean).map(shortPath);
      return paths.length ? `editing ${paths.join(", ")}` : "editing files";
    }
    case "mcp_tool_call": case "mcpToolCall":
      return `using ${[item.server, item.tool].filter(Boolean).join("/") || "an MCP tool"}`;
    case "web_search": case "webSearch":
      return item.query ? `searching the web: ${item.query}` : "searching the web";
    case "reasoning":
      return completed ? undefined : "thinking";
    case "agent_message": case "agentMessage":
      // Commentary is Codex narrating its next step; the final answer is not progress.
      return completed && item.phase === "commentary" && item.text ? `"${item.text}"` : undefined;
    default:
      return undefined;
  }
}

/** A short description of what an output event says the helper is doing, or undefined. */
export function describeEvent(kind, event) {
  if (!event || typeof event !== "object") return undefined;
  switch (KIND.get(kind) ?? kind) {
    case "claude": {
      if (event.type === "system" && event.subtype === "task_summary" && event.detail) return String(event.detail);
      if (event.type !== "assistant" || !Array.isArray(event.message?.content)) return undefined;
      const blocks = event.message.content;
      const tool = [...blocks].reverse().find((b) => b?.type === "tool_use");
      if (tool) return toolPhrase(tool.name, tool.input);
      if (blocks.some((b) => b?.type === "text" && b.text)) return "writing a reply";
      if (blocks.some((b) => b?.type === "thinking")) return "thinking";
      return undefined;
    }
    case "antigravity": {
      const step = event.event === "step_update" ? event.step_update : undefined;
      if (!step) return undefined;
      if (step.step_type === "tool" && step.state === "ACTIVE") return toolPhrase(step.tool_name, step.tool_info?.parameters);
      if (step.step_type === "tool" && step.state === "ERROR") return `${step.tool_name ?? "a tool"} was refused or failed`;
      if (step.step_type === "agent_response" && step.state === "ACTIVE") return "writing a reply";
      return undefined;
    }
    case "codex": {
      if (event.type === "item.started" || event.type === "item.completed") return codexItem(event.item, event.type === "item.completed");
      if (event.method === "item/started" || event.method === "item/completed") return codexItem(event.params?.item, event.method === "item/completed");
      return undefined;
    }
    case "deepseek": {
      if (event.type === "tool_call") return toolPhrase(event.tool, event.input);
      if (event.type === "thinking") return "thinking";
      if (event.type === "text") return "writing a reply";
      const update = event.method === "session/update" ? event.params?.update : undefined;
      if (update?.sessionUpdate === "tool_call") return toolPhrase(update.title, update.rawInput);
      if (update?.sessionUpdate === "agent_thought_chunk") return "thinking";
      if (update?.sessionUpdate === "agent_message_chunk") return "writing a reply";
      if (update?.sessionUpdate === "plan") return "planning";
      return undefined;
    }
    default:
      return undefined;
  }
}
