import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { createProtocol } from "./protocols.js";
import { HUB_ROOT, loadConfig } from "./config.js";
import { askAgent, buildArgs } from "./runner.js";

function harness(name, sessionId, readOnly = false, effort, model = name === "deepseek" ? undefined : "manual-model", helperEnv) {
  const sent = [], replies = [], failures = [];
  const protocol = createProtocol({
    agent: loadConfig().agents[name], cwd: process.cwd(), sessionId, readOnly,
    model, effort, helperEnv,
    send: event => sent.push(event), done: reply => replies.push(reply), fail: error => failures.push(error),
  });
  protocol.start();
  protocol.prompt("first");
  return { protocol, sent, replies, failures,
    reply(result) { protocol.receive({ id: sent.at(-1).id, result, jsonrpc: "2.0" }); },
  };
}

for (const name of ["claude", "antigravity"]) {
  test(name + " sends one message per prompt and ignores intermediate events", () => {
    const { protocol, sent, replies, failures } = harness(name, "old-id");
    assert.ok(protocol.args.includes("manual-model"));
    assert.ok(protocol.args.includes("old-id"));
    assert.ok(!protocol.args.includes("--dangerously-skip-permissions"));
    for (const text of ["first", "second"]) {
      if (text === "second") protocol.prompt(text);
      assert.equal(sent.at(-1).message.content, text);
      protocol.receive({ type: "assistant", event: "step_update" });
      protocol.receive(name === "claude"
        ? { type: "result", subtype: "success", session_id: "old-id", result: text }
        : { event: "result", result: { status: "SUCCESS", conversation_id: "old-id", response: text } });
    }
    assert.deepEqual(replies.map(r => r.text), ["first", "second"]);
    assert.equal(failures.length, 0);
  });
}

test("workers pass the effort the runner chose, and nothing when none was chosen", () => {
  for (const name of ["claude", "antigravity"]) {
    const args = harness(name, undefined, false, "high").protocol.args;
    assert.deepEqual(args.slice(args.indexOf("--effort"), args.indexOf("--effort") + 2), ["--effort", "high"], name);
    assert.equal(harness(name).protocol.args.includes("--effort"), false, name);
  }
  // Codex app-server takes effort on each turn rather than on the command line.
  for (const effort of ["medium", undefined]) {
    const codex = harness("codex", undefined, false, effort);
    assert.deepEqual(codex.protocol.args, ["app-server"]);
    codex.reply({});
    codex.reply({ thread: { id: "thread" } });
    const turn = codex.sent.at(-1);
    assert.equal(turn.method, "turn/start");
    assert.equal(turn.params.effort, effort);
    assert.equal("effort" in turn.params, Boolean(effort));
  }
});

test("Codex forwards the requested model and waits for turn completion", () => {
  const { protocol, sent, replies, failures, reply } = harness("codex");
  assert.equal(sent[0].method, "initialize");
  reply({});
  const start = sent.at(-1);
  assert.equal(start.method, "thread/start");
  assert.equal(start.params.sandbox, "workspace-write");
  assert.equal(start.params.model, "manual-model");
  reply({ thread: { id: "thread" } });
  for (const id of ["first", "second"]) {
    if (id === "second") protocol.prompt(id);
    assert.equal(sent.at(-1).method, "turn/start");
    reply({ turn: { id } });
    const params = { threadId: "thread", turnId: id };
    protocol.receive({ method: "item/completed", params: { ...params, item: { type: "agentMessage", text: id, phase: "final_answer" } } });
    protocol.receive({ method: "turn/completed", params: { ...params, turn: { id, status: "completed" } } });
  }
  assert.deepEqual(replies.map(r => r.text), ["first", "second"]);
  assert.equal(failures.length, 0);
});

test("DeepSeek assembles just the current turn and ignores thoughts", () => {
  const { protocol, sent, replies, failures, reply } = harness("deepseek");
  reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  assert.equal(sent.at(-1).method, "session/new");
  reply({ sessionId: "session" });
  for (const text of ["first", "second"]) {
    if (text === "second") protocol.prompt(text);
    assert.equal(sent.at(-1).method, "session/prompt");
    for (const sessionUpdate of ["agent_thought_chunk", "agent_message_chunk"]) {
      protocol.receive({ method: "session/update", params: { sessionId: "session",
        update: { sessionUpdate, content: { type: "text", text } } } });
    }
    reply({ stopReason: "end_turn" });
  }
  assert.deepEqual(replies.map(r => r.text), ["first", "second"]);
  assert.equal(failures.length, 0);
});

