# Register agent-hub in Claude Code

Run once in a terminal (user scope, so every project gets it):

```powershell
claude mcp add agent-hub --scope user -e AGENT_HUB_CALLER=claude -- node C:/Users/yang0/OneDrive/Documents/GitHub/agent-hub/src/server.js
```

Or add it to one project's `.mcp.json`:

```json
{
  "mcpServers": {
    "agent-hub": {
      "command": "node",
      "args": ["C:/Users/yang0/OneDrive/Documents/GitHub/agent-hub/src/server.js"],
      "env": { "AGENT_HUB_CALLER": "claude" }
    }
  }
}
```

Claude then gets `list_agents`, `ask_deepseek`, and `ask_antigravity` once that one is enabled.
