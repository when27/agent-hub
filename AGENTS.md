# agent-hub notes for agents

## Naming in this repo

This repo overrides the shared programming-principles rule to capitalize function names:

- Keep camelCase for JavaScript functions and variables, starting lowercase (`helperSkillNames`, `skillIndex`), as the existing code does. Classes stay PascalCase (`WorkerPool`, `HubRefusal`).
- snake_case is okay where it is already the interface: MCP tool names and their parameters (`ask_panel`, `get_skills`, `timeout_sec`, `optional_only`) and hook event fields from the clients (`hook_event_name`, `step_index`). Don't rename those, and don't use snake_case for new JavaScript identifiers.