test("DeepSeek resumes via ACP and declines permission requests", () => {
  const { protocol, sent, reply, failures } = harness("deepseek", "existing");
  assert.ok(!protocol.args.includes("--permission-mode"));
  reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  assert.equal(sent.at(-1).method, "session/resume");
  assert.equal(sent.at(-1).params.sessionId, "existing");
  assert.equal(protocol.inTurn(), false, "what arrives while loading is history");
  reply({});
  assert.equal(protocol.inTurn(), true);
  const request = sent.at(-1);
  protocol.receive({ method: "session/request_permission", id: 99, params: {
    options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }],
  } });
  assert.equal(sent.at(-1).result.outcome.optionId, "no");
  protocol.receive({ id: request.id, result: { stopReason: "cancelled" } });
  assert.equal(failures.length, 1);
});

test("a Codex turn without any message is reported as missing, not as an empty answer", () => {
  const { protocol, replies, reply } = harness("codex");
  reply({});
  reply({ thread: { id: "thread" } });
  reply({ turn: { id: "first" } });
  protocol.receive({ method: "turn/completed", params: { threadId: "thread", turn: { id: "first", status: "completed" } } });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text ?? null, null, "Worker.done fails a reply without text");
});

test("Codex ignores events from other threads and fails an interrupted turn", () => {
  const { protocol, sent, reply, failures, replies } = harness("codex", "old");
  reply({});
  assert.equal(sent.at(-1).method, "thread/resume");
  assert.equal(sent.at(-1).params.approvalsReviewer, "auto_review");
  reply({ thread: { id: "old" } });
  reply({ turn: { id: "turn" } });
  protocol.receive({ method: "turn/completed", params: { threadId: "other", turn: { id: "turn" } } });
  assert.equal(replies.length, 0);
  protocol.receive({ method: "turn/completed", params: { threadId: "old", turn: { id: "turn", status: "interrupted" } } });
  assert.equal(failures.length, 1);
});

