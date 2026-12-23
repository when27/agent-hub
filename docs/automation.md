# Work from other programs, events and notifications

Agent Hub can take work from outside a chat, start it at set times or after changes, and tell another program when it is
done. Everything here is off until you set it up, and everything runs on this computer.

| Part | What it does | Needs |
| --- | --- | --- |
| [Work queue](#work-queue) | Keeps jobs that other programs, triggers or you hand in | nothing; `agent-hub serve` for jobs that name an agent |
| [Triggers](#triggers) | Hand in a job at set times, after file changes, after a branch moved, or by web hook | `agent-hub serve` |
| [Connections](#connections) | Let an agent call a program of yours, and send notifications | nothing |

`agent-hub serve` runs the queue and the triggers for as long as it is open, beside the
[OpenAI-compatible endpoint](openai-endpoint.md).

## Work queue

A job is a title, a source and a task text. There are two kinds:

- **With an agent** (`agent`): `agent-hub serve` asks that agent, at most two jobs at a time. The agent is always
  read-only and works in the folder that `serve` was started for. A job cannot choose a folder, skills or permissions.
- **Without an agent**: the job stays `open` until a chat or a person takes it.

### From a terminal

```powershell
agent-hub work add "Look for notes that are out of date" --title "Old notes"
agent-hub work add "Explain the build" --agent gemini
agent-hub work list
agent-hub work show ID
agent-hub work take            # the oldest open job
agent-hub work finish ID --answer "Done: ..."
agent-hub work clear           # remove finished jobs
```

Use `-` as the task or the answer to read it from standard input.

### From another program

With `agent-hub serve` running, send the key as `Authorization: Bearer <key>`, as for the other addresses:

| Request | What it does |
| --- | --- |
| `POST /v1/work` | Hands in a job: `title`, `source`, `task`, and optionally `agent`, `model`, `effort`, `alibaba`, `role`, `timeoutSec`. Unknown fields are refused |
| `GET /v1/work?state=open&limit=50` | Lists jobs |
| `GET /v1/work/ID?wait=30` | One job. `wait` holds the answer back for up to 55 seconds until the job is finished |
| `DELETE /v1/work/ID` | Cancels it. A running agent is stopped |

### In a chat

Set `"workQueue": { "enabled": true }` in `agents.config.json` and restart the app. The chat then has the tool `work`
(`list`, `take`, `show`, `finish`, `release`). Helpers never get it. The task is shown to the chat as text from another
program, not as your own words.

### Good to know

- States: `open`, `taken`, `queued`, `running`, `done`, `failed`, `cancelled`. A job that was running when `serve`
  stopped ends as `failed`, and nothing is started twice.
- A job that a chat took and never finished stays `taken`. `agent-hub work show ID` names who has it, and
  `agent-hub work release ID --by NAME` with that name puts it back.
- Up to 200 unfinished jobs. While `serve` is open it removes finished ones after 7 days, or when there are more than 500.
- Jobs are kept in `local/work/` in the hub's folder, with their task and answer in plain text.

## Triggers

```powershell
agent-hub triggers add nightly --schedule "0 2 * * 1-5" --task "Look for failing notes" --agent gemini
agent-hub triggers add review --files "src/**/*.js" --folder C:\code\game --task "Review these changes"
agent-hub triggers add moved --branch origin/main --folder C:\code\game --task "Summarize what is new"
agent-hub triggers add issue --webhook GITHUB_HOOK_SECRET --events issues --task "Suggest an answer"
agent-hub triggers list
agent-hub triggers test nightly
```

A trigger hands a job to the work queue, so the rules above apply: with `--agent` it is answered read-only, without one
it waits for a chat. The text of the event (changed files, commit subjects, the content of a web hook) follows your task
as marked text from outside.

| Kind | Rules |
| --- | --- |
| `--schedule` | `every 30m`, `every 6h`, `every 2d`, or the five cron fields in local time. Times that passed while `serve` was closed are not made up for; an `every` schedule goes on from its last run |
| `--files` | Patterns with `*`, `**` and `?`, relative to `--folder`. It waits until nothing has changed for `--settle` seconds (5). Changes made while its last job is unfinished do not start another one, so a job that changes files cannot start itself |
| `--branch` | Looks every 30 seconds and starts when the branch points to another commit. It never fetches: `origin/main` moves when you or another program fetch. A move during an unfinished job waits for that job |
| `--webhook` | `POST /hooks/NAME` on the port of `serve`. The value is the **name** of the environment variable with the secret |

Every trigger starts at most 30 jobs an hour and never a second one while its last is unfinished. Only one `serve` per
hub folder runs schedules and watches folders; another one that is open answers web hooks and takes over when the first
one stops.

### Web hooks

GitHub's `X-Hub-Signature-256` works as it is: set the same secret there and in the environment variable. Other programs
can send `X-Agent-Hub-Timestamp` (Unix or ISO time) and `X-Agent-Hub-Signature: sha256=<HMAC of "timestamp.body">`, at most five
minutes old. A wrong signature, an unknown name and a switched-off trigger give the same answer. The same request is
accepted once per hour, a body may have 256 KiB, and the hub key is not needed.

`serve` listens on this computer only. To receive web hooks from outside, run a tunnel program of your choice that sends
`/hooks/` to the port of `serve` and sets the `Host` header to `127.0.0.1:8791` (with the port of `serve`). Do not open `/v1` to others.

## Connections

A connection is one program with a fixed address.

```powershell
agent-hub connections add tracker https://tracker.example.com/api --secret-header "Authorization=TRACKER_TOKEN" --secret-prefix "Bearer " --allow "GET /issues/**" --allow "POST /issues"
agent-hub connections call tracker GET /issues --query state=open
agent-hub connections add chat --url-env DISCORD_WEBHOOK --events work.done,work.failed --format discord
agent-hub connections test chat --send
```

- **Requests.** When at least one connection with an address exists, chats get the tool `app_request` after a restart.
  Helpers never get it. Without `--allow` only `GET` and `HEAD` work. `*` stands for one part of a path and `/**` for
  everything below. Redirects are not followed. An address on the internet must use `https`. `http` works only for
  `localhost`, names that end in `.local`, and private addresses written as numbers.
- **Secrets** are read from environment variables when they are needed. The settings keep only the variable's name, and
  a value that looks like a key is refused.
- **Notifications** go to a secret web address in an environment variable (`--url-env`), as `json`, `slack` or
  `discord`. Events: `work.open`, `work.done`, `work.failed`, `trigger.fired`, or `*`. They hold the title, source and
  state of a job, never its task or answer. A failed message is tried three times.

## Files

`local/work/`, `local/triggers.json`, `local/triggers-state.json` and `local/connections.json` in the hub's
folder. A mistake in one entry leaves out that entry and `list` says why; a file that cannot be read is never overwritten.
