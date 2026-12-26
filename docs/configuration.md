# Configuration

Everything about how an agent is called lives in [agents.config.json](../agents.config.json). Use this page when you
need to change an agent or a hub-wide setting. Restart the apps after changing it.

Per agent:

| Key | Meaning |
| --- | --- |
| `enabled` | Whether the hub offers the tool for this agent |
| `title`, `description` | The name and text that appear in the tool list |
| `command`, `args` | The CLI and the arguments it runs with. You can use these placeholders: `{mode}` (from `modeArgs`), `{session}` (from `sessionArgs` when resuming), `{model}` (from `modelArgs` when a model is set), `{effort}` (from `effortArgs` when an effort is set), `{prompt}`, `{hubRoot}`, and in `modeArgs` `{agySettings:edit}` / `{agySettings:read-only}` (expanded Antigravity settings files) |
| `modeArgs` | The flags for `edit` and `read`. If an agent has no non-empty `read`, it can't be called read-only |
| `sessionArgs`, `modelArgs`, `model` | How to resume a session, how to pick a model, and the default model. DeepSeek workers select `deepseek-flash` through ACP before they set effort. One-shot calls use the headless profile default. Keep both defaults in sync with the [effort patches](../dsh/effort/). dsh has no one-shot model flag, so DeepSeek has no `modelArgs`. `ask_deepseek` leaves out `model` on the native route and uses `provider` + `model` on a saved DSH route |
| `modelAliases` | Optional short `model` names that point to full model IDs, or to `{ "id", "name" }`. Both MCP and the CLI resolve them. Other full IDs pass through unchanged. For example, Claude's `opus` and `sonnet` go to the CLI as they are unless you pin them here. The MCP model field lists any aliases you set |
| `effortArgs`, `efforts`, `effort` | How to pass reasoning effort (`{effort}` is replaced; `args` must contain `{effort}`), which values callers may pick, and an optional default. Persistent workers use the same flags. The exceptions are Codex's app-server, which gets effort on each turn, and DeepSeek's ACP worker, which sets the session's `reasoning_effort` option. DeepSeek offers `low`, `high` and `max`. One-shot calls add a patch from [dsh/effort/](../dsh/effort/) that sets both model and effort, because a patch replaces the whole model config. Each effort level keeps its own conversation, as each model does. Codex stores effort in the thread, so resuming a high-effort thread without an effort would stay at high. Codex leaves out `ultra` (automatic delegation) and `persistent` (24-hour budget) on purpose. Add them to `efforts` if you want them |
| `promptVia` | How the hub passes the prompt: `stdin`, `stdin-json` (one JSON message from the `stdinJson` template) or `arg` (refused on Windows past the command-line limit) |
| `alibaba` | A block of overrides (`model`, `args`, `effortArgs`, `efforts`) applied on top of the agent when a call passes `alibaba: true`. Only `deepseek` has one. In `args` and `effortArgs`, `{dshRoute:<model>}` and `{dshRoute:<model>:{effort}}` expand to a generated patch layer for that Alibaba model and effort |
| `dynamicRoutes` | `true` lets `provider` + `model` (optional `profile`) choose a saved DSH `llm-pi-ai` provider/model pair that is safe to use. Only `deepseek` has it. Saved routes always run one-shot with generated hash-named layers; native DeepSeek stays pooled |
| `oneShot` | `true` means this agent never runs as a persistent worker (`qwen`, `glm` and the Alibaba route) |
| `defaultPanel` | `false` keeps the agent out of the default `ask_panel`. It still joins when you name it |
| `subHelper` | Optional `{ "model": "...", "effort": "..." }` (one or both keys). A helper of this agent may hand one broad search to a cheaper read-only call of the same agent. The shipped configuration sets it for `antigravity` only. See [Sub-helper searches](#sub-helper-searches) |
| `responseFormat` | How the hub reads the reply and which worker protocol to use: `claude`, `agy`, `codex` or `dsh` |
| `promptNote` | Extra text the hub puts before every prompt to this agent. It can be a string, or `{ "edit": …, "read": … }` to use a different one per mode |
| `notes` | Notes for people who read the config |
| `provider`, `monthlyUsd` | Used only by the Gemini reader |

The DeepSeek agents pass `dsh/lean.patch.yml` after `dsh/headless.patch.yml` to turn off DSH tools that helpers never
used (the entries `tool-workflow`, `tool-subagent`, `tool-subagent-fork`, `tool-subagent-control`, `tool-goal` and
`mcp-resources`). To turn them back on, remove the `--patch` and `{hubRoot}/dsh/lean.patch.yml` pair from that agent's
`args` in `agents.config.json` and restart. The hub follows that switch when it builds arguments itself, including
saved DSH routes and ACP workers.

Top level:

| Key | Default | Meaning |
| --- | --- | --- |
| `includeSharedSkills` | true in this checkout | Include the core rules, the index and preloaded skill text in helper prompts. When it is false or absent, the hub rejects explicit skill selections, leaves out the shared block, ignores `helperSkills` and keeps skill hooks quiet. Compaction hooks still re-inject the workspace tools guide when an assigned workspace root is present. |
| `helperSkills` | `{"edit":["programming-principles"],"read":[]}` | Skills [preloaded](skills.md#skills-for-delegated-helpers) for every CLI helper in that mode, on top of what the caller picks. The Gemini reader does not use them. |
| `helperTools` | `["hybrid_search","text_search","find_files","get_symbol_source","find_callers"]` | Lookup tools registered on a helper's skills-only connection. Use `"all"` to give helpers all 16 lookup tools again. `get_skills` is always included and is not part of this list. The hub refuses an invalid value before a helper starts. A broken config falls back to this default on the helper server. |
| `jobs` | `find`, `implement`, `small-edit`, `second-opinion` in this checkout | Helper choices by job for when the user names no helper. They appear in main-agent instructions, hooks and `list_agents`. Without the setting, no table is shown. A helper the user names wins, and the table is advice only. See [Helper jobs](#helper-jobs). |
| `readOnlyFallback`, `editFallback` | absent (off) | Other agents to ask when one is unavailable, for read-only calls and for editing calls. See [Fallback agents](#fallback-agents). |
| `workQueue` | `{"enabled":false}` in this checkout | `true` gives chats the `work` tool for the [work queue](automation.md#work-queue). `agent-hub work` and `agent-hub serve` work without it. |
| `workerChain` | `{"enabled":false}` in this checkout | `true` lets chats start [runs of parts](pipeline.md#runs-of-parts), in which the hub passes the work of several workers through audit, merge and tests by itself. Needs the Low or Medium preset. |
| `maxDepth` | 2 | How many hops a call may take before it is refused. Nested MCP connections are skills-only, so this limits CLI chains. |
| `maxInFlight` | 3 | How many calls can run at once on the machine. The shipped `agents.config.json` sets `6` to make room for 6 parallel workers; `3` is the fallback when the setting is omitted. |
| `defaultTimeoutSec` | 600 | The timeout for each call when a call leaves out `timeout_sec`. MCP `ask_*` and `ask_panel` accept a `timeout_sec` up to 5400 seconds. |
| `maxOutputChars` | 60000 | Answers longer than this are cut. |
| `editLocks` | true | Only one editor per folder. |
| `reviewCheck` | true | Under the Low and Medium presets, send an agent back once when it wants to stop after changing code without the audit or debloat step. See [Review check](pipeline.md#review-check). |
| `approvalGates` | absent (editing calls allowed as before) | Optional policy for editing calls. It decides who may edit (`edit`), and whether a helper may delete files (`delete`), use the network (`network`) or contact Git servers (`push`). See [Approval gates](#approval-gates). |
| `hideFromHelpers` | absent (nothing extra is hidden) | Names of environment variables that helpers must not get, such as `["GITHUB_TOKEN","*_SECRET"]`. A `*` may stand at the start and end of a name. The variables of your connections and web hooks are hidden without being listed, except for an agent's own key, such as `OPENAI_API_KEY`, when a connection sends that too. The hub refuses a name that programs need, such as `PATH`. |
| `preamble` | | Text the hub puts before every prompt: who is asking, and that nobody can answer follow-ups. |
| `readOnlyNote` | | Text added to read-only prompts. |
| `sessions` | 20 idle min, 90 min, 12 calls | When conversations rotate (`maxCalls` 0 turns reuse off). |
| `workers` | on, 10 idle min, 4 workers | Whether each MCP server keeps persistent workers, how many, and for how long |
| `panel.concurrency` | `maxInFlight` | How many panel members run at once. |
| `harnessHub` | `{"enabled":true,"renderer":"auto"}` in this checkout | The [Harness Hub window](agents.md#harness-hub). Without the setting it is off. A mistake only turns the window off, and `list_agents` says what is wrong. `renderer` defaults to `auto`, and it affects the window only when the [runtime variant](#runtime-variant) is `auto`. `auto` and `native` prefer the [native window](development.md#native-window) and fall back to the browser when it is missing or cannot start. `browser` uses the browser. You choose everything else about the window in its own settings, kept in `local/harness-hub.json`. `preset` and the role overrides below live there. |

Environment variables:

| Variable | Set by | Meaning |
| --- | --- | --- |
| `AGENT_HUB_CALLER` | each app's registration, and the hub when it starts a helper | Which agent this hub belongs to, so it isn't offered to itself |
| `AGENT_HUB_DEPTH` | the hub, when it starts a helper | How many hops deep this hub is |
| `AGENT_HUB_SCOPE`, `AGENT_HUB_PARENT_CALL` | the hub, when it starts a helper | The conversation scope, and the call that started the helper |
| `AGENT_HUB_READ_ONLY` | the hub, when it starts a helper | `1` if the helper started in read-only mode |
| `AGENT_HUB_EDIT_TOKEN` | the hub, when it starts a helper | The edit-lock tokens of the editing calls above |
| `AGENT_HUB_WORKSPACE_ROOT` | the hub, when it starts a helper | The canonical folder assigned to that helper call. It scopes the helper's [workspace lookup tools](project-search.md). The hub uses it only at depth above zero, never as a tool argument |
| `AGENT_HUB_SUB_HELPER` | the hub, when it starts a helper | An internal signal for [sub-helper searches](#sub-helper-searches): the agent's name when the feature is on for this call, otherwise empty. It is not a tool input |
| `AGENT_HUB_PROJECTS_DIR` | the registrations of your agent apps, when you gave the installer a projects folder | An absolute path to use as the startup folder when the app starts the hub outside it. It is also the default folder for helpers. The hub ignores it at depth above zero |
| `AGENT_HUB_CONFIG` | you; passed on to helpers | Use a different config file |
| `AGENT_HUB_STATE_DIR` | you and the tests | Keep `logs/`, `run/` (including the Harness Hub restart snapshot), `locks/`, `local/indexes/`, `local/runtime-mode.json` and the generated `local/dsh/` route patches in another place |
| `AGENT_HUB_LOCAL_EMBEDDINGS` | you | Set it to `1` to opt into local neural embeddings when a project index is activated or refreshed |
| `AGENT_HUB_PROGRESS_MS` | you, the smoke test | The progress interval. It must be at least 250 |
| `AGENT_HUB_WINDOW` | you and the tests | Setting it to `0` turns the [Harness Hub window](agents.md#harness-hub) off for the apps and commands started with it, no matter what the setting says |
| `AGENT_HUB_WINDOW_BROWSER` | you and the tests | The full path of the browser to use for the Harness Hub window instead of the one the hub finds. The browser must accept Chromium's options |
| `AGENT_HUB_NATIVE` | you and the tests | `0` always turns the [native files](development.md#native-files) off, whatever the saved variant says. The hub then searches with JavaScript, opens the Harness Hub window in a browser, and the installer does not download them. In tests, `1` makes the tests of the search addon fail instead of skip when it is missing |
| `AGENT_HUB_NATIVE_SEARCH`, `AGENT_HUB_NATIVE_UI` | you and the tests | The full path of the search addon or window program to use instead of the installed one. An explicit path wins for that component over the saved runtime variant. An unusable path falls back to JavaScript or the browser |
| `WGPU_BACKEND` | you | The graphics interface of the native window, for example `vulkan`, `dx12`, `metal` or `gl`. Without it, the window on Windows tries Vulkan, then Direct3D 12, then OpenGL |
| `AGENT_HUB_TRACE` | you, for debugging | Append every line helpers print to this file. It holds raw output, file contents included, so keep it private. It is not passed to helpers |
| `AGENT_HUB_NODE_ARCHIVE` | you, launchers | The path to a local copy of the official Node.js archive for offline installation. The same SHA-256 check applies |
| `AGENT_HUB_PAYLOAD_ARCHIVE` | you, `install.ps1` | The path to a local copy of `AgentHub-Windows.tar.gz` from the same release, for offline installation with PowerShell. The same SHA-256 check applies |
| `AGENT_HUB_NATIVE_ARCHIVE` | you, installer | The path to a local copy of the `agent-hub-native-<system>.tar.gz` file from the same release, for offline installation. The same checksum check applies |
| `AGENT_HUB_NODE` | you, launchers, tests | The path or command for a Node.js 24+ executable to use instead of the private runtime. `install.ps1` itself always runs the private runtime. If the path points outside `~/.agent-hub/runtime`, the terminal command runs that Node |
| `AGENT_HUB_ROOT` | you, launchers, tests | The path to a developer checkout. The launcher runs that checkout in checkout mode instead of installing the app |
| `DSH_HOME` | you and the tests | The DeepSeek Harness home folder. It defaults to `~/.dsh`. The hub reads `profiles/desktop/cordis.patch.yml` and `profiles/headless/cordis.patch.yml` there |

## Approval gates

The optional top-level `approvalGates` setting adds allow, confirm or deny checks to editing calls. Use it to decide
which roles may edit, and whether editing helpers may delete files, use the network or reach Git servers. It lives in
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

- Only editing calls are gated. A call counts as editing whenever it is not read-only. That means `read_only` is left
  out or not `true`, and the call did not inherit read-only. Read-only calls, panel members and Gemini API calls are
  never gated, even when the policy is invalid. When `approvalGates` is absent, editing calls run as before.
- `default` and each `roles` entry accept only `allow`, `confirm` or `deny`. If `default` is missing, it means
  `allow`. If `roles` is missing, there are no role-specific entries. Role keys must be canonical roles: `reader`,
  `planner`, `implementor`, `auditor`, `test-writer`, `merger` or `debloater`.
- The effective decision is the stricter of the default and the matching role entry (`allow` < `confirm` < `deny`). An
  entry for `implementor` also counts for the `merger`, which does the work of a worker. A
  role entry can tighten the default but never loosen it. If the caller supplies a role value that is not a canonical
  role, the hub ignores it and infers the role as usual.
- Any unknown key anywhere in `approvalGates`, an unknown role, a wrong shape or a value outside the three decisions
  invalidates the whole setting. Editing calls are then denied with `invalid_policy` until you fix it. Read-only and
  API calls are unaffected.
- `confirm` needs approval from the trusted local CLI host. Run `agent-hub ask` (or `node bin/hub.js ask`) and answer
  `y` or `yes` at the interactive terminal prompt. MCP calls, background jobs, helpers and non-interactive CLI sessions
  (pipes or redirected stdin/stdout/stderr) cannot approve. They are refused immediately with `approval_required`, and
  nothing waits. Approval can never come from MCP arguments, prompts, imported presets or handoffs.
- `delete`, `network` and `push` take the same three values and apply to every editing call. The helper still runs.
  Before it starts, the hub takes the means away and tells it so:

  | Gate | What the helper loses | Agents |
  | --- | --- | --- |
  | `delete` | The shell and every tool that can delete files | Claude, DeepSeek, Qwen, GLM and Antigravity. A Codex call is refused, because Codex cannot work without its shell |
  | `network` | Web tools and the shell. Codex keeps its shell, in a sandbox without network | All |
  | `push` | Git contact with any server: push, and also fetch, pull and clone | All |

  With `delete` or `network` on `deny`, most helpers cannot run your tests, so run them yourself. `confirm` asks you in
  the terminal. Calls from a chat cannot ask, so there it works like `deny`. An invalid setting blocks editing calls
  altogether. A call is also refused when your own `args` or `modeArgs` for that agent set the same things, such as
  Codex's `-c sandbox_workspace_write.network_access=true`.
- The gates stop a helper that follows its tools, not a program that is out to get around them. With
  `delete` or `network` it also loses the MCP servers that you added yourself, because the hub can't know what their
  tools do. With only `push` it keeps those and its shell, and a script can still reach the network in another way.

You can preview the decision with `agent-hub ask <agent> "<task>" --dry-run --json`. It reports `policy.decision`,
`requiresApproval` and `ready`, and exits 1 when the call is not ready. See [Approval gates](agents.md#approval-gates)
for how it behaves at runtime.

## Sub-helper searches

The optional per-agent `subHelper` setting lets a helper of that agent hand one broad search to a cheaper read-only
call of the same agent through `delegate_search`. The shipped configuration sets it for Antigravity only. Remove the
line and restart your apps to turn it off:

```json
"antigravity": {
  "subHelper": { "model": "gemini-helium-low", "effort": "low" }
}
```

Only `model` and `effort` are allowed, and you need at least one. `model` requires a non-empty `modelArgs` and
`{model}` in `args`. `effort` must be one of the agent's `efforts` (with non-empty `effortArgs` and `{effort}` in
`args`), and the agent must support read-only mode.

The tool appears only on a connection whose `AGENT_HUB_CALLER` is that same agent, and only when the agent is
enabled. The Gemini API reader and DSH agents (`responseFormat: "dsh"`, which have their own subagent tool) cannot use
it. A mistake turns only the feature off; the main call still works and `list_agents` reports the problem.

The helper server reads the model and effort from this config file and checks the setting again.
`AGENT_HUB_SUB_HELPER` only names the agent for a depth-zero helper call and is always emptied for every other call. A
whitespace-only question is refused without using one of the five calls. See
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

- Both are off until you add them. Every agent has its own provider, plan and costs, and your question and the files
  the agent reads go to that provider too.
- Each agent has a list of at most three, tried in order. An entry takes `agent` and optionally `model`, `effort`,
  `alibaba`, `provider` and `profile`, as in the [preset roles](#harness-hub-settings). The first call's own model and
  effort are not passed on.
- The answer starts with `[agent-hub fallback]` and names the agent that gave it and why. When nobody can answer, the
  error names each one tried. The list also stops at the first agent that fails for another reason, such as a
  time-out.
- Editing calls move only when the first agent certainly did nothing: it was not started, or it stopped with one of
  the reasons above before it used a tool. A call that went on in an earlier conversation does not move either,
  because the other agent has not seen it. For a question, the answer says so. After its first tool call, or when its
  output cannot be read, the call fails as usual, so two agents never mix their changes. A yes that you typed at the
  terminal counts for the first agent only, so a call that needed one does not move.
- They cover `ask_<agent>`, `agent-hub ask` and the [endpoint](openai-endpoint.md). Panels, calls that continue a
  `session_id`, time-outs and other errors do not move. Each agent gets the full `timeout_sec`.
- `list_agents` shows the fallbacks, or what is wrong with a setting. `doctor` reports a wrong one, and that fallback
  is not used.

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

Each job needs `use` (one line, 1 to 100 characters) and `agent` (an agent in `agents.config.json`). The optional
fields are `model`, `effort`, `alibaba` and `readOnly`, and any other key is a mistake. `effort` must be one the agent
offers on the chosen route (the Alibaba list when `alibaba` is true). `alibaba` needs an `alibaba` block, `model`
needs `modelArgs` (or one of the Gemini reader's allowed models), and `readOnly` needs a read-only mode. The Gemini
reader accepts `readOnly` but its guide omits it because `ask_gemini` has no such argument.

A name can use lowercase letters, digits or hyphens and must start with a letter, up to 30 characters. The table holds
at most 6 jobs, and the guide with every job listed must be at most 700 characters. Jobs for disabled agents are
allowed but not shown. The caller's own agent is left out. `list_agents` also leaves out programs that are not
installed. The guide appears in full connections' MCP instructions, in main-agent lifecycle context and at the end of
`list_agents`. Helpers never see it. Restart apps after changing `agents.config.json`.

While the Low or Medium [preset](pipeline.md#operation-presets) is selected, agents don't see the table. The preset already
says who does what, and two different answers only make an agent unsure.

The shipped `implement` and `small-edit` jobs use the Alibaba route. Without a saved Alibaba key, the call fails with
`MISSING_CREDENTIAL` and a message naming `ALIBABA_DEEPSEEK_API_KEY`. Change those two jobs if you do not use Alibaba.

## Harness Hub settings

The [Harness Hub window](agents.md#harness-hub) keeps its page settings in `local/harness-hub.json` (or under
`AGENT_HUB_STATE_DIR` when set). `preset` is the [Operation Preset](pipeline.md#operation-presets) orchestration scale.
It is `null` by default (unset), or `"low"`, `"medium"` or `"high"`. Any other value is ignored. No preset is chosen
until the user picks one in the window or with `pipeline {"action":"set_preset"}`. This is not thinking effort; each
model's `effort` setting stays separate. See [Pipeline and operation presets](pipeline.md).

The same file holds the Preset Role Models: `presetWorker`, `presetReader`, `presetAuditor`, `presetTestWriter`,
`presetDebloater`, `presetArchitect`, `presetOrchestrator`, `presetCompiler`, `presetBillboardGlm`,
`presetBillboardQwen`, `presetBillboardOpus` and `presetBillboardNeon`. Each one is `null` (use the preset default) or
an object with `agent` plus optional `model`, `effort`, `alibaba`, `provider`, `profile` (`desktop` or `headless`) and
`label`. You cannot combine `alibaba: true` with `provider`, `model` or `profile`, and `profile` requires `provider`
and `model`. `presetReader` is the dedicated read-only Reader selection. The four `presetBillboard*` keys override the
matching High Blind Billboard slots, including for `ask_panel` with `blind_billboard: true`. An invalid saved value
is ignored and treated as unset. The window's per-role **Reset** and **Reset all** actions clear them to `null`, and
`pipeline {"action":"set_preset"}` can set or reset them too.

`presetTestWriter` and `presetDebloater` configure the optional Test Writer and the Debloater that runs after the
auditor in every preset. Their defaults are DeepSeek Alibaba (`alibaba: true`): effort `high` for Test Writer and
effort `low` for Debloater. Debloater is marked read-only. `test-writer` follows a `presetWorker` override unless
`presetTestWriter` is set separately. These routes are advisory. An `ask_<agent>` call still uses its explicit `model`,
`alibaba` and `effort` arguments, and its `read_only` argument still decides whether it may edit.

## Runtime variant

The manager's **Runtime variant** selector and `agent-hub variant auto|js|rust` choose how new hub processes open the
Harness Hub window and search project files. The choice is saved in `local/runtime-mode.json` under the hub state
directory (or `AGENT_HUB_STATE_DIR`), with mode `auto` by default; a missing, unreadable or invalid file means `auto`.
Save a new value, then restart open agent apps and the Harness Hub window so they load it.

- `auto` uses the native components when they are installed and usable. Otherwise it uses the browser window and
  JavaScript search. In this mode, `harnessHub.renderer` (`auto`, `native` or `browser`) can still force the browser
  window.
- `js` uses the browser window and JavaScript search.
- `rust` requests the native window and native search. If a component is missing, unusable or unsupported, that
  component falls back to the browser or JavaScript on its own.

For each component, the order is, highest first:

1. `AGENT_HUB_NATIVE=0` always forces JavaScript search and the browser window.
2. An explicit `AGENT_HUB_NATIVE_SEARCH` or `AGENT_HUB_NATIVE_UI` path wins for that component (a developer/test
   override). If it is unusable, that component falls back to JavaScript or the browser.
3. The saved `js` or `rust` variant.
4. For the window only, `harnessHub.renderer` in `agents.config.json`.
5. `auto` fallback when the native files are unavailable.

The manager shows the requested variant, the window and search components that are in use, and why a fallback or
environment override applied. The same information is in the manager's `status` answer under `runtimeMode`.

## DeepSeek Harness model discovery

The hub reads `profiles/desktop/cordis.patch.yml` and `profiles/headless/cordis.patch.yml` under `DSH_HOME` (default
`~/.dsh`). Use an absolute path for a custom home. Each DSH listing reads these files again, independently of the
working project. The hub also rereads them on every `ask_deepseek` call that passes `provider` and `model`, so a newly
saved provider or model becomes callable without code changes.

The hub accepts only safe literal `config.providers` entries from `llm-pi-ai` patches that match
[`dsh/alibaba.patch.yml`](../dsh/alibaba.patch.yml). An entry needs `apiKeyEnv` with the name of an environment
variable, `api`, a `baseURL` that is either HTTPS or loopback HTTP (`localhost`, `127.x.x.x` or `::1`), and models
with an `id`. A model's `name` and `reasoningEfforts` are optional. The hub preserves context and output limits, text
and image input settings, and provider defaults for those fields. It accepts a provider display name. Settings that
need extra headers, inline keys, YAML tags, aliases or unsupported fields cannot be routed. Where the reader can
extract literal IDs, it labels unsupported entries as discovery only. Discovery and route resolution never return a
secret value, endpoint URL or raw YAML error, and the request cannot supply a URL, path or secret.

`list_models` reports provider IDs and model IDs with declared reasoning levels only. It leaves out endpoint URLs and
authentication settings. Providers with an empty `models` list still appear as a saved provider, but a saved route
requires an explicit model. `ask_deepseek` resolves the pair across both profiles on every call. When the same
provider and model appear in both profiles, pass `profile: "desktop"` or `profile: "headless"`. Missing, malformed,
ambiguous or unsafe profiles and pairs are refused rather than falling back to native DeepSeek. Only the selected
model's declared `reasoningEfforts` keys are accepted as efforts.

For a saved route the hub writes two small patch files of its own under `local/dsh/` (or under `AGENT_HUB_STATE_DIR` when
set). They hold only the provider, model and effort you picked, and each is named after a hash of what is in it. Your desktop patch is
never handed to dsh as a whole. These calls always run one-shot with the headless profile. Read-only mode, skills and the
edit lock work as usual. A conversation is only continued on the same endpoint: the same profile, provider, key name, API
and base URL.

To use a model that runs on your own computer, start Ollama or LM Studio and run `agent-hub doctor --provider ollama` (or
`lmstudio`). It prints an entry with the models it finds there. Paste it into one of the two patch files. Both programs
ignore the key, but DSH wants one, so set the variable that the entry names to any text. Like this, the command
only prints and changes none of your files.

Add `--add` to write the entry for you. It writes to the headless profile by default; pass `--profile desktop` to use the
desktop profile instead. It keeps every line, comment and entry that is already in the file. If the file has no
`llm-pi-ai` entry, it adds one at the end. If it has one with `config.providers`, it adds only your provider there. A
provider with the same ID is left alone and reported, whether it matches or differs. If the file is malformed, linked,
uses YAML anchors, aliases, tags or a layout the command does not know, nothing is written and it prints the snippet with
the reason. The `profiles/<name>` folder must already exist, so open DeepSeek Harness once first. Use `--dry-run` to see
what would happen without writing. A write is kept in the manager's journal under its lock, so `agent-hub rollback`
restores the old file. Restart DeepSeek Harness and the apps that use the hub after writing.

Missing patches are normal. If a patch is malformed, unreadable or larger than 4 MiB, that profile is flagged as
unavailable. The reader skips disabled entries and does not execute YAML expressions, resolve aliases or load
plugins. It cannot enumerate models supplied only at runtime. Native DeepSeek, `alibaba: true`, `ask_qwen` and
`ask_glm` keep their existing routes. See [the model guide](agents.md#finding-models-saved-in-deepseek-harness).
