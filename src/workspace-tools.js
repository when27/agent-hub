import { z } from "zod";
import { INDEX_LIMITS, formatFindFilesResult } from "./file-index.js";
import {
  PROJECT_INDEX_LIMITS,
  createHelperIndex,
  createProjectIndex,
  formatFindSymbolResult,
  formatSemanticResult,
} from "./project-index.js";

export const PROJECT_INDEX_ACTIONS = ["status", "list", "activate", "refresh", "deactivate"];

/** Build the per-connection workspace lookup state: full connections manage projects, helpers only query. */
export function createWorkspaceTools({
  mode,
  root,
  env,
  embeddings,
  stateBase,
  limits,
  staleMs,
  now,
} = {}) {
  const options = { root, env, embeddings, stateBase, limits, staleMs, now };
  if (mode === "full") {
    return { kind: "full", management: true, manager: createProjectIndex(options) };
  }
  return { kind: "helper", management: false, helper: createHelperIndex(options) };
}

async function findFiles(workspace, args) {
  return workspace.kind === "full"
    ? workspace.manager.findFiles(args)
    : workspace.helper.findFiles(args);
}

async function findSymbol(workspace, args) {
  return workspace.kind === "full"
    ? workspace.manager.findSymbol(args)
    : workspace.helper.findSymbol(args);
}

async function semanticSearch(workspace, args) {
  return workspace.kind === "full"
    ? workspace.manager.semanticSearch(args)
    : workspace.helper.semanticSearch(args);
}

async function projectIndex(workspace, args) {
  const manager = workspace.manager;
  switch (args.action) {
    case "status":
      return manager.status();
    case "list":
      return manager.list();
    case "activate":
      return manager.activate(args.path, {
        embeddings: args.embeddings,
        features: args.features,
        allowLarge: args.allow_large === true,
      });
    case "refresh":
      return manager.refresh(args.path, {
        embeddings: args.embeddings,
        features: args.features,
        allowLarge: args.allow_large === true,
      });
    case "deactivate":
      return manager.deactivate();
    default:
      return { error: "action must be one of status, list, activate, refresh, deactivate." };
  }
}

