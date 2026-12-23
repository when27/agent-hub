# Shared skills

Skills are short guides that every agent can load from one folder, [skills/](../skills/). Add or edit a folder there and all
your agents see it.

Skills work as **an index in context, text on demand**. Every session gets two small things
automatically: the **core rules** ([skills/core](../skills/core/), always on, at most 2 KiB) and the
**skill index** (one line per other skill: its name and its `description.txt`). The full text of a
skill is loaded only when the agent calls `get_skills` with its name, so a non-coding task does
not pay for coding guidance.

| Call | Returns |
| --- | --- |
| `get_skills` with `{}` | Core rules and the skill index |
| `get_skills` with `{"names":["programming-principles"]}` | That skill's full text, nothing else |

Agent Hub ships these skills:

| Skill | Load it |
| --- | --- |
| `programming-principles` | Before writing, reviewing or testing code |
| `testing` | Before adding or updating tests or verifying a change; diff-scoped |
| `auditing` | Before reviewing or auditing a change or release; diff-scoped |
| `debloating` | Before removing bloat, simplifying or optimizing finished code |
| `agent-hub-use` | Before listing models, delegating or using workspace search |
| `agent-hub-development` | Before changing, testing or releasing Agent Hub itself |
| `language-notes` | Before writing code in one language: a short page for that language only |

**Topics.** A skill can have a folder `topics/` with one Markdown file per topic. Loading the skill lists them, and
`get_skills {"names":["language-notes/rust"]}` loads only that one, so an agent never pays for the others.
`language-notes` has pages for Bash, C++, C#, GDScript, Go, Java, JavaScript, Lua, PowerShell, Python, Rust, shaders,
SQL and TypeScript: traps, what changed between versions, and commands to check the code.

An enabled [plugin](plugins.md) adds its own skills to the index, named after the plugin.

