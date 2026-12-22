# Configuration

Everything about how an agent is called lives in [agents.config.json](../agents.config.json). Restart the apps
after changing it.

Per agent:

| Key | Meaning |
| --- | --- |
| `enabled` | Whether the hub offers the tool |
| `title`, `description` | Shown in the tool list |
| `command`, `args` | The CLI and its arguments. Placeholders: `{mode}` (from `modeArgs`), `{session}` (from `sessionArgs` when resuming), `{model}` (from `modelArgs` when a model is set), `{effort}` (from `effortArgs` when an effort is set), `{prompt}`, `{hubRoot}`, and in `modeArgs` `{agySettings:edit}` / `{agySettings:read-only}` (expanded Antigravity settings files) |
| `modeArgs` | `edit` and `read` flags. An agent without a non-empty `read` cannot be called read-only |
| `sessionArgs`, `modelArgs`, `model` | How to resume a session, how to pick a model, and the default model. DeepSeek workers select `deepseek-flash` through ACP before setting effort. One-shot calls use the headless profile default. Keep both defaults and the [effort patches](../dsh/effort/) in sync. Since dsh has no one-shot model flag, DeepSeek has no `modelArgs`; `ask_deepseek` omits `model` for the native route and uses `provider` + `model` for a saved DSH route |
| `modelAliases` | Optional short `model` names mapped to full model IDs or `{ "id", "name" }`. Both MCP and CLI resolve them; other full IDs pass through unchanged (for example Claude's `opus` and `sonnet` pass through to the CLI unless pinned here). The MCP model field lists any configured aliases |
| `effortArgs`, `efforts`, `effort` | How to pass reasoning effort (`{effort}` is replaced; `args` must contain `{effort}`), the values callers may choose, and an optional default. Persistent workers use the same flags, except Codex's app-server, which gets effort on each turn, and DeepSeek's ACP worker, which sets the session's `reasoning_effort` option. DeepSeek offers `low`, `high` and `max`. One-shot calls add a patch from [dsh/effort/](../dsh/effort/) that sets both model and effort because a patch replaces the whole model config. Each effort level keeps its own conversation, as each model does: Codex stores effort in the thread, so resuming a high-effort thread without an effort would stay at high. Codex leaves out `ultra` (automatic delegation) and `persistent` (24-hour budget) on purpose; add them to `efforts` if you want them |
| `promptVia` | `stdin`, `stdin-json` (one JSON message from the `stdinJson` template) or `arg` (refused on Windows past the command-line limit) |
| `alibaba` | A block of overrides (`model`, `args`, `effortArgs`, `efforts`) laid over the agent when a call passes `alibaba: true`. Only `deepseek` has one. `{dshRoute:<model>}` and `{dshRoute:<model>:{effort}}` in `args` and `effortArgs` expand to a generated patch layer for that Alibaba model and effort |
| `dynamicRoutes` | `true` lets `provider` + `model` (optional `profile`) select a safe saved DSH `llm-pi-ai` provider/model pair. Only `deepseek` has it. Saved routes always run one-shot with generated hash-named layers; native DeepSeek stays pooled |
| `oneShot` | `true` never uses a persistent worker for this agent (`qwen`, `glm` and the Alibaba route) |
| `defaultPanel` | `false` leaves the agent out of the default `ask_panel`; it still joins when named |
| `subHelper` | Optional `{ "model": "...", "effort": "..." }` (one or both keys): a helper of this agent may hand one broad search to a cheaper read-only call of the same agent. The shipped configuration sets it for `antigravity` only. See [Sub-helper searches](#sub-helper-searches) |
| `responseFormat` | How to read the reply and which worker protocol to use: `claude`, `agy`, `codex` or `dsh` |
| `promptNote` | Extra text put before every prompt to this agent: a string, or `{ "edit": …, "read": … }` per mode |
| `notes` | For people reading the config |
| `provider`, `monthlyUsd` | The Gemini reader only |

The DeepSeek agents pass `dsh/lean.patch.yml` after `dsh/headless.patch.yml` to turn off DSH tools that helpers never
used (the entries `tool-workflow`, `tool-subagent`, `tool-subagent-fork`, `tool-subagent-control`, `tool-goal` and
`mcp-resources`). To turn them back on, remove the `--patch` and `{hubRoot}/dsh/lean.patch.yml` pair from that agent's
`args` in `agents.config.json` and restart. The hub follows that switch when it builds arguments itself, including
saved DSH routes and ACP workers.

Top level:

| Key | Default | Meaning |
| --- | --- | --- |
| `includeSharedSkills` | true in this checkout | Include the core rules, the index and preloaded skill text in helper prompts. If false or absent, the hub rejects explicit skill selections, omits the shared block, ignores `helperSkills`, and keeps skill hooks quiet (compaction hooks still re-inject the workspace tools guide when an assigned workspace root is present). |
| `helperSkills` | `{"edit":["programming-principles"],"read":[]}` | Skills [preloaded](skills.md#skills-for-delegated-helpers) for every CLI helper in that mode, on top of the caller's picks. Not used for the Gemini reader. |
| `helperTools` | `["hybrid_search","text_search","find_files","get_symbol_source","find_callers"]` | Lookup tools registered on a helper's skills-only connection. Use `"all"` to give helpers all 16 lookup tools again. `get_skills` is always included and is not part of this list. An invalid value is refused before a helper starts; a broken config falls back to this default on the helper server. |
| `jobs` | `find`, `implement`, `small-edit`, `second-opinion` in this checkout | Helper choices by job when the user names no helper, shown in main-agent instructions, hooks and `list_agents`. Without the setting no table is shown. A named helper wins and the table is advice only. See [Helper jobs](#helper-jobs). |
| `readOnlyFallback`, `editFallback` | absent (off) | Other agents to ask when one is unavailable, for read-only and for editing calls. See [Fallback agents](#fallback-agents) |
| `workQueue` | `{"enabled":false}` in this checkout | `true` gives chats the `work` tool for the [work queue](automation.md#work-queue). `agent-hub work` and `agent-hub serve` work without it |
| `maxDepth` | 2 | Hops before calls are refused (nested MCP connections are skills-only; this limits CLI chains) |
| `maxInFlight` | 3 | Calls running at once on the machine. The shipped `agents.config.json` sets `6` to accommodate 6 parallel workers; `3` is the fallback when the setting is omitted |
| `defaultTimeoutSec` | 600 | Per-call timeout when a call omits `timeout_sec`. MCP `ask_*` and `ask_panel` accept `timeout_sec` up to 5400 seconds |
| `maxOutputChars` | 60000 | Longer answers are cut |
| `editLocks` | true | One editor per folder |
| `approvalGates` | absent (editing calls allowed as before) | Optional policy for editing calls: who may edit (`edit`), and whether a helper may delete files (`delete`), use the network (`network`) or contact Git servers (`push`). See [Approval gates](#approval-gates) |
| `preamble` | | Put before every prompt: who is asking, and that nobody can answer follow-ups |
| `readOnlyNote` | | Added to read-only prompts |
| `sessions` | 20 idle min, 90 min, 12 calls | When conversations rotate (`maxCalls` 0 turns reuse off) |
| `workers` | on, 10 idle min, 4 workers | Persistent workers per MCP server |
| `panel.concurrency` | `maxInFlight` | Panel members running at once |
| `harnessHub` | `{"enabled":true,"renderer":"auto"}` in this checkout | The [Harness Hub window](agents.md#harness-hub). Without the setting it is off. A mistake only turns the window off, and `list_agents` says what is wrong. `renderer` defaults to `auto` and affects the window only when the [runtime variant](#runtime-variant) is `auto`: `auto` and `native` prefer the [native window](development.md#native-window) and fall back to the browser when it is missing or cannot start; `browser` uses the browser. Everything else about the window is chosen in its own settings and kept in `local/harness-hub.json`; `preset` and the role overrides below live there. |

Environment variables:

| Variable | Set by | Meaning |
| --- | --- | --- |
| `AGENT_HUB_CALLER` | each app's registration | Which agent this hub belongs to, so it isn't offered itself |
| `AGENT_HUB_DEPTH` | the hub, for helpers | How many hops deep this hub is |
| `AGENT_HUB_SCOPE`, `AGENT_HUB_PARENT_CALL` | the hub, for helpers | Conversation scope and the call that started the helper |
| `AGENT_HUB_READ_ONLY` | the hub, for helpers | `1` when the helper was started read-only |
| `AGENT_HUB_EDIT_TOKEN` | the hub, for helpers | Edit-lock tokens of the editing calls above |
| `AGENT_HUB_WORKSPACE_ROOT` | the hub, for helpers | Canonical folder assigned to that helper call; scopes its [workspace lookup tools](project-search.md). Honored only at depth above zero, never as a tool argument |
| `AGENT_HUB_SUB_HELPER` | the hub, for helpers | Internal signal for [sub-helper searches](#sub-helper-searches): the agent's name when the feature is on for this call, otherwise empty. Not a tool input |
| `AGENT_HUB_PROJECTS_DIR` | Antigravity and DeepSeek registrations, optional for Codex | Absolute path to use as the startup folder when the app starts the hub outside it. Also the default folder for helpers. Ignored at depth above zero |
| `AGENT_HUB_CONFIG` | you; forwarded to helpers | Use another config file |
| `AGENT_HUB_STATE_DIR` | you, tests | Keep `logs/`, `run/` (including the Harness Hub restart snapshot), `locks/`, `local/indexes/`, `local/runtime-mode.json` and generated `local/dsh/` route patches somewhere else |
| `AGENT_HUB_LOCAL_EMBEDDINGS` | you | Set to `1` to opt into local neural embeddings on project index activate/refresh |
| `AGENT_HUB_PROGRESS_MS` | you, smoke test | Progress interval (at least 250) |
| `AGENT_HUB_WINDOW` | you, tests | `0` turns the [Harness Hub window](agents.md#harness-hub) off for the apps and commands started with it, whatever the setting says |
| `AGENT_HUB_WINDOW_BROWSER` | you, tests | Full path of the browser to use for the Harness Hub window instead of the one the hub finds. It must accept Chromium's options |
| `AGENT_HUB_NATIVE` | you, tests | `0` always turns the [native files](development.md#native-files) off, whatever the saved variant says: the hub searches with JavaScript, opens the Harness Hub window in a browser, and the installer does not download them. In tests, `1` makes the tests of the search addon fail instead of skip when it is missing |
| `AGENT_HUB_NATIVE_SEARCH`, `AGENT_HUB_NATIVE_UI` | you, tests | Full path of the search addon or window program to use instead of the installed one. An explicit path wins for that component over the saved runtime variant; an unusable path falls back to JavaScript or the browser |
| `WGPU_BACKEND` | you | Graphics interface of the native window, for example `vulkan`, `dx12`, `metal` or `gl`. Without it the window on Windows tries Vulkan, then Direct3D 12, then OpenGL |
| `AGENT_HUB_TRACE` | you, debugging | Append every line helpers print to this file. It holds raw output, file contents included; keep it private. Not passed to helpers |
| `AGENT_HUB_NODE_ARCHIVE` | you, launchers | Path to a local copy of the official Node.js archive for offline installation. The same SHA-256 check applies |
| `AGENT_HUB_PAYLOAD_ARCHIVE` | you, `install.ps1` | Path to a local copy of `AgentHub-Windows.tar.gz` from the same release, for offline installation with PowerShell. The same SHA-256 check applies |
| `AGENT_HUB_NATIVE_ARCHIVE` | you, installer | Path to a local copy of the `agent-hub-native-<system>.tar.gz` file from the same release, for offline installation. The same checksum check applies |
| `AGENT_HUB_NODE` | you, launchers, tests | Path or command for a Node.js 24+ executable to use instead of the private runtime. `install.ps1` itself always runs the private runtime. If it points outside `~/.agent-hub/runtime`, the terminal command runs that Node |
| `AGENT_HUB_ROOT` | you, launchers, tests | Path to a developer checkout. The launcher runs that checkout in checkout mode instead of installing the app |
| `DSH_HOME` | you, tests | DeepSeek Harness home folder; defaults to `~/.dsh`. The hub reads `profiles/desktop/cordis.patch.yml` and `profiles/headless/cordis.patch.yml` there |

## Approval gates

The optional top-level `approvalGates` setting adds allow / confirm / deny gates to editing calls. It lives in
`agents.config.json` and is trusted local configuration; restart apps after changing it.

```json
"approvalGates": {
  "edit": {
    "default": "confirm",
    "roles": { "implementor": "allow", "test-writer": "confirm", "debloater": "deny" }
  },
  "delete": "deny",
  "network": "confirm",
  "push": "deny"
}
```

- **Gated calls.** Only editing calls are gated: a call counts as editing whenever it is not read-only (`read_only`
  not `true`, including an omitted flag, and not inherited read-only). Read-only calls, panel members and Gemini API
  calls are never gated, even when the policy is invalid. When `approvalGates` is absent, editing calls run as
  before.
- **Values and roles.** `default` and each `roles` entry accept only `allow`, `confirm` or `deny`. A missing
  `default` means `allow`. A missing `roles` means no role-specific entries. Role keys must be canonical roles:
  `reader`, `planner`, `implementor`, `auditor`, `test-writer` or `debloater`.
- **Tighten-only.** The effective decision is the stricter of the default and the matching role entry
  (`allow` < `confirm` < `deny`). A role entry can tighten the default but never loosen it. A role value the caller
  supplies that is not a canonical role is ignored and the hub infers the role as usual.
- **Invalid policy fails closed.** Any unknown key anywhere in `approvalGates`, an unknown role, a wrong shape or a
  value outside the three decisions invalidates the whole setting. Editing calls are then denied with
  `invalid_policy` until it is fixed; read-only and API calls are unaffected.
- **Confirm.** `confirm` needs approval from the trusted local CLI host: run `agent-hub ask` (or
  `node bin/hub.js ask`) and answer `y` or `yes` at the interactive terminal prompt. MCP calls, background jobs,
  helpers and non-interactive CLI sessions (pipes or redirected stdin/stdout/stderr) cannot approve; they are refused
  immediately with `approval_required` and nothing waits. Approval can never come from MCP arguments, prompts,
  imported presets or handoffs.
- **Single actions.** `delete`, `network` and `push` take the same three values and apply to every editing call. The
  helper still runs; the hub takes the means away before it starts and tells it so:

  | Gate | What the helper loses | Agents |
  | --- | --- | --- |
  | `delete` | The shell and every tool that can delete files | Claude, DeepSeek, Qwen, GLM, Antigravity. A Codex call is refused, because Codex cannot work without its shell |
  | `network` | Web tools and the shell. Codex keeps its shell in a sandbox without network | All |
  | `push` | Git contact with any server: push, and also fetch, pull and clone | All |

  With `delete` or `network` on `deny`, most helpers cannot run your tests, so run them yourself. `confirm` asks you in
  the terminal; calls from a chat cannot ask, so there it works like `deny`. An invalid setting blocks editing calls
  altogether, and a call is refused when your own `args` or `modeArgs` for that agent set the same things, such as
  Codex's `-c sandbox_workspace_write.network_access=true`.
- **A guard rail, not a sandbox.** The gates stop a helper that follows its tools, not a program that is out to get
  around them. MCP servers that you added to Codex or Antigravity stay available. With `push` alone the
  helper keeps its shell, and a script can still reach the network in another way.

Preview the decision with `agent-hub ask <agent> "<task>" --dry-run --json`; it reports `policy.decision`,
`requiresApproval` and `ready`, and exits 1 when the call is not ready. See [Approval gates](agents.md#approval-gates)
for the runtime behavior.

## Sub-helper searches

The optional per-agent `subHelper` setting lets a helper of that agent hand one broad search to a cheaper
read-only call of the same agent through `delegate_search`. The shipped configuration sets it for Antigravity only.
Remove the line and restart your apps to turn it off:

```json
"antigravity": {
  "subHelper": { "model": "gemini-helium-low", "effort": "low" }
}
```

Only `model` and `effort` are allowed, and at least one is needed. `model` requires a non-empty `modelArgs` and
`{model}` in `args`; `effort` must be one of the agent's `efforts` (with non-empty `effortArgs` and `{effort}` in
`args`), and the agent must support read-only mode. The tool appears only on a connection whose `AGENT_HUB_CALLER` is
that same agent and only when the agent is enabled. The Gemini API reader and DSH agents (`responseFormat: "dsh"`,
which have their own subagent tool) cannot use it. A mistake turns only the feature off; the main call still works
and `list_agents` reports the problem. The helper server reads the model and effort from this config file and checks
the setting again; `AGENT_HUB_SUB_HELPER` only names the agent for a depth-zero helper call and is always emptied for
every other call. A whitespace-only question is refused without using one of the five calls. See
[Sub-helper searches](agents.md#sub-helper-searches) for the tool limits.

## Fallback agents

When an agent's usage limit is reached, its service is overloaded, or it is not signed in, installed or enabled, the
call normally fails with that reason. Two settings name other agents to ask instead:

```json
"readOnlyFallback": {
  "antigravity": [{ "agent": "codex", "effort": "high" }, { "agent": "deepseek", "alibaba": true }]
},
"editFallback": {
  "codex": [{ "agent": "deepseek", "alibaba": true }]
}
```

- Both are off until you add them, because every agent has its own provider, plan and costs: your question and the files
  the agent reads go to that provider too.
- Each agent has a list of at most three, tried in order. An entry takes `agent` and optionally `model`, `effort`,
  `alibaba`, `provider` and `profile`, as in the [preset roles](#harness-hub-settings). The first call's own model and
  effort are not passed on.
- The answer starts with `[agent-hub fallback]` and names the agent that gave it and why. When nobody can answer, the
  error names each one tried. The list also ends at the first agent that fails for another reason, such as a time-out.
- **Editing calls** move only when the first agent certainly did nothing: it was not started, or it stopped with one of
  the reasons above before it used a tool. A call that went on in an earlier conversation does not move either, because
  the other agent has not seen it. For a question, the answer says so. After its first tool call, or when its output cannot be read, the call fails
  as usual, so that two agents never mix their changes. A yes that you typed at the terminal counts for the first agent
  only, so a call that needed one does not move.
- They cover `ask_<agent>`, `agent-hub ask` and the [endpoint](openai-endpoint.md). Panels, calls that continue a
  `session_id`, time-outs and other errors do not move. Each agent gets the full `timeout_sec`.
- `list_agents` shows the fallbacks, or what is wrong with a setting. `doctor` reports a wrong one, which is not used.

## Helper jobs

When the user wants a helper but names none, the main agent can pick by the optional `jobs` table in
`agents.config.json`. A helper the user names always wins. The table never gives permission to call a helper and
never refuses a call: a mistake in it only hides the guide, and `list_agents` says what is wrong.

```json
"jobs": {
  "find": { "use": "Find or explain code", "agent": "gemini" },
  "implement": { "use": "Write or change code", "agent": "deepseek", "alibaba": true, "effort": "max" }
}
```

Each job needs `use` (one line, 1 to 100 characters) and `agent` (an agent in `agents.config.json`). Optional
fields are `model`, `effort`, `alibaba` and `readOnly`; any other key is a mistake. `effort` must be one the agent
offers on the chosen route (the Alibaba list when `alibaba` is true), `alibaba` needs an `alibaba` block, `model`
needs `modelArgs` (or one of the Gemini reader's allowed models), and `readOnly` needs a read-only mode. The Gemini
reader accepts `readOnly` but its guide omits it because `ask_gemini` has no such argument.

Names are lowercase letters, digits or hyphens, starting with a letter, up to 30 characters. The table has at most
6 jobs, and the guide with every job listed must be at most 700 characters. Jobs for disabled agents are allowed
but not shown. The caller's own agent is left out in full connections, `list_agents`, DeepSeek's context and
Antigravity's hooks; Claude Code and Codex hooks do not know the caller and may list its own agent (the guide
header tells the agent to skip a job whose tool it does not have). `list_agents` also leaves out programs that are
not installed. The guide appears in full connections' MCP instructions, in main-agent lifecycle context and at the
end of `list_agents`. Helpers never see it. Restart apps after changing `agents.config.json`.

The shipped `implement` and `small-edit` jobs use the Alibaba route. Without a saved Alibaba key the call fails with
`MISSING_CREDENTIAL` and a message naming `ALIBABA_DEEPSEEK_API_KEY`; change those two jobs if you do not use Alibaba.

## Harness Hub settings

The [Harness Hub window](agents.md#harness-hub) keeps its page settings in `local/harness-hub.json` (or under
`AGENT_HUB_STATE_DIR` when set). `preset` is the [Operation Preset](pipeline.md#operation-presets) orchestration scale:
`null` by default (unset), `"low"`, `"medium"` or `"high"`. Any other value is ignored. No preset is chosen until the
user picks one in the window or with `pipeline {"action":"set_preset"}`. This is not thinking effort; each model's
`effort` setting stays separate. See [Pipeline and operation presets](pipeline.md).

`canvasSources` holds the [canvas tabs](agents.md#harness-hub) that are on: `"all"` (default), `"mcp"`, `"foreign"`,
`"unknown"`, or two of them joined in that order, such as `"mcp+unknown"`.

The same file holds the Preset Role Models: `presetWorker`, `presetReader`, `presetAuditor`, `presetTestWriter`,
`presetDebloater`, `presetArchitect`, `presetOrchestrator`, `presetCompiler`, `presetBillboardGlm`,
`presetBillboardQwen`, `presetBillboardOpus` and `presetBillboardNeon`. Each is `null` (use the preset default) or an object with `agent` plus optional `model`,
`effort`, `alibaba`, `provider`, `profile` (`desktop` or `headless`) and `label`. `alibaba: true` cannot be combined
with `provider`, `model` or `profile`; `profile` requires `provider` and `model`. `presetReader` is the dedicated
read-only Reader selection, and the four `presetBillboard*` keys override the corresponding High Blind Billboard slots,
including for `ask_panel` with `blind_billboard: true`. An invalid saved value is ignored and treated as unset. The
window's per-role **Reset** and **Reset all** actions clear them to `null`, and `pipeline {"action":"set_preset"}` can
set or reset them too.

`presetTestWriter` and `presetDebloater` configure the optional Test Writer and the Debloater that runs after the
auditor in every preset. Their defaults
are DeepSeek Alibaba (`alibaba: true`), effort `high` for Test Writer and effort `low` for Debloater; Debloater is
marked read-only. `test-writer` follows a `presetWorker` override unless `presetTestWriter` is set separately. These
routes are advisory: an `ask_<agent>` call still uses its explicit `model`, `alibaba` and `effort` arguments, and its
`read_only` argument still decides whether it may edit.

## Runtime variant

The manager's **Runtime variant** selector and `agent-hub variant auto|js|rust` choose how new hub processes open
the Harness Hub window and search project files. The choice is saved in `local/runtime-mode.json` under the hub
state directory (or `AGENT_HUB_STATE_DIR`), with mode `auto` by default; a missing, unreadable or invalid file means
`auto`. Save a new value, then restart open agent apps and the Harness Hub window so they load it.

- `auto` uses the native components when they are installed and usable, otherwise the browser window and JavaScript
  search. `harnessHub.renderer` (`auto`, `native` or `browser`) can still force the browser window in this mode.
- `js` uses the browser window and JavaScript search.
- `rust` requests the native window and native search. A component that is missing, unusable or unsupported falls back
  to the browser or JavaScript independently.

Precedence for each component, highest first:

1. `AGENT_HUB_NATIVE=0` always forces JavaScript search and the browser window.
2. An explicit `AGENT_HUB_NATIVE_SEARCH` or `AGENT_HUB_NATIVE_UI` path wins for that component (a developer/test
   override); if it is unusable, that component falls back to JavaScript or the browser.
3. The saved `js` or `rust` variant.
4. For the window only, `harnessHub.renderer` in `agents.config.json`.
5. `auto` fallback when the native files are unavailable.

The manager shows the requested variant, the effective window and search components, and why a fallback or
environment override applied. The same information is in the manager's `status` answer under `runtimeMode`.

## DeepSeek Harness model discovery

The hub reads `profiles/desktop/cordis.patch.yml` and `profiles/headless/cordis.patch.yml` under
`DSH_HOME` (default `~/.dsh`). Use an absolute path for a custom home. Each DSH listing reads these files
again, independently of the working project. The same files are reread on every `ask_deepseek` call that
passes `provider` and `model`, so a newly saved provider or model becomes callable without code changes.

The hub accepts only safe literal `config.providers` entries from `llm-pi-ai` patches matching
[`dsh/alibaba.patch.yml`](../dsh/alibaba.patch.yml): `apiKeyEnv` as an environment variable name reference,
`api`, `baseURL` that is either HTTPS or loopback HTTP (`localhost`, `127.x.x.x` or `::1`), and models with
`id`, optional `name` and `reasoningEfforts`. The hub preserves context and output limits, text and image
input settings, and provider defaults for those fields. It accepts a provider display name. Settings that
require extra headers, inline keys, YAML tags, aliases or unsupported fields cannot be routed. Where the
reader can extract literal IDs, it labels unsupported entries as discovery only. No secret value, endpoint URL or raw YAML error is
returned by discovery or route resolution, and the request cannot supply a URL, path or secret.

`list_models` reports provider IDs and model IDs with declared reasoning levels only; it omits endpoint URLs
and authentication settings. Providers with an empty `models` list still appear as a saved provider, but a
saved route requires an explicit model. `ask_deepseek` resolves the pair across both profiles on every call. When
the same provider and model appear in both profiles, pass `profile: "desktop"` or `profile: "headless"`;
missing, malformed, ambiguous or unsafe profiles and pairs are refused rather than falling back to native
DeepSeek. The selected model's declared `reasoningEfforts` keys are the only accepted efforts.

Saved route calls build their own generated patch layers under `local/dsh/` (or under
`AGENT_HUB_STATE_DIR` when set). Filenames are content hashes only, values are safely serialized, and only the
selected safe provider and model are copied; desktop patches are never passed to dsh wholesale. These calls
always run one-shot with the headless profile, preserve read-only, skills and edit-lock behavior, and include
the endpoint identity (profile, provider, credential reference, API and base URL) in their conversation key.

Missing patches are normal. If a patch is malformed, unreadable or larger than 4 MiB, that profile is flagged
as unavailable. The reader skips disabled entries and does not execute YAML expressions, resolve aliases or
load plugins. It cannot enumerate models supplied only at runtime. Native DeepSeek, `alibaba: true`,
`ask_qwen` and `ask_glm` keep their existing routes. See
[the model guide](agents.md#finding-models-saved-in-deepseek-harness).
