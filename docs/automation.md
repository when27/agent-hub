# Work from other programs, events and notifications

Agent Hub can take work from outside a chat, start work at set times or after changes, and let another program know
when it is done. None of this is on until you set it up, and it all runs on this computer.

| Part | What it does | Needs |
| --- | --- | --- |
| [Work queue](#work-queue) | Keeps jobs that other programs, triggers or you hand in | nothing; `agent-hub serve` for jobs that name an agent |
| [Triggers](#triggers) | Hand in a job at set times, after file changes, after a branch moved, or by web hook | `agent-hub serve` |
| [Connections](#connections) | Let an agent call a program of yours, and send notifications | nothing |

While `agent-hub serve` is open, it runs the work queue and the triggers, alongside the [OpenAI-compatible
endpoint](openai-endpoint.md).

## Start with the computer

Triggers and jobs that name an agent run only while `agent-hub serve` is open. You can have it start when you log in:

```powershell
agent-hub serve autostart on --port 8791 --cwd C:\path\to\project
agent-hub serve autostart status [--json]
agent-hub serve autostart off
```

- `on` takes the same options as `serve` and starts it right away. Run it again with other options and `serve`
  restarts with those. With `--no-start` nothing starts or stops now, only at your next login.
- It says that `serve` is running only when it really answers. When another program uses the port, or `serve` can't
  start, it tells you so. If the entry itself can't be changed, you keep the one you had.
- The entry is for your user only and needs no administrator rights. Windows gets a shortcut in your Startup folder,
  macOS a LaunchAgent, and Linux a systemd user unit, or a `.desktop` file in `~/.config/autostart` when systemd
  isn't running for you (or in the folder that `XDG_CONFIG_HOME` names).
- An entry that you changed by hand, or that belongs to another Agent Hub folder, is left alone, and the message names
  the file. Has that other folder been deleted? Then the entry may be replaced.
- Output goes to `logs/serve.log` in the hub's folder. When it is larger than 1 MiB at the next start, the old file
  is kept as `logs/serve.log.1` and a new log begins.
- The API key stays in `local/openai-api.key`, never in the entry or its output. Secrets that web hooks and
  connections read from environment variables aren't stored in the entry either: a value set only in your shell
  won't be there at login, so set it as a user environment variable. `on` tells you the names it found.
- `off` removes this hub's entry and stops the `serve` that it started. It waits until that one has really ended, and
  it never stops a process that it can't recognise for sure.
- `status` shows whether `serve` starts at login, with which options, and where the log is. It also tells you when
  the entry is switched off in Task Manager or on your Mac, or when it points to a folder that is gone.
  `agent-hub doctor` gives the same warnings. Neither changes anything.

## Work queue

A job is a title, a source and a task text. There are two kinds:

- With an agent (`agent`): `agent-hub serve` asks that agent to do the job, at most two jobs at a time. The agent
  is always read-only, and it works in the folder that `serve` was started for. A job cannot choose a folder, skills
  or permissions.
- Without an agent: the job stays `open` until a chat or a person takes it.

### From a terminal

You can add, list, take and finish jobs from a terminal:

```powershell
agent-hub work add "Look for notes that are out of date" --title "Old notes"
agent-hub work add "Explain the build" --agent gemini
agent-hub work list
agent-hub work show ID
agent-hub work take            # the oldest open job
agent-hub work finish ID --answer "Done: ..."
agent-hub work clear           # remove finished jobs
```

Use `-` for the task or the answer when you want to read it from standard input.

### From another program

With `agent-hub serve` running, send the key as `Authorization: Bearer <key>`, as for the other addresses:

| Request | What it does |
| --- | --- |
| `POST /v1/work` | Hands in a job. Give `title`, `source` and `task`, plus any of `agent`, `model`, `effort`, `alibaba`, `role` or `timeoutSec` you need. Unknown fields are refused |
| `GET /v1/work?state=open&limit=50` | Lists jobs |
| `GET /v1/work/ID?wait=30` | Gets one job. With `wait`, the answer is held back for up to 55 seconds until the job is finished |
| `DELETE /v1/work/ID` | Cancels the job. A running agent is stopped |

### In a chat

To use the queue from a chat, set `"workQueue": { "enabled": true }` in `agents.config.json` and restart the app. The
chat then gets the tool `work` (`list`, `take`, `show`, `finish`, `release`). Helpers never get it. The chat sees the
task as text from another program, not as your own words.

### Good to know

- A job is in one of these states: `open`, `taken`, `queued`, `running`, `done`, `failed`, `cancelled`. If `serve`
  stops while a job is running, the job ends as `failed`, and nothing is ever started twice.
- If a chat takes a job and never finishes it, the job stays `taken`. `agent-hub work show ID` tells you who has it.
  Then `agent-hub work release ID --by NAME`, with that name, puts it back.
- The queue holds up to 200 unfinished jobs. While `serve` is open, it removes finished jobs after 7 days, or when
  there are more than 500.
- Jobs live in `local/work/` in the hub's folder. Their task and answer are kept in plain text. When a job is shown or
  taken, control characters are dropped from its text, so a job from another program cannot move the cursor or fake
  extra lines; the stored task stays as it was sent.

## Triggers

You can set up a trigger to hand in a job at a set time, after a file changes, after a branch moves, or from a web
hook. Here are some examples:

```powershell
agent-hub triggers add nightly --schedule "0 2 * * 1-5" --task "Look for failing notes" --agent gemini --catch-up
agent-hub triggers add review --files "src/**/*.js" --folder C:\code\game --task "Review these changes"
agent-hub triggers add moved --branch origin/main --folder C:\code\game --task "Summarize what is new"
agent-hub triggers add issue --webhook GITHUB_HOOK_SECRET --events issues --task "Suggest an answer"
agent-hub triggers list
agent-hub triggers test nightly
```

A trigger hands a job to the work queue, so the rules above still apply. With `--agent`, the job is answered
read-only. Without one, it waits for a chat. The text of the event (changed files, commit subjects, the content of a
web hook) follows your task as marked text from outside.

| Kind | Rules |
| --- | --- |
| `--schedule` | `every 30m`, `every 6h`, `every 2d`, or the five cron fields in local time. Add `--catch-up` to a cron schedule to [make up for missed times](#missed-times). An `every` schedule goes on from its last run |
| `--files` | Patterns with `*`, `**` and `?`, relative to `--folder`. It waits until nothing has changed for `--settle` seconds (5). A change made while its last job is unfinished does not start another one, so a job that changes files cannot start itself |
| `--branch` | Looks every 30 seconds and starts when the branch points to another commit. It never fetches: `origin/main` moves when you or another program fetch. A move during an unfinished job waits for that job |
| `--webhook` | `POST /hooks/NAME` on the port of `serve`. The value is the **name** of the environment variable that holds the secret |

Each trigger starts at most 30 jobs an hour, and never a second one while its last job is unfinished. Only one
`serve` per hub folder runs schedules and watches folders. Another one that is open answers web hooks and takes over
when the first one stops.

### Missed times

Your computer may be off at two in the morning. Normally that night is simply skipped. With `--catch-up`, the trigger hands in
one job the next time `serve` starts, however many times were missed, and the job says since when. If you change the schedule or
switch the trigger off and on again, it starts fresh. `triggers list` shows "(catch up missed times)" for these, and
`triggers test` doesn't count as a run.

### Web hooks

Web hooks let another program start a trigger by sending a request.

GitHub's `X-Hub-Signature-256` works out of the box: set the same secret there and in the environment variable. Other
programs can send `X-Agent-Hub-Timestamp` (a Unix or ISO time) and
`X-Agent-Hub-Signature: sha256=<HMAC of "timestamp.body">`, at most five minutes old. A wrong signature, an unknown
name and a switched-off trigger all get the same answer. A body may have 256 KiB, and the hub key is not needed.

Each request starts one job at most. If somebody sends a copy of it, nothing happens, also after a restart of `serve`. For
that, the hub keeps a short fingerprint of each signature in `local/triggers-seen.json`: of the last 10,000 requests from
GitHub, and for one hour of the others. If that file is damaged, web hooks are refused until you delete it, and the output of
`serve` names it.

So GitHub's **Redeliver** button does nothing for a delivery that already started a job. To try a trigger again, use
`agent-hub triggers test NAME`.

`serve` only listens on this computer. To receive web hooks from outside, run a tunnel program of your choice that
sends `/hooks/` to the port of `serve` and sets the `Host` header to `127.0.0.1:8791` (with the port of `serve`). Do
not open `/v1` to others.

## Connections

A connection is one program with a fixed address. Here is how you add and try one:

```powershell
agent-hub connections add tracker https://tracker.example.com/api --secret-header "Authorization=TRACKER_TOKEN" --secret-prefix "Bearer " --allow "GET /issues/**" --allow "POST /issues"
agent-hub connections call tracker GET /issues --query state=open
agent-hub connections add chat --url-env DISCORD_WEBHOOK --events work.done,work.failed --format discord
agent-hub connections test chat --send
```

- Requests: once at least one connection with an address exists, chats get the tool `app_request` after a restart.
  Helpers never get it. Without `--allow`, only `GET` and `HEAD` work. `*` stands for one part of a path, and `/**`
  for everything below it. Redirects are not followed. An address on the internet must use `https`. `http` works
  only for `localhost`, names that end in `.local`, and private addresses written as numbers.
- Secrets are read from environment variables when they are needed. The settings keep only the variable's name, and
  a value that looks like a key is refused.
- Notifications go to a secret web address in an environment variable (`--url-env`), as `json`, `slack` or
  `discord`. Events: `work.open`, `work.done`, `work.failed`, `trigger.fired`, or `*`. They hold the title, source
  and state of a job, never its task or answer. A failed message is tried three times.

## Files

These files live in the hub's folder: `local/work/`, `local/triggers.json`, `local/triggers-state.json`,
`local/triggers-seen.json` and `local/connections.json`. A mistake in one entry leaves out that entry, and `list` says why. A file that cannot be
read is never overwritten.
