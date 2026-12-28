// Runs one agent CLI for one prompt, with the loop guards, the folder edit lock and a call log.
import { GeminiReader } from "./gemini-client.js";
import { helperNotes, promptNoteFor } from "./helper-prompt.js";
import { helperSkillsNote } from "./skill-context.js";
import { WORKSPACE_ROOT_ENV } from "./file-index.js";
import { openSession, readReply } from "./sessions.js";
import { takeEditLock, takeSlot } from "./locks.js";
import { cancelledError, killTree, lineSplitter, trace, trackChild } from "./workers.js";
import { workerSupportsReadOnly } from "./protocols.js";
import { createTokenCounter } from "./metrics/token-counter.js";
import { createUseCounter } from "./metrics/use-counter.js";
import { noteEvent, toolPhrase } from "./progress.js";
import { openLiveCall } from "./live-feed.js";
import { helperRole } from "./helper-role.js";
import { blockActions, limitReading } from "./delegation/action-gates.js";
import { evaluateActionGates, evaluateDelegationPolicy, resolveApproval } from "./delegation/policy.js";
import { readSettings } from "./harness-hub/settings.js";
import { startRecording } from "./history/recorder.js";
import { copyForCall } from "./parts/origin.js";
import { resolveRole } from "./plugins/extensions.js";
import { codexWithoutServers } from "./codex-servers.js";
import { hiddenVariables, hideFromHelpersError, privateVariables } from "./private-variables.js";
import { changesForReviewer, changesOfCopy } from "./review/changes.js";
import { workOfCall } from "./review/work.js";
import { resolveWorkspace } from "./workspaces/overlay.js";
import { spawn } from "cross-spawn";
import { appendFileSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  HUB_ROOT,
  SUB_HELPER_ENV,
  commandExists,
  currentCaller,
  currentDepth,
  dshPatchDir,
  effortArgs,
  helperSettings,
  helperToolsError,
  hubEnv,
  hubArgument,
  leanPatchArgs,
  modelAliasEntries,
  supportsReadOnly,
} from "./config.js";
import { dshSavedRoutePaths, resolveDshRoute } from "./dsh-route.js";
import { programFile } from "./executable-lookup.js";
import { subHelperSettings } from "./sub-helper.js";

export { promptNoteFor, supportsReadOnly };

// AGENT_HUB_STATE_DIR moves the call log, sessions, in-flight slots and locks (tests use a temp folder).
export const STATE_DIR = process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
export const LOG_DIR = join(STATE_DIR, "logs");
const INFLIGHT_DIR = join(STATE_DIR, "run");
export const LOCK_DIR = join(STATE_DIR, "locks");
const helperUses = createUseCounter({ stateDir: STATE_DIR, isHelper: true });
// cmd.exe, which runs npm's .cmd shims, refuses command lines past 8191 characters.
const WINDOWS_CMD_LIMIT = 8191;
// After a timeout kill, give the helper this long to close its pipes before giving up on them.
const CLOSE_GRACE_MS = 3000;
/** Roles that review a change and get it from the hub. */
const REVIEW_ROLES = new Set(["auditor", "debloater"]);
// Edit tokens of persistent workers: stable per conversation slot within this hub process, so a
// reused worker (whose environment was fixed when it started) still matches its own lock.
const WORKER_TOKEN_SECRET = randomUUID();

/**
 * A guard said no before anything ran. `code` is "busy" when only the in-flight cap stood in the way, "folder_busy"
 * when another helper edits this folder, and "disabled", "not_installed" or "self_call" when this agent cannot be
 * called at all.
 */
export class HubRefusal extends Error {
  constructor(message, code) {
    super(message);
    if (code) this.code = code;
  }
}

/**
 * The agent was started and gave no answer. `wasStopped`: by a timeout or a cancelled call, not by its own error.
 * `usedTools` is false only when its output was readable and showed no tool call, so it cannot have changed a file.
 */
export class AgentFailure extends Error {
  constructor(message, { wasStopped = false, usedTools = true, wasResumed = false } = {}) {
    super(message);
    this.wasStopped = wasStopped;
    this.usedTools = usedTools;
    this.wasResumed = wasResumed;
  }
}

/** True when a hub above this one was started read-only, so everything below it must be too. */
export function inheritedReadOnly() {
  return process.env.AGENT_HUB_READ_ONLY === "1";
}

/**
 * The settings for calls in this folder: the hub's own, or with those of the workspace it belongs to. A broken
 * workspaces file refuses the call, because its rules may forbid what the call is about to do. `options`: see resolveWorkspace.
 */
export function folderSettings(config, folder, options) {
  const { config: settings, name, problem } = orRefuse(() => resolveWorkspace(STATE_DIR, config, folder || process.cwd(), options));
  if (problem) throw new HubRefusal(`${problem} Fix it with: agent-hub workspaces list`, "workspace");
  return { config: settings, workspace: name };
}

