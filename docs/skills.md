# Shared skills

Skills are short guides you keep in one folder, [skills/](../skills/). Add a skill there or edit an existing one, and
all your agents can see it.

Skills work as **an index in context, text on demand**. Every session gets two small things automatically: the
**core rules** ([skills/core](../skills/core/), always on, at most 2 KiB) and the **skill index** (one line per other
skill: its name and its `description.txt`). The full text of a skill is loaded only when the agent calls `get_skills`
with its name. That way, a non-coding task does not pay for coding guidance.

| Call | Returns |
| --- | --- |
| `get_skills` with `{}` | Core rules and the skill index |
| `get_skills` with `{"names":["programming-principles"]}` | That skill's full text, nothing else |

Agent Hub comes with these skills:

| Skill | When to load it |
| --- | --- |
| `programming-principles` | Before you write, review or test code |
| `testing` | Before you add or update tests or verify a change. It starts from the diff |
| `auditing` | Before you review or audit a change or release. It starts from the diff |
| `debloating` | Before you remove bloat, simplify or optimize finished code |
| `agent-hub-use` | Before you list models, delegate or use workspace search |
| `agent-hub-development` | Before you change, test or release Agent Hub itself |
| `language-notes` | Before you write code in one language. It gives you a short page for that language only |
| `skill-writing` | Before you write or change a skill. It says where a skill goes and what belongs in it |

A skill can also have a `topics/` folder with one Markdown file per topic. Loading the skill lists them.
`get_skills {"names":["language-notes/rust"]}` loads only that one, so an agent never pays for the others.
`language-notes` has pages for Bash, C++, C#, GDScript, Go, Java, JavaScript, Lua, PowerShell, Python, Rust, shaders,
SQL and TypeScript. Each page covers traps, what changed between versions, and commands to check the code.

If you enable a [plugin](plugins.md), it adds its own skills to the index, named after the plugin. That's the place for
notes about one of your own projects: plugins stay on your computer, while `skills/` is part of the public repository.

