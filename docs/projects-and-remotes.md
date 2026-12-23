# Several projects and other computers

## Workspaces

A workspace is a project folder with settings of its own. They apply to every call whose folder lies in it, whoever
makes the call, and to nothing else.

```powershell
agent-hub workspaces add game C:\code\game
agent-hub workspaces set game agents.deepseek.effort '"high"'
agent-hub workspaces set game approvalGates.edit.default '"confirm"'
agent-hub workspaces show game
agent-hub workspaces which C:\code\game\src
agent-hub ask deepseek "Explain the save format" --workspace game --read-only
agent-hub workspaces run game,tools gemini "Which licenses do the dependencies have?"
```

| Setting | What it does here |
| --- | --- |
| `agents.NAME.model`, `agents.NAME.effort` | A different default for this folder. If a call names a model or effort, that still wins |
| `agents.NAME.enabled` | Only `false`: a workspace can switch an agent off, not on |
| `approvalGates` | Joined with the hub's settings. The stricter value counts, so a workspace can only add limits |
| `helperSkills`, `helperTools`, `defaultTimeoutSec`, `readOnlyFallback`, `editFallback` | Replace the hub's value |
| `jobs` | Joined with the hub's [helper jobs](configuration.md#helper-jobs). `null` removes a job |

- When one folder lies inside another, the innermost workspace counts.
- `workspaces run` asks one agent the same question in several projects and prints the answers side by side. It is
  read-only unless you add `--edit`. With `--edit`, each project has its own edit lock and approval gate.
- `list_agents` tells a chat which workspaces exist and which one it is in.
- `local/workspaces.json` can hold limits, so **calls are refused while the file cannot be read**. `workspaces list`
  says what is wrong.
- The preset and its roles are the same for all folders. `pipeline preflight` checks them with the hub's settings.

## Remotes

A remote is an Agent Hub that runs on another computer, in WSL or in a container. This hub starts `agent-hub ask`
there and prints the answer. Nothing is opened to the network, and the agents, sign-ins and settings are those of the
other side.

```powershell
agent-hub remotes add build --ssh me@build-server --folder /srv/game
agent-hub remotes add linux --wsl Ubuntu --folder /home/me/game
agent-hub remotes add box --docker game-dev --folder /work
agent-hub remotes test build
agent-hub remotes ask build codex "Why does the build fail here?"
```

- Before you start, install Agent Hub and sign in to the agents on the other side. For `ssh`, connect once by hand:
  the host key must be known, and the login must work with a key, because nobody can type a password here. If
  `agent-hub` is not on the PATH there, give the full path with `--command`.
- Git Bash on Windows turns `/srv/game` into a Windows path. Use PowerShell, or put `MSYS_NO_PATHCONV=1` in front.
- Calls are read-only unless you add `--edit`. An editing call needs a yes from both sides: this hub's
  [approval gates](configuration.md#approval-gates), where a call without `--role` counts as `implementor`, and the
  gates over there. When `delete`, `network` or `push` is limited here, `--edit` is refused, because this hub cannot
  make sure of that on another computer.
- The question goes over standard input, never on a command line. No variables of this computer's hub are sent along.
- After a time limit or Ctrl+C, the work on the other side may still go on. The message says so.
- Remotes are for you at a terminal and for scripts. Chats have no tool for them, and helpers may not use the command.
