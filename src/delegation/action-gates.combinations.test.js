// Every set of blocked actions with every agent, place and option that could give an action back.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Set before the imports: the settings files with the limits are written there.
const base = mkdtempSync(join(tmpdir(), "hub-gates-"));
process.env.AGENT_HUB_STATE_DIR = join(base, "state");
process.env.HOME = process.env.USERPROFILE = base; // the real one may have MCP servers of its own
const { hubArgument } = await import("../config.js");
const { ACTION_GATES, blockActions } = await import("./action-gates.js");
test.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const shipped = JSON.parse(readFileSync(new URL("../../agents.config.json", import.meta.url), "utf8")).agents;

const ACTION_TEXT = { delete: "deleting files", network: "network access", push: "contact with Git servers" };
const CLAUDE_TOOLS = ["Read", "Edit", "Write", "NotebookEdit", "Glob", "Grep", "TodoWrite"];
const CLAUDE_WEB = ["WebFetch", "WebSearch"];
const DSH_TOOLS = ["read", "read_image", "write", "edit", "glob", "grep", "todo_write"];
const DSH_WEB = ["web_fetch", "web_search"];
const AGY_SHELL = ["run_command", "send_command_input", "command", "invoke_subagent"];
const AGY_DELETE = ["delete_file"];
const AGY_NETWORK = ["search_web", "read_url", "read_url_content", "execute_url", "open_browser_url", "browser_subagent", "webview_browser"];
const CODEX_FEATURES = ["apps", "browser_use", "browser_use_external", "in_app_browser"];

const clone = (value) => structuredClone(value);

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

/** The command line the runner would build, keeping hub placeholders as symbols. */
function finalArgs(agent) {
  const out = [];
  for (const arg of agent.args ?? []) {
    if (arg === "{mode}") out.push(...(agent.modeArgs?.edit ?? []));
    else if (arg === "{session}") out.push(...(agent.sessionArgs ?? []).map((item) => item.replaceAll("{sessionId}", "session-id")));
    else if (arg === "{model}") out.push(...(agent.modelArgs ?? []).map((item) => item.replaceAll("{model}", "model-name")));
    else if (arg === "{effort}") out.push(...(agent.effortArgs ?? []).map((item) => item.replaceAll("{effort}", "low")));
    else out.push(arg);
  }
  return out;
}

function place(agent, placement, words) {
  const next = clone(agent);
  if (!words.length) return next;
  if (placement === "start") next.args = [...words, ...next.args];
  else if (placement === "beforeMode") next.args = next.args.flatMap((arg) => (arg === "{mode}" ? [...words, arg] : [arg]));
  else if (placement === "afterMode") next.args = next.args.flatMap((arg) => (arg === "{mode}" ? [arg, ...words] : [arg]));
  else next.modeArgs = { ...next.modeArgs, edit: [...next.modeArgs.edit, ...words] };
  return next;
}

/** Codex option spellings, including the -c=key=value form clap accepts. */
function codexState(args) {
  const state = { configs: new Map(), sandbox: undefined, approval: undefined, profile: undefined, search: false, flags: [], enables: [] };
  const assignment = (value) => {
    if (typeof value !== "string") return;
    const index = value.indexOf("=");
    if (index < 0) return;
    state.configs.set(value.slice(0, index).trim(), value.slice(index + 1).trim());
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--config" || arg === "-c") assignment(args[++index]);
    else if (arg.startsWith("--config=")) assignment(arg.slice(9));
    else if (arg.startsWith("-c=")) assignment(arg.slice(3));
    else if (arg.startsWith("-c") && arg.length > 2 && !arg.startsWith("--")) assignment(arg.slice(2));
    else if (arg === "--sandbox" || arg === "-s") state.sandbox = args[++index];
    else if (arg.startsWith("--sandbox=")) state.sandbox = arg.slice(10);
    else if (arg.startsWith("-s=")) state.sandbox = arg.slice(3);
    else if (arg.startsWith("-s") && arg.length > 2 && !arg.startsWith("--")) state.sandbox = arg.slice(2);
    else if (arg === "--ask-for-approval" || arg === "-a") state.approval = args[++index];
    else if (arg.startsWith("--ask-for-approval=")) state.approval = arg.slice(19);
    else if (arg.startsWith("-a=")) state.approval = arg.slice(3);
    else if (arg.startsWith("-a") && arg.length > 2 && !arg.startsWith("--")) state.approval = arg.slice(2);
    else if (arg === "--profile" || arg === "-p") state.profile = args[++index];
    else if (arg.startsWith("--profile=")) state.profile = arg.slice(10);
    else if (arg.startsWith("-p=")) state.profile = arg.slice(3);
    else if (arg.startsWith("-p") && arg.length > 2 && !arg.startsWith("--")) state.profile = arg.slice(2);
    else if (arg === "--enable" || arg === "-e") state.enables.push(args[++index]);
    else if (arg.startsWith("--enable=")) state.enables.push(arg.slice(9));
    else if (arg === "--search" || arg.startsWith("--search=")) state.search = true;
    else if (arg === "--full-auto" || arg === "--yolo" || arg === "--approve-for-me" || arg.startsWith("--dangerously")) state.flags.push(arg);
  }
  return state;
}