test("CLI worker settings allow skill reads without approving other MCP tools", () => {
  for (const readOnly of [true, false]) {
    const helperEnv = {
      AGENT_HUB_DEPTH: "1",
      AGENT_HUB_WORKSPACE_ROOT: "/assigned/workspace",
      AGENT_HUB_EDIT_TOKEN: "do-not-put-tokens-in-argv",
    };
    const claude = harness("claude", undefined, readOnly, undefined, undefined, helperEnv).protocol.args;
    const config = JSON.parse(claude[claude.indexOf("--mcp-config") + 1]);
    assert.equal(config.mcpServers["agent-hub"].env.AGENT_HUB_MODE, "skills-only");
    assert.equal(config.mcpServers["agent-hub"].env.AGENT_HUB_DEPTH, "1");
    assert.equal(config.mcpServers["agent-hub"].env.AGENT_HUB_WORKSPACE_ROOT, "/assigned/workspace");
    assert.equal(config.mcpServers["agent-hub"].env.AGENT_HUB_EDIT_TOKEN, undefined);
    const allowedAt = claude.indexOf("--allowedTools");
    assert.deepEqual(claude.slice(allowedAt + 1, allowedAt + 19),
      ["mcp__agent-hub__get_skills", "mcp__agent-hub__delegate_search", "mcp__agent-hub__find_files",
        "mcp__agent-hub__find_symbol", "mcp__agent-hub__semantic_search", "mcp__agent-hub__keyword_search", "mcp__agent-hub__hybrid_search", "mcp__agent-hub__find_references", "mcp__agent-hub__find_callers", "mcp__agent-hub__find_dependencies", "mcp__agent-hub__impact_analysis", "mcp__agent-hub__get_symbol_source", "mcp__agent-hub__file_outline", "mcp__agent-hub__inspect_file", "mcp__agent-hub__text_search", "mcp__agent-hub__symbol_context", "mcp__agent-hub__changed_symbols", "mcp__agent-hub__lsp_lookup"]);
    const agy = harness("antigravity", undefined, readOnly).protocol.args;
    const settings = JSON.parse(readFileSync(agy[agy.indexOf("--settings") + 1], "utf8"));
    const home = homedir().replaceAll("\\", "/");
    // Only the read-only hub path tools among MCP tools, and reads of the home folder, expanded to real paths.
    assert.deepEqual(settings.permissions.allow,
      ["mcp(agent-hub/get_skills)", "mcp(agent-hub/delegate_search)", "mcp(agent-hub/find_files)",
        "mcp(agent-hub/find_symbol)", "mcp(agent-hub/semantic_search)", "mcp(agent-hub/keyword_search)", "mcp(agent-hub/hybrid_search)", "mcp(agent-hub/find_references)", "mcp(agent-hub/find_callers)", "mcp(agent-hub/find_dependencies)", "mcp(agent-hub/impact_analysis)", "mcp(agent-hub/get_symbol_source)", "mcp(agent-hub/file_outline)", "mcp(agent-hub/inspect_file)", "mcp(agent-hub/text_search)", "mcp(agent-hub/symbol_context)", "mcp(agent-hub/changed_symbols)", "mcp(agent-hub/lsp_lookup)", `read_file(${home})`]);
    assert.doesNotMatch(JSON.stringify(settings), /\{home\}|\{hubRoot\}/);
    // Credential stores stay unreadable even though home is allowed (deny wins, verified live).
    for (const secret of [".codex/auth.json", ".claude/.credentials.json", ".dsh/.credentials.yaml", ".ssh", "AppData/Roaming"]) {
      assert.ok(settings.permissions.deny.includes(`read_file(${home}/${secret})`), secret);
    }
    assert.ok(settings.permissions.deny.some((rule) => /^read_file\(.*\/local\)$/.test(rule)), "hub local/ (Gemini key) not denied");
    // Both modes run agy in Turbo without a terminal sandbox; deny rules still apply.
    assert.equal(agy.includes("--sandbox"), false, "no terminal sandbox");
    assert.equal(settings.toolPermission, "always-proceed");
    assert.equal(settings.enableTerminalSandbox, false);
    if (readOnly) {
      // Read-only: shell commands and writes are denied outright.
      for (const rule of ["command", "command(*)", "run_command", "write_file(*)", "edit_file(*)"]) {
        assert.ok(settings.permissions.deny.includes(rule), rule);
      }
    } else {
      // Edit: shell commands and edits are not denied; credential denies above still apply.
      for (const rule of ["command", "write_file(*)", "edit_file(*)"]) {
        assert.equal(settings.permissions.deny.includes(rule), false, rule);
      }
    }
  }
});

test("read-only workers start each agent in its no-edit mode", () => {
  const claude = harness("claude", undefined, true).protocol.args;
  assert.equal(claude[claude.indexOf("--permission-mode") + 1], "plan");
  assert.ok(claude.includes("--permission-prompts"));
  const agy = harness("antigravity", undefined, true).protocol.args;
  assert.equal(agy[agy.indexOf("--mode") + 1], "plan");
  assert.ok(!agy.includes("accept-edits"));
  const settings = agy[agy.indexOf("--settings") + 1];
  const readSettings = JSON.parse(readFileSync(settings, "utf8"));
  assert.equal(readSettings.toolPermission, "always-proceed");
  assert.ok(readSettings.permissions.deny.includes("write_file"), "deny rules are what stop agy writing");
  const claudeRead = claude[claude.indexOf("--disallowedTools") + 1];
  assert.match(claudeRead, /Edit/);
  assert.ok(claude.includes("--strict-mcp-config"));

  const codex = harness("codex", undefined, true);
  codex.reply({});
  const start = codex.sent.at(-1);
  assert.equal(start.params.sandbox, "read-only");
  assert.equal(start.params.approvalPolicy, "never");
  assert.equal(start.params.approvalsReviewer, undefined);
});

