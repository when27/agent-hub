import { isAbsolute } from "node:path";
import { z } from "zod";
import { HUB_ROOT } from "./config.js";
import { INDEX_LIMITS, formatFindFilesResult } from "./file-index.js";
import {
  PROJECT_INDEX_LIMITS,
  createHelperIndex,
  createProjectIndex,
  formatFindSymbolResult,
  formatSemanticResult,
} from "./project-index.js";

export const PROJECT_INDEX_ACTIONS = ["status", "list", "activate", "refresh", "deactivate"];

const QUERY_ALIASES = ["pattern", "text", "symbol", "name"];
const SYMBOL_ALIASES = ["name", "query"];
const PATH_ALIASES = ["file"];
const withPath = aliases => ({ path: PATH_ALIASES, ...aliases });
const queryAliases = withPath({ query: QUERY_ALIASES });
const symbolAliases = withPath({ symbol: SYMBOL_ALIASES });
const PARAMETER_ALIASES = {
  text_search: withPath({ pattern: ["query", "text", "symbol"] }),
  find_files: { query: QUERY_ALIASES },
  hybrid_search: queryAliases,
  keyword_search: queryAliases,
  semantic_search: queryAliases,
  find_symbol: { name: ["symbol", "query"] },
  find_references: symbolAliases,
  find_callers: symbolAliases,
  symbol_context: symbolAliases,
  get_symbol_source: symbolAliases,
  impact_analysis: symbolAliases,
  file_outline: withPath({}),
  lsp_lookup: withPath({}),
  find_dependencies: symbolAliases,
  changed_symbols: withPath({}),
  inspect_file: withPath({}),
};
const REQUIRED_PARAMETERS = {
  text_search: ["pattern"],
  find_files: ["query"],
  hybrid_search: ["query"],
  keyword_search: ["query"],
  semantic_search: ["query"],
  find_symbol: ["name"],
  find_references: ["symbol"],
  find_callers: ["symbol"],
  symbol_context: ["symbol"],
  get_symbol_source: ["symbol", "symbols"],
  impact_analysis: ["path", "symbol"],
  find_dependencies: ["path", "symbol"],
  file_outline: ["path"],
  lsp_lookup: ["path"],
  inspect_file: ["path"],
};
const PARAMETER_UNLESS = { get_symbol_source: { symbol: ["symbols"] } };

function hasParameter(args, name) {
  return Object.hasOwn(args, name) && args[name] !== undefined;
}