/** What `action` gives; its error becomes a refusal, because nothing has run yet. */
function orRefuse(action) {
  try {
    return action();
  } catch (error) {
    throw new HubRefusal(error.message);
  }
}

/** The base role and the instructions of a role that a plugin adds ("plugin:role"). Any other role stays as it is. */
export function pluginRole(role) {
  if (typeof role !== "string" || !role.includes(":")) return { role };
  return orRefuse(() => resolveRole(STATE_DIR, role));
}

/**
 * Skills preloaded for a CLI helper: the config's floor for this mode (helperSkills.edit or
 * helperSkills.read), then the caller's picks. The floor keeps a skill an editing helper almost
 * always needs from depending on the caller remembering it.
 */
export function helperSkillNames(config, readOnly, selected) {
  const floors = config.helperSkills ?? {};
  const shape = "helperSkills in agents.config.json must be an object whose only keys are edit and read, each an array of skill names.";
  // A typo such as "edits" would otherwise drop the floor without a word.
  if (typeof floors !== "object" || Array.isArray(floors) || floors === null
      || Object.keys(floors).some(key => !["edit", "read"].includes(key))
      || Object.values(floors).some(names => !Array.isArray(names))) {
    throw new HubRefusal(shape);
  }
  return [...new Set([...(floors[readOnly ? "read" : "edit"] ?? []), ...(selected ?? [])])];
}

/** The shared-skills note for a helper's prompt; an unknown or unreadable skill is a refusal. */
export function helperSkillsPrompt(config, { api, readOnly, skills, findFiles = false }) {
  if (!config.includeSharedSkills) return undefined;
  const names = api ? [] : helperSkillNames(config, readOnly, skills);
  try {
    return helperSkillsNote(names, { api, findFiles });
  } catch (err) {
    throw new HubRefusal("Shared skills: " + err.message);
  }
}

/**
 * The reasoning effort for this call: the caller's choice, else the agent's configured default,
 * else none (the CLI's own default). Only values listed in the agent's efforts are passed on, so
 * nothing a caller sends ends up as a free-form CLI argument.
 */
export function effortFor(agent, agentName, requested) {
  const chosen = requested || agent.effort;
  if (!chosen) return undefined;
  const title = agent.title || agentName;
  if (!Array.isArray(agent.effortArgs) || !agent.effortArgs.length || !agent.args?.includes("{effort}")) {
    // Without {effort} in args a one-shot call would drop the flag while the log claims the effort.
    throw new HubRefusal(`${title} has no effort setting in agents.config.json (needs effortArgs, efforts and {effort} in args).`);
  }
  const allowed = Array.isArray(agent.efforts) ? agent.efforts : [];
  if (!allowed.includes(chosen)) {
    throw new HubRefusal(`${title} does not take effort "${chosen}". Choose one of: ${allowed.join(", ") || "none configured"}.`);
  }
  return chosen;
}

/** Environment variables for one hub-started helper. The workspace root scopes its find_files tool. */
export function helperEnvVars({
  agentName, depth, callId, scope, readOnly, sharedSkills, editTokens = [], workspaceRoot, subHelper = "",
}) {
  return {
    AGENT_HUB_MODE: "skills-only",
    AGENT_HUB_CALLER: agentName, // who asks when the helper calls the hub itself
    AGENT_HUB_SKILL_SERVER: join(HUB_ROOT, "src", "server.js"),
    AGENT_HUB_DEPTH: String(depth + 1),
    AGENT_HUB_PARENT_CALL: callId,
    AGENT_HUB_SCOPE: scope,
    AGENT_HUB_READ_ONLY: readOnly ? "1" : "",
    // The helper's own lifecycle hooks read this: its prompt already carries the index, and
    // with shared skills off it should get none after compaction either.
    AGENT_HUB_SHARED_SKILLS: sharedSkills ? "1" : "0",
    [WORKSPACE_ROOT_ENV]: workspaceRoot,
    ...(process.env.AGENT_HUB_STATE_DIR ? { AGENT_HUB_STATE_DIR: process.env.AGENT_HUB_STATE_DIR } : {}),
    ...(process.env.AGENT_HUB_CONFIG ? { AGENT_HUB_CONFIG: process.env.AGENT_HUB_CONFIG } : {}),
    // Lets helpers this call starts edit inside the folders held by this call and the calls above
    // it, which are all waiting on them. Read-only calls hold nothing and pass nothing on.
    AGENT_HUB_EDIT_TOKEN: readOnly ? "" : editTokens.filter(Boolean).join(","),
    // Only a depth-0 call to an agent with a valid subHelper sets the agent name; every other call
    // empties it so a nested process can never inherit an enabled signal.
    [SUB_HELPER_ENV]: subHelper || "",
  };
}

/** Edit tokens of the calls above this one, outermost first. */
function inheritedTokens() {
  return (process.env.AGENT_HUB_EDIT_TOKEN || "").split(",").filter(Boolean);
}

