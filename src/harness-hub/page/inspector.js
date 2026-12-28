// Markdown summaries for a chat or a helper call.
import {
  accessLabel,
  callStatus,
  chatTitle,
  effectiveSessionStatus,
  formatCallTitle,
  formatElapsed,
  getSessionHelpers,
  getVisibleTrees,
  harnessLabel,
  roleLabel,
  roleForCall,
  statusLabel,
} from "./model.js";

function buildCallMarkdown(call) {
  const lines = [];
  lines.push(`# ${formatCallTitle(call)}`, "");
  lines.push(`- Role: ${roleLabel(roleForCall(call))}`);
  lines.push(`- Status: ${statusLabel(callStatus(call))}`);
  if (call.info.model) lines.push(`- Model: ${call.info.model}`);
  if (call.info.effort) lines.push(`- Effort: ${call.info.effort}`);
  const access = accessLabel(call.info.readOnly);
  if (access) lines.push(`- Access: ${access}`);
  if (call.info.caller) lines.push(`- Asked by: ${harnessLabel(call.info.caller)}`);
  if (call.info.folder) lines.push(`- Folder: ${call.info.folder}`);
  lines.push(`- Elapsed: ${formatElapsed(call.info.started, call.end?.at)}`);
  if (call.info.prompt) lines.push("", "## Prompt", "", call.info.prompt);
  if (call.end?.answer) lines.push("", "## Answer", "", call.end.answer);
  if (call.end?.error) lines.push("", "## Error", "", call.end.error);
  return lines.join("\n");
}

function buildSessionMarkdown(state, session) {
  const helpers = getSessionHelpers(state, session.key);
  const status = effectiveSessionStatus(session, helpers);
  const lines = [
    `# ${chatTitle(session)}`,
    "",
    `- Harness: ${session.title || harnessLabel(session.harness)}`,
    `- Model: ${session.model || "—"}`,
    `- Effort: ${session.effort || "—"}`,
    `- Folder: ${session.folder || "—"}`,
    `- Status: ${statusLabel(status)}`,
    `- Tasks: ${session.turn || 0}`,
  ];
  if (session.prompt) lines.push("", "## Last prompt", "", session.prompt);
  if (helpers.length > 0) {
    lines.push("", "## Helpers", "");
    for (const helper of helpers) {
      lines.push(`- ${formatCallTitle(helper)} (${roleLabel(roleForCall(helper))}, ${statusLabel(callStatus(helper))})`);
    }
  }
  return lines.join("\n");
}

/** The chat of a "session:" node. Calls without a known chat hang below a node that only the tree knows. */
function sessionOf(state, nodeId) {
  const sessionKey = nodeId.slice("session:".length);
  return state.sessions.get(sessionKey) ?? getVisibleTrees(state, "all").find((tree) => tree.key === sessionKey)?.session;
}

/** A chat or helper as Markdown, or "" when it is gone. */
export function nodeMarkdown(state, nodeId) {
  if (nodeId?.startsWith("session:")) {
    const session = sessionOf(state, nodeId);
    return session ? buildSessionMarkdown(state, session) : "";
  }
  const call = nodeId?.startsWith("call:") ? state.calls.get(nodeId.slice("call:".length)) : null;
  return call ? buildCallMarkdown(call) : "";
}
