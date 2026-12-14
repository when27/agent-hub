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

Restart Claude Code. It then gets `list_agents`, `ask_panel`, `ask_gemini`, `ask_deepseek`, `ask_antigravity` and `ask_codex`.
Remove it with `claude mcp remove agent-hub --scope user`.