The easiest way to read, change or add skills is the **Skills** page of Harness Hub. You can drop Markdown files on it, and it
shows how often each skill is used. What you add there is a plugin of yours with the name `my`, so agents see a skill
`release-notes` as `my-release-notes`. See [Plugins, skills and tools](agents.md#plugins-skills-and-tools).

Every time you add a feature or change behavior, update the relevant shared skills and documentation together. For
example, `agent-hub-use` explains how to call a saved DSH provider/model pair through `ask_deepseek` from [model
discovery](agents.md#finding-models-saved-in-deepseek-harness), and that you pass `profile` when both profiles define
that pair.

`testing` also helps you choose a technique beyond example tests. It covers property-based, fuzz, mutation,
differential, metamorphic, model-based, fault injection, concurrency, pairwise, compatibility, golden file, performance,
security abuse and end-to-end tests, and what each one is for. `programming-principles` names the technique that fits
the code you are writing.

By default, `testing` and `auditing` start from the diff against `HEAD` (or an explicit base or release tag). That
way, agents check changed symbols, callers and affected tests instead of scanning or running the whole repository.

`agent-hub-use` also covers specialist role dispatch and handoffs, dynamic presets and preflight, portable presets,
long runs, dry-run previews, approval gates, status and statistics commands, the runtime variant, the terminal action
and what Harness Hub shows. `agent-hub-development` lists the matching maintenance rules and test files.

`optional_only` is still accepted and ignored, so older callers keep working. `core` is never loaded by name because it
is already in every context. This local tool makes no model calls, and it does not grant permission to delegate.

The instructions the hub adds to each session keep skill loading reliable without forcing it. They work like this:

- Check the index at the start of each task, and again whenever the task changes kind, such as when a question becomes
  a code change.
- A description like "use before editing code" means before the *first* such edit.
- When you are unsure whether a skill applies, load it. It is local and cheap. Skip skills that clearly do not match.
- If loading fails, say which skill is missing and carry on under the core rules.
- Keep a line naming the loaded skills in every summary, and reload them after compaction.

Use one folder per skill under `skills/`. Use lowercase letters, digits and hyphens, starting with a letter or digit.
Only regular Markdown files directly inside each folder are read, in filename order. Changes appear on the next call.
Missing or empty Markdown produces an error. A `core` over 2 KiB also produces an error. Move the rest into an indexed
skill.

Write `description.txt` as a trigger. It is all an agent sees before deciding, so say *when* to load the skill
("Use before writing, editing, debugging … code"), not what it is about. The index shows up to 180 characters and
ignores files over 1 KiB. A skill without a usable description is still listed, with a note to load it to find out.
`npm run setup:skills` checks every indexed skill and warns about missing or cut descriptions. Descriptions and core
rules go to every recipient, including the paid Gemini reader, so keep them suitable for sharing.

| Client | Lifecycle registration | When it reads |
| --- | --- | --- |
| [Codex](https://developers.openai.com/codex/hooks/) | `~/.codex/hooks.json` | SessionStart: startup, resume and `compact` each get their own header. UserPromptSubmit adds the selected [preset](pipeline.md#what-the-agent-is-told), and Stop runs the [review check](pipeline.md#review-check). Both report to the [Harness Hub](agents.md#harness-hub). PostToolUse [reminds the agent of the hub's search tools](pipeline.md#what-the-agent-is-told) after six searches or reads without them. |
| [Claude Code](https://code.claude.com/docs/en/hooks) | `~/.claude/settings.json` | The same as Codex |
| [Antigravity](https://antigravity.google/docs/hooks/) | `~/.gemini/config/hooks.json` | SessionStart, and PreInvocation after a detected checkpoint (treated as compaction). PreInvocation also adds the selected preset to each prompt, and Stop runs the review check. Both report to the [Harness Hub](agents.md#harness-hub). |
| DeepSeek Desktop | `~/.dsh/profiles/desktop/cordis.patch.yml` | Required runtime context, refreshed at prompt assembly and request admission |
| DeepSeek headless and ACP | `~/.dsh/profiles/{headless,acp}/cordis.patch.yml` | Runtime reminders during hub helper calls only |

After compaction, Codex, Claude Code and Antigravity receive the header `[agent-hub skills] Context was compacted.` and
a reminder to reload the skills listed in the summary. DeepSeek Desktop refreshes its context on each request and keeps
its own header.

Inside a helper the hub started, the helper's own startup and resume hooks stay quiet, because its prompt already
carries the index. The hub knows it is a helper when `AGENT_HUB_DEPTH` is above zero. After compaction, the helper
still gets the compaction notice. When `includeSharedSkills` is off via `AGENT_HUB_SHARED_SKILLS=0`, it still gets the
workspace tools compaction guide if an assigned workspace root is present.

Antigravity doesn't say when it compacts a chat. So the hook looks for a finished CHECKPOINT in the last 256 KiB of the
local transcript, and puts an empty file under `local/skill-checkpoints/` so that it reacts only once. If the transcript is
missing or its format changes, the hook can miss it, and then the global instructions still tell the agent to load its
skills again. No transcript text is saved or returned. What a hook adds doesn't show up as an MCP call. To check the hook
on your computer without a model call, run this in PowerShell:

```powershell
'{"hook_event_name":"SessionStart","source":"compact"}' | node bin/skill-hook.js
```

## Verify startup and compaction

Use these steps to check that a client picks up the skills and handles compaction.

1. Start a new conversation. Ask the client to quote its lifecycle marker, list the skill index and explain when a large
   index needs approval. Ask it to do all of this without using tools or reading files. Expect the core rules and skill
   index, plus a separate approval step above 10,000 eligible files. DeepSeek Desktop's header includes
   `refreshed on every request`.
2. Change a skill's `description.txt` by adding a unique, harmless word outside the chat. Keep the word private from the
   conversation. Trigger compaction in the same session.
3. Ask for that skill's index line verbatim without tools or file reads. Expect the new word and the
   `Context was compacted` header on event-based clients. On DeepSeek Desktop, expect the new word on the next request.
   Remove the test word afterward.
4. Ask a non-coding question and check that the agent does not load `programming-principles`. Then ask for a small code
   edit and check that it loads it before the first edit.

A fresh line shows that context was refreshed. DeepSeek can refresh on ordinary requests too, so the line alone cannot
confirm a compaction event. Check the client's compaction indicator.

## Skills for delegated helpers

Helpers the hub starts can receive shared skills too. Here is how to choose what they get.

When `includeSharedSkills` is enabled in `agents.config.json`, every CLI helper prompt carries the core rules, the skill
index and the full text of the skills preloaded for that call. This includes resumed turns. The helper can load more
itself through its skills-only hub.

Preloaded skills are the mode's floor from `helperSkills` plus the caller's `skills` picks:

```json
"helperSkills": { "edit": ["programming-principles"], "read": [] }
```

The floor is there for reliability. An editing helper almost always writes code, so it gets `programming-principles`
without the caller having to remember. Read-only helpers (reviews, questions and panels) start from the index and load
what they need. `helperSkills` must be an object whose only keys are `edit` and `read`, each an array of skill names.
Anything else, or an unknown name, is refused before the helper starts.

The helper's skills-only connection exposes only the lookup tools listed in `helperTools`: five by default, and `"all"`
gives all 16. [Configuration](configuration.md) describes them.

When you make an authorized helper or panel call, pass the names that match the assignment in `skills`. Repeat the
selection on resumed calls. Loading a skill in the caller does not select it for a helper. For example, a caller can
send this to `ask_deepseek` or `ask_panel`:

```json
{
  "prompt": "Review the error handling tests and identify missing cases.",
  "skills": ["programming-principles"]
}
```

### Specialist roles and skill selection

You can also give a helper a specialist role. The roles `test-writer`, `merger` and `debloater` join `reader`, `planner`,
`implementor` and `auditor`. A role adds a focused prompt contract and the handoff instruction below. `read_only`,
folder locks and the normal hub guards still decide what the helper may do. Pass the matching skills with the role:

| Role | Pass in `skills` | Notes |
| --- | --- | --- |
| `auditor` | `["auditing", "programming-principles"]` | Pass `read_only: true`. It starts from the diff, reports findings only when there is evidence and makes no edits. |
| `test-writer` | `["testing", "programming-principles"]` | This is an editing call for focused regression tests. Leave out `read_only`. With `read_only: true` it returns a concrete test plan instead of edits. |
| `merger` | `["programming-principles", "testing"]` | This is an editing call for a folder in which the work of several workers was merged. It solves conflicts and runs the tests. |
| `debloater` | `["debloating", "programming-principles"]` | Finds dead code, duplication and unnecessary complexity without changing behavior. It is read-only unless the call explicitly grants editing. |

```json
{
  "prompt": "Audit the working-tree diff against HEAD. Return the handoff JSON; request test-writer if a regression test is missing.",
  "skills": ["auditing", "programming-principles"],
  "role": "auditor",
  "read_only": true
}
```

An orchestrator or main harness with full tools dispatches a Test Writer or Debloater directly with `ask_<agent>` and
`role: "test-writer"` or `role: "debloater"`. Pass the finding's `location`, `issue`, `action` and `evidence` in a
standalone prompt. A read-only auditor helper has no `ask_*` tools. It returns `requestedRole` in its handoff, and the
orchestrator dispatches the follow-up. Handoff content never grants permissions.

Role contracts are added to CLI helper prompts only. The Gemini API reader receives none. Panel members always run
read-only, so a `test-writer` panel member returns a test plan instead of editing files.

Editing calls can also be gated by `approvalGates.edit` in `agents.config.json`. A role entry only makes the global
default stricter (`allow` < `confirm` < `deny`). If the policy is invalid, editing is refused, and nothing else is
affected. `confirm` requires an interactive local CLI terminal, so it refuses MCP, background and piped calls. See
[Approval gates](agents.md#approval-gates).

Specialist answers end with one fenced JSON handoff block. The parser reads the last fenced block, or the whole answer
([src/handoff.js](../src/handoff.js)):

```json
{"version":1,"requestedRole":"test-writer","findings":[{"location":"src/parse.js:42","severity":"major","issue":"...","action":"...","evidence":"Concrete failure path..."}]}
```

Only confirmed defects with a concrete failure path belong in `findings`. Hypotheses stay outside the schema.
`severity` uses the pipeline vocabulary `blocking`, `major`, `minor` and `nit`. `requestedRole` is `none`,
`test-writer` or `debloater`. The parser enforces only the listed keys, relative `file:line` locations, single-line
text without control characters, at most 100 findings and 32 KiB total. An auditor sets `requestedRole` to
`test-writer` or `debloater` when follow-up is needed. A Test Writer reports commands, exit codes and skipped checks in
short lines before the same handoff block. It uses `requestedRole: "none"` when complete.

Use exact names from the index. Duplicates are read once. The hub builds every member's skills note before launching a
panel, so a missing skill or a bad floor cannot trigger a paid call. For mixed panels, only CLI helpers receive skill
text. `ask_gemini` has no `skills` parameter. The paid Gemini API reader cannot call `get_skills`, so it gets the core
rules only: no index, no skill text, no floor. If skill content should stay out of the reader's context, avoid pasting
it into the prompt.

| Helper | Can it use the hub's skills and path lookup through MCP? |
| --- | --- |
| Codex | Uses its installed registration. The hub forwards `AGENT_HUB_DEPTH`, `AGENT_HUB_WORKSPACE_ROOT`, `AGENT_HUB_CONFIG` and `AGENT_HUB_SUB_HELPER`. |
| Claude Code | Both modes receive a skills-only registration. They allow `get_skills`, `delegate_search` and the [workspace lookup tools](project-search.md) that the helper connection lists. Read-only also uses strict MCP configuration. |
| Antigravity | Uses the installed hub registration. Both print-mode settings allow `get_skills`, `delegate_search` and the [workspace lookup tools](project-search.md) that the helper connection lists. |
| DeepSeek | The hub adds a skills-only MCP client to the headless and ACP profiles for the duration of the call. Its workspace lookup tools are scoped to the call's workspace. |
| Gemini API reader | Its tool set supports only file listing, reading and search. |