test("read-only DeepSeek switches to read-only or refuses to run", () => {
  const ok = harness("deepseek", undefined, true);
  ok.reply({ protocolVersion: 1 });
  ok.reply({ sessionId: "s", modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write" }, { id: "read-only" }] } });
  assert.equal(ok.sent.at(-1).method, "session/set_mode");
  assert.equal(ok.sent.at(-1).params.modeId, "read-only");
  assert.equal(ok.failures.length, 0);

  const missing = harness("deepseek", undefined, true);
  missing.reply({ protocolVersion: 1 });
  missing.reply({ sessionId: "s", modes: { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write" }] } });
  assert.equal(missing.failures.length, 1);
  assert.ok(!missing.sent.some(m => m.method === "session/prompt"), "no prompt sent without read-only");
});

test("an agy turn cancelled by a denied tool is a failure, not an empty answer", () => {
  for (const result of [
    { conversation_id: "c", status: "CANCELLED_BY_TOOL_DENIAL", response: "" },
    { conversation_id: "c", status: "SUCCESS", response: "  " },
    { conversation_id: "c", status: "SOMETHING_NEW", response: "partial" },
  ]) {
    const { protocol, replies, failures } = harness("antigravity");
    protocol.receive({ event: "result", result });
    assert.equal(replies.length, 0, JSON.stringify(result));
    assert.equal(failures.length, 1);
  }
  const ok = harness("antigravity");
  ok.protocol.receive({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response: "fine" } });
  assert.deepEqual(ok.replies.map(r => r.text), ["fine"]);
});

test("an agy worker turn that stops after a refused tool fails; each turn is judged on its own", () => {
  const step = (step_index, step_type, state, tool_name) => ({ event: "step_update", step_update: { step_index, step_type, state, tool_name } });
  const result = response => ({ event: "result", result: { conversation_id: "c", status: "SUCCESS", response } });

  const denied = harness("antigravity", undefined, true);
  for (const e of [step(1, "agent_response", "DONE"), step(2, "tool", "ERROR", "run_command"), step(3, "tool", "DONE", "read_file"), result("I'll start by listing.")]) {
    denied.protocol.receive(e);
  }
  assert.equal(denied.replies.length, 0);
  assert.match(denied.failures[0].message, /run_command was refused/);

  const good = harness("antigravity", undefined, true);
  for (const e of [step(1, "tool", "DONE", "read_file"), step(2, "agent_response", "DONE"), result("one")]) good.protocol.receive(e);
  good.protocol.prompt("second"); // tool steps from the first turn do not count against it
  for (const e of [step(0, "agent_response", "DONE"), result("two")]) good.protocol.receive(e);
  assert.deepEqual(good.replies.map(r => r.text), ["one", "two"]);
  assert.equal(good.failures.length, 0);
});

test("agy refusals say what was denied and why, in one short line per tool", async () => {
  const { agyProblem, agyTurnTracker } = await import("./protocols.js");
  const denied = agyProblem({ status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }, { action: "command", display_name: "Bash" }, "junk"] });
  assert.match(denied, /without a reply \(status SUCCESS\)\. agy denied: command Bash\. /);
  assert.match(denied, /get_skills and the workspace lookup tools/);
  assert.equal(denied.match(/command Bash/g).length, 1);
  assert.doesNotMatch(agyProblem({ status: "SUCCESS", response: "" }), /agy denied:/);
  assert.equal(agyProblem({ status: "SUCCESS", response: "fine" }), null);

  const tracker = agyTurnTracker();
  const long = "permission check failed for read_file \"C:/x\": Permission denied " + "y".repeat(400) + "\nDo not attempt to circumvent this denial";
  tracker.step({ step_type: "tool", step_index: 3, state: "ERROR", tool_name: "read_file", tool_info: { error: { message: long } } });
  const problem = tracker.problem();
  assert.match(problem, /read_file \(permission check failed for read_file "C:\/x": Permission denied y+…\) was refused/);
  assert.match(problem, /get_skills and the workspace lookup tools/);
  assert.doesNotMatch(problem, /circumvent/, "only the first line of the error");
  // A final answer after the refusal means the turn is fine.
  tracker.step({ step_type: "agent_response", step_index: 4 });
  assert.equal(tracker.problem(), null);
});

test("agy: denied actions are named on failed statuses too, and tool errors are one redacted line", async () => {
  const { agyProblem, agyTurnTracker } = await import("./protocols.js");
  const cancelled = agyProblem({ status: "CANCELLED_BY_TOOL_DENIAL", error: "turn cancelled", denied_actions: [{ action: "command", display_name: "Bash" }] });
  assert.match(cancelled, /status CANCELLED_BY_TOOL_DENIAL: .* agy denied: command Bash\./);
  const tracker = agyTurnTracker();
  tracker.step({ step_type: "tool", step_index: 1, state: "ERROR", tool_name: "run_command",
    tool_info: { error: { message: "  curl failed: api_key=abc123SECRET\r\nsecond line" } } });
  const problem = tracker.problem();
  assert.match(problem, /run_command \(curl failed: api_key=\*\*\*\)/);
  assert.doesNotMatch(problem, /abc123SECRET|\r|second line/);
});

// Trimmed ACP session/new options. Put the other provider first and preserve JSON whitespace.
const flash = '["deepseek-official", "deepseek-flash"]';
const DSH_MODEL_OPTION = {
  id: "model", category: "model", type: "select", currentValue: '["deepseek-official","deepseek-v4-flash"]',
  options: [
    { group: "deepseek-account", options: [{ value: '["deepseek-account","deepseek-flash"]' }] },
    { group: "deepseek-official", options: [{ value: flash }] },
  ],
};
const DSH_EFFORT_OPTION = { id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select",
  currentValue: "high", options: ["off", "low", "high", "max"].map((value) => ({ value, name: value })) };

function deepseekSession(result, effort) {
  const call = harness("deepseek", undefined, false, effort, loadConfig().agents.deepseek.model);
  call.reply({ protocolVersion: 1 });
  call.reply({ sessionId: "s", ...result });
  return call;
}

test("DeepSeek waits for mode, model on the current provider, then effort before prompting", () => {
  const { sent, reply } = deepseekSession({
    modes: { currentModeId: "read-only", availableModes: [{ id: "workspace-write" }] },
    configOptions: [DSH_EFFORT_OPTION, { ...DSH_MODEL_OPTION, id: "pick" }],
  }, "max");
  assert.equal(sent.at(-1).method, "session/set_mode");
  for (const [configId, value] of [["pick", flash], ["reasoning_effort", "max"]]) {
    reply({});
    assert.equal(sent.at(-1).method, "session/set_config_option");
    assert.deepEqual(sent.at(-1).params, { sessionId: "s", configId, value });
  }
  reply({});
  assert.deepEqual(sent.slice(2).map(m => m.method), ["session/set_mode", "session/set_config_option", "session/set_config_option", "session/prompt"]);
});

test("DeepSeek recognizes model by id, skips the current model and accepts a different provider if needed", () => {
  const option = { ...DSH_MODEL_OPTION, category: undefined };
  const current = deepseekSession({ configOptions: [{ ...option, currentValue: flash }] });
  assert.equal(current.sent.at(-1).method, "session/prompt");
  const [account] = option.options;
  const other = deepseekSession({ configOptions: [{ ...option, options: [account] }] });
  assert.equal(other.sent.at(-1).params.value, account.options[0].value);
});

test("DeepSeek refuses missing or malformed model choices before prompting", () => {
  for (const result of [{}, { models: { availableModels: [] } }, { configOptions: [
    { ...DSH_MODEL_OPTION, options: [{ value: "bad JSON" }, { value: '[null,"deepseek-flash"]' }, { value: DSH_MODEL_OPTION.currentValue }] },
  ] }]) {
    const call = deepseekSession(result);
    assert.match(call.failures[0].message, /does not offer model "deepseek-flash"/);
    assert.equal(call.sent.at(-1).method, "session/new");
  }
});

test("ACP still supports session/set_model for agents advertising models", () => {
  const { sent, reply } = deepseekSession({ models: { availableModels: [{ modelId: "deepseek-flash" }] } });
  assert.equal(sent.at(-1).method, "session/set_model");
  assert.deepEqual(sent.at(-1).params, { sessionId: "s", modelId: "deepseek-flash" });
  reply({});
  assert.equal(sent.at(-1).method, "session/prompt");
});

test("DeepSeek's configured model leaves the native headless command unchanged; model alone needs a provider", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hub-protocols-"));
  const before = process.env.AGENT_HUB_STATE_DIR;
  process.env.AGENT_HUB_STATE_DIR = stateDir;
  t.after(() => {
    if (before === undefined) delete process.env.AGENT_HUB_STATE_DIR;
    else process.env.AGENT_HUB_STATE_DIR = before;
    rmSync(stateDir, { recursive: true, force: true });
  });
  const config = loadConfig();
  const agent = config.agents.deepseek;
  assert.equal(agent.model, "deepseek-flash");
  assert.equal(agent.modelArgs, undefined);
  const args = buildArgs(agent, "q", undefined, agent.model, true);
  const [toolsPatch] = args.splice(7, 1, "TOOLS");
  assert.deepEqual(args, [
    "--profile", "headless", "--patch", HUB_ROOT + "/dsh/headless.patch.yml",
    "--patch", HUB_ROOT + "/dsh/lean.patch.yml", "--patch", "TOOLS", "--permission-mode", "read-only", "--json", "-",
  ]);
  // Reading, the shell that the read-only sandbox holds, the web and the hub's own tools: nothing that writes, and no other MCP server.
  const [registry, ...others] = parse(readFileSync(toolsPatch, "utf8"));
  assert.equal(registry.id, "tool-registry-native");
  const own = registry.config.allow.filter((name) => !name.startsWith("mcp__agent-hub__"));
  assert.deepEqual(own.sort(), ["bash", "glob", "grep", "job_kill", "job_list", "job_output", "pwsh", "read", "read_image", "skill", "todo_write", "web_fetch", "web_search"]);
  assert.ok(registry.config.allow.includes("mcp__agent-hub__get_skills") && registry.config.allow.includes("mcp__agent-hub__hybrid_search"));
  assert.deepEqual(others, [{ id: "tool-fs", config: { applyPatch: false } }]);
  await assert.rejects(askAgent(config, "deepseek", { prompt: "q", model: "other" }), /Pass provider and model together/);
});

test("the shipped lean patch disables exactly the entries of the unused tools", () => {
  const source = readFileSync(join(HUB_ROOT, "dsh", "lean.patch.yml"), "utf8");
  const parsed = parse(source);
  assert.ok(Array.isArray(parsed));
  assert.deepEqual(parsed.map(entry => entry.id), [
    "tool-workflow", "tool-subagent", "tool-subagent-fork", "tool-subagent-control", "tool-goal",
    "mcp-resources",
  ]);
  for (const entry of parsed) assert.equal(entry.disabled, true, entry.id);
  assert.match(source, /104 real helper sessions/);
  assert.match(source, /todo_write/);
  assert.match(source, /agents\.config\.json/);
});

test("DeepSeek ACP workers add the lean patch only when the configured agent has it", () => {
  const shipped = loadConfig().agents.deepseek;
  const headless = join(HUB_ROOT, "dsh", "headless.patch.yml");
  const lean = join(HUB_ROOT, "dsh", "lean.patch.yml");
  const withLean = createProtocol({
    agent: shipped, cwd: process.cwd(), send() {}, done() {}, fail() {},
  });
  assert.deepEqual(withLean.args, ["--profile", "acp", "--patch", headless, "--patch", lean]);
  const withoutLeanArgs = shipped.args.filter((arg, index, args) =>
    !(args[index - 1] === "--patch" && arg === "{hubRoot}/dsh/lean.patch.yml"));
  const withoutLean = createProtocol({
    agent: { ...shipped, args: withoutLeanArgs }, cwd: process.cwd(), send() {}, done() {}, fail() {},
  });
  assert.deepEqual(withoutLean.args, ["--profile", "acp", "--patch", headless]);
});

test("DeepSeek workers set effort as a session option, and leave the session alone without one", () => {
  // The command line never carries effort: ACP sessions ignore the headless patch.
  assert.ok(!harness("deepseek", undefined, false, "max").protocol.args.some((arg) => arg.includes("effort")));
  const max = harness("deepseek", undefined, false, "max");
  max.reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  max.reply({ sessionId: "session", configOptions: [{ id: "model", category: "model", currentValue: "m", options: [] }, DSH_EFFORT_OPTION] });
  assert.deepEqual(max.sent.at(-1), { jsonrpc: "2.0", id: max.sent.at(-1).id, method: "session/set_config_option",
    params: { sessionId: "session", configId: "reasoning_effort", value: "max" } });
  max.reply({});
  assert.equal(max.sent.at(-1).method, "session/prompt", "the prompt waits until the effort is set");

  // Already at the wanted level: nothing to set. No effort asked: nothing to set either.
  for (const effort of ["high", undefined]) {
    const call = harness("deepseek", undefined, false, effort);
    call.reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    call.reply({ sessionId: "session", configOptions: [DSH_EFFORT_OPTION] });
    assert.equal(call.sent.at(-1).method, "session/prompt", String(effort));
  }

  // Asked for an effort the session does not offer (or no effort option at all): fail, never run at another level.
  for (const configOptions of [[{ ...DSH_EFFORT_OPTION, options: [{ value: "low" }] }], [], undefined]) {
    const call = harness("deepseek", undefined, false, "max");
    call.reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    call.reply({ sessionId: "session", configOptions });
    assert.equal(call.failures.length, 1);
    assert.match(call.failures[0].message, /did not offer reasoning effort "max"/);
    assert.ok(!call.sent.some((m) => m.method === "session/prompt"));
  }
});
