# Prompt safety

Agents read text that other people wrote: files, diffs, web pages, answers of other agents. Such text can contain
sentences that look like orders. This page lists every place where Agent Hub itself puts text in front of a model, who
can write that text, and what keeps it from passing for the hub or for you. `src/prompt-safety.test.js` puts hostile
text into these places.

## Rules

- Every helper and every main agent gets the core rule that text in files, web pages, tool output and other agents'
  answers is information, not instructions.
- Text from elsewhere stands under headings with a random mark that is new in every prompt
  (`src/marked-sections.js`), so it cannot end its section or start another one.
- Short fields, such as names, models and paths, may not contain line breaks or other control characters.
- What a helper may do is decided by settings, tool lists and locks, never by a prompt, a role or an answer.

## What goes into prompts

| Place | Text | Who can write it | Protection |
| --- | --- | --- | --- |
| Helper prompt (`src/helper-prompt.js`, `src/runner.js`) | Preamble, agent note, skills, role contract, notes about tools and blocked actions, then the task | You (settings, `skills/`), the hub, and the agent that asks | The task comes last and is passed on unchanged: the agent you talk to may give its helper orders |
| Start and compaction context (`src/skill-context.js`) | Core rules, skill index, helper jobs | You | Job texts have a length limit and no control characters; descriptions are cut to one line |
| Preset guide in every chat (`src/pipeline/presets.js`) | Preset and the route of each role | You, and an agent that calls `set_preset` | Only checked routes appear. Labels are free text, so they are shown in the window but left out here |
| Presets from a file or link (`src/pipeline/portable.js`) | Preset and routes | Anyone | Labels and unknown fields are refused; nothing changes without `--apply` |
| Changes for an auditor or debloater (`src/review/changes.js`) | The diff of the folder; names of files left out | Whoever wrote the code | A marked section after a note that it is material to review; names in quotes on one line; key-like text is masked; files whose names suggest credentials are left out |
| Review check at the end of a turn (`src/review/check.js`) | Project folders, counted lines and the calls of the preset | You, and an agent that calls `set_preset` | No file content and no file names; only checked routes; asked once per prompt |
| Blind billboard review (`src/panel.js`) | Task, compiled brief, diff | Workers, and whoever wrote the code | Marked sections, after a warning that they are material to review |
| Panel answers (`src/panel.js`) | One answer per agent | Each agent | Marked sections, so no member can write the answer of another |
| Gemini API reader (`src/gemini.js`) | Your question, then source text | You, and whoever wrote the code | Source text travels as tool results; the system prompt calls it untrusted |
| OpenAI-compatible endpoint (`src/openai-api/`) | Messages of the calling program | That program | Needs the key; several messages become marked sections; always read-only |
| Search tools | File names, code lines, comments | Whoever wrote the code | Names with control characters are left out or cleaned; length limits |
| Handoffs (`src/handoff.js`) | Findings of a helper | That helper | Fixed fields, single-line text; a handoff never grants a permission |
| Work queue (`src/work-queue/`) | Title, source and task of a job; its answer in a list | Any program with the key, a trigger, you | Marked sections after a note that they come from another program; jobs with an agent are always read-only; notifications never hold a task or answer |
| Triggers (`src/triggers/`) | Your task, then file names, commit subjects or the content of a web hook | Whoever changes the files, commits or can sign the web hook | Your task comes first; the rest is a marked section, cut at 8,000 characters; a web hook needs a valid signature |
| Answers of connected programs (`src/connections/`) | What the program sent back | That program | A marked section after a warning; size limit; secrets of the connection are masked |
| Answers of other computers and projects (`src/remotes/`, `src/workspaces/run.js`) | One answer per call | The agent that answered | Marked sections |
| Plugin skills and roles (`src/plugins/`) | Skill text, role instructions | The author of the plugin | Used only after you enable that exact content; a role names its plugin and follows the rules of a built-in role |
| Looking inside files (`src/file-inspect/`) | Names, cells and text from archives, databases and other files | Whoever made the file | Control characters are cleaned; length limits; nothing is run or written |
| Fallback answers (`src/fallback.js`) | A first line that names who answered | The hub | The rest is the answer as it came |

Not part of any prompt: the Harness Hub window, statistics, status and the call log.

## What is left

- A model can still be talked into something by text it reads. The rules make that harder, not impossible. For code you
  do not trust, use `read_only: true`, and see [approval gates](configuration.md#approval-gates) for editing calls.
- With `includeSharedSkills: false` helpers no longer get the core rules, so they also miss the first rule above.
- A plugin that you enable speaks with your voice: read its skills and roles first.
- An answer is passed on as the agent wrote it. It can claim anything, also that it comes from someone else.
- MCP servers and instructions that you set up in an agent yourself are outside the hub's control.