/** Rename familiar parameter aliases before MCP schema validation, without mutating the caller's object. */
export function applyParameterAliases(toolName, args) {
  const aliases = PARAMETER_ALIASES[toolName];
  if (!aliases) return args;
  if (args === undefined) args = {};
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const unless = PARAMETER_UNLESS[toolName] ?? {};
  let result = args;
  for (const [realName, aliasNames] of Object.entries(aliases)) {
    if (hasParameter(result, realName)) continue;
    if ((unless[realName] ?? []).some(name => hasParameter(result, name))) continue;
    const alias = aliasNames.find(name => hasParameter(result, name));
    if (!alias) continue;
    if (result === args) result = { ...args };
    result[realName] = result[alias];
    delete result[alias];
  }
  const required = REQUIRED_PARAMETERS[toolName] ?? [];
  if (required.length && !required.some(name => hasParameter(result, name))) {
    throw new Error(`${toolName} needs ${required.map(name => `"${name}"`).join(" or ")}`);
  }
  return result;
}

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
  watch,
  tools,
} = {}) {
  const options = { root, env, embeddings, stateBase, limits, staleMs, now };
  if (mode === "full") {
    return { kind: "full", management: true, env: env ?? process.env, manager: createProjectIndex({ ...options, watch: watch === true }) };
  }
  return {
    kind: "helper",
    management: false,
    env: env ?? process.env,
    helper: createHelperIndex(options),
    tools: Array.isArray(tools) ? new Set(tools) : null,
  };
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
  const originalValidateToolInput = server.validateToolInput;
  server.validateToolInput = async function validateToolInput(tool, args, toolName) {
    return originalValidateToolInput.call(this, tool, applyParameterAliases(toolName, args), toolName);
  };
  const needsIndex = workspace.management
    ? "Needs project index (auto-opens)."
    : "Needs existing workspace index.";
  const allowLargeParam = z.boolean().optional().describe(
    "Set true only after user approves >10,000 eligible files.",
  );
  const kindFilter = z.string().trim().min(1).max(40).optional().describe("function, class, method, type, ...");
  const wanted = name => !workspace.tools || workspace.tools.has(name);
  const registerTool = (name, definition, handler) => {
    if (wanted(name)) server.registerTool(name, definition, handler);
  };
  const replyText = text => wanted("file_outline") ? text
    : text.replace(/ Try file_outline \{.*?\} to see declarations in this file\./g, " Read those lines directly.");

  registerTool(
    "find_files",
    {
      title: "Find files by path",
      description: "Find workspace files by partial/fuzzy relative path (no contents; skips ignored/private/links).",
      inputSchema: {
        query: z.string().min(1).max(INDEX_LIMITS.MAX_QUERY_LENGTH)
          .describe('Partial/fuzzy path, e.g. "runn".'),
        limit: z.number().int().min(1).max(INDEX_LIMITS.MAX_RESULT_LIMIT).optional(),
        refresh: z.boolean().optional(),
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

  registerTool(
    "find_symbol",
    {
      title: "Find symbols by name",
      description: "Find workspace symbols with file:line:col locations (supports Class.method; no contents).",
      inputSchema: {
        name: z.string().min(1).max(PROJECT_INDEX_LIMITS.MAX_SYMBOL_NAME_CHARS)
          .describe('Symbol name or query, e.g. "parseConfig".'),
        kind: kindFilter,
        limit: z.number().int().min(1).max(PROJECT_INDEX_LIMITS.MAX_SYMBOL_RESULT_LIMIT).optional(),
        refresh: z.boolean().optional(),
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

  const filterPath = z.string().trim().min(1).describe("Relative file or folder.");
  const skipTests = z.boolean().optional();
  const includeSource = z.boolean().optional().describe("Append top hit source (<=80 lines).");

  registerTool(
    "semantic_search",
    {
      title: "Search indexed files by meaning",
      description: "Search local embedding vectors by cosine similarity. Needs embeddings. " + needsIndex,
      inputSchema: {
        query: z.string().min(1).max(PROJECT_INDEX_LIMITS.MAX_SEMANTIC_QUERY_CHARS),
        limit: z.number().int().min(1).max(PROJECT_INDEX_LIMITS.MAX_SEMANTIC_LIMIT).optional(),
        refresh: z.boolean().optional(),
        path: filterPath.optional(),
        skip_tests: skipTests,
        kind: kindFilter,
        include_source: includeSource,
      },
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    },
    async ({ query, limit, refresh, path: pathFilter, skip_tests, kind, include_source }) => {
      try {
        const result = await semanticSearch(workspace, {
          query, limit, refresh, path: pathFilter, skip_tests, kind, include_source,
        });
        if (result.error) {
          return { isError: true, content: [{ type: "text", text: result.error }] };
        }
        return { content: [{ type: "text", text: formatSemanticResult(result) }] };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err?.message || "semantic_search failed." }] };
      }
    },
  );

  const path = z.string().trim().min(1).max(1024).describe("Indexed relative path.");
  const symbol = z.string().trim().min(1).max(1100).describe("Name, Class.method, or path:line.");
  const query = z.string().trim().min(1).max(500);
  const limit = z.number().int().min(1).max(50).optional();
  const searchFilters = { path: filterPath.optional(), skip_tests: skipTests, kind: kindFilter, include_source: includeSource };
  const scope = { symbol, path: path.optional(), limit, skip_tests: skipTests };
  const tools = {
    keyword_search: ["Rank indexed passages by BM25.", { query, limit, ...searchFilters }],
    hybrid_search: ["Fused BM25, symbol and local semantic search.", { query, limit, ...searchFilters }],
    find_references: ["Locate syntactic uses of a symbol.", scope],
    find_callers: ["Find direct call sites and callers of a symbol.", scope],
    find_dependencies: ["List imports of the file at a path, location or symbol.", {
      path: path.optional(), symbol: symbol.optional(), depth: z.number().int().min(1).max(8).default(1), limit,
    }],
    impact_analysis: ["Trace transitive callers and reverse importers.", {
      symbol: symbol.optional(), path: path.optional(), depth: z.number().int().min(1).max(8).default(3), limit, skip_tests: skipTests,
    }],
    get_symbol_source: ["Read bounded live AST declarations or batch (<=10).", {
      symbol: symbol.optional(),
      symbols: z.array(symbol).min(1).max(10).optional(),
      path: path.optional(),
      start_line: z.number().int().min(1).optional().describe("1-based line to continue from; with symbol only."),
      signature_only: z.boolean().optional(),
    }],
    file_outline: ["List declarations and signatures in an indexed file.", {
      path,
      kind: kindFilter,
    }],
    text_search: ["Search live indexed files line by line (exact or regex).", {
      pattern: z.string().min(1).max(1000),
      regex: z.boolean().optional(),
      ignore_case: z.boolean().optional(),
      path: filterPath.optional(),
      skip_tests: skipTests,
      limit: z.number().int().min(1).max(200).optional(),
    }],
    symbol_context: ["Read a declaration's source, callees, callers and test count.", {
      symbol,
      path: path.optional(),
      max_tokens: z.number().int().min(300).max(3500).default(1500),
    }],
    changed_symbols: ["List added, changed and removed declarations vs a git base and callers.", {
      base: z.string().trim().min(1).max(200).optional().describe("Git ref/hash (default HEAD)."),
      path: filterPath.optional(),
      skip_tests: skipTests,
      limit: z.number().int().min(1).max(100).optional(),
    }],
    lsp_lookup: ["TS/JS definition or references at 1-based UTF-16 position (needs features.lsp).", {
      path, line: z.number().int().min(1), column: z.number().int().min(1),
      kind: z.enum(["definition", "references"]), limit,
    }],
  };
  for (const [name, [description, inputSchema]] of Object.entries(tools)) {
    registerTool(name, {
      description: description + " " + needsIndex,
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async args => {
      try {
        if (args.symbols && args.start_line) throw new Error("start_line continues one declaration: pass it with symbol, not symbols.");
        const target = workspace.manager ?? workspace.helper;
        const text = await target.advanced(name, args);
        return { content: [{ type: "text", text: replyText(text) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: replyText(error.message || "Project lookup failed.") }] };
      }
    });
  }

  registerTool("inspect_file", {
    title: "Look inside a binary file",
    description: "Show what is in an archive, database, document, picture, program or game file. Needs no index.",
    inputSchema: {
      path: z.string().trim().min(1).max(1024),
      entry: z.string().min(1).max(1024).optional().describe("File or table inside it; a.zip!b.txt for nested ones."),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
  }, async (args) => {
    try {
      // Loaded on first use: most connections never need the parsers.
      const [{ inspectFile }, { pluginParsers }] = await Promise.all([import("./file-inspect/index.js"), import("./plugins/extensions.js")]);
      const { base, limit: outermost } = (workspace.manager ?? workspace.helper).fileRoots();
      const plugins = pluginParsers(workspace.env.AGENT_HUB_STATE_DIR || HUB_ROOT);
      return { content: [{ type: "text", text: inspectFile({ ...args, root: isAbsolute(args.path) ? outermost : base, plugins }) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error?.message || "inspect_file failed." }] };
    }
  });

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