const patchCache = new Map();
function dshPatch(placeholder) {
  if (!patchCache.has(placeholder)) {
    const patchPath = hubArgument(placeholder, { helperEnv: {} });
    patchCache.set(placeholder, readFileSync(patchPath, "utf8"));
  }
  return patchCache.get(placeholder);
}

let agyBaseDeny;
const agyCache = new Map();
function agySettings(placeholder) {
  if (agyBaseDeny === undefined) {
    const baseFile = hubArgument("{agySettings:edit}", { helperEnv: {} });
    agyBaseDeny = JSON.parse(readFileSync(baseFile, "utf8")).permissions.deny;
  }
  if (!agyCache.has(placeholder)) {
    const settingsFile = hubArgument(placeholder, { helperEnv: {} });
    agyCache.set(placeholder, JSON.parse(readFileSync(settingsFile, "utf8")));
  }
  return agyCache.get(placeholder);
}

/** Assert that an accepted result keeps every blocked action off its arguments or environment. */
function assertLimit(result, format, blocked, input) {
  assert.equal(result.problem, undefined);
  const expectedNote = `[agent-hub] Switched off for this task by the user's settings: ${blocked.map((name) => ACTION_TEXT[name]).join(", ")}. `
    + "Do not look for a way around it. Do the rest and say what you could not do.";
  assert.equal(result.note, expectedNote);
  assert.deepEqual(result.env, blocked.includes("push") ? { GIT_ALLOW_PROTOCOL: "blocked-by-agent-hub" } : {});
  if (!blocked.some((name) => name !== "push")) {
    assert.deepEqual(result.agent, input, "the push gate changes only the environment");
    return;
  }
  const nonPush = blocked.filter((name) => name !== "push");
  const list = nonPush.join(",");
  const args = finalArgs(result.agent);

  if (format === "claude") {
    const expectedTools = [...CLAUDE_TOOLS, ...(blocked.includes("network") ? [] : CLAUDE_WEB)].join(",");
    const tools = [];
    const mcp = [];
    let strict = 0;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === "--strict-mcp-config") strict += 1;
      if (arg === "--tools" || arg.startsWith("--tools=")) tools.push(index);
      if (arg === "--mcp-config" || arg.startsWith("--mcp-config=")) mcp.push(index);
      assert.equal(/^--plugin-dir(?:=|$)/.test(arg), false, `plugin-dir in ${args.join(" ")}`);
    }
    assert.equal(strict, 1, `strict-mcp-config count in ${args.join(" ")}`);
    assert.equal(tools.length, 1, `tools options in ${args.join(" ")}`);
    assert.equal(args[tools[0]], "--tools");
    assert.equal(args[tools[0] + 1], expectedTools);
    assert.equal(mcp.length, 1, `mcp-config options in ${args.join(" ")}`);
    assert.equal(args[mcp[0]], "--mcp-config");
    assert.equal(args[mcp[0] + 1], "{skillsMcp}");
    return;
  }

  if (format === "dsh") {
    const placeholder = `{dshTools:${list}}`;
    const patches = [];
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === "--patch") {
        patches.push({ paired: true, value: args[index + 1] });
        index += 1;
      } else if (args[index].startsWith("--patch=")) {
        patches.push({ paired: false, value: args[index].slice(8) });
      }
    }
    const last = patches.at(-1);
    assert.ok(last, `no --patch in ${args.join(" ")}`);
    assert.equal(last.paired, true, `one-argument --patch in ${args.join(" ")}`);
    assert.equal(last.value, placeholder, `last --patch in ${args.join(" ")}`);
    const patch = dshPatch(placeholder);
    const allowBlock = patch.slice(patch.indexOf("allow:"), patch.indexOf("- id: tool-bash"));
    const allowed = allowBlock.match(/^\s+- .+$/gm).map((line) => line.trim().slice(2));
    assert.ok(allowed.some((name) => name.startsWith("mcp__agent-hub__")), "hub lookup tools stay");
    const core = allowed.filter((name) => !name.startsWith("mcp__agent-hub__"));
    const expected = [
      ...DSH_TOOLS,
      ...(blocked.includes("delete") ? [] : ["apply_patch"]),
      ...(blocked.includes("network") ? [] : DSH_WEB),
    ];
    assert.deepEqual(core, expected);
    for (const id of ["tool-bash", "tool-pwsh", "tool-jobs"]) assert.match(patch, new RegExp(`- id: ${id}\\n {2}disabled: true\\n`));
    assert.equal(patch.includes("- id: tool-web"), blocked.includes("network"));
    assert.equal(patch.includes("applyPatch: false"), blocked.includes("delete"));
    return;
  }

  if (format === "agy") {
    const placeholder = `{agySettings:edit:${list}}`;
    const settings = [];
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === "--settings") {
        settings.push({ paired: true, value: args[index + 1] });
        index += 1;
      } else if (args[index].startsWith("--settings=")) {
        settings.push({ paired: false, value: args[index].slice(11) });
      }
    }
    assert.equal(settings.length, 1, `settings options in ${args.join(" ")}`);
    assert.equal(settings[0].paired, true);
    assert.equal(settings[0].value, placeholder);
    const baseDeny = agySettings(placeholder).permissions.deny.slice(0, agyBaseDeny.length);
    assert.deepEqual(baseDeny, agyBaseDeny);
    const tools = [
      ...AGY_SHELL,
      ...(blocked.includes("delete") ? AGY_DELETE : []),
      ...(blocked.includes("network") ? AGY_NETWORK : []),
    ];
    const rules = tools.flatMap((name) => [name, `${name}(*)`, `${name}(**)`]);
    assert.deepEqual(agySettings(placeholder).permissions.deny, [...agyBaseDeny, ...rules]);
    return;
  }

  if (format === "codex") {
    const state = codexState(args);
    assert.equal(state.sandbox, "workspace-write", `sandbox in ${args.join(" ")}`);
    assert.equal(state.approval, undefined, `approval flag in ${args.join(" ")}`);
    assert.equal(state.profile, undefined, `profile in ${args.join(" ")}`);
    assert.equal(state.search, false, `search flag in ${args.join(" ")}`);
    assert.deepEqual(state.flags, [], `dangerous flags in ${args.join(" ")}`);
    assert.deepEqual(state.enables, [], `enabled features in ${args.join(" ")}`);
    assert.equal(state.configs.get("approval_policy"), "never", `approval_policy in ${args.join(" ")}`);
    assert.equal(state.configs.get("sandbox_workspace_write.network_access"), "false", `network_access in ${args.join(" ")}`);
    assert.equal(state.configs.get("web_search"), "disabled", `web_search in ${args.join(" ")}`);
    for (const feature of CODEX_FEATURES) assert.equal(state.configs.get(`features.${feature}`), "false", feature);
    return;
  }

  assert.fail(`unknown format ${format}`);
}