/**
 * The agent as this call runs it. alibaba: true layers the agent's "alibaba" block (model, efforts, args,
 * effortArgs) over it; false or omitted keeps the native route. Alibaba calls always run one-shot.
 */
export function routedAgent(agent, alibaba) {
  if (alibaba !== undefined && typeof alibaba !== "boolean") throw new HubRefusal("alibaba must be true or false.");
  if (!alibaba) return agent;
  if (!agent.alibaba) throw new HubRefusal(`${agent.title || "This agent"} has no alibaba option.`);
  return { ...agent, ...agent.alibaba, oneShot: true };
}

/** The model this call runs: a configured short alias resolves to its full ID; other IDs pass through. */
export function resolveModel(agent, model) {
  if (!model) return model;
  const match = modelAliasEntries(agent).find((entry) => entry.alias === model);
  return match ? match.id : model;
}

/**
 * Ask `agentName` the prompt and resolve with its answer.
 * Throws HubRefusal when a guard says no, and Error when the CLI fails.
 * `activity` ({ last }) is updated whenever the helper prints something, for progress reports.
 */
export async function askAgent(hubConfig, agentName, {
  prompt, skills, cwd, sessionId, fresh, scope, model, effort, alibaba, provider, profile, timeoutSec, pool, reader, readOnly,
  activity = {}, signal, allowSelfCall, panel, role, origin, blind = false, approval,
} = {}) {
  const isReader = Boolean(readOnly) || inheritedReadOnly() || hubConfig.agents[agentName]?.provider === "gemini";
  const { config, workspace } = folderSettings(hubConfig, cwd, { isEditing: !isReader });
  const { role: chosenRole, note: roleNote } = pluginRole(role);
  const baseAgent = config.agents[agentName];
  const caller = currentCaller();
  const depth = currentDepth();

  if (!baseAgent) throw new HubRefusal(`Unknown agent "${agentName}".`);
  const settingsProblem = helperToolsError(config) ?? hideFromHelpersError(config);
  if (settingsProblem) throw new HubRefusal(settingsProblem);
  if (alibaba !== undefined && typeof alibaba !== "boolean") throw new HubRefusal("alibaba must be true or false.");
  const dynamicCapable = Boolean(baseAgent.dynamicRoutes);
  if (!dynamicCapable && (provider !== undefined || profile !== undefined)) {
    throw new HubRefusal(`${baseAgent.title || agentName} does not accept provider or profile selectors.`);
  }
  const dynamicRequested = dynamicCapable && (provider !== undefined || profile !== undefined || model !== undefined);
  if (dynamicRequested && alibaba !== undefined) {
    throw new HubRefusal("Choose either alibaba or provider/model/profile selectors, not both.");
  }
  let agent = routedAgent(baseAgent, alibaba);
  if (!agent.enabled) {
    const where = workspace ? `agents.config.json or in the workspace "${workspace}"` : "agents.config.json";
    throw new HubRefusal(`${agent.title || agentName} is disabled in ${where}.`, "disabled");
  }
  const api = agent.provider === "gemini";
  const readOnlyCall = api || Boolean(readOnly) || inheritedReadOnly();
  if (allowSelfCall !== undefined && typeof allowSelfCall !== "boolean") {
    throw new HubRefusal("allowSelfCall must be true or false.");
  }
  if (allowSelfCall === true) {
    if (agentName !== caller) throw new HubRefusal("Self-delegation can only call the same agent.");
    if (depth !== 1) throw new HubRefusal("Self-delegation is only allowed from a depth-1 helper.");
    if (!readOnlyCall) throw new HubRefusal("Self-delegation is only allowed for read-only calls.");
  }
  if (agentName === caller && allowSelfCall !== true) {
    throw new HubRefusal(`${agentName} cannot call itself through the hub.`, "self_call");
  }
  const subHelper = depth === 0 ? subHelperSettings(baseAgent, agentName) : undefined;
  if (!prompt || !prompt.trim()) throw new HubRefusal("The prompt is empty.");
  if (fresh && sessionId) throw new HubRefusal("Choose either fresh or session_id.");
  const callRole = helperRole({ role: chosenRole, prompt, readOnly: readOnlyCall });
  const policy = evaluateDelegationPolicy(config, { role: callRole, readOnly: readOnlyCall, caller, agent: agentName });
  const gate = resolveApproval({
    policy,
    interactive: approval?.interactive === true,
    approved: approval?.approved === true,
  });
  if (!gate.allowed) throw new HubRefusal(gate.message, gate.reasonCode);
  const { blocked } = evaluateActionGates(config, {
    readOnly: readOnlyCall, interactive: approval?.interactive === true, approved: approval?.actions === true,
  });
  const gated = blockActions(agent, blocked, agentName);
  if (gated.problem) throw new HubRefusal(gated.problem, "action_gate");
  agent = readOnlyCall ? limitReading(gated.agent) : gated.agent;

  let dynamicRoute, dynamicEffort;
  if (dynamicRequested) {
    if (provider === undefined || model === undefined) {
      throw new HubRefusal("Pass provider and model together to call a saved DSH route.");
    }
    if (profile !== undefined && profile !== "desktop" && profile !== "headless") {
      throw new HubRefusal('profile must be "desktop" or "headless".');
    }
    const resolution = await resolveDshRoute({ provider, model, profile });
    if (!resolution.ok) throw new HubRefusal(resolution.message);
    dynamicRoute = resolution.route;
    dynamicEffort = effort ?? agent.effort;
    if (dynamicEffort !== undefined && !dynamicRoute.model.efforts.includes(dynamicEffort)) {
      const requested = typeof dynamicEffort === "string" ? dynamicEffort : String(dynamicEffort).slice(0, 64);
      const allowed = dynamicRoute.model.efforts;
      throw new HubRefusal(
        `Saved DSH model "${dynamicRoute.provider.provider}/${dynamicRoute.model.id}" does not declare effort ${JSON.stringify(requested)}. ` +
        (allowed.length ? `Choose one of: ${allowed.join(", ")}.` : "Omit effort."),
      );
    }
  }
  // Same rule as the MCP schema: a CLI agent takes a model choice only through modelArgs. Without them a
  // one-shot call would silently run its default (DeepSeek: dsh has no model flag; its model is config).
  if (model && !api && !agent.modelArgs?.length && !dynamicRoute) {
    throw new HubRefusal(`${agent.title || agentName} has no model option; it always runs ${agent.model || "its CLI's default model"}.`);
  }
  if (skills?.length && api) throw new HubRefusal("The Gemini API reader does not accept skills; it gets the core rules only.");
  if (skills?.length && !config.includeSharedSkills) throw new HubRefusal("Shared skills are disabled in the hub configuration.");
  // A read-only helper must not get edits done by asking someone else.
  if (readOnlyCall && !supportsReadOnly(agent)) {
    throw new HubRefusal(
      `${agent.title || agentName} has no read-only mode in agents.config.json (needs "{mode}" in args and modeArgs.read)` +
      (inheritedReadOnly() ? ", and this request comes from a read-only helper." : "."),
    );
  }

  // Guard 1: depth travels through env (works when the agent passes its env on to the MCP servers it starts).
  if (depth >= config.maxDepth) {
    throw new HubRefusal(
      `Refused: this request is already ${depth} hub hops deep (maxDepth ${config.maxDepth}). Answer it yourself instead of delegating again.`,
    );
  }
  if (api && sessionId) throw new HubRefusal("Gemini uses automatic in-memory MCP conversations only.");
  if (!api && !commandExists(agent.command)) {
    throw new HubRefusal(`"${agent.command}" is not on PATH, so ${agent.title || agentName} cannot be called yet.`, "not_installed");
  }
  if (signal?.aborted) throw new HubRefusal(`The call to ${agentName} was cancelled before it started.`);

  // Preamble, then the agent's own note (e.g. agy cannot get approvals), then the read-only note.
  const notes = helperNotes(config, {
    agent, caller, api, blind, readOnly: readOnlyCall, role: callRole, roleNote, subHelper, blockedNote: gated.note,
    skillsNote: helperSkillsPrompt(config, { api, readOnly: readOnlyCall, skills, findFiles: !api }),
    helperTools: api ? null : helperSettings(config),
  });
  const skillsForHelper = !api && config.includeSharedSkills ? helperSkillNames(config, readOnlyCall, skills) : [];
  let fullPrompt = notes.length ? `${notes.join("\n\n")}\n\n${prompt}` : prompt;
  // Use the canonical workspace for permission checks and locks, including Windows 8.3 aliases.
  let folder;
  try {
    folder = realpathSync.native(cwd || process.cwd());
  } catch {
    throw new HubRefusal(`The folder ${cwd || process.cwd()} does not exist. Pass an existing cwd.`);
  }
  if (!statSync(folder).isDirectory()) {
    throw new HubRefusal(`The folder ${cwd || process.cwd()} is not a directory. Pass an existing folder as cwd.`);
  }
  // Files are read, edited and locked in the copy itself. Everything about whose work it is goes by the project.
  const copy = orRefuse(() => copyForCall(folder, { isEditing: !readOnlyCall }));
  let chosenModel, chosenEffort, routeEndpoint;
  if (dynamicRoute) {
    chosenModel = dynamicRoute.model.id;
    chosenEffort = dynamicEffort;
    routeEndpoint = dynamicRoute.endpoint;
    let paths;
    try {
      paths = dshSavedRoutePaths(dynamicRoute, chosenEffort, dshPatchDir());
    } catch {
      throw new HubRefusal("Could not prepare the generated DSH route patch.");
    }
    const leanArgs = leanPatchArgs(agent);
    agent = {
      ...agent,
      model: chosenModel,
      modelArgs: undefined,
      effort: undefined,
      effortArgs: undefined,
      efforts: dynamicRoute.model.efforts,
      oneShot: true,
      args: [
        "--profile", "headless",
        "--patch", join(HUB_ROOT, "dsh", "headless.patch.yml"),
        ...leanArgs,
        "--patch", paths.providerPath,
        "--patch", paths.modelPath,
        "{mode}", "--json", "{session}", "-",
      ],
    };
  } else {
    chosenModel = resolveModel(agent, model || agent.model);
    chosenEffort = effortFor(agent, agentName, effort);
  }
  const timeoutMs = (timeoutSec ?? config.defaultTimeoutSec) * 1000;
  const callId = randomUUID();
  const started = Date.now();
  activity.deadline = started + timeoutMs;
  // A fallback gets the activity of the agent before it, but not its tokens.
  const tokenCounter = activity.tokenCounter = createTokenCounter();

  // Guard 2: in-flight cap across every hub process on this machine. A call loop is a chain of
  // calls that are all running at once, so this bounds it even when the env depth gets lost.
  // Counting and registering happen under one lock, so simultaneous calls cannot both slip in.
  const slot = await takeSlot({
    lockDir: LOCK_DIR, slotDir: INFLIGHT_DIR, max: config.maxInFlight, callId,
    info: { caller, agent: agentName, depth, readOnly: readOnlyCall },
  });
  if (!slot.release) {
    throw new HubRefusal(
      `Refused: ${slot.running} hub calls are already running (maxInFlight ${config.maxInFlight}). Answer it yourself or try again later.`,
      "busy",
    );
  }

  const work = depth === 0 ? workOfCall(STATE_DIR, origin, folder) : undefined;
  const isReview = REVIEW_ROLES.has(chosenRole) && !blind;
  let editLock, session, result, reply, worker, failure, refusal, live, recording, changes, pooled = false;
  try {
    // A role that was only guessed from the prompt gets no diff: "review this plan" is not about the code.
    if (isReview && agent.promptVia !== "arg") {
      changes = await (copy?.name ? changesOfCopy(copy) : changesForReviewer(folder, { since: work?.since }));
      if (changes) fullPrompt += `\n\n${changes.text}`;
    }
    session = openSession({
      policy: (api ? reader : agent.responseFormat) && config.sessions, scope, caller,
      // The Alibaba route is its own conversation: it never resumes, or is resumed by, the native one.
      agentName: alibaba ? `${agentName}:alibaba` : agentName,
      endpoint: routeEndpoint,
      cwd: folder, model: chosenModel, effort: chosenEffort, fresh, sessionId, readOnly: readOnlyCall,
    });
    // Persistent workers only for tracked conversations in an MCP server that opted in. The standalone
    // CLI, explicit session ids and parallel scratch sessions (no slot) stay one-shot.
    // A worker that cannot be started read-only (DeepSeek's ACP profile) leaves read-only calls to the
    // one-shot CLI, whose read-only preset is enforced. Blocked actions exist only in the one-shot arguments.
    pooled = Boolean(!api && allowSelfCall !== true && pool && session.slot && agent.responseFormat && !agent.oneShot
      && !blocked.length && (!readOnlyCall || workerSupportsReadOnly(agent)));

    // Guard 3: one editing helper per folder tree, so two agents never overwrite each other's work.
    if (!readOnlyCall && config.editLocks !== false) {
      editLock = await takeEditLock({
        lockDir: LOCK_DIR, folder, info: { caller, agent: agentName, callId },
        inheritedTokens: inheritedTokens(),
        token: pooled ? createHash("sha256").update(WORKER_TOKEN_SECRET + session.slot).digest("hex") : undefined,
      });
      if (!editLock.release) {
        session.abandon();
        const h = editLock.holder;
        throw new HubRefusal(
          `Refused: ${h.agent} (asked by ${h.caller}) has been editing ${h.folder} since ${h.since}. ` +
          "Two agents editing the same files would overwrite each other's work. Wait for that call to finish, " +
          "pass read_only for questions and reviews, or give a different cwd.",
          "folder_busy",
        );
      }
    }

    const env = !api && hubEnv({
      ...helperEnvVars({
        agentName,
        depth,
        callId,
        scope: session.scope,
        readOnly: readOnlyCall,
        sharedSkills: Boolean(config.includeSharedSkills),
        editTokens: [...inheritedTokens(), editLock?.token],
        workspaceRoot: folder,
        subHelper: subHelper ? agentName : "",
      }),
      ...gated.env,
    }, [...privateVariables(STATE_DIR), ...hiddenVariables(config)]);

    // Codex takes these only as arguments, and which ones depends on its settings and the folder.
    const switchedOff = agent.responseFormat === "codex" && (readOnlyCall || blocked.some((action) => action !== "push"))
      ? await codexWithoutServers(agent.command, { folder, env }) : [];

    // Cancelled while waiting for the locks: stop before anything runs (finally releases them).
    if (signal?.aborted) throw cancelledError();

    let args;
    if (!api && !pooled) {
      args = buildArgs(agent, fullPrompt, session.id, chosenModel, readOnlyCall, chosenEffort, env, switchedOff);
      const length = [agent.command, ...args].reduce((n, a) => n + a.length * 2 + 3, 0); // worst-case cmd escaping
      if (agent.promptVia === "arg" && process.platform === "win32" && length > WINDOWS_CMD_LIMIT) {
        session.abandon();
        throw new HubRefusal(
          `The prompt is ${fullPrompt.length} characters, too long for a Windows command line. Set promptVia to "stdin" or "stdin-json" for ${agentName}, or shorten it.`,
        );
      }
    }

    const rawLive = openLiveCall(config, {
      callId,
      caller,
      agent: agentName,
      title: agent.title || agentName,
      model: chosenModel ?? null,
      effort: chosenEffort ?? null,
      readOnly: readOnlyCall,
      folder: copy?.folder ?? folder,
      parent: process.env.AGENT_HUB_PARENT_CALL || null,
      panel: panel ?? null,
      started,
      resumed: Boolean(session.id),
      prompt: blind ? "(blind billboard review — hidden until 4/4 unlock)" : prompt,
      role: callRole,
      origin,
    });
    // Off unless the user switched the history on. A blind review stays unseen until all are in, so it is not recorded.
    recording = blind ? undefined : startRecording({
      stateDir: STATE_DIR,
      call: {
        id: callId, at: new Date(started).toISOString(), caller, agent: agentName, model: chosenModel, effort: chosenEffort,
        asked: { model, effort }, alibaba, provider, profile, role: role ?? callRole, readOnly: readOnlyCall, skills, timeoutSec, folder, prompt,
        parent: process.env.AGENT_HUB_PARENT_CALL, panel,
      },
    });
    // Blind billboard calls never stream thinking/text/tool details or answers to Harness Hub.
    live = blind
      ? {
          doing() { rawLive.doing("Blind review in progress (hidden until 4/4 lock)"); },
          item() {},
          process: (pid) => rawLive.process(pid),
          end: (payload) => rawLive.end(payload),
        }
      : recording ? {
          ...rawLive,
          event(kind, event) { recording.event(kind, event); rawLive.event(kind, event); },
          item(item) { recording.item(item); rawLive.item(item); },
        }
      : rawLive;
    if (blind) rawLive.doing("Blind review in progress (hidden until 4/4 lock)");
    activity.live = live;

    const geminiSteps = { seq: 0, lastKey: null };
    const onGeminiStep = (step) => {
      try {
        if (!step || typeof step !== "object") return;
        const text = toolPhrase(step.name, step.args);
        if (step.state === "running") {
          geminiSteps.seq += 1;
          geminiSteps.lastKey = `g${geminiSteps.seq}`;
          live.item({ key: geminiSteps.lastKey, kind: "tool", text, state: "running" });
        } else {
          const key = geminiSteps.lastKey ?? `g${geminiSteps.seq + 1}`;
          if (!geminiSteps.lastKey) geminiSteps.seq += 1;
          live.item({
            key,
            kind: "tool",
            text,
            state: step.state === "failed" ? "failed" : "done",
            ...(typeof step.detail === "string" && step.detail ? { detail: step.detail } : {}),
          });
          geminiSteps.lastKey = null;
        }
      } catch { /* the live view must never break a call */ }
    };

    helperUses.countSkills(skillsForHelper);
    try {
      if (api) {
        reply = await (reader ?? new GeminiReader()).run({
          cwd: folder, prompt: fullPrompt, model: chosenModel, session,
          monthlyUsd: agent.monthlyUsd, timeoutMs, idleMinutes: config.sessions?.idleMinutes ?? 20, signal,
          onStep: onGeminiStep, onUsage: (usage) => tokenCounter.observe("gemini", usage),
        });
      } else if (pooled) {
        try {
          const out = await pool.run({
            agent: { ...agent, name: agentName }, cwd: folder, model: chosenModel, effort: chosenEffort, sessionId: session.id,
            readOnly: readOnlyCall, scope: session.slot, env, switchedOff, prompt: fullPrompt, timeoutMs, activity, signal,
          });
          worker = { pid: out.pid, reused: out.reused };
          reply = { id: out.id, text: out.text };
        } catch (err) {
          worker = { pid: err?.pid, reused: err?.reused };
          throw err;
        }
      } else {
        result = await run(agent.command, args, {
          cwd: folder, stdin: stdinFor(agent, fullPrompt), timeoutMs, env, activity, kind: agent.responseFormat, name: agentName, signal,
        });
        if (!result.timedOut && result.exitCode === 0) {
          reply = readReply(agent.responseFormat, result.stdout);
        }
      }
    } catch (err) {
      failure = err;
    } finally {
      // A failed turn clears the pointer, so the prompt is never replayed automatically.
      session.finish(reply?.id, reply && { contextTokens: reply.contextTokens, chars: fullPrompt.length + reply.text.length + (reply.toolChars ?? 0) });
    }
  } catch (err) {
    if (err instanceof HubRefusal) refusal = err;
    else failure = err;
  } finally {
    try {
      if (live || recording) {
        let status = "failed", answer, error;
        if (failure) {
          error = String(failure?.message ?? failure);
          status = failure.cancelled || (signal?.aborted && failure) ? "cancelled" : failure.timedOut ? "timeout" : "failed";
        } else if (refusal) {
          status = "failed";
          error = refusal.message;
        } else if (result?.timedOut) {
          status = "timeout";
          error = `${agentName} timed out after ${timeoutMs / 1000}s.`;
        } else if (result && result.exitCode !== 0) {
          status = "failed";
          error = `${agentName} exited with code ${result.exitCode}.`;
        } else if (typeof reply?.text === "string") {
          status = "done";
          answer = truncate(reply.text.trim(), config.maxOutputChars);
        } else {
          status = "failed";
          error = `${agentName} returned no output.`;
        }
        // Before the edit lock is given back: the files it compares must be the ones this call left.
        await recording?.finish({ status, answer, error, ms: Date.now() - started });
        live.end({
          status,
          at: Date.now(),
          ...(blind
            ? (status === "done"
                ? { answer: "(blind note locked — hidden until 4/4 unlock)" }
                : { error: `Blind review ${status}.` })
            : {
                ...(answer !== undefined ? { answer } : {}),
                ...(error !== undefined ? { error } : {}),
              }),
        });
      }
    } catch { /* the window must never break a call */ }
    // A call that failed before its turn ran (settings could not be written, cancelled while waiting)
    // gives the conversation back instead of holding its lock until it goes stale. No-op after finish.
    session?.abandon();
    editLock?.release?.();
    slot.release();
    const observedToolCounts = activity?.toolCounter?.snapshot?.();
    const tokens = tokenCounter.snapshot({ isResumed: Boolean(session?.id) });
    const abnormalExit = Boolean(result && (result.signal || (typeof result.exitCode === "number" && result.exitCode !== 0)));
    logCall({
      id: callId,
      at: new Date(started).toISOString(),
      caller,
      agent: agentName,
      depth,
      cwd: folder,
      ...(copy ? { project: copy.run.project } : {}),
      readOnly: readOnlyCall,
      role: callRole,
      ...(depth === 0 ? { preset: readSettings(STATE_DIR).preset } : {}),
      chat: work?.chat ?? origin?.id,
      ...(isReview ? { changedFiles: changes?.files ?? null } : {}),
      ...(blocked.length ? { blocked } : {}),
      ...(chosenEffort ? { effort: chosenEffort } : {}),
      ...(alibaba ? { alibaba: true } : {}),
      ms: Date.now() - started,
      exitCode: result ? result.exitCode : null,
      timedOut: result ? result.timedOut : Boolean(failure?.timedOut),
      ...(failure?.cancelled || (signal?.aborted && failure) ? { cancelled: true } : {}),
      ...(api ? {} : { prompt: prompt.slice(0, 500) }),
      resumed: Boolean(session?.id),
      outputChars: result ? result.stdout.length : reply?.text.length ?? 0,
      ...(pooled ? { worker: worker?.pid ?? null, reused: worker?.reused ?? false } : {}),
      ...(refusal ? { refused: refusal.message.slice(0, 300) } : {}),
      ...(failure ? { failed: true, error: String(failure?.message ?? failure).slice(0, 300) } : {}),
      ...(abnormalExit ? { failed: true, ...(result.signal ? { signal: String(result.signal).slice(0, 32) } : {}) } : {}),
      ...(observedToolCounts ? { toolCounts: { v: 1, ...observedToolCounts } } : {}),
      ...(tokens ? { tokens: { v: 1, ...tokens } } : {}),
    });
  }

  if (refusal) throw refusal;
  const usedTools = !agent.responseFormat || Boolean(activity.hasUnreadEvents)
    || Object.values(activity.toolCounter?.snapshot() ?? {}).some((count) => count > 0);
  const wasResumed = Boolean(session?.id);
  if (failure) {
    throw new AgentFailure(blind ? `${agentName} blind review failed.` : `${agentName} ${failure?.message ?? failure}`, {
      wasStopped: Boolean(failure?.timedOut || failure?.cancelled || signal?.aborted), usedTools, wasResumed,
    });
  }
  if (result?.timedOut) {
    const message = `${agentName} timed out after ${timeoutMs / 1000}s.`;
    throw new AgentFailure(blind ? message : `${message}\n${tail(result.stderr)}`, { wasStopped: true });
  }
  if (result && result.exitCode !== 0) {
    throw new AgentFailure(
      blind ? `${agentName} exited with code ${result.exitCode}.` : `${agentName} exited with code ${result.exitCode}.\n${tail(result.stderr) || tail(result.stdout)}`,
      { usedTools, wasResumed },
    );
  }
  return truncate(reply.text.trim(), config.maxOutputChars);
}

