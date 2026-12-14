# Connect Codex to agent-hub

## Let other agents ask Codex

Install the standalone CLI on the hub's PATH and check the sign-in from a terminal.

```powershell
npm install -g @openai/codex
codex login status
```

Run `codex login` if needed. From the hub directory, try a call with
`node bin/hub.js ask codex "Reply with OK."`. This uses your Codex quota.

The hub sends the prompt over stdin and returns the final answer from
[`codex exec`](https://developers.openai.com/codex/noninteractive/). Pass `--model <name>`
to select a model or `--session <id>` to resume a known Codex session.

## Let Codex ask other agents

Add this [MCP server](https://developers.openai.com/codex/mcp/) to `~/.codex/config.toml`.
Use the absolute path to your clone, with forward slashes on Windows.

```toml
[mcp_servers.agent-hub]
command = "node"
args = ["<path-to-agent-hub>/src/server.js"]
env = { AGENT_HUB_CALLER = "codex" }
env_vars = ["AGENT_HUB_DEPTH", "AGENT_HUB_SCOPE", "AGENT_HUB_PARENT_CALL", "AGENT_HUB_READ_ONLY", "AGENT_HUB_EDIT_TOKEN"]
tool_timeout_sec = 900
```

The caller name keeps Codex from asking itself. Forwarding the depth preserves the hub's loop
guard; forwarding `AGENT_HUB_READ_ONLY` and `AGENT_HUB_EDIT_TOKEN` keeps a read-only
Codex helper from delegating edits and lets an editing one delegate inside its own folder. The timeout gives helpers time to finish within the hub's default 600-second limit.

Check with `codex mcp get agent-hub`. Restart Codex to see `list_agents`, `ask_panel`, `ask_gemini`,
`ask_deepseek`, `ask_antigravity` and `ask_claude`. Remove the registration with `codex mcp remove agent-hub`.

## Verify a callback

Ask another agent to call `ask_codex` once with a unique phrase and relay the reply.
In `logs/calls.jsonl`, look for the phrase in a record with that agent as `caller`,
`agent` set to `codex`, exit code 0, and a nonempty response (`outputChars > 0`).
Callbacks use a workspace-write Codex CLI session with bounded reuse. The calling agent receives its reply.

All three helpers completed a round trip with Codex CLI 0.177.4. The tests used these
one-run options to let the headless helpers call back:

- Claude Code used `--allowedTools mcp__agent-hub__ask_codex`.
- Antigravity used `--settings` with `{"permissions":{"allow":["mcp(agent-hub/ask_codex)"]}}`.
- DeepSeek Harness used an extra `--patch` with the [desktop MCP registration](deepseek-harness.md)
  and `AGENT_HUB_DEPTH` set to `"1"` for the return hop.

The default helper configuration leaves these permissions and the extra registration out.
