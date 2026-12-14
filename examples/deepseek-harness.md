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
        toolCallTimeoutMs: 900000
```

Restart the app. The tools appear as `mcp__agent-hub__list_agents`, `mcp__agent-hub__ask_panel`,
`mcp__agent-hub__ask_gemini`, `mcp__agent-hub__ask_antigravity`, `mcp__agent-hub__ask_claude` and
`mcp__agent-hub__ask_codex`.

Don't add it to the `headless` profile: that's the one the hub itself runs, and keeping it out stops DeepSeek
helpers from delegating further.

**Without MCP:** if a harness can run shell commands, it can call the hub's CLI instead:

   ```powershell
   $env:AGENT_HUB_CALLER = "deepseek"; node <path-to-agent-hub>/bin/hub.js ask antigravity "your question"
   ```

   Tell it about this command in the profile's system prompt or instructions file.
