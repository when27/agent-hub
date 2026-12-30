# Register agent-hub in Claude Code

If you installed Agent Hub with the launcher, the manager writes this user-scope registration for you with the
private Node.js path under `~/.agent-hub/runtime`. You do not need Node.js or npm on PATH. The manual commands below
are for a developer checkout with Node.js 24 on PATH.

Run once in a terminal (user scope, so every project gets it):

```powershell
claude mcp add agent-hub --scope user -e AGENT_HUB_CALLER=claude -- node <path-to-agent-hub>/src/server.js
```

Or add it to one project's `.mcp.json`:

```json
{
  "mcpServers": {
    "agent-hub": {
      "command": "node",
      "args": ["<path-to-agent-hub>/src/server.js"],
      "env": { "AGENT_HUB_CALLER": "claude" }
    }
  }
}
```

Run `npm run setup:skills` in a developer checkout, or `~/.agent-hub/bin/agent-hub install --component skills` on an
installed copy, and restart Claude Code. It then gets `get_skills`,
`find_files`, `find_symbol`, `semantic_search`, `keyword_search`, `hybrid_search`,
`get_symbol_source`, `inspect_file`, `file_outline`, `text_search`, `symbol_context`, `changed_symbols`, `find_references`, `find_callers`, `find_dependencies`, `impact_analysis`,
`lsp_lookup`, `affected_tests`, `run_tests`, `replay_failure`, `project_index`, `list_agents`, `list_models`, `ask_panel`, `pipeline`, `wait_jobs`, `ask_gemini`, `ask_deepseek`, `ask_qwen`, `ask_glm`,
`ask_antigravity` and `ask_codex`.
Remove it with `claude mcp remove agent-hub --scope user`, or run `~/.agent-hub/bin/agent-hub uninstall` on an
installed copy.

Pass [relevant skills](../docs/skills.md#skills-for-delegated-helpers) in `skills` for each helper
or panel call except `ask_gemini`. Claude helpers also get a [skills-only](../docs/agents.md#mcp-modes)
MCP registration for independent skill reads and the assigned-workspace lookup tools its
`helperTools` setting lists (five by default), including in read-only mode.

## Project search

The [project search reference](../docs/project-search.md) includes the full set of lookup tools and examples.
Full clients index a project once using `project_index`; later sessions started in that folder open it on their first indexed search. Helpers can use the assigned project's index
for keyword, hybrid, symbol source, dependency, impact and language-service queries. They cannot
switch projects or change settings. Standalone skills-only connections keep only `get_skills`.