export function buildArgs(agent, prompt, sessionId, model, readOnly = false, effort, helperEnv, switchedOff = []) {
  const out = [];
  for (const arg of agent.args || []) {
    if (arg === "{session}") {
      if (sessionId) out.push(...(agent.sessionArgs || []).map((a) => a.replaceAll("{sessionId}", sessionId)));
    } else if (arg === "{model}") {
      if (model) out.push(...(agent.modelArgs || []).map((a) => a.replaceAll("{model}", model)));
    } else if (arg === "{effort}") {
      if (effort) out.push(...effortArgs(agent, effort));
    } else if (arg === "{mode}") {
      out.push(...(agent.modeArgs?.[readOnly ? "read" : "edit"] || []).map((item) => hubArgument(item, { helperEnv })), ...switchedOff);
    } else if (arg === "{prompt}") {
      out.push(prompt);
    } else {
      out.push(hubArgument(arg, { helperEnv }));
    }
  }
  return out;
}

/** What to write to the helper's stdin: the prompt, one JSON message holding it, or nothing. */
export function stdinFor(agent, prompt) {
  if (agent.promptVia === "stdin") return prompt;
  if (agent.promptVia === "stdin-json") {
    const fill = (v) => v === "{prompt}" ? prompt
      : Array.isArray(v) ? v.map(fill)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]))
      : v;
    return JSON.stringify(fill(agent.stdinJson ?? { prompt: "{prompt}" })) + "\n";
  }
  return null;
}

