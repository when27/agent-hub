import { existsSync } from "node:fs";
import { coreRules, readSkills, skillIndex } from "./skills.js";
import { HUB_ROOT, currentCaller, currentDepth, hasWorkerChain, readHelperSettings } from "./config.js";
import { findFilesRoot } from "./file-index.js";
import { readHelperJobsGuide } from "./helper-jobs.js";
import { indexDatabasePath } from "./project-index.js";
import { readSettings } from "./harness-hub/settings.js";
import { formatPresetGuide, presetOverridesFromSettings } from "./pipeline/presets.js";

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

export const delegationGuide = "When you call a hub helper or panel, pass the names of skills that match the " +
  "assignment in the skills array. Helpers also get the index and can load more themselves. Omit skills for ask_gemini; " +
  "ask_panel gives them to every member except the Gemini API reader. If a long ask_* or ask_panel call returns an " +
  "[agent-hub background job] handle, continue waiting with wait_jobs until it completes instead of restarting it.";

/** Why the tools and helpers are worth it, and when they are not. Names alone did not get them used. */
export const purposeGuide = [
  "[agent-hub] What the hub is for: everything you read yourself stays in your context and crowds out the task. The hub keeps it small and adds other models' eyes.",
  "- Search tools return the few lines that matter, with callers and tests. Use them first to learn where something is, how it works or who uses it. " +
    "Plain grep and reads are right for a place you already know or a file you are about to edit.",
  "- A reader goes through many files and returns a short answer with locations. Use it when a question spans several files.",
  "- Workers do parts with their own files at the same time, while you keep the plan and check the results.",
  "- An auditor is another model and finds mistakes that the author overlooks.",
  "- A preset is the team the user chose for this work. Skipping it ignores their choice, so follow it without being asked again.",
].join("\n");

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

const LOOKUP_TOOL_LINES = {
  find_files: "find_files: workspace paths matching a partial or fuzzy name.",
  find_symbol: "find_symbol: declaration locations by name.",
  hybrid_search: "hybrid_search: mixed keyword, symbol and meaning search; start here.",
  keyword_search: "keyword_search: BM25-ranked passages.",
  semantic_search: "semantic_search: best chunks or files by meaning (needs embeddings).",
  text_search: "text_search: exact or regex search in the live files.",
  file_outline: "file_outline: declarations in one indexed file.",
  symbol_context: "symbol_context: a declaration with its callees, callers and test count.",
  get_symbol_source: "get_symbol_source: read up to 10 live declarations or only signatures.",
  find_references: "find_references: syntactic uses of a symbol.",
  find_callers: "find_callers: direct call sites and callers.",
  find_dependencies: "find_dependencies: imports of a file or symbol.",
  impact_analysis: "impact_analysis: transitive callers and reverse importers.",
  lsp_lookup: "lsp_lookup: JS/TS definition or references at a file position.",
  changed_symbols: "changed_symbols: declarations changed or removed since a git base, with callers.",
  inspect_file: "inspect_file: what is inside an archive, database, document, game or other binary file.",
};

// Guide lines follow the workflow: find, read, then check callers.
const TOOL_ORDER = [
  "hybrid_search", "keyword_search", "semantic_search", "text_search", "find_files", "find_symbol", "lsp_lookup",
  "get_symbol_source", "symbol_context", "file_outline", "inspect_file",
  "find_callers", "find_references", "find_dependencies", "impact_analysis", "changed_symbols",
];

const ALL_LOOKUP_TOOLS = Object.freeze(Object.keys(LOOKUP_TOOL_LINES));

function shortHelperGuide(tools) {
  const available = new Set(tools);
  const lines = [
    "[agent-hub workspace tools] These read-only tools are scoped to your assigned folder; prefer them over broad " +
      "greps and whole-file reads. Any printed location (path:line or path:start-end) can be passed as symbol. " +
      "Indexed results note changed files; indexed tools need an existing index, otherwise normal reads are fine.",
  ];
  for (const name of TOOL_ORDER) {
    if (available.has(name)) lines.push(`- ${LOOKUP_TOOL_LINES[name]}`);
  }
  return lines.join("\n");
}

/**
 * Short pointer for MCP instructions and the global instruction files. The full guide below arrives
 * through lifecycle hooks and helper prompts, and each tool describes itself, so do not repeat it here.
 */