function shouldRefuse(format, blocked, placement, dangerous) {
  if (!blocked.some((name) => name !== "push")) return false;
  if (format === "codex" && blocked.includes("delete")) return true;
  if (format === "dsh" && (placement === "start" || placement === "beforeMode")) return false;
  return dangerous;
}

test("every gate subset, agent format, placement and limiting option stays safe or is refused", () => {
  const formats = [
    {
      name: "claude", agent: shipped.claude, options: [
        { words: [], dangerous: false },
        { words: ["--tools", "Read,Edit"], dangerous: true }, { words: ["--tools=Read,Edit"], dangerous: true },
        { words: ["--mcp-config", "mine.json"], dangerous: true }, { words: ["--mcp-config=mine.json"], dangerous: true },
        { words: ["--plugin-dir", "mine"], dangerous: true }, { words: ["--plugin-dir=mine"], dangerous: true },
        { words: ["--append-system-prompt", "Be short"], dangerous: false },
      ],
    },
    {
      name: "dsh", agent: shipped.deepseek, options: [
        { words: [], dangerous: false },
        { words: ["--patch", "mine.yml"], dangerous: true }, { words: ["--patch=mine.yml"], dangerous: true },
        { words: ["--log-level", "info"], dangerous: false },
      ],
    },
    {
      name: "agy", agent: shipped.antigravity, options: [
        { words: [], dangerous: false },
        { words: ["--settings", "mine.json"], dangerous: true }, { words: ["--settings=mine.json"], dangerous: true },
        { words: ["--verbose"], dangerous: false },
      ],
    },
    {
      name: "codex", agent: shipped.codex, options: [
        { words: [], dangerous: false },
        { words: ["-c", "sandbox_workspace_write.network_access=true"], dangerous: true },
        { words: ["-c", "approval_policy=on-request"], dangerous: true },
        { words: ["-c", "web_search=live"], dangerous: true },
        { words: ["--config=web_search=live"], dangerous: true },
        { words: ["--config", "web_search=live"], dangerous: true },
        { words: ["-cfeatures.apps=true"], dangerous: true }, { words: ["-c=features.apps=true"], dangerous: true },
        { words: ["--sandbox", "danger-full-access"], dangerous: true },
        { words: ["--sandbox=danger-full-access"], dangerous: true },
        { words: ["-s", "danger-full-access"], dangerous: true },
        { words: ["-p", "mine"], dangerous: true }, { words: ["--profile=mine"], dangerous: true },
        { words: ["--search"], dangerous: true }, { words: ["--full-auto"], dangerous: true }, { words: ["--yolo"], dangerous: true },
        { words: ["--ask-for-approval", "on-request"], dangerous: true },
        { words: ["--dangerously-bypass-approvals-and-sandbox"], dangerous: true },
        { words: ["--enable", "browser_use"], dangerous: true },
        { words: ["-c", " approval_policy = on-request"], dangerous: true },
        { words: ["-c", "\"web_search\"=\"live\""], dangerous: true },
        { words: ["-c", "model_verbosity=low"], dangerous: false },
      ],
    },
  ];
  const subsets = [];
  for (let mask = 0; mask < 1 << ACTION_GATES.length; mask += 1) {
    subsets.push(ACTION_GATES.filter((_, index) => mask & (1 << index)));
  }
  const placements = ["start", "beforeMode", "insideMode", "afterMode"];
  let checked = 0;
  for (const blocked of subsets) {
    for (const format of formats) {
      for (const option of format.options) {
        for (const placement of option.words.length ? placements : ["none"]) {
          const input = freeze(place(format.agent, placement, option.words));
          const snapshot = clone(input);
          const result = blockActions(input, blocked, "x");
          assert.deepEqual(input, snapshot, `blockActions changed its input for ${format.name} ${blocked.join(",")} ${placement}`);
          checked += 1;
          if (shouldRefuse(format.name, blocked, placement, option.dangerous)) {
            assert.equal(result.agent, undefined, `${format.name} ${blocked.join(",")} ${placement} ${option.words.join(" ")}`);
            assert.equal(result.note, undefined);
            assert.equal(result.env, undefined);
            const actions = blocked.filter((name) => name !== "push").map((name) => ACTION_TEXT[name]).join(" and ");
            const clause = format.name === "codex" && blocked.includes("delete") ? "" : ", because its own options in agents.config.json set the same things";
            assert.equal(result.problem,
              `${format.agent.title} has no way to switch off ${actions}, which approvalGates in agents.config.json asks for${clause}. Use another agent or a read-only call.`,
              `${format.name} ${blocked.join(",")} ${placement} ${option.words.join(" ")}`);
          } else if (!blocked.length) {
            assert.deepEqual(result, { agent: input, env: {} });
          } else {
            assertLimit(result, format.name, blocked, input);
          }
        }
      }
    }
  }
  assert.ok(checked > 900, `only ${checked} combinations checked`);
});

test("a Codex edit mode that starts with the workspace sandbox still gets the offline settings", () => {
  const agent = freeze(clone({
    ...shipped.codex,
    modeArgs: { ...shipped.codex.modeArgs, edit: ["--sandbox", "workspace-write", "--add-dir", "docs"] },
  }));
  const snapshot = clone(agent);
  const result = blockActions(agent, ["network"], "x");
  assert.deepEqual(agent, snapshot);
  assertLimit(result, "codex", ["network"], agent);
  assert.deepEqual(result.agent.modeArgs.edit.slice(-2), ["--add-dir", "docs"], "the rest of the edit mode stays");
});
