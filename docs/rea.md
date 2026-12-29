# Reverse Engineer Anything (REA)

Agent Hub integrates [Reverse Engineer Anything (REA)](https://github.com/morluto/rea) as an optional tool you can manage
right inside **Harness Hub**, **Manage Agent Hub** or the terminal.

> **Credits:** Reverse Engineer Anything (REA) is created by **morluto and contributors**.
> Copyright (c) 2026 morluto. Released under the [MIT License](https://github.com/morluto/rea/blob/main/LICENSE) and
> published on npm as [`rea-agents`](https://www.npmjs.com/package/rea-agents).

## What it does

- **Optional by default.** Until you install or enable REA, Agent Hub never contacts npm for it, and your normal startup and
  updates work the same way as before.
- **Versioned installs in `local/rea/versions/`.** Each version installs into its own folder, checks that the package points
  to `morluto/rea`, verifies integrity, keeps the upstream `LICENSE` file and runs `doctor --json`, MCP discovery and a
  sample check before switching over. Agent Hub never runs floating `@latest` on every call.
- **Safe daily updates and rollback.** Turn automatic updates on and Harness Hub checks at most once a day in the background
  when you open it. Major version jumps, runtime changes or new provider requirements wait for your review. A pinned version
  stays put, and the previous working version stays ready for one-click rollback.
- **Careful removal.** Removing REA only removes client registrations that Agent Hub created. Your own MCP servers,
  external providers (such as Ghidra), project evidence and unrelated settings stay untouched.
- **Read-only file identification.** Run quick file identification from the **REA** page in Harness Hub or with
  `agent-hub rea identify FILE`. Results include the file's SHA-256 hash, REA and provider versions, observations, evidence
  references, warnings and unresolved questions, cached per input hash, tool version and options.

## Using REA in Harness Hub

Open the **REA** page in the Harness Hub sidebar:

1. Check your Node.js compatibility (on Node 24, upstream REA currently needs 24.22.1 or newer; leave Agent Hub's private
   Node alone).
2. Pick an exact version (such as `7.2.0`), choose whether to pin it or enable daily updates, and click **Install**.
3. Review client registrations (`dsh`, `codex`, `claude_code`) and optional analysis providers (such as Ghidra). Missing
   optional providers only affect tasks that need them.
4. Enter a local file path under **Identify a file** to run a bounded read-only inspection and copy the summary for your
   agents.

You can also manage REA from **Manage Agent Hub** or run `agent-hub doctor` to inspect your runtime, REA version,
registrations and available providers separately.

## Terminal commands

| Command | What it does |
| --- | --- |
| `agent-hub rea status [--json]` | Show installed, previous and pinned versions, Node check, registrations, providers and creator credit |
| `agent-hub rea check [--json]` | Check npm for a newer stable REA release without installing it |
| `agent-hub rea install [--version 7.2.0] [--pin] [--auto-update on\|off]` | Stage, verify and activate an exact version of `rea-agents` |
| `agent-hub rea update [--force]` | Check for and install a newer stable release within the supported major version |
| `agent-hub rea settings [--version 7.2.0] [--pin] [--auto-update on\|off]` | Update the automatic update setting, or pin the installed (or named) REA version |
| `agent-hub rea rollback` | Switch back to the last working version |
| `agent-hub rea remove` | Remove the hub-managed installation and only hub-created client registrations |
| `agent-hub rea identify FILE [--json]` | Run a bounded read-only file identification and print structured evidence |