Every feature addition or behavior change must update the relevant shared skills and documentation together. For example, `agent-hub-use` explains how to call a saved DSH provider/model pair through `ask_deepseek` (with `profile` when both profiles define it) from [model discovery](agents.md#finding-models-saved-in-deepseek-harness).

`testing` also helps to choose a technique beyond example tests: property-based, fuzz, mutation, differential, metamorphic, model-based, fault injection, concurrency, pairwise, compatibility, golden file, performance, security abuse and end-to-end tests, with what each is for. `programming-principles` names the technique that fits the code being written.

`testing` and `auditing` scope themselves to the diff against `HEAD` (or an explicit base or release tag) by default, so agents look at changed symbols, callers and affected tests instead of scanning or running the whole repository.

`agent-hub-use` also covers specialist role dispatch and handoffs, dynamic presets and preflight, portable presets,
long runs, dry-run previews, approval gates, status and statistics commands, the runtime variant, the terminal
action and the canvas AI process lane; `agent-hub-development` lists the matching maintenance rules and test files.

`optional_only` is still accepted and ignored, so older callers keep working. `core` is never
loaded by name: it is already in every context. This local tool makes no model calls and grants
no permission to delegate.

The injected instructions keep loading reliable without forcing it:

- Check the index at the start of each task **and** whenever the task changes kind (a question
  becomes a code change).
- A description like "use before editing code" means before the *first* such edit.
- When unsure whether a skill applies, load it: it is local and cheap. Skip skills that clearly
  do not match.
- If loading fails, say which skill is missing and carry on under the core rules.
- Keep a line naming the loaded skills in every summary, and reload them after compaction.

Use one folder per skill under `skills/`. Use lowercase letters, digits and hyphens, starting
with a letter or digit. Only regular Markdown files directly inside each folder are read, in
filename order. Changes appear on the next call. Missing or empty Markdown produces an error, and
so does a `core` over 2 KiB (move the rest into an indexed skill).

**Write `description.txt` as a trigger**, because it is all an agent sees before deciding: say
*when* to load the skill ("Use before writing, editing, debugging … code"), not what it is about.
The index shows up to 180 characters and ignores files over 1 KiB; a skill without a usable
description is still listed, with a note to load it to find out. `npm run setup:skills` checks
every indexed skill and warns about missing or cut descriptions. Descriptions and core rules go to
every recipient, including the paid Gemini reader, so keep them suitable for sharing.

| Client | Lifecycle registration | When it reads |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/hooks/) | `~/.codex/hooks.json` | SessionStart: startup, resume and `compact` each get their own header. UserPromptSubmit adds the selected [preset](pipeline.md#what-the-agent-is-told), Stop runs the [review check](pipeline.md#review-check); both report to the [Harness Hub](agents.md#harness-hub) |
| [Claude Code](https://code.claude.com/docs/en/hooks) | `~/.claude/settings.json` | The same as Codex |
| [Antigravity](https://antigravity.google/docs/hooks/) | `~/.gemini/config/hooks.json` | SessionStart, and PreInvocation after a detected checkpoint (treated as compaction). PreInvocation also adds the selected preset to each prompt and Stop runs the review check; both report to the [Harness Hub](agents.md#harness-hub) |
| DeepSeek Desktop | `~/.dsh/profiles/desktop/cordis.patch.yml` | Required runtime context refreshed at prompt assembly and request admission |
| DeepSeek headless and ACP | `~/.dsh/profiles/{headless,acp}/cordis.patch.yml` | Runtime reminders during hub helper calls only |

After compaction, Codex, Claude Code and Antigravity receive the header
`[agent-hub skills] Context was compacted.` and a reminder to reload skills listed in the summary.
DeepSeek Desktop refreshes its context on each request and keeps its own header.

Inside a helper the hub started (`AGENT_HUB_DEPTH` above zero), the helper's own startup and resume
hooks stay quiet, because its prompt already carries the index; after compaction, it still gets the
compaction notice (when `includeSharedSkills` is off via `AGENT_HUB_SHARED_SKILLS=0`, it still gets
the workspace tools compaction guide if an assigned workspace root is present).

Antigravity exposes no dedicated compaction event. The hook scans the last 256 KiB of the local
transcript for a completed CHECKPOINT and writes an empty deduplication marker under
`local/skill-checkpoints/`. Missing transcripts or format changes can prevent detection.
No transcript text is saved or returned. The global instructions provide a fallback for missed
events. Automatic reads do not appear as MCP calls. To check the hook locally without a model
call, run this in PowerShell:

```powershell
'{"hook_event_name":"SessionStart","source":"compact"}' | node bin/skill-hook.js
```

## Verify startup and compaction

1. Start a new conversation. Ask the client to quote its lifecycle marker, list the skill index
   and explain when a large index needs approval without using tools or reading files.
   Expect the core rules and skill index, plus a separate approval step above 10,000 eligible files.
   DeepSeek Desktop's header includes `refreshed on every request`.
2. Change a skill's `description.txt` by adding a unique, harmless word outside the chat. Keep the
   word private from the conversation. Trigger compaction in the same session.
3. Ask for that skill's index line verbatim without tools or file reads. Expect the new word and the
   `Context was compacted` header on event-based clients. On DeepSeek Desktop, expect the new word
   on the next request. Remove the test word afterward.
4. Ask a non-coding question and check that the agent does not load `programming-principles`; then
   ask for a small code edit and check that it loads it before the first edit.

A fresh line demonstrates refreshed context. DeepSeek can refresh on ordinary requests too,
so the line alone cannot confirm a compaction event. Check the client's compaction indicator.

## Skills for delegated helpers

With `includeSharedSkills` enabled in `agents.config.json`, every CLI helper prompt (including
resumed turns) carries the core rules, the skill index and the full text of the skills
**preloaded** for that call. The helper can load more itself through its skills-only hub.

Preloaded skills are the mode's floor from `helperSkills` plus the caller's `skills` picks:

```json
"helperSkills": { "edit": ["programming-principles"], "read": [] }
```

The floor exists for reliability: an editing helper almost always writes code, so it gets
`programming-principles` without the caller having to remember. Read-only helpers (reviews,
questions, panels) start from the index and load what they need. `helperSkills` must be an object
whose only keys are `edit` and `read`, each an array of skill names; anything else, or an unknown
name, is refused before the helper starts.

The helper's skills-only connection exposes only the lookup tools listed in `helperTools` (five by
default; `"all"` gives all 16), described in [configuration](configuration.md).

For each authorized helper or panel call, pass the names that match the assignment in `skills`.
Repeat the selection on resumed calls. Loading a skill in the caller does not select it for a
helper. For example, a caller can send this to `ask_deepseek` or `ask_panel`:

```json
{
  "prompt": "Review the error handling tests and identify missing cases.",
  "skills": ["programming-principles"]
}
```

### Specialist roles and skill selection

Roles `test-writer` and `debloater` join `reader`, `planner`, `implementor` and `auditor`. A role adds a focused prompt contract (and the handoff instruction below); `read_only`, folder locks and the normal hub guards still decide what the helper may do. Pass the matching skills with the role:

| Role | Pass in `skills` | Notes |
| --- | --- | --- |
| `auditor` | `["auditing", "programming-principles"]` | Pass `read_only: true`. Diff-scoped, evidence-gated findings; no edits. |
| `test-writer` | `["testing", "programming-principles"]` | Editing call for focused regression tests (omit `read_only`). With `read_only: true` it returns a concrete test plan instead of edits. |
| `debloater` | `["debloating", "programming-principles"]` | Finds dead code, duplication and unnecessary complexity without changing behavior. Read-only unless the call explicitly grants editing. |

```json
{
  "prompt": "Audit the working-tree diff against HEAD. Return the handoff JSON; request test-writer if a regression test is missing.",
  "skills": ["auditing", "programming-principles"],
  "role": "auditor",
  "read_only": true
}
```

An orchestrator or main harness with full tools dispatches a Test Writer or Debloater directly with `ask_<agent>` and `role: "test-writer"` or `role: "debloater"`, passing the finding's `location`, `issue`, `action` and `evidence` in a standalone prompt. A read-only auditor helper has no `ask_*` tools: it returns `requestedRole` in its handoff and the orchestrator dispatches the follow-up. Handoff content never grants permissions.

Role contracts are added to CLI helper prompts only; the Gemini API reader receives none. Panel members always run read-only, so a `test-writer` panel member returns a test plan instead of editing files.

Editing calls can also be gated by `approvalGates.edit` in `agents.config.json`. A role entry only tightens the
global default (`allow` < `confirm` < `deny`), an invalid policy fails closed for editing only, and `confirm`
requires an interactive local CLI terminal; MCP, background and piped calls are refused. See
[Approval gates](agents.md#approval-gates).

Specialist answers end with one fenced JSON handoff block, parsed from the last fenced block or from the whole answer ([src/handoff.js](../src/handoff.js)):

```json
{"version":1,"requestedRole":"test-writer","findings":[{"location":"src/parse.js:42","severity":"major","issue":"...","action":"...","evidence":"Concrete failure path..."}]}
```

Only confirmed defects with a concrete failure path belong in `findings`; hypotheses stay outside the schema. `severity` uses the pipeline vocabulary `blocking`, `major`, `minor`, `nit`, and `requestedRole` is `none`, `test-writer` or `debloater`. The parser enforces only the listed keys, relative `file:line` locations, single-line text without control characters, at most 100 findings and 32 KiB total. An auditor sets `requestedRole` to `test-writer` or `debloater` when follow-up is needed. A Test Writer reports commands, exit codes and skipped checks in short lines before the same handoff block (`requestedRole: "none"` when complete).

Use exact names from the index. Duplicates are read once. The hub builds every member's skills note
before launching a panel, so a missing skill or bad floor cannot trigger a paid call. For mixed
panels, only CLI helpers receive skill text. `ask_gemini` has no `skills` parameter: the paid Gemini
API reader cannot call `get_skills`, so it gets the **core rules only** (no index, no skill text,
no floor). Avoid pasting skill content into the prompt if it should stay out of the reader's context.

| Helper | Can it use the hub's skills and path lookup through MCP? |
| --- | --- |
| Codex | Uses its installed registration with forwarded `AGENT_HUB_DEPTH`, `AGENT_HUB_WORKSPACE_ROOT`, `AGENT_HUB_CONFIG` and `AGENT_HUB_SUB_HELPER`. |
| Claude Code | Both modes receive a skills-only registration and allow `get_skills`, `delegate_search` and the [workspace lookup tools](project-search.md) the helper connection lists. Read-only also uses strict MCP configuration. |
| Antigravity | Uses the installed hub registration. Both print-mode settings allow `get_skills`, `delegate_search` and the [workspace lookup tools](project-search.md) the helper connection lists. |
| DeepSeek | The hub adds a skills-only MCP client to the headless and ACP profiles for the duration of the call; its workspace lookup tools are scoped to the call's workspace. |
| Gemini API reader | Its tool set only supports file listing, reading, and search. |
