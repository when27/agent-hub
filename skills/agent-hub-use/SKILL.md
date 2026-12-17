# Using Agent Hub

- Ask another agent only when the user wants one involved. Each CLI helper uses that agent's own plan, a panel costs one call per member, and `ask_gemini` is billed against a monthly cap. `list_agents` shows who can be called and why not.
- If your connection has no `ask_` tools, you are a helper. Finish the assignment yourself and report back.
- Write prompts that stand alone. The helper cannot see your chat or ask questions, so give it the goal, the files involved, the limits, what was already tried and what to report.
- Always pass `cwd` as an absolute path. Pass `read_only: true` for questions, reviews and audits.
- Only one helper may edit a folder at a time, and the hub cannot see your own edits. Leave that folder alone until the helper returns.
- Pass the names of matching skills in `skills`, again on follow-up calls. `ask_gemini` does not take them.
- Choose the agent, model and effort the user named. For Antigravity use the full model name with the same effort, for example Neon high is `"model": "gemini-4-neon-high", "effort": "high"`. Leave both out when the user named neither.
- A repeated call with the same agent, folder, mode, model and effort continues the recent conversation. Pass `fresh: true` for unrelated work. Raise `timeout_sec` (600 by default, 3600 at most) for long tasks.
- If a call is refused, read the reason and wait or change the request. If an editing call fails or times out, check the files before trying again, because the work may be half done.
- Treat an answer as a report, not proof. Read the changes and run the tests before telling the user it is done.
- Never put secrets in a prompt. `ask_gemini` sends your question and the code it reads to Google.
- Search in this order: `hybrid_search` for an idea, `text_search` for an exact string or regex, `find_files` for a path. Then read with `symbol_context`, `file_outline` or `get_symbol_source` instead of opening whole files.
- Any printed location, such as `src/a.js:10-24`, can be passed as `symbol` to the next tool. Narrow a search with `path`, `kind` and `skip_tests`.
- Before editing, check `find_callers` and `impact_analysis`. After editing, run `changed_symbols` to see what changed and which callers still use something you removed.
- A `?` marks a call that matches by name only, so check it. If a note says files differ from the index, read those files directly. Files whose names suggest credentials are left out of every search.
- Activate an indexed project with `project_index` without asking. Ask the user before indexing a new project, and set `allow_large` only after they approve going over 10,000 files.
