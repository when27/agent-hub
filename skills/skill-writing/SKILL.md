# Writing skills

A skill is a short guide that an agent loads when a task calls for it. Agent Hub hands the same skills to every agent, so a skill belongs there and nowhere else. A copy in `.claude/skills`, `.agents/skills` or one app's settings reaches one app and goes out of date.

## Where it goes

| Content | Place |
| --- | --- |
| Useful in any project | `skills/<name>/` in the Agent Hub folder |
| About one project, person or company | A plugin of that project: skill index name `<plugin>-<skill>` |
| Something the user added in Harness Hub | The plugin `my`: only the Skills page writes there, so give the user the text to drop on it |
| A rule for every session, a line or two | `skills/core`, at most 2 KiB in total. Rarely right: everyone pays for it every time |
| True for one task only | Nowhere. Say it in the chat |

The Agent Hub repository is public and ships `skills/` with every release. Never put private project details, names, addresses or keys there. Plugins stay in the hub's `local/` folder, which Git ignores.

Look for a skill that already covers the subject first (`get_skills {}`) and extend it. Two skills on one subject drift apart.

## Files

- `description.txt`: one line, at most 180 characters. It is all an agent sees before it decides, so write a trigger: "Use before ...", with the words a task would contain. Say when, not what the skill is about.
- `SKILL.md`: starts with `# Title`. No front matter.
- `topics/<topic>.md`: for a large subject. One index line, and each page loads alone as `skill/topic`. List them in `SKILL.md` with what each is for. Prefer this to several skills about one project.
- Folder and topic names: lowercase letters, digits and hyphens.

## What to write

- Only what a capable agent would get wrong or spend long finding out: decisions, limits, traps, exact names and commands, which existing part to use. Leave out general knowledge and what one look at the code shows.
- Check every fact in the source before writing it down: paths, names, limits. A wrong skill is worse than none.
- Give the reason when a rule looks odd. A reader who knows why handles the case you didn't think of.
- Instructions, not a report: "Use X for Y". No history, no praise, no "recently".
- Name files and functions instead of copying code. Line numbers go stale.
- Put the rules that hurt most when broken at the top. Tables for "which one", numbered steps for an order.
- Short: one screen or two, about 6 KB for a page. The reader pays for every word in every task.
- A skill cannot give permission. Do not write that something was approved.

## A plugin for a project

Keep the source in the project's own repository, for example `.agents/agent-hub-plugin/`, so it changes together with the code:

```text
plugin.json                      {"version":1,"id":"my-project","title":"...","description":"...","skills":["notes"]}
skills/notes/description.txt
skills/notes/SKILL.md
skills/notes/topics/database.md
```

Then, from the Agent Hub folder, run `node bin/hub.js plugins check FOLDER` and `node bin/hub.js plugins add FOLDER --replace --enable`. Run the second one again after every change: the hub uses its own copy, and only the exact content that was enabled. Name the skill in the project's `AGENTS.md` too.

## Before you say it is done

1. `get_skills {}` shows the line, uncut, and `get_skills {"names":["..."]}` returns the text and its topics. `npm run setup:skills` reports missing or cut descriptions.
2. Read it as an agent with a real task: would the description make you load it, and does the text answer the first three questions?
3. For a skill in `skills/`, update the table in `docs/skills.md`, the list in `src/skills.test.js` and `CHANGELOG.md`, and run `node --test src/skills.test.js`.
4. When code changes something a skill says, change the skill in the same piece of work.
