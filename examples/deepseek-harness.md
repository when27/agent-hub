# Connect DeepSeek Harness (dsh) to agent-hub

dsh connects to MCP servers through its `@deepseek-ai/dsh-mcp-client` plugin. Add this to the profile's patch
layer (`~/.dsh/profiles/<profile>/cordis.patch.yml`; the desktop app uses `desktop`). New plugins go inside an
`insert:` block. The default tool timeout is 60 s, too short for another agent, hence `toolCallTimeoutMs`.

If you installed Agent Hub with the launcher, the manager adds this registration with the private Node.js path
under `~/.agent-hub/runtime`. Open DeepSeek Harness once so its desktop profile exists, then run Install again from
the browser manager or `~/.agent-hub/bin/agent-hub install`. The manual YAML below is for a developer checkout with
Node.js 24 on PATH. On an installed copy, sign in on the app's Models page.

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

Run `npm run setup:skills` in a developer checkout, or
`~/.agent-hub/bin/agent-hub install --component skills` on an installed copy, and restart the app. The tools appear as
`mcp__agent-hub__get_skills`, `mcp__agent-hub__find_files`, `mcp__agent-hub__find_symbol`,
`mcp__agent-hub__semantic_search`, `mcp__agent-hub__keyword_search`, `mcp__agent-hub__hybrid_search`,
`mcp__agent-hub__get_symbol_source`, `mcp__agent-hub__inspect_file`, `mcp__agent-hub__file_outline`, `mcp__agent-hub__text_search`, `mcp__agent-hub__symbol_context`, `mcp__agent-hub__changed_symbols`, `mcp__agent-hub__find_references`, `mcp__agent-hub__find_callers`,
`mcp__agent-hub__find_dependencies`, `mcp__agent-hub__impact_analysis`, `mcp__agent-hub__lsp_lookup`,
`mcp__agent-hub__affected_tests`, `mcp__agent-hub__run_tests`, `mcp__agent-hub__replay_failure`,
`mcp__agent-hub__project_index`, `mcp__agent-hub__list_agents`, `mcp__agent-hub__list_models`, `mcp__agent-hub__ask_panel`, `mcp__agent-hub__pipeline`, `mcp__agent-hub__wait_jobs`,
`mcp__agent-hub__ask_qwen`, `mcp__agent-hub__ask_glm`,
`mcp__agent-hub__ask_gemini`, `mcp__agent-hub__ask_antigravity`, `mcp__agent-hub__ask_claude` and
`mcp__agent-hub__ask_codex`.

Keep the full registration out of the headless and ACP profiles. The hub supplies its own
[skills-only](../docs/agents.md#mcp-modes) registration through `dsh/headless.patch.yml` for those calls.

### Verify context injection

Run setup as above. It updates `~/.dsh/AGENTS.md` and adds a marked block to each existing
`cordis.patch.yml` for Desktop, headless and ACP. Run setup again after creating a new profile.

- Desktop loads `dsh/skills.js` on every request. In a new chat, ask for the context header without
  using tools. It should include `refreshed on every request`. Full connections ask for
  [separate approval](../docs/project-search.md#large-projects) above 10,000 eligible files.
- Headless and ACP load `dsh/helper-skills.js`. During hub calls it adds reminders about reloading
  skills and using the assigned workspace. Standalone runs skip this provider. Helpers cannot
  grant approval or change the index.

Pass [relevant skills](../docs/skills.md#skills-for-delegated-helpers) in `skills` for each helper
or panel call except `ask_gemini`. Headless DeepSeek receives selected Markdown in its prompt.
For the CLI equivalent, use `--skills name1,name2` with installed folder names.

**Without MCP:** in a developer checkout, if a harness can run shell commands, it can call the hub's CLI instead:

   ```powershell
   $env:AGENT_HUB_CALLER = "deepseek"; node <path-to-agent-hub>/bin/hub.js ask antigravity "your question"
   ```

   Tell it about this command in the profile's system prompt or instructions file.

## Project search

The [project search reference](../docs/project-search.md) includes the full set of lookup tools and examples.
Full clients index a project once using `project_index`; later sessions started in that folder open it on their first indexed search. Helpers can use the assigned project's index
for keyword, hybrid, symbol source, dependency, impact and language-service queries. They cannot
switch projects or change settings. Standalone skills-only connections keep only `get_skills`.