const MAX_EVENT_CHARS = 4 * 1024 * 1024; // the last event of Claude holds its whole answer and the token numbers
const MAX_STDOUT_CHARS = 256 * 1024 * 1024; // Node.js ends the whole hub when a string passes about 512 million characters
const MAX_STDERR_CHARS = 64 * 1024; // only the end is ever shown

export function run(command, args, { cwd, stdin, timeoutMs, env, activity, kind, name = command, signal }) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(cancelledError());
    // Its own process group outside Windows, so a timeout can stop everything it started.
    const child = spawn(programFile(command, env), args, {
      cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    trackChild(child); // killed with the hub on shutdown or Ctrl+C
    if (activity) {
      activity.pid = child.pid;
      activity.live?.process?.(child.pid);
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let closeTimer;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolvePromise(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // On Windows the child is usually cmd.exe running an npm shim: kill the whole tree, or the
      // agent itself keeps running (and editing) after the hub has reported the timeout.
      killTree(child);
      // A process that escaped the tree can keep our pipes open forever; stop waiting for it.
      closeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ stdout, stderr, exitCode: child.exitCode, timedOut: true });
      }, CLOSE_GRACE_MS);
    }, timeoutMs);

    // Cancelled by the caller: stop the whole tree at once, like a timeout, and report it.
    function onAbort() {
      killTree(child);
      finish(undefined, cancelledError());
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const seen = () => { if (activity) activity.last = Date.now(); };
    // Each complete stdout line is a JSON event for the agents that stream; describe it for progress.
    const lines = lineSplitter((line) => {
      trace(name, line);
      if (!kind || !line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { /* not an event */ }
      if (!event || typeof event !== "object") {
        if (activity) activity.hasUnreadEvents = true;
        return;
      }
      noteEvent(activity, kind, event);
    }, MAX_EVENT_CHARS);
    child.stdout.setEncoding("utf8").on("data", (d) => {
      if (settled) return;
      if (stdout.length + d.length > MAX_STDOUT_CHARS) {
        killTree(child);
        return finish(undefined, new Error("printed too much output and was stopped."));
      }
      stdout += d;
      seen();
      lines(d);
    });
    child.stdout.on("end", () => {
      lines.flush();
      if (activity && lines.hasSkipped) activity.hasUnreadEvents = true;
    });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr = (stderr + d).slice(-MAX_STDERR_CHARS); seen(); });
    child.stdin.on("error", () => { /* EPIPE when the helper exits early; reported through close */ });
    child.on("error", (err) => finish(undefined, err));
    child.on("close", (exitCode, signal) => finish({
      stdout, stderr, exitCode, ...(signal ? { signal } : {}), timedOut,
    }));

    if (stdin != null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

// --- helpers ---

function logCall(entry) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(join(LOG_DIR, "calls.jsonl"), JSON.stringify(entry) + "\n");
  } catch {
    // logging must never break a call
  }
}

function tail(text, n = 2000) {
  const t = (text || "").trim();
  return t.length > n ? "…" + t.slice(-n) : t;
}

function truncate(text, n) {
  return text.length > n ? text.slice(0, n) + `\n\n[agent-hub: output cut at ${n} characters]` : text;
}
