# Connect Codex to agent-hub

## Let other agents ask Codex

The browser manager can install Codex for you, or you can run `~/.agent-hub/bin/agent-hub clients install codex` on
an installed copy. For a developer checkout, install the standalone CLI on the hub's PATH and check the sign-in from a
terminal. The hub calls the CLI, so its command must be found; a `~/.codex` profile folder alone is not enough.

```powershell
npm install -g @openai/codex
codex login status
```

Run `codex login` if needed, and restart your terminal or agent apps so the command is found. From a developer
checkout, try a call with `node bin/hub.js ask codex "Reply with OK."`. This uses your Codex quota.

The hub sends the prompt over stdin and returns the final answer from
[`codex exec`](https://developers.openai.com/codex/noninteractive/). Pass `--model <name>`
to select a model or `--session <id>` to resume a known Codex session.

## Let Codex ask other agents

If you installed Agent Hub with the launcher, the manager adds this registration to `~/.codex/config.toml` using the
private Node.js path under `~/.agent-hub/runtime`. The manual example below is for a developer checkout; use the
absolute path to your clone, with forward slashes on Windows.

```toml
[mcp_servers.agent-hub]
command = "node"
args = ["<path-to-agent-hub>/src/server.js"]
env = { AGENT_HUB_CALLER = "codex" }
env_vars = ["AGENT_HUB_DEPTH", "AGENT_HUB_SCOPE", "AGENT_HUB_PARENT_CALL", "AGENT_HUB_READ_ONLY", "AGENT_HUB_EDIT_TOKEN", "AGENT_HUB_WORKSPACE_ROOT", "AGENT_HUB_STATE_DIR", "AGENT_HUB_CONFIG", "AGENT_HUB_SUB_HELPER"]
tool_timeout_sec = 900
```

The caller name keeps Codex from asking itself. Keep `AGENT_HUB_DEPTH` in the forwarded
variables so a delegated Codex session selects [skills-only mode](../docs/agents.md#mcp-modes).
For a standalone skills-only client, add `AGENT_HUB_MODE = "skills-only"` inside the
`env` table. The timeout accommodates the hub's default 600-second limit.

Codex starts the hub in the folder you open. If you often open a folder above or outside your projects, add
`AGENT_HUB_PROJECTS_DIR = "<path-to-your-projects>"` to the `env` table: the hub then uses that folder unless
Codex was opened inside it. Leave it out if you also open projects kept elsewhere.

Check with `codex mcp get agent-hub`. Run `npm run setup:skills` in a developer checkout, or
`~/.agent-hub/bin/agent-hub install --component skills` on an installed copy.
Restart Codex to see `get_skills`, `find_files`, `find_symbol`, `semantic_search`, `keyword_search`,
`hybrid_search`, `get_symbol_source`, `inspect_file`, `file_outline`, `text_search`, `symbol_context`, `changed_symbols`, `find_references`, `find_callers`, `find_dependencies`,
`impact_analysis`, `lsp_lookup`, `affected_tests`, `run_tests`, `replay_failure`, `project_index`, `list_agents`, `list_models`, `ask_panel`, `pipeline`, `wait_jobs`, `ask_gemini`,
`ask_deepseek`, `ask_qwen`, `ask_glm`, `ask_antigravity` and `ask_claude`.
Remove the registration with `codex mcp remove agent-hub`, or run `~/.agent-hub/bin/agent-hub uninstall` on an
installed copy.

Trust the SessionStart, UserPromptSubmit, PostToolUse and Stop hooks through `/hooks`. They bring the
[skills](../docs/skills.md) and your [preset](../docs/pipeline.md#what-the-agent-is-told) into the chat, remind the agent of the
hub's search tools, and report to the [Harness Hub window](../docs/agents.md#harness-hub). Pass [relevant skills](../docs/skills.md#skills-for-delegated-helpers)
in `skills` for each helper or panel call except `ask_gemini`.

## Verify the modes

Run `node --test src/skills.test.js` for offline MCP checks. To verify the installed
Codex helper with a real model call, run `npm run smoke -- --only nested --agents codex`
from a terminal outside any helper session. This uses Codex quota. The nested connection
should expose only `get_skills` and the assigned-workspace lookup tools even though interactive Codex has the full tool set.

## Project search

The [project search reference](../docs/project-search.md) includes the full set of lookup tools and examples.
Full clients index a project once using `project_index`; later sessions started in that folder open it on their first indexed search. Helpers can use the assigned project's index
for keyword, hybrid, symbol source, dependency, impact and language-service queries. They cannot
switch projects or change settings. Standalone skills-only connections keep only `get_skills`.
