# Register agent-hub in Claude Code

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

Run `npm run setup:skills` in the hub and restart Claude Code. It then gets `get_skills`,
`list_agents`, `ask_panel`, `ask_gemini`, `ask_deepseek`, `ask_antigravity` and `ask_codex`.
Remove it with `claude mcp remove agent-hub --scope user`.

Pass [relevant skills](../README.md#skills-for-delegated-helpers) in `skills` for each helper
or panel call except `ask_gemini`. Claude helpers also get a [skills-only](../README.md#mcp-modes)
MCP registration for independent reads, including in read-only mode.
