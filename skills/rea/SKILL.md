# Reverse Engineer Anything (REA)

[Reverse Engineer Anything (REA)](https://github.com/morluto/rea) is created by **morluto and contributors** (Copyright (c) 2026 morluto, [MIT License](https://github.com/morluto/rea/blob/main/LICENSE), npm package [`rea-agents`](https://www.npmjs.com/package/rea-agents)). Keep this credit whenever you describe or ship the integration.

## Setup and lifecycle

- REA is optional. When it is disabled or not installed, Agent Hub and Harness Hub never contact npm for it.
- Manage REA from the **REA** page in Harness Hub, in **Manage Agent Hub**, or from the terminal:
  - `agent-hub rea status [--json]` — show active/previous/pinned versions, runtime check, registrations and providers.
  - `agent-hub rea install [--version 7.2.0] [--pin] [--auto-update on|off]` — stage an exact version in `local/rea/versions/`, check integrity and upstream license, run `doctor --json`, MCP and sample checks, then switch atomically.
  - `agent-hub rea update [--force]` — check for a newer stable release within the supported major version (at most daily in the background when enabled and unpinned). Major bumps, runtime changes or new provider requirements stop for review.
  - `agent-hub rea rollback` — switch back to the last verified version.
  - `agent-hub rea remove` — remove only manager-created registrations; preserve user-managed servers, providers and project evidence.
- Never run floating `@latest` on tool calls. For Node 24, REA currently requires Node 24.22.1 or newer; leave Agent Hub's private Node alone.

## Working with REA evidence

- Start with read-only file identification (`agent-hub rea identify FILE [--json]` or the REA page in Harness Hub).
- Every identify result includes the file's SHA-256 hash, REA and provider versions, observations, evidence references, warnings and unresolved questions. Results cache by input hash, REA version and options.
- Missing optional providers (such as Ghidra for native decompilation) only disable dependent tasks — check `native_analysis.available_providers` before assuming decompilation is available.
- Read-only Codex helpers intentionally exclude user MCP servers. Pass them a short evidence excerpt instead of asking them to call `mcp__rea__` directly.
- Keep analysis separate from editing mod or binary files so changes stay reviewable.
