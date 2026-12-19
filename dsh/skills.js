import { compactGuide, findFilesAvailable, skillContext } from "../src/skill-context.js";
import { HUB_ROOT, currentDepth } from "../src/config.js";
import { folderLabel, normalizeSession } from "../src/harness-hub/protocol.js";
import { sendReport } from "../src/harness-hub/launch.js";
import { maskKeys } from "../src/progress.js";

export const name = "agent-hub-skills";
export const inject = ["systemPrompt"];

const MAX_MODEL_MEMORY = 100;
const lastModels = new Map();

const HELPER_WORKSPACE_REMINDER = "[agent-hub workspace tools] Prefer the read-only workspace tools in your prompt " +
  "over broad greps and full-file reads.";

// A hub helper already has the index and full workspace tool guide in its prompt; repeat only the concise reminders.
function helperText() {
  const hasWorkspace = findFilesAvailable();
  if (process.env.AGENT_HUB_SHARED_SKILLS === "0") {
    return hasWorkspace ? HELPER_WORKSPACE_REMINDER : "";
  }
  return "[agent-hub skills] The core rules and skill index for this assignment are in the prompt. " +
    compactGuide + (hasWorkspace ? "\n\n" + HELPER_WORKSPACE_REMINDER : "");
}

function stateDir() {
  return process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
}

function sendQuietly(raw) {
  try {
    const session = normalizeSession(raw);
    if (!session) return undefined;
    return Promise.resolve(sendReport(stateDir(), session)).catch(() => false); // the window is optional
  } catch {
    return undefined; // Reports must never disturb the app.
  }
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function onSessionEvent(session, event) {
  if (currentDepth() > 0) return;
  if (!event || event.type !== "user/message" || event.data?.source?.kind !== "user") return;
  const header = session?.header;
  if (!session || header?.origin === "subagent") return;
  const id = typeof session.id === "string" ? session.id : "";
  if (!id) return;
  const text = messageText(event.data.content);
  sendQuietly({
    harness: "deepseek",
    id,
    pid: process.pid,
    event: "prompt",
    folder: folderLabel(header?.cwd),
    ...(text ? { prompt: maskKeys(text) } : {}),
    at: Date.now(),
  });
}

function rememberModel(sessionId, fingerprint) {
  if (lastModels.has(sessionId)) lastModels.delete(sessionId);
  lastModels.set(sessionId, fingerprint);
  while (lastModels.size > MAX_MODEL_MEMORY) lastModels.delete(lastModels.keys().next().value);
}

function rememberAndSendActive(context) {
  if (currentDepth() > 0) return;
  const session = context?.session;
  const id = typeof session?.id === "string" ? session.id : "";
  if (!id || session.header?.origin === "subagent") return;
  const selection = context?.modelSelection;
  if (!selection || typeof selection !== "object") return;
  const fingerprint = JSON.stringify([
    selection.provider ?? null, selection.model ?? null, selection.reasoningEffort ?? null,
  ]);
  if (lastModels.get(id) === fingerprint) return;
  rememberModel(id, fingerprint);
  const model = typeof selection.model === "string" && selection.model.trim() ? selection.model : undefined;
  const effort = typeof selection.reasoningEffort === "string" && selection.reasoningEffort.trim()
    ? selection.reasoningEffort : undefined;
  const sent = sendQuietly({
    harness: "deepseek",
    id,
    pid: process.pid,
    event: "active",
    folder: folderLabel(session.header?.cwd),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    at: Date.now(),
  });
  // Nobody heard it, for example while the window is still opening: say it again next time.
  void sent?.then((heard) => {
    if (!heard && lastModels.get(id) === fingerprint) lastModels.delete(id);
  });
}

function onAgentStatus(payload) {
  if (currentDepth() > 0) return;
  if (!payload || payload.status !== "idle") return;
  const session = payload.agent?.session;
  if (!session || session.header?.origin === "subagent") return;
  const id = typeof session.id === "string" ? session.id : "";
  if (!id) return;
  sendQuietly({
    harness: "deepseek",
    id,
    pid: process.pid,
    event: "stop",
    folder: folderLabel(session.header?.cwd),
    at: Date.now(),
  });
}

// DeepSeek refreshes required runtime context when assembling a model request.
export function apply(ctx) {
  ctx.systemPrompt.context({
    name,
    order: 100,
    required: true,
    interpolate: false,
    text(context) {
      let output;
      try {
        output = currentDepth() > 0 ? helperText() : skillContext("always", { caller: "deepseek" });
      } catch {
        output = "Shared skills unavailable. Retry agent-hub get_skills before working.";
      }
      try {
        rememberAndSendActive(context);
      } catch {
        // Reporting is optional; the context text still returns.
      }
      return output;
    },
  });
  try {
    if (currentDepth() > 0) return;
    if (!ctx || typeof ctx.on !== "function") return;
    const on = (event, listener) => {
      try {
        ctx.on(event, listener);
      } catch {
        // The app may not accept this event; the context registration still works.
      }
    };
    on("session/event", (session, event) => {
      try { onSessionEvent(session, event); } catch { /* never disturb the app */ }
    });
    on("agent/status", (payload) => {
      try { onAgentStatus(payload); } catch { /* never disturb the app */ }
    });
  } catch {
    // Event wiring is optional.
  }
}