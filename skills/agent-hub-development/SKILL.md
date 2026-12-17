# Developing Agent Hub

- Load `programming-principles` too, and read `AGENTS.md` first. In this repository functions and variables are camelCase starting lowercase, classes are PascalCase, and snake_case is only for MCP tool names and their parameters.
- Find the right file in the project layout table in `docs/development.md`. The code is plain JavaScript modules for Node.js 24 or newer, with no build step.
- Run `npm test` before you finish. It is offline and free. While working, run one file with `node --test src/<name>.test.js`.
- Do not run `npm run smoke`, `bin/hub.js ask` or `bin/hub.js panel` without the user's approval. They call real agents and use quota.
- Tests run on Windows, macOS and Linux. Do not rely on the order files are listed in, on two things happening at different times, or on settings of your own shell. On Windows, unset `NoDefaultCurrentDirectoryInExePath` first, because it hides mistakes in how programs are started.
- Put test projects in a temporary folder and remove them afterwards. Never leave copies of the code inside the repository, because `npm test` would run their tests too.
- A new lookup tool is registered in `src/workspace-tools.js`. Add its name to the guide in `src/skill-context.js`, the allow lists in `agents.config.json` and `agy/*.settings.json`, `dsh/skills.js`, `bin/smoke.js`, `LOOKUP_CALLS` in `bin/check-fresh-install.js`, and the docs and examples.
- Keep tool descriptions, the core rules and skill descriptions short. Every session pays for them, and tests limit their size.
- Raise `SYMBOL_VERSION` in `src/project-index.js` when the stored symbols or relations change, so existing indexes are read again. Never ask users to delete an index.
- Helpers are read-only on the index and never refresh it. Keep every path check, ignore rule and output limit in place for them.
- Run git on a user's project only through `src/safe-git.js`, which keeps filters, hooks and settings of that repository from running.
- Never read, print or commit `local/.env`. `local/`, `logs/`, `run/`, `locks/` and `dist/` stay out of Git.
- The installer ships everything in `src`, `bin`, `dsh`, `agy`, `skills`, `examples`, `docs` and `packaging` except `*.test.js`, so keep private notes and scratch files out of those folders.
- Update the docs in the same change: `docs/project-search.md` and `docs/agents.md` for tools, `docs/configuration.md` for settings, `docs/skills.md` for skills, `docs/development.md` for new files, and `docs/known-gaps.md` for limits.
- Write what changed for users in `CHANGELOG.md`, under the version being released: what is new, changed and fixed, and what to do when upgrading. Use plain words and check each claim against the code. Never point at the commit history instead.
- Apps load new hub code only after a restart. Tell the user when one is needed.
- Commit, push, tag or publish only when the user asks. To release, set `version` in `package.json`, run `npm install --package-lock-only`, `npm run build:manager` and `npm run check:fresh`, push, and wait until every job of the Manager checks workflow passes. Then push the tag `v<version>`, which builds a draft release for the user to review and publish.
