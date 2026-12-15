# Connect DeepSeek Harness (dsh) to agent-hub

dsh connects to MCP servers through its `@deepseek-ai/dsh-mcp-client` plugin. Add this to the profile's patch
layer (`~/.dsh/profiles/<profile>/cordis.patch.yml`; the desktop app uses `desktop`). New plugins go inside an
`insert:` block. The default tool timeout is 60 s, too short for another agent, hence `toolCallTimeoutMs`.

```yaml
- insert:
    - id: mcp-agent-hub
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: agent-hub
        transport: stdio
        command: node
        args: ["<path-to-agent-hub>/src/server.js"]
        env:
          AGENT_HUB_CALLER: deepseek
          AGENT_HUB_PROJECTS_DIR: "<path-to-your-projects>"
        toolCallTimeoutMs: 900000
```

The app starts the hub in its own profile folder, so set `AGENT_HUB_PROJECTS_DIR` to the folder that holds your
projects, then activate one by name each session with `project_index`.

Run `npm run setup:skills` in the hub and restart the app. The tools appear as
`mcp__agent-hub__get_skills`, `mcp__agent-hub__find_files`, `mcp__agent-hub__find_symbol`,
`mcp__agent-hub__semantic_search`, `mcp__agent-hub__keyword_search`, `mcp__agent-hub__hybrid_search`,
`mcp__agent-hub__get_symbol_source`, `mcp__agent-hub__find_references`, `mcp__agent-hub__find_callers`,
`mcp__agent-hub__find_dependencies`, `mcp__agent-hub__impact_analysis`, `mcp__agent-hub__lsp_lookup`,
`mcp__agent-hub__project_index`, `mcp__agent-hub__list_agents`, `mcp__agent-hub__ask_panel`,
`mcp__agent-hub__ask_gemini`, `mcp__agent-hub__ask_antigravity`, `mcp__agent-hub__ask_claude` and
`mcp__agent-hub__ask_codex`.

Keep the full registration out of the headless and ACP profiles. The hub supplies its own
[skills-only](../README.md#mcp-modes) registration through `dsh/headless.patch.yml` for those calls.

Pass [relevant skills](../README.md#skills-for-delegated-helpers) in `skills` for each helper
or panel call except `ask_gemini`. Headless DeepSeek receives selected Markdown in its prompt.
For the CLI equivalent, use `--skills name1,name2` with installed folder names.

**Without MCP:** if a harness can run shell commands, it can call the hub's CLI instead:

   ```powershell
   $env:AGENT_HUB_CALLER = "deepseek"; node <path-to-agent-hub>/bin/hub.js ask antigravity "your question"
   ```

   Tell it about this command in the profile's system prompt or instructions file.

## Project search

The [project search reference](../docs/project-search.md) includes the full set of lookup tools and examples.
Full clients index a project once using `project_index`; later sessions started in that folder open it on their first indexed search. Helpers can use the assigned project's index
for keyword, hybrid, symbol source, dependency, impact and language-service queries. They cannot
switch projects or change settings. Standalone skills-only connections keep only `get_skills`.
