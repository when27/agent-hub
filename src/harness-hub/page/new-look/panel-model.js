// What the details panel of the new look says about a chat, a helper or an AI program, as plain data. The native window has
// the same rules in rust/crates/harness-hub-ui/src/new_look/panel/model.rs, compared through rust/fixtures/panel.json.
import {
  callNodeId,
  callStatus,
  formatCallTitle,
  formatElapsed,
  getCanvasTrees,
  getSessionHelpers,
  getSiblingCallIds,
  harnessLabel,
  hasHiddenLastText,
  processDescription,
  processDisplayName,
  processesOfNode,
  processLinkIds,
  processNodeId,
  processSourceLabel,
  processStatusLabel,
  roleForCall,
  roleLabel,
  safeParentId,
  sessionNodeId,
  statusLabel,
} from "../model.js";

/** The kinds of steps to choose from. */
export const STEP_KINDS = Object.freeze([["all", "All"], ["tool", "Tools"], ["thinking", "Thinking"], ["error", "Errors"]]);
/** Fewer steps are seen at a glance, so they get no search. */
export const SEARCH_FROM = 6;

const joined = (parts) => parts.filter(Boolean).join(" · ");
const startCase = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const factsWith = (facts) => facts.filter((fact) => fact.value !== "").map(({ label, value, hint = "", opens = null }) => ({ label, value, hint, opens }));

function programFacts(state, nodeId, label) {
  return processesOfNode(state, nodeId).map((proc) => ({
    label,
    value: joined([processDisplayName(proc), proc.pid ? String(proc.pid) : ""]),
    hint: processSourceLabel(proc.source),
    opens: processNodeId(proc.id),
  }));
}

function timeFact(node, nowMs) {
  return { label: node.running ? "Running for" : "Took", value: formatElapsed(node.startedAt, node.endedAt, nowMs) };
}

function chatContent(state, node, nowMs) {
  const helpers = getSessionHelpers(state, node.sessionKey);
  return {
    kind: "chat",
    facts: factsWith([
      { label: "App", value: node.session.title || harnessLabel(node.session.harness) },
      timeFact(node, nowMs),
      { label: "Folder", value: node.folder, hint: node.folderFull },
      { label: "Tasks", value: String(node.steps) },
      { label: "Review", value: node.reviewLabel },
      ...programFacts(state, node.id, node.status === "closed" ? "Ran in" : "Program"),
    ]),
    text: node.prompt ? { title: "Last prompt", text: node.prompt } : null,
    links: {
      title: "Helpers",
      empty: "No helper has been asked yet.",
      rows: helpers.map((call) => {
        const role = roleForCall(call);
        const status = callStatus(call);
        return {
          id: callNodeId(call.id),
          role,
          status,
          title: formatCallTitle(call),
          detail: joined([roleLabel(role), call.info.model]),
          word: startCase(statusLabel(status)),
        };
      }),
    },
    answer: "",
    error: "",
    neighbours: { above: null, previous: null, next: null },
  };
}

function helperContent(state, node, nowMs) {
  const { call } = node;
  const parentCallId = safeParentId(state.calls, call);
  const siblings = getSiblingCallIds(state, call.id);
  const place = siblings.indexOf(call.id);
  const besides = (index) => (siblings[index] === undefined ? null : callNodeId(siblings[index]));
  return {
    kind: "helper",
    facts: factsWith([
      { label: "Asked by", value: call.info.caller ? harnessLabel(call.info.caller) : "" },
      timeFact(node, nowMs),
      { label: "Folder", value: node.folder, hint: node.folderFull },
      ...programFacts(state, node.id, "Program"),
    ]),
    text: node.prompt ? { title: "Prompt", text: node.prompt } : null,
    links: null,
    answer: call.end?.answer ?? "",
    error: call.end?.error ?? "",
    neighbours: {
      above: parentCallId ? callNodeId(parentCallId) : sessionNodeId(node.sessionKey),
      previous: besides(place - 1),
      next: besides(place + 1),
    },
  };
}

function cardContent(state, node, nowMs) {
  return {
    role: node.role,
    roleLabel: roleLabel(node.role),
    line: joined([node.model, node.effort, node.access]),
    status: node.status,
    word: startCase(node.statusText),
    title: node.title,
    ...(node.kind === "session" ? chatContent(state, node, nowMs) : helperContent(state, node, nowMs)),
  };
}

function programContent(proc, nodes) {
  const cards = processLinkIds(proc).flatMap((id) => nodes.get(id) ?? []);
  return {
    kind: "program",
    role: null,
    roleLabel: "AI program",
    line: processSourceLabel(proc.source),
    status: processStatusLabel(proc.status),
    word: startCase(processStatusLabel(proc.status)),
    title: processDisplayName(proc),
    facts: factsWith([{ label: "Process ID", value: proc.pid ? String(proc.pid) : "Not known" }]),
    text: { title: "What it does", text: processDescription(proc) },
    links: cards.length === 0 ? null : {
      title: "Runs these cards",
      empty: "",
      rows: cards.map((node) => ({
        id: node.id,
        role: node.role,
        status: node.status,
        title: node.title,
        detail: joined([roleLabel(node.role), node.kind === "session" ? node.folder : node.model]),
        word: startCase(node.statusText),
      })),
    },
    answer: "",
    error: "",
    neighbours: { above: null, previous: null, next: null },
  };
}

/**
 * Everything the panel says about `nodeId` but its steps, or null when it is gone. A fact with `opens` is a link, and a
 * program has no `role`, because it has no card.
 */
export function panelContent(state, nodeId, nowMs = Date.now()) {
  const nodes = new Map(getCanvasTrees(state, "all").flatMap((tree) => tree.nodes).map((node) => [node.id, node]));
  const node = nodes.get(nodeId);
  if (node) return cardContent(state, node, nowMs);
  const proc = state.processes.find(({ id }) => processNodeId(id) === nodeId);
  return proc ? programContent(proc, nodes) : null;
}

const TOOL_WORDS = { working: "Now", done: "Done", failed: "Failed" };

/** The steps of a helper. The last one is left out when it repeats the answer, and nothing runs in one that is over. */
export function stepRows(call) {
  const items = hasHiddenLastText(call) ? call.items.slice(0, -1) : call.items;
  return items.map(({ key, kind, text, detail, state }) => {
    if (kind === "tool") {
      const status = state === "failed" ? "failed" : state === "running" && !call.end ? "working" : "done";
      return { key, kind, status, word: TOOL_WORDS[status], text: text || "Tool", detail: detail || "" };
    }
    if (kind === "error") return { key, kind, status: "failed", word: "Error", text: text || "", detail: detail || "" };
    return { key, kind: kind === "thinking" ? kind : "text", status: "", word: "", text: text || "", detail: detail || "" };
  });
}

/** Whether a step has `query` in it and is of the chosen kind. A tool that failed is one of the errors, too. */
export function stepMatches(row, query, kind) {
  const isKind = kind === "all" || row.kind === kind || (kind === "error" && row.status === "failed");
  return isKind && `${row.text}\n${row.detail}`.toLowerCase().includes(query.trim().toLowerCase());
}

export const stepsCount = (shown, all) => (shown === all ? String(all) : `${shown} of ${all}`);

/** What stands in place of the steps, or "" when there are some to see. */
export function stepsNote(shown, all, isOver) {
  if (shown > 0) return "";
  if (all > 0) return "No step matches.";
  return isOver ? "It reported no steps." : "Waiting for its first step…";
}
