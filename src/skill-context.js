import { existsSync } from "node:fs";
import { coreRules, readSkills, skillIndex } from "./skills.js";
import { currentDepth } from "./config.js";
import { findFilesRoot } from "./file-index.js";
import { indexDatabasePath } from "./project-index.js";

// Index in context, text on demand. The rules below keep loading reliable: triggers
// are checked at every task start and change of task, "before X" means before the
// first X, and doubt resolves toward loading.
export const discoveryGuide = "agent-hub skills arrive as core rules plus an index; skill text loads on demand. " +
  "If the index is not in your context, call get_skills with {}. At the start of each task, and whenever the task changes kind " +
  "(for example a question becomes a code change), load every skill whose description matches with get_skills " +
  '{"names":[...]} before acting on that part. A description such as "before editing code" means before the first such edit. ' +
  "If unsure whether a skill applies, load it: it is local and cheap. Skip skills that clearly do not match. " +
  "If loading fails, say which skill is missing and continue under the core rules.";

export const compactGuide = "Keep a line naming the agent-hub skills you have loaded in every summary. " +
  "After compaction their text is gone: reload them by name, plus any that now match, before continuing.";

export const delegationGuide = "When an authorized task calls for a hub helper or panel, pass the names of skills that match the " +
  "assignment in the skills array. Helpers also get the index and can load more themselves. Omit skills for ask_gemini; " +
  "ask_panel gives them to every member except the Gemini API reader.";

export const findFilesGuide = "Use find_files to locate workspace files by a partial or fuzzy relative path: " +
  'find_files {"query":"..."} (optional limit, refresh). It returns ranked relative source paths, not contents.';

export const findSymbolGuide = "Use find_symbol to find workspace symbols with file:line:column locations: " +
  'find_symbol {"name":"..."} (optional kind, limit, refresh). It returns symbol metadata, not contents.';

export const semanticSearchGuide = "Use semantic_search to find files or chunks by meaning with opt-in local embeddings " +
  'stored in a project index: semantic_search {"query":"..."} (optional limit, refresh). It returns paths, line ranges ' +
  "and scores, not contents.";

export const largeIndexGuide = "If project_index warns that indexing will exceed 10,000 files, ask the user whether to proceed and wait. " +
  "Only after explicit approval for that project, retry the same action with allow_large:true. If declined or unattended, leave the index unchanged.";

export const projectIndexGuide = "Use project_index to manage persisted per-project indexes for this connection: " +
  '{"action":"status"|"list"|"activate"|"refresh"|"deactivate"} with a relative path inside the startup folder ' +
  '(e.g. {"action":"activate","path":"agent-hub"}). The active project controls find_files, find_symbol and ' +
  'semantic_search; refresh with embeddings:true opts into local neural embeddings. ' + largeIndexGuide;

/**
 * Short pointer for MCP instructions and the global instruction files. The full guide below arrives
 * through lifecycle hooks and helper prompts, and each tool describes itself, so do not repeat it here.
 */
export function workspaceBrief({ management = false } = {}) {
  return "[agent-hub workspace tools] Prefer this connection's lookup tools over full-file reads and broad greps: " +
    "find_files, find_symbol, hybrid_search (start here), keyword_search, semantic_search, get_symbol_source, " +
    "find_references, find_callers, find_dependencies, impact_analysis, lsp_lookup. " + (management
    ? 'Use project_index {"action":"activate","path":"<project folder>"}. Ask before creating an index. Only set allow_large:true after the user approves exceeding 10,000 files.'
    : "They are read-only and cover only your assigned folder.");
}

/** Combined usage hint for all workspace lookup tools, plus project management on full connections. */
export function workspaceLookupGuide({ management = false } = {}) {
  const lines = [
    "[agent-hub workspace tools] Use only the workspace tools your agent-hub connection lists. Prefer these read-only tools over full-file reads and broad greps: they return compact locations, targeted declaration source, and call/import graphs, saving context. Indexed results leave out files that changed since the index was refreshed and end with a note naming them: check those files directly. All lookup tools work in read-only mode.",
    "Baseline (always ready, no activation needed):",
    '- find_files {"query":"..."} (opt limit, refresh): Use find_files to locate workspace files by partial/fuzzy relative path; returns paths, not contents.',
    '- find_symbol {"name":"..."} (opt kind, limit, refresh): find declaration file:line:col locations (supports Class.method).',
    "Indexed project (use when a project index is active/built):",
    '- hybrid_search {"query":"..."} (opt limit): start here for general searches; fuses BM25, symbol and available semantic rankings (works without embeddings).',
    '- keyword_search {"query":"..."} (opt limit): fast BM25 token/identifier search (splits camelCase/snake_case).',
    '- semantic_search {"query":"..."} (opt limit, refresh): meaning search over opt-in local embeddings.',
    '- get_symbol_source {"symbol":"...", "path":"..."}: read only a bounded live AST declaration instead of the whole file (pass path or Class.method if ambiguous).',
    '- find_references / find_callers {"symbol":"...", "path":"..."} (opt limit): locate syntactic uses or direct callers before changing code.',
    '- find_dependencies {"path":"...", "depth":1..8}: trace local/external imports from an indexed file.',
    '- impact_analysis {"symbol"|"path":"...", "depth":1..8}: trace transitive callers or reverse importers before refactoring.',
    '- lsp_lookup {"path":"...", "line":N, "column":N, "kind":"definition"|"references"}: type-aware JS/TS navigation when features.lsp is enabled (get 1-based line/col from find_symbol).',
    management
      ? 'Manage index: project_index {"action":"activate","path":"<project folder>"} (also status|list|refresh|deactivate; opt embeddings:true, features:{ast,graph,fts,lsp,hnsw:"auto"|"on"|"off"}) — an existing index for the startup folder opens on the first indexed search. If a search says no project is active, activate the project you are working on: the path is relative to the startup folder, and the error lists projects already indexed. Activate an indexed project without asking; ask the user before indexing a new one. Use "." only when the startup folder is itself the project, never for a folder that holds several projects. After compaction, run status if unsure which project is active.'
      : "Helper scope: all 11 lookup tools above are read-only and scoped to your exact assigned workspace (indexed tools work only if this exact folder was indexed by a full client; if one reports no index, use find_files, find_symbol, and normal reads).",
  ];
  if (management) lines.push(largeIndexGuide);
  return lines.join("\n");
}

