// Switches single actions off in an editing helper: deleting files, network access and Git pushes.
// The hub does not see what a helper does inside its own program, so it takes the tools away before the
// helper starts. A shell can delete files and reach the network, so both gates remove the shell as well.
// An action that cannot be switched off for an agent is a problem, and the call is refused.
// This module only decides. hubArgument in config.js turns the placeholders into files.

export const ACTION_GATES = Object.freeze(["delete", "network", "push"]);

const ACTION_NAMES = Object.freeze({
  delete: "deleting files", network: "network access", push: "contact with Git servers",
});

// Lists of what stays, so that a tool added by an update, a plugin or an MCP server is off as well.
const CLAUDE_TOOLS = ["Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite"];
const CLAUDE_WEB_TOOLS = ["WebFetch", "WebSearch"];
const DSH_TOOLS = ["read", "read_image", "write", "edit", "glob", "grep", "todo_write"];
const DSH_WEB_TOOLS = ["web_fetch", "web_search"];
/** What a read-only helper of DeepSeek Harness gets. Its shell stays, because the sandbox of that mode keeps it from writing. */
export const DSH_READ_TOOLS = Object.freeze(["read", "read_image", "glob", "grep", "todo_write", "skill", "bash", "pwsh", "job_output", "job_list",
  "job_kill", ...DSH_WEB_TOOLS]);

// Antigravity has only a deny list, so its other tools stay available. Its other MCP servers are added in agy-settings.js.
const AGY_SHELL = ["run_command", "send_command_input", "command", "invoke_subagent"];
const AGY_DELETE = ["delete_file"];
const AGY_NETWORK = ["search_web", "read_url", "read_url_content", "execute_url", "open_browser_url", "browser_subagent",
  "webview_browser"];

const CODEX_EDIT_MODES = [["--approve-for-me"], ["--sandbox", "workspace-write"]];
// Without network in the sandbox, and nobody who could allow a command to leave it.
const CODEX_OFFLINE = [
  "--sandbox", "workspace-write", "-c", "approval_policy=never", "-c", "sandbox_workspace_write.network_access=false",
  "-c", "web_search=disabled", ...["apps", "browser_use", "browser_use_external", "in_app_browser"]
    .flatMap((feature) => ["-c", `features.${feature}=false`]),
];

/** The blocked actions in a fixed order; anything else is an error, because these values end up in placeholders. */
export function parseActions(text) {
  const names = text.split(",");
  if (names.some((name) => !ACTION_GATES.includes(name))) throw new Error(`Unknown blocked action in "${text}".`);
  return ACTION_GATES.filter((name) => names.includes(name));
}

/** The only tools of its own that a DeepSeek Harness helper gets. */
export function dshAllowedTools(blocked) {
  return [
    ...DSH_TOOLS,
    // apply_patch can delete files.
    ...(blocked.includes("delete") ? [] : ["apply_patch"]),
    ...(blocked.includes("network") ? [] : DSH_WEB_TOOLS),
  ];
}

/** Rules added to the deny list of an Antigravity helper. */
export function agyDenyRules(blocked) {
  const tools = [
    ...AGY_SHELL,
    ...(blocked.includes("delete") ? AGY_DELETE : []),
    ...(blocked.includes("network") ? AGY_NETWORK : []),
  ];
  return tools.flatMap((name) => [name, `${name}(*)`, `${name}(**)`]);
}