export function workspaceBrief({ management = false, tools } = {}) {
  const selected = management ? "all" : (tools ?? "all");
  const names = ALL_LOOKUP_TOOLS
    .filter(name => selected === "all" || selected.includes(name))
    .map(name => name === "hybrid_search" ? "hybrid_search (start here)" : name);
  const sentence = "[agent-hub workspace tools] Search with this connection's lookup tools before broad greps and full-file reads: " +
    `${names.join(", ")}. `;
  if (management) {
    return sentence +
      'Use project_index {"action":"activate","path":"<project folder>"}. Ask before creating an index. Only set allow_large:true after the user approves exceeding 10,000 files.';
  }
  return sentence + "They are read-only and cover only your assigned folder.";
}

/** Combined usage hint for all workspace lookup tools, plus project management on full connections. */
export function workspaceLookupGuide({ management = false, tools } = {}) {
  const selected = management ? "all" : (tools ?? "all");
  if (selected !== "all") return shortHelperGuide(selected);
  const lines = [
    "[agent-hub workspace tools] Use only the workspace tools your connection lists; they return compact locations, targeted source, and call/import graphs. Any printed location (path:line or path:start-end) can be passed as symbol. Indexed results note changed files to check directly.",
    "Baseline (always ready): find_files (path match), find_symbol (declaration locations).",
    "Indexed workflow (auto-opens startup index when present):",
    "- Find: hybrid_search (start here; opt path, skip_tests, kind, include_source), keyword_search, semantic_search (opt-in embeddings), text_search (live exact/regex grep).",
    "- Read: file_outline (file declarations), symbol_context (source + callees + callers + test count), get_symbol_source (<=10 symbols/addresses or signature_only), inspect_file (archives, databases, documents, game files; no index needed).",
    "- Before editing: find_callers, find_references, impact_analysis (opt skip_tests), find_dependencies, lsp_lookup (TS/JS when features.lsp is on).",
    "- After editing: changed_symbols (changed/removed declarations and callers vs git base).",
    management
      ? 'Manage index: project_index {"action":"activate","path":"<project folder>"} (status|list|refresh|deactivate; opt embeddings:true, features). Activate an indexed project without asking; ask before indexing a new one. Use "." only if the startup folder itself is the project. After compaction, run status if unsure which project is active.'
      : "Helper scope: all 16 lookup tools above are read-only and scoped to your assigned folder (indexed tools need an existing index; otherwise use find_files, find_symbol and normal reads).",
  ];
  if (management) lines.push(largeIndexGuide);
  return lines.join("\n");
}

export function workspaceCompactContext({ management = false, tools } = {}) {
  return "[agent-hub workspace tools] Context was compacted.\n\n" +
    workspaceLookupGuide({ management, tools }).replace("[agent-hub workspace tools] ", "");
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

const defaultStateDir = () => process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;

/** Active operation preset note for main agents, or undefined when unset (no default). */
export function readOperationPresetGuide(stateDir = defaultStateDir(), { caller = currentCaller(), hasChain = hasWorkerChain() } = {}) {
  try {
    const saved = readSettings(stateDir);
    if (!saved.preset) return undefined;
    const guide = formatPresetGuide(saved.preset, presetOverridesFromSettings(saved), { caller, hasChain });
    return guide ? `[agent-hub operation preset] ${guide}` : undefined;
  } catch {
    return undefined;
  }
}

/** Low and Medium name a helper for every job, so the general job list would only be a second, different answer. */
export function presetReplacesJobs(stateDir = defaultStateDir()) {
  try {
    return ["low", "medium"].includes(readSettings(stateDir).preset);
  } catch {
    return false;
  }
}

/** Which helper to use for what, for a main agent: the preset, the general job list, or both. */
export function helperGuides(config, { caller = currentCaller(), stateDir = defaultStateDir(), withPreset = true } = {}) {
  return [
    withPreset && presetReplacesJobs(stateDir) ? undefined : readHelperJobsGuide(config, { caller }),
    withPreset ? readOperationPresetGuide(stateDir, { caller, hasChain: config ? hasWorkerChain(() => config) : hasWorkerChain() }) : undefined,
  ].filter(Boolean);
}

/** Lifecycle context. Hooks may run before MCP connects, so they use the same reader as the tool. */
export function skillContext(source = "startup", {
  findFiles = findFilesAvailable(), config, caller = currentCaller(), withPreset = true,
} = {}) {
  const helper = skillsOnly();
  const helperTools = helper && findFiles ? readHelperSettings(config) : null;
  return [
    headers[source] ?? headers.startup,
    discoveryGuide,
    compactGuide,
    helper
      ? (findFiles ? "Use this hub for skills and the read-only workspace tools only." : "Use this hub for skills only.")
      : delegationGuide,
    helper ? undefined : purposeGuide,
    ...(helper ? [] : helperGuides(config, { caller, withPreset })),
    findFiles
      ? workspaceLookupGuide(helper
        ? { management: false, tools: helperTools }
        : { management: true })
      : undefined,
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