export function workspaceCompactContext({ management = false } = {}) {
  return "[agent-hub workspace tools] Context was compacted.\n\n" +
    workspaceLookupGuide({ management }).replace("[agent-hub workspace tools] ", "");
}

/**
 * Ask the user about indexing before the first request. Hooks cannot always see which project is open
 * (some apps run them in their own folder), so the agent checks with project_index before it asks.
 */
export const indexQuestionGuide = "[agent-hub indexing question] Before you respond to the first request in this conversation that " +
  'involves a project folder, call project_index {"action":"list"} and find that project ("." is the startup folder itself). ' +
  "If it is already indexed, say nothing about indexing and continue. If it is not indexed, ask the user one short question first " +
  "and wait for the answer: do they want this project indexed for agent-hub search, with meaning search (local embeddings, slower " +
  'to build), without it, or not at all? If yes, run project_index {"action":"activate","path":"<project folder>"}, adding ' +
  '"embeddings":true if they chose meaning search. Then carry on with their original request without making them repeat it. ' +
  "Ask this initial question at most once per project in a conversation, and accept a no. Large projects require separate approval. Skip the initial question when no project is involved, when " +
  "project_index is unavailable, or when nobody can answer, such as a scheduled or non-interactive run.";

/** Whether to include the question: only for a person's own new session, and not if its folder is already indexed. */
function indexQuestionNeeded(source) {
  if (skillsOnly() || !["startup", "always"].includes(source)) return false;
  try {
    return !existsSync(indexDatabasePath(findFilesRoot()));
  } catch {
    return true; // the agent's own check decides
  }
}

const headers = {
  startup: "[agent-hub skills] Core rules and skill index. Skill text is not loaded yet: load what matches the task.",
  resume: "[agent-hub skills] Session resumed. Core rules and skill index follow. Skill text loaded earlier may still be " +
    "in your context; reload any matching skill whose text you no longer have.",
  compact: "[agent-hub skills] Context was compacted. Skill text loaded before compaction is gone: reload the skills your " +
    "summary lists, plus any that match the current task, before continuing.",
  always: "[agent-hub skills] Core rules and skill index, refreshed on every request. If your context was summarized, " +
    "skill text loaded earlier may be gone: reload what the current task still needs.",
};

/** True inside a helper the hub started (or a skills-only connection). */
export function skillsOnly() {
  return currentDepth() > 0 || process.env.AGENT_HUB_MODE === "skills-only";
}

export function findFilesAvailable() {
  try {
    return Boolean(findFilesRoot());
  } catch {
    return false;
  }
}

/** Lifecycle context. Hooks may run before MCP connects, so they use the same reader as the tool. */
export function skillContext(source = "startup", { findFiles = findFilesAvailable() } = {}) {
  const helper = skillsOnly();
  return [
    headers[source] ?? headers.startup,
    discoveryGuide,
    compactGuide,
    helper
      ? (findFiles ? "Use this hub for skills and the read-only workspace tools only." : "Use this hub for skills only.")
      : delegationGuide,
    findFiles ? workspaceLookupGuide({ management: !helper }) : undefined,
    findFiles && indexQuestionNeeded(source) ? indexQuestionGuide : undefined,
    skillIndex(),
  ].filter(Boolean).join("\n\n");
}

/**
 * The shared-skills part of a helper's prompt. CLI helpers get the index and the selected
 * skills' text, and can load more through their skills-only hub. The Gemini API reader cannot
 * call get_skills and every token is paid, so it gets the core rules only.
 */
export function helperSkillsNote(names, { api = false, findFiles = false } = {}) {
  if (api) {
    const core = coreRules();
    return core && "Shared core rules from agent-hub (always apply):\n\n" + core + "\n\nEnd of shared rules.\n";
  }
  return [
    "[agent-hub skills] Core rules and skill index for this assignment. If the hub's get_skills tool is unavailable, " +
      "work from this copy.",
    discoveryGuide,
    compactGuide,
    findFiles ? "Use this hub for skills and the read-only workspace tools only." : "Use this hub for skills only.",
    skillIndex(),
    names.length
      ? "Skills preloaded for this assignment; their text follows, so do not load them again unless compaction removes it:\n\n" +
        readSkills(names)
      : "No skills were preloaded for this assignment.",
    "End of shared skills.\n",
  ].join("\n\n");
}