// Options that could give an action back, because a program takes the last of two.
const LIMIT_OPTIONS = {
  claude: [/^--(?:tools|mcp-config|plugin-dir)(?:=|$)/],
  dsh: [/^--patch(?:=|$)/],
  agy: [/^--settings(?:=|$)/],
  codex: [
    /^-[aps]/, /^--(?:sandbox|profile|ask-for-approval|approve-for-me|full-auto|yolo|dangerously.*|search|enable)(?:=|$)/,
    // The value of -c or --config, also when both are one argument.
    /^(?:-c=?|--config=)?[\s"']*(?:sandbox|approval|permission|default_permission|web_search|tools|features|mcp_servers|profile)[^=]*=/,
  ],
};

/**
 * The arguments for the editing mode without the blocked tools, and those of them that the user can change.
 * Undefined when this agent has no way to do that.
 */
function limitedModeArgs(agent, blocked) {
  const edit = agent.modeArgs?.edit;
  if (!Array.isArray(edit) || !agent.args?.includes("{mode}")) return undefined;
  const list = blocked.filter((name) => name !== "push").join(",");
  if (agent.responseFormat === "claude") {
    const tools = [...CLAUDE_TOOLS, ...(blocked.includes("network") ? [] : CLAUDE_WEB_TOOLS)];
    return { edit: [...edit, "--strict-mcp-config", "--tools", tools.join(",")], own: edit };
  }
  // DeepSeek Harness takes its own options before those of the app.
  if (agent.responseFormat === "dsh") return { edit: ["--patch", `{dshTools:${list}}`, ...edit], own: edit };
  if (agent.responseFormat === "agy" && edit.includes("{agySettings:edit}")) {
    return { edit: edit.map((value) => (value === "{agySettings:edit}" ? `{agySettings:edit:${list}}` : value)), own: edit };
  }
  if (agent.responseFormat === "codex" && !blocked.includes("delete")) {
    const mode = CODEX_EDIT_MODES.find((candidate) => candidate.every((value, index) => edit[index] === value));
    const own = mode && edit.slice(mode.length);
    return mode && { edit: [...CODEX_OFFLINE, ...own], own };
  }
  return undefined;
}

/** A read-only DeepSeek Harness has only tools that read, also when the user's own options for that mode are older than this rule. */
export function limitReading(agent) {
  const read = agent.modeArgs?.read;
  if (agent.responseFormat !== "dsh" || !Array.isArray(read)) return agent;
  // A later patch wins, and hub patches come before the options of the app.
  const last = read.findLastIndex((arg) => typeof arg === "string" && (arg === "--patch" || arg.startsWith("--patch=")));
  if (last < 0) return { ...agent, modeArgs: { ...agent.modeArgs, read: ["--patch", "{dshTools:read-only}", ...read] } };
  if (read[last] === "--patch" && read[last + 1] === "{dshTools:read-only}") return agent;
  const at = read[last] === "--patch" ? last + 2 : last + 1;
  return { ...agent, modeArgs: { ...agent.modeArgs, read: read.toSpliced(at, 0, "--patch", "{dshTools:read-only}") } };
}

/** Whether options that the user added set the same things as the limits. `own` are those of the editing mode. */
function hasOwnLimits(agent, own) {
  const place = agent.args.indexOf("{mode}");
  const filled = { "{model}": agent.modelArgs, "{effort}": agent.effortArgs, "{session}": agent.sessionArgs };
  const later = agent.args.slice(place + 1).flatMap((arg) => filled[arg] ?? [arg]);
  // The patches before the mode are the hub's own for DeepSeek Harness, and the limits come after them.
  const earlier = agent.responseFormat === "dsh" ? [] : agent.args.slice(0, place);
  const options = [...earlier, ...own, ...later];
  return options.some((option, index) => {
    if (!LIMIT_OPTIONS[agent.responseFormat].some((pattern) => pattern.test(option))) return false;
    // The hub's own server, and its settings file in the editing mode, where it gets the limits. --mcp-config takes several values.
    const [value, next = "-"] = options.slice(index + 1, index + 3);
    const isInMode = index >= earlier.length && index < earlier.length + own.length;
    return !((value === "{agySettings:edit}" && isInMode) || (value === "{skillsMcp}" && next.startsWith("-")));
  });
}

/**
 * What an editing call changes to keep `blocked` actions from the helper: the agent to start, extra environment
 * variables and a note for its prompt. `problem` says why the call must be refused instead.
 */
export function blockActions(agent, blocked, agentName = "This agent") {
  if (!blocked.length) return { agent, env: {} };
  let limited = agent;
  if (blocked.some((name) => name !== "push")) {
    const mode = limitedModeArgs(agent, blocked);
    if (!mode || hasOwnLimits(agent, mode.own)) {
      const actions = blocked.filter((name) => name !== "push").map((name) => ACTION_NAMES[name]).join(" and ");
      return {
        problem: `${agent.title || agentName} has no way to switch off ${actions}, which approvalGates in agents.config.json asks for`
          + `${mode ? ", because its own options in agents.config.json set the same things" : ""}. Use another agent or a read-only call.`,
      };
    }
    limited = { ...agent, modeArgs: { ...agent.modeArgs, edit: mode.edit } };
  }
  return {
    agent: limited,
    // No transport has this name, so Git refuses every remote, also one with its own push address.
    env: blocked.includes("push") ? { GIT_ALLOW_PROTOCOL: "blocked-by-agent-hub" } : {},
    note: `[agent-hub] Switched off for this task by the user's settings: ${blocked.map((name) => ACTION_NAMES[name]).join(", ")}. `
      + "Do not look for a way around it. Do the rest and say what you could not do.",
  };
}
