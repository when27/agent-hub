# History, replay and undo

The hub can keep every helper call: what was asked, with which settings, what came back, and what it changed. This is
**off until you turn it on**, because it then stores questions, answers and copies of project files on this computer.

```powershell
agent-hub history on
agent-hub history list --here
agent-hub history show ID
agent-hub history compare ID ID
agent-hub history replay ID --agent codex
agent-hub history undo ID --dry-run
agent-hub history undo ID --apply
agent-hub history off
```

You only need the first four or more characters of an ID.

| Command | What it does |
| --- | --- |
| `list` | The newest calls. With `--tree`, you see helpers below the call that started them. `--here` shows only this folder |
| `show` | The settings, the question, the answer, what the agent did, and the files that changed |
| `compare` | The settings, status, how long each took, the length of the answer, and the findings and changed files of two calls side by side, with the differences |
| `replay` | Asks the same question again in the same folder, with other settings if you name them. An editing call is repeated read-only unless you add `--edit` |
| `undo` | Puts the files of an editing call back. `--dry-run` shows the plan, and `--apply` does it |
| `remove` | Deletes one call, or everything with `--all`. While a helper is running, copies of files from the last two hours stay a little longer, because it may need them |

## What undo can and cannot do

Before an editing call, the hub copies the files of its folder, and afterwards it notes what is different.

- It restores changed and deleted files and removes new ones, but only files that still look as the call left them. A
  file that changed since is left alone and named. `--force` restores it too.
- **It cannot tell who changed a file.** What you or another program changed in the folder while the call was running
  is undone as well. Read the dry run first.
- `--apply` counts as an edit: it is refused while a helper edits that folder, and the other way round.
- Files that Git ignores, files that look like credentials, files over 5 MB and links are not copied. Commits, changes
  outside the folder, databases and anything sent over the network cannot be undone.
- A folder with more than 20,000 files or 500 MB gets no copy: the call runs as usual and `show` says why.
- The first editing call in a large folder takes longer, since every file is read once. Later calls read only what
  changed. `agent-hub history on --no-checkpoints` keeps the calls without copying files.

## Storage

Everything is in `local/history/` in the hub's folder. The oldest calls go when there are more than 200 or they need
more than 500 MB. Those limits are `maxRuns` and `maxMegabytes` in `local/history/settings.json`. The hub checks at
most every ten minutes, so there can be a few more for a while. Values that look like keys are masked before saving.
That is a guess, so do not count on it. Calls of a blind billboard review are never kept, and a problem with the
history never stops a call.

`local/history/cache/` remembers the names, sizes, times and hashes of the files in each folder, so that the next call
has less to copy. The list of a folder goes when no stored call is from there, and `remove --all` deletes all of them.