/** Register find_files, find_symbol, semantic_search and (for full connections) project_index. */
export function registerWorkspaceTools(server, workspace) {
  const needsIndex = workspace.management
    ? "Requires a project index; an existing one for the startup folder opens automatically."
    : "Requires an existing index of your assigned folder.";
  const allowLargeParam = z.boolean().optional().describe(
    "Set true only after the user agrees to index a project with more than 10,000 eligible files; approval is saved for that project.",
  );
  server.registerTool(
    "find_files",
    {
      title: "Find files by path",
      description: "Find workspace source files by a partial or fuzzy relative path. Returns a compact ranked list " +
        "of relative paths, never contents. Skips links, ignored, hidden, private and generated files. Read from the " +
        "trusted workspace root only; accepts no cwd. When a project_index project is active, searches that project.",
      inputSchema: {
        query: z.string().min(1).max(INDEX_LIMITS.MAX_QUERY_LENGTH)
          .describe('Partial or fuzzy relative path, e.g. "runn" or "src test".'),
        limit: z.number().int().min(1).max(INDEX_LIMITS.MAX_RESULT_LIMIT).optional()
          .describe(`Maximum paths to return (default ${INDEX_LIMITS.DEFAULT_RESULT_LIMIT}, max ${INDEX_LIMITS.MAX_RESULT_LIMIT}).`),
        refresh: z.boolean().optional()
          .describe("Rescan the workspace now instead of reusing or incrementally refreshing the path index."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ query, limit, refresh }) => {
      try {
        const result = await findFiles(workspace, { query, limit, refresh });
        if (result.error) {
          return { isError: true, content: [{ type: "text", text: result.error }] };
        }
        return { content: [{ type: "text", text: formatFindFilesResult(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err?.message || "find_files failed." }] };
      }
    },
  );

  server.registerTool(
    "find_symbol",
    {
      title: "Find symbols by name",
      description: "Find workspace code symbols with file:line:column locations. Returns compact symbol names and " +
        "kinds, never source contents. Supports JS/TS, Python and common languages. Searches the active project_index " +
        "project when one is active; otherwise searches the trusted startup workspace.",
      inputSchema: {
        name: z.string().min(1).max(PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS)
          .describe('Symbol name or partial/fuzzy query, e.g. "parseConfig" or "parse".'),
        kind: z.string().min(1).max(40).optional()
          .describe("Optional symbol kind filter, e.g. function, class or method."),
        limit: z.number().int().min(1).max(PROJECT_INDEX_LIMITS.MAX_SYMBOL_RESULT_LIMIT).optional()
          .describe(`Maximum symbols to return (default ${PROJECT_INDEX_LIMITS.DEFAULT_SYMBOL_LIMIT}, max ${PROJECT_INDEX_LIMITS.MAX_SYMBOL_RESULT_LIMIT}).`),
        refresh: z.boolean().optional().describe("Refresh the symbol index before searching."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ name, kind, limit, refresh }) => {
      try {
        const result = await findSymbol(workspace, { name, kind, limit, refresh });
        if (result.error) {
          return { isError: true, content: [{ type: "text", text: result.error }] };
        }
        return { content: [{ type: "text", text: formatFindSymbolResult(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err?.message || "find_symbol failed." }] };
      }
    },
  );

  server.registerTool(
    "semantic_search",
    {
      title: "Search indexed files by meaning",
      description: "Search persisted file/chunk embedding vectors with normalized cosine similarity. Returns compact " +
        "paths with line ranges and scores, never source contents. Uses opt-in local neural embeddings and no external " +
        "API. Needs embeddings built. " + needsIndex,
      inputSchema: {
        query: z.string().min(1).max(PROJECT_INDEX_LIMITS.MAX_SEMANTIC_QUERY_CHARS)
          .describe("Natural-language description of what to find."),
        limit: z.number().int().min(1).max(PROJECT_INDEX_LIMITS.MAX_SEMANTIC_LIMIT).optional()
          .describe(`Maximum matches to return (default ${PROJECT_INDEX_LIMITS.DEFAULT_SEMANTIC_LIMIT}, max ${PROJECT_INDEX_LIMITS.MAX_SEMANTIC_LIMIT}).`),
        refresh: z.boolean().optional()
          .describe("Refresh the project index before searching (embeddings update only when active opt-in is on)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ query, limit, refresh }) => {
      try {
        const result = await semanticSearch(workspace, { query, limit, refresh });
        if (result.error) {
          return { isError: true, content: [{ type: "text", text: result.error }] };
        }
        return { content: [{ type: "text", text: formatSemanticResult(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err?.message || "semantic_search failed." }] };
      }
    },
  );

  const path = z.string().trim().min(1).max(1024).describe("Exact indexed project-relative path, using / separators.");
  const symbol = z.string().trim().min(1).max(200).describe("Symbol name or Class.method.");
  const query = z.string().trim().min(1).max(500);
  const limit = z.number().int().min(1).max(50).optional();
  const scope = { symbol, path: path.optional(), limit };
  const tools = {
    keyword_search: ["Rank indexed passages by BM25 using identifier and text tokens.", { query, limit }],
    hybrid_search: ["Combine lexical, symbol and available local semantic rankings.", { query, limit }],
    find_references: ["Locate syntactic references to an indexed symbol.", scope],
    find_callers: ["Find direct call sites and enclosing callers by symbol.", scope],
    find_dependencies: ["List imports for an exact indexed path.", { path, depth: z.number().int().min(1).max(8).default(1), limit }],
    impact_analysis: ["Trace likely affected callers and importers, bounded by depth.", {
      symbol: symbol.optional(), path: path.optional(), depth: z.number().int().min(1).max(8).default(3), limit,
    }],
    get_symbol_source: ["Read a bounded live AST declaration by symbol, optionally in a specific file.", { symbol, path: path.optional() }],
    lsp_lookup: ["TypeScript/JavaScript definition or references at a one-based UTF-16 position. Requires features.lsp.", {
      path, line: z.number().int().positive(), column: z.number().int().positive(),
      kind: z.enum(["definition", "references"]), limit,
    }],
  };
  for (const [name, [description, inputSchema]] of Object.entries(tools)) {
    server.registerTool(name, {
      description: description + " " + needsIndex,
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async args => {
      try {
        if (name === "impact_analysis" && !args.path && !args.symbol) throw new Error("Supply path or symbol.");
        const target = workspace.manager ?? workspace.helper;
        const text = await target.advanced(name, args);
        return { content: [{ type: "text", text: text.slice(0, PROJECT_INDEX_LIMITS.MAX_RESPONSE_CHARS) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error.message || "Project lookup failed." }] };
      }
    });
  }

  if (workspace.management) {
    server.registerTool(
      "project_index",
      {
        title: "Manage per-project indexes",
        description: "Manage this connection's central persisted project index. status shows the active project; " +
          "list shows project folders under the trusted startup folder and their cache state; activate selects a " +
          'relative subfolder (e.g. "agent-hub") and switches find_files, find_symbol and semantic_search to it; ' +
          "refresh rescans incrementally; deactivate closes the database and releases vectors/model while keeping " +
          "the disk cache. Paths must stay inside the startup folder, without symlinks/junctions. Local embeddings " +
          "are opt-in via embeddings:true or AGENT_HUB_LOCAL_EMBEDDINGS=1. Projects with more than 10,000 " +
          "eligible files pause for user approval; only after the user agrees retry the same action with allow_large:true.",
        inputSchema: {
          action: z.enum(PROJECT_INDEX_ACTIONS).describe("Management action."),
          path: z.string().min(1).max(1024).optional()
            .describe('Project subfolder relative to the startup folder, e.g. "agent-hub" (default "." for activate).'),
          features: z.object({
            ast: z.boolean().optional(), graph: z.boolean().optional(), fts: z.boolean().optional(),
            lsp: z.boolean().optional(), hnsw: z.enum(["auto", "on", "off"]).optional(),
          }).strict().optional().describe("Per-project settings saved during activate or refresh. Defaults: AST, graph and FTS on, LSP off, HNSW auto."),
          embeddings: z.boolean().optional()
            .describe("Opt in (true) or out (false) of local neural embeddings for activate/refresh."),
          allow_large: allowLargeParam,
        },
        annotations: { readOnlyHint: false, openWorldHint: false, idempotentHint: false },
      },
      async args => {
        try {
          const result = await projectIndex(workspace, args);
          if (result.error) {
            return { isError: true, content: [{ type: "text", text: result.error }] };
          }
          return { content: [{ type: "text", text: result.text }] };
        } catch (err) {
          return { isError: true, content: [{ type: "text", text: err?.message || "project_index failed." }] };
        }
      },
    );
  }

  return workspace;
}

export async function closeWorkspace(workspace) {
  if (!workspace) return;
  if (workspace.kind === "full") await workspace.manager.close();
  else await workspace.helper.close();
}
