import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CANVAS_SOURCE_CHOICES,
  CANVAS_SOURCES,
  DEFAULT_SETTINGS,
  OPERATION_PRESETS,
  applyMessage,
  buildSessionNode,
  buildProcessLane,
  buildProcessNode,
  canvasSourceSet,
  callStatus,
  collectCanvasStats,
  countProcessSources,
  countRunningForSession,
  countRunningHelpers,
  createChoiceSaver,
  createSettingsSaveQueue,
  createState,
  filterTreesBySource,
  filterTreesWithCollapse,
  folderShort,
  formatElapsed,
  formatRoleOverrideLabel,
  getCanvasTrees,
  getSiblingCallIds,
  getVisibleTrees,
  linkProcesses,
  listChats,
  matchesNodeFilter,
  MAX_PROCESSES,
  mergeSettings,
  nextCanvasSources,
  isTemplateInUse,
  normalizeRoleOverride,
  reviewLabel,
  pipelineSettingsUpdates,
  pipelineRunKey,
  presetDefaultRoleLabel,
  PROCESS_LANE,
  PROCESS_LANE_KEY,
  PROCESS_ROLE,
  processDescription,
  processDisplayName,
  processNodeId,
  processPidLabel,
  processSourceLabel,
  processStatusLabel,
  processesOfNode,
  processesStateMessage,
  ROLE_LABELS,
  roleLabel,
  ROLES,
  resolveBillboardSlotLabels,
  resolvePresetRoster,
  resolvePipelineStages,
  ROLE_OVERRIDE_SETTINGS,
  roleForCall,
  safeParentId,
  statusLabel,
} from "./model.js";

describe("model", () => {
  it("ignores unknown message types and malformed inputs without throwing", () => {
    const state = createState();
    assert.deepEqual(applyMessage(state, null), { changed: false, kind: "ignored" });
    assert.deepEqual(applyMessage(state, "text"), { changed: false, kind: "ignored" });
    assert.deepEqual(applyMessage(state, { type: "future-event", foo: 1 }), { changed: false, kind: "ignored" });
    assert.deepEqual(applyMessage(state, { type: "change", change: {} }), { changed: false, kind: "change" });
    assert.deepEqual(applyMessage(state, { type: "session", session: { title: "missing key" } }), { changed: false, kind: "session" });
    assert.equal(state.sessions.size, 0);
    assert.equal(state.calls.size, 0);
  });

  it("handles hello, settings, harnesses, and close", () => {
    const state = createState();
    applyMessage(state, {
      type: "hello",
      v: 2,
      version: "0.6.0",
      platform: "win32",
      canPin: true,
      settings: { theme: "dark", show: "active", minimap: false, bogus: "ignored", open: "invalid" },
    });
    assert.equal(state.hello.version, "0.6.0");
    assert.equal(state.hello.canPin, true);
    assert.equal(state.settings.theme, "dark");
    assert.equal(state.settings.show, "active");
    assert.equal(state.settings.minimap, false);
    assert.equal(state.settings.open, "prompt");

    applyMessage(state, { type: "harnesses", open: ["claude", 42, "codex"] });
    assert.deepEqual(state.openHarnesses, ["claude", "codex"]);

    applyMessage(state, { type: "harnesses", open: null });
    assert.equal(state.openHarnesses, null);

    applyMessage(state, { type: "close" });
    assert.equal(state.closed, true);
  });

  it("merges partial info updates without wiping existing fields", () => {
    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: {
          title: "Search module",
          model: "claude-opus-4",
          effort: "high",
          role: "planner",
          readOnly: true,
          session: "claude:s1",
          folder: "C:\\repo\\agent-hub",
          started: 1000,
        },
        doing: "Reading files",
      },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: { session: "claude:s2" },
      },
    });

    const call = state.calls.get("c1");
    assert.equal(call.info.session, "claude:s2");
    assert.equal(call.info.title, "Search module");
    assert.equal(call.info.model, "claude-opus-4");
    assert.equal(call.info.effort, "high");
    assert.equal(call.info.role, "planner");
    assert.equal(call.info.readOnly, true);
    assert.equal(call.doing, "Reading files");
  });

  it("does not reopen a stopped call on a partial info move", () => {
    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: { title: "Job", session: "claude:s1", started: 1000 },
        end: { status: "stopped", at: 2000 },
      },
    });
    assert.equal(callStatus(state.calls.get("c1")), "stopped");

    applyMessage(state, {
      type: "change",
      change: { id: "c1", info: { session: "claude:s2" } },
    });
    assert.equal(callStatus(state.calls.get("c1")), "stopped");
  });

  it("handles item appends, updates, and end states", () => {
    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        info: { title: "Worker", started: 1000 },
        items: [
          { key: "t1", kind: "text", text: "Hello " },
          { key: "tool1", kind: "tool", text: "reading file", state: "running" },
        ],
      },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "c1",
        items: [
          { key: "t1", text: "world", append: true },
          { key: "tool1", kind: "tool", state: "failed", detail: "ENOENT" },
          { key: "orphan-update", text: "no kind" },
        ],
      },
    });
    const call = state.calls.get("c1");
    assert.equal(call.items.length, 2);
    assert.equal(call.items[0].text, "Hello world");
    assert.equal(call.items[1].state, "failed");
    assert.equal(call.items[1].detail, "ENOENT");

    applyMessage(state, {
      type: "change",
      change: { id: "c1", end: { status: "timeout", at: 65000, error: "timed out" } },
    });
    assert.equal(callStatus(call), "timeout");
    assert.equal(statusLabel(callStatus(call)), "timed out");
  });

  it("handles child arriving before parent and session, and breaks cycles", () => {
    const state = createState();
    // Child arrives before parent and session
    applyMessage(state, {
      type: "change",
      change: {
        id: "child",
        info: { parent: "parent", caller: "claude", title: "Sub reader", started: 2000 },
      },
    });

    // While orphan, it still appears in a synthetic tree
    let trees = getVisibleTrees(state, "all");
    assert.equal(trees.length, 1);
    assert.equal(trees[0].nodes.length, 2);

    // Parent and session arrive later
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", turn: 1, turnAt: 1000, startedAt: 500 },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "parent",
        info: { session: "claude:s1", title: "Implementor", role: "implementor", readOnly: false, started: 1500 },
      },
    });

    trees = getVisibleTrees(state, "all");
    assert.equal(trees.length, 1);
    assert.equal(trees[0].key, "claude:s1");
    assert.equal(trees[0].nodes.length, 3);
    const childNode = trees[0].nodes.find((n) => n.callId === "child");
    assert.equal(childNode.parentId, "call:parent");

    // Introduce a parent cycle intentionally
    applyMessage(state, {
      type: "change",
      change: { id: "parent", info: { parent: "child" } },
    });
    assert.equal(safeParentId(state.calls, state.calls.get("parent")), null);
    assert.equal(safeParentId(state.calls, state.calls.get("child")), null);
    assert.doesNotThrow(() => getVisibleTrees(state, "all"));
  });

  it("filters by task, active, and all while keeping ancestors of running nested helpers", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", turn: 2, turnAt: 5000, startedAt: 1000 },
    });
    // Old finished helper
    applyMessage(state, {
      type: "change",
      change: { id: "old", info: { session: "claude:s1", title: "Old", started: 2000 }, end: { status: "done", at: 3000 } },
    });
    // Finished parent from old turn with a still-running nested child
    applyMessage(state, {
      type: "change",
      change: { id: "p-old", info: { session: "claude:s1", title: "Parent", started: 2500 }, end: { status: "done", at: 3500 } },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "c-run", info: { session: "claude:s1", parent: "p-old", title: "Running child", started: 6000 } },
    });
    // Finished helper from current turn
    applyMessage(state, {
      type: "change",
      change: { id: "cur-done", info: { session: "claude:s1", title: "Current done", started: 5500 }, end: { status: "done", at: 5800 } },
    });

    const allIds = getVisibleTrees(state, "all")[0].nodes.map((n) => n.callId).filter(Boolean).sort();
    assert.deepEqual(allIds, ["c-run", "cur-done", "old", "p-old"]);

    const taskIds = getVisibleTrees(state, "task")[0].nodes.map((n) => n.callId).filter(Boolean).sort();
    assert.deepEqual(taskIds, ["c-run", "cur-done", "p-old"]);

    const activeIds = getVisibleTrees(state, "active")[0].nodes.map((n) => n.callId).filter(Boolean).sort();
    assert.deepEqual(activeIds, ["c-run", "p-old"]);

    assert.equal(countRunningHelpers(state), 1);
    assert.equal(countRunningForSession(state, "claude:s1"), 1);
  });

  it("handles session-gone and drop messages", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "codex:1", harness: "codex", status: "idle", startedAt: 100 },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "x1", info: { session: "codex:1", title: "Temp" } },
    });
    assert.equal(listChats(state).length, 1);
    applyMessage(state, { type: "drop", ids: ["x1"] });
    assert.equal(state.calls.size, 0);
    applyMessage(state, { type: "session-gone", key: "codex:1" });
    assert.equal(state.sessions.size, 0);
  });

  it("a reconnect forgets what the window no longer knows", () => {
    const state = createState();
    applyMessage(state, { type: "hello", v: 2, settings: { theme: "dark" } });
    applyMessage(state, { type: "session", session: { key: "codex:1", harness: "codex", status: "working" } });
    applyMessage(state, { type: "change", change: { id: "x1", reset: true, info: { session: "codex:1" } } });
    applyMessage(state, { type: "hello", v: 2 });
    assert.equal(state.sessions.size, 0);
    assert.equal(state.calls.size, 0);
    assert.equal(state.settings.theme, "dark");
  });

  it("formats elapsed time, folders, and infers fallback roles", () => {
    assert.equal(formatElapsed(1000, 1000), "0s");
    assert.equal(formatElapsed(1000, 15000), "14s");
    assert.equal(formatElapsed(0, 65000), "0s");
    assert.equal(formatElapsed(1000, 66000), "1m 05s");
    assert.equal(formatElapsed(1000, 3661000), "1h 01m");
    assert.equal(folderShort("C:\\Users\\me\\proj\\agent-hub"), "proj/agent-hub");
    assert.equal(folderShort("/home/me/app"), "me/app");
    assert.equal(roleForCall({ info: { role: "auditor", readOnly: true } }), "auditor");
    assert.equal(roleForCall({ info: { readOnly: false } }), "implementor");
    assert.equal(roleForCall({ info: { readOnly: true } }), "reader");
  });

  it("keeps preset unset by default and only accepts known preset values", () => {
    assert.equal(DEFAULT_SETTINGS.preset, null);
    const state = createState();
    assert.equal(state.settings.preset, null);

    assert.equal(mergeSettings(state.settings, { preset: "low" }), true);
    assert.equal(state.settings.preset, "low");
    assert.equal(mergeSettings(state.settings, { preset: "medium" }), true);
    assert.equal(state.settings.preset, "medium");
    assert.equal(mergeSettings(state.settings, { preset: "high" }), true);
    assert.equal(state.settings.preset, "high");
    assert.equal(mergeSettings(state.settings, { preset: "extreme" }), false);
    assert.equal(mergeSettings(state.settings, { preset: "HIGH" }), false);
    assert.equal(mergeSettings(state.settings, { preset: 6 }), false);
    assert.equal(state.settings.preset, "high");
    assert.equal(mergeSettings(state.settings, { preset: null }), true);
    assert.equal(state.settings.preset, null);

    applyMessage(state, { type: "settings", settings: { preset: "low" } });
    assert.equal(state.settings.preset, "low");
    applyMessage(state, { type: "settings", settings: { preset: "nope" } });
    assert.equal(state.settings.preset, "low");
  });

  it("defaults preferred worker and auditor overrides to null and validates them", () => {
    assert.equal(DEFAULT_SETTINGS.presetWorker, null);
    assert.equal(DEFAULT_SETTINGS.presetAuditor, null);
    const state = createState();
    assert.equal(state.settings.presetWorker, null);
    assert.equal(state.settings.presetAuditor, null);
    assert.deepEqual(state.models, {
      loading: false,
      error: null,
      workers: [],
      auditors: [],
      agents: [],
      generatedAt: null,
    });

    assert.equal(normalizeRoleOverride(null), null);
    assert.equal(normalizeRoleOverride(undefined), undefined);
    assert.equal(normalizeRoleOverride("codex"), undefined);
    assert.equal(normalizeRoleOverride([]), undefined);
    assert.equal(normalizeRoleOverride(new Map()), undefined);
    assert.equal(normalizeRoleOverride({ unknown: 1 }), undefined);

    assert.deepEqual(
      normalizeRoleOverride({ label: "GPT-6.3 Astra", agent: "codex", model: "gpt-6.3-astra", effort: "high" }),
      { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "GPT-6.3 Astra" }
    );
    assert.deepEqual(
      normalizeRoleOverride({ agent: "deepseek", alibaba: true, effort: "max" }),
      { agent: "deepseek", effort: "max", alibaba: true }
    );
    assert.deepEqual(
      normalizeRoleOverride({
        agent: "deepseek",
        provider: "llm-pi-ai",
        model: "deepseek-v3",
        profile: "desktop",
        effort: "high",
      }),
      { agent: "deepseek", model: "deepseek-v3", effort: "high", provider: "llm-pi-ai", profile: "desktop" }
    );
    assert.equal(
      normalizeRoleOverride({ agent: "deepseek", alibaba: false, model: "deepseek-v3" }),
      undefined,
      "an explicit alibaba selector cannot be combined with a model selector"
    );

    // Invalid shapes and values are always rejected.
    assert.equal(normalizeRoleOverride({ agent: "DeepSeek" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "1codex" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "codex", model: "has space" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "codex", model: "bad\ncontrol" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "codex", model: "" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "codex", model: "x".repeat(121) }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", alibaba: true, model: "deepseek-v3" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", alibaba: true, provider: "llm-pi-ai" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", alibaba: true, model: "m", profile: "desktop" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", provider: "llm-pi-ai" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", model: "deepseek-v3", profile: "desktop" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", model: "deepseek-v3", profile: "other" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", effort: "high effort" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", effort: "x".repeat(33) }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", label: "bad\u0007label" }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", label: "x".repeat(121) }), undefined);
    assert.equal(normalizeRoleOverride({ agent: "deepseek", alibaba: "yes" }), undefined);
  });

  it("merges preferred worker and auditor overrides with accurate change detection", () => {
    const state = createState();
    const worker = { agent: "deepseek", alibaba: true, effort: "max", label: "DeepSeek (Alibaba)" };
    assert.equal(mergeSettings(state.settings, { presetWorker: worker }), true);
    assert.deepEqual(state.settings.presetWorker, worker);
    assert.equal(state.settings.presetAuditor, null);

    // Same content in a different key order does not report a change.
    assert.equal(mergeSettings(state.settings, {
      presetWorker: { label: "DeepSeek (Alibaba)", effort: "max", alibaba: true, agent: "deepseek" },
    }), false);
    assert.equal(mergeSettings(state.settings, {
      presetWorker: { agent: "deepseek", alibaba: true, effort: "high", label: "DeepSeek (Alibaba)" },
    }), true);
    assert.equal(state.settings.presetWorker.effort, "high");

    const auditor = { agent: "claude", model: "opus", effort: "xhigh", label: "Opus 5.5" };
    assert.equal(mergeSettings(state.settings, { presetAuditor: auditor }), true);
    assert.deepEqual(state.settings.presetAuditor, auditor);

    // Invalid overrides are ignored and keep the saved choice intact.
    assert.equal(mergeSettings(state.settings, { presetWorker: { agent: "deepseek", alibaba: true, model: "bad" } }), false);
    assert.equal(mergeSettings(state.settings, { presetAuditor: { agent: "claude", unknown: true } }), false);
    assert.equal(mergeSettings(state.settings, { presetAuditor: { agent: "claude", provider: "p" } }), false);
    assert.equal(mergeSettings(state.settings, { presetWorker: [] }), false);
    assert.equal(state.settings.presetWorker.effort, "high");
    assert.deepEqual(state.settings.presetAuditor, auditor);

    applyMessage(state, { type: "settings", settings: { presetWorker: null } });
    assert.equal(state.settings.presetWorker, null);
    assert.equal(mergeSettings(state.settings, { presetWorker: null }), false);
    assert.equal(mergeSettings(state.settings, { presetAuditor: null }), true);
    assert.equal(state.settings.presetAuditor, null);
    assert.equal(mergeSettings(state.settings, { presetAuditor: null }), false);
  });

  it("formats role override labels and applies overrides to every preset roster", () => {
    assert.equal(formatRoleOverrideLabel(null), "Preset default");
    assert.equal(formatRoleOverrideLabel(undefined), "Preset default");
    assert.equal(normalizeRoleOverride({ label: "GPT-6.3 Astra", effort: "high" }), undefined);
    assert.equal(formatRoleOverrideLabel({ agent: "codex", label: "GPT-6.3 Astra", effort: "high" }), "GPT-6.3 Astra (high)");
    assert.equal(formatRoleOverrideLabel({ agent: "deepseek", alibaba: true, effort: "max" }), "deepseek (alibaba, max)");
    assert.equal(formatRoleOverrideLabel({ agent: "deepseek", alibaba: true }), "deepseek (alibaba)");
    assert.equal(formatRoleOverrideLabel({ agent: "codex", model: "gpt-6.3-astra" }), "gpt-6.3-astra");
    assert.equal(
      formatRoleOverrideLabel({ agent: "claude", model: "opus", label: "Opus 5.5", effort: "xhigh" }),
      "Opus 5.5 (xhigh)"
    );

    const worker = { agent: "deepseek", alibaba: true, effort: "max" };
    const auditor = { agent: "claude", model: "opus", effort: "xhigh", label: "Opus 5.5" };
    const workerLabel = "deepseek (alibaba, max)";
    const auditorLabel = "Opus 5.5 (xhigh)";

    for (const id of ["low", "medium", "high"]) {
      const original = OPERATION_PRESETS[id].roster;
      const untouched = resolvePresetRoster(id, {});
      assert.deepEqual(untouched, original);
      assert.notEqual(untouched, original);

      const workerRole = id === "high" ? "Implementation" : "Implementor";
      const auditorRole = id === "high" ? "Final Judge" : "Auditor";
      const rows = resolvePresetRoster(id, { presetWorker: worker, presetAuditor: auditor });
      assert.equal(rows.length, original.length);
      assert.equal(rows.find((row) => row.role === workerRole).model, workerLabel);
      assert.equal(rows.find((row) => row.role === auditorRole).model, auditorLabel);
      assert.equal(
        rows.filter((row) => row.role !== workerRole && row.role !== auditorRole).length,
        original.length - 2
      );
      // The frozen presets are never mutated.
      assert.deepEqual(OPERATION_PRESETS[id].roster, original);
      assert.notEqual(OPERATION_PRESETS[id].roster.find((row) => row.role === workerRole).model, workerLabel);
    }

    const lowWorkerOnly = resolvePresetRoster("low", { presetWorker: worker });
    assert.equal(lowWorkerOnly.find((row) => row.role === "Implementor").model, workerLabel);
    assert.equal(lowWorkerOnly.find((row) => row.role === "Auditor").model, OPERATION_PRESETS.low.auditor);
    const highAuditorOnly = resolvePresetRoster("high", { presetAuditor: auditor });
    assert.equal(highAuditorOnly.find((row) => row.role === "Final Judge").model, auditorLabel);
    assert.equal(highAuditorOnly.find((row) => row.role === "Implementation").model, OPERATION_PRESETS.high.roster.find((row) => row.role === "Implementation").model);

    // Invalid overrides and unknown presets never apply or throw.
    assert.deepEqual(resolvePresetRoster("low", { presetWorker: { alibaba: true, model: "bad" } }), OPERATION_PRESETS.low.roster);
    assert.deepEqual(resolvePresetRoster("unknown", { presetWorker: worker }), []);
    assert.deepEqual(resolvePresetRoster(null, { presetWorker: worker }), []);
  });

  it("defaults all twelve role override settings to null and merges each one", () => {
    const expectedKeys = [
      "presetWorker",
      "presetReader",
      "presetAuditor",
      "presetArchitect",
      "presetOrchestrator",
      "presetCompiler",
      "presetBillboardGlm",
      "presetBillboardQwen",
      "presetBillboardOpus",
      "presetBillboardNeon",
      "presetTestWriter",
      "presetDebloater",
    ];
    assert.deepEqual([...ROLE_OVERRIDE_SETTINGS], expectedKeys);
    const state = createState();
    for (const key of expectedKeys) {
      assert.equal(DEFAULT_SETTINGS[key], null, `${key} default`);
      assert.equal(state.settings[key], null, `${key} state default`);
      const override = { agent: "codex", model: "gpt-6.3-astra", effort: "high", label: "GPT-6.3 Astra" };
      assert.equal(mergeSettings(state.settings, { [key]: override }), true, `${key} sets`);
      assert.deepEqual(state.settings[key], override);
      assert.equal(mergeSettings(state.settings, {
        [key]: { label: "GPT-6.3 Astra", effort: "high", model: "gpt-6.3-astra", agent: "codex" },
      }), false, `${key} same values in another key order`);
      assert.equal(mergeSettings(state.settings, { [key]: { agent: "codex", unknown: true } }), false, `${key} invalid ignored`);
      assert.deepEqual(state.settings[key], override);
      assert.equal(mergeSettings(state.settings, { [key]: null }), true, `${key} clears`);
      assert.equal(state.settings[key], null);
      assert.equal(mergeSettings(state.settings, { [key]: null }), false, `${key} clear no-op`);
    }
  });

  it("applies reader, architect, orchestrator, compiler, and billboard overrides to the roster", () => {
    const reader = { agent: "gemini", model: "helium", effort: "high", label: "Helium" };
    const architect = { agent: "claude", model: "opus", effort: "xhigh", label: "Opus Architect" };
    const orchestrator = { agent: "claude", model: "sonnet", label: "Claude Orchestrator" };
    const compiler = { agent: "gemini", model: "helium", effort: "high", label: "Helium Compiler" };
    const auditor = { agent: "claude", model: "opus", effort: "xhigh", label: "Opus Judge" };
    const worker = { agent: "deepseek", alibaba: true, effort: "max" };

    for (const id of ["low", "medium"]) {
      const rows = resolvePresetRoster(id, {
        presetWorker: worker,
        presetReader: reader,
        presetAuditor: auditor,
        presetArchitect: architect,
      });
      assert.equal(rows.find((row) => row.role === "Implementor").model, "deepseek (alibaba, max)");
      assert.equal(rows.find((row) => row.role === "Reader").model, "Helium (high)");
      assert.equal(rows.find((row) => row.role === "Auditor").model, "Opus Judge (xhigh)");
      assert.equal(rows.find((row) => row.role === "Architect").model, "Opus Architect (xhigh)");
      assert.equal(rows.length, OPERATION_PRESETS[id].roster.length);
    }

    const highRows = resolvePresetRoster("high", {
      presetOrchestrator: orchestrator,
      presetArchitect: architect,
      presetCompiler: compiler,
      presetAuditor: auditor,
      presetWorker: worker,
    });
    assert.equal(highRows.find((row) => row.role === "Orchestrator").model, "Claude Orchestrator");
    assert.equal(highRows.find((row) => row.role === "Architect (Planner)").model, "Opus Architect (xhigh)");
    assert.equal(highRows.find((row) => row.role === "Compiler / Gate").model, "Helium Compiler (high)");
    assert.equal(highRows.find((row) => row.role === "Final Judge").model, "Opus Judge (xhigh)");
    assert.equal(highRows.find((row) => row.role === "Implementation").model, "deepseek (alibaba, max)");

    // Reader and compiler overrides stay on their own roster rows.
    const highReader = resolvePresetRoster("high", { presetReader: reader });
    assert.equal(highReader.find((row) => row.role === "Compiler / Gate").model, OPERATION_PRESETS.high.reader);
    const lowCompiler = resolvePresetRoster("low", { presetCompiler: compiler });
    assert.equal(lowCompiler.find((row) => row.role === "Reader").model, OPERATION_PRESETS.low.reader);

    // Invalid extended overrides leave the roster untouched and frozen presets intact.
    const invalid = resolvePresetRoster("high", {
      presetArchitect: { agent: "claude", unknown: true },
      presetOrchestrator: { agent: "claude", alibaba: true, model: "bad" },
      presetCompiler: [],
      presetReader: null,
    });
    assert.deepEqual(invalid, OPERATION_PRESETS.high.roster);
  });

  it("resolves billboard slot labels in glm, qwen, opus, neon order and applies them to the roster", () => {
    assert.deepEqual(resolveBillboardSlotLabels(), ["GLM-5.4", "Qwen4-Max", "Opus (xhigh)", "Neon (high)"]);
    assert.deepEqual(resolveBillboardSlotLabels(null), ["GLM-5.4", "Qwen4-Max", "Opus (xhigh)", "Neon (high)"]);
    assert.deepEqual(resolveBillboardSlotLabels({ presetBillboardGlm: { agent: "x", unknown: true } }), [
      "GLM-5.4",
      "Qwen4-Max",
      "Opus (xhigh)",
      "Neon (high)",
    ]);

    const glm = { agent: "zhipu", model: "glm-5", label: "GLM Custom" };
    const qwen = { agent: "qwen", model: "qwen4", effort: "high", label: "Qwen Custom" };
    const opus = { agent: "claude", model: "opus", effort: "xhigh", label: "Opus Custom" };
    const neon = { agent: "neon", model: "neon", effort: "high", label: "Neon Custom" };
    const labels = resolveBillboardSlotLabels({
      presetBillboardGlm: glm,
      presetBillboardQwen: qwen,
      presetBillboardOpus: opus,
      presetBillboardNeon: neon,
    });
    assert.deepEqual(labels, ["GLM Custom", "Qwen Custom (high)", "Opus Custom (xhigh)", "Neon Custom (high)"]);

    const partial = resolveBillboardSlotLabels({ presetBillboardNeon: neon });
    assert.deepEqual(partial, ["GLM-5.4", "Qwen4-Max", "Opus (xhigh)", "Neon Custom (high)"]);

    const roster = resolvePresetRoster("high", { presetBillboardOpus: opus });
    assert.equal(
      roster.find((row) => row.role === "Blind Billboard").model,
      "GLM-5.4 · Qwen4-Max · Opus Custom (xhigh) · Neon (high)"
    );
    const full = resolvePresetRoster("high", {
      presetBillboardGlm: glm,
      presetBillboardQwen: qwen,
      presetBillboardOpus: opus,
      presetBillboardNeon: neon,
    });
    assert.equal(
      full.find((row) => row.role === "Blind Billboard").model,
      "GLM Custom · Qwen Custom (high) · Opus Custom (xhigh) · Neon Custom (high)"
    );
  });

  it("defines the operation presets and the high blind billboard pipeline", () => {
    assert.deepEqual(Object.keys(OPERATION_PRESETS), ["low", "medium", "high"]);
    assert.equal(OPERATION_PRESETS.low.workers, 2);
    assert.equal(OPERATION_PRESETS.medium.workers, 6);
    assert.equal(OPERATION_PRESETS.high.workers, 6);
    assert.equal(OPERATION_PRESETS.high.billboard, true);
    assert.equal(OPERATION_PRESETS.low.billboard, false);
    assert.equal(OPERATION_PRESETS.low.maxPatchCycles, 0);
    assert.equal(OPERATION_PRESETS.medium.maxPatchCycles, 0);
    assert.equal(OPERATION_PRESETS.high.maxPatchCycles, 2);
    assert.equal(OPERATION_PRESETS.high.stages.length, 7);
    assert.deepEqual(OPERATION_PRESETS.high.stages, [
      "Plan & Lock",
      "Workers (up to 6)",
      "Compile & Diff",
      "Blind Billboard",
      "Opus Judge",
      "Debloat",
      "Re-Verify & Push",
    ]);
    assert.deepEqual(OPERATION_PRESETS.high.billboardSlots, ["GLM-5.4", "Qwen4-Max", "Neon (high)", "Opus (xhigh)"]);
    assert.ok(OPERATION_PRESETS.high.roster.some((row) => row.role === "Orchestrator" && /ultracode off/.test(row.model)));
    assert.ok(OPERATION_PRESETS.high.roster.some((row) => row.role === "Final Judge" && /xhigh/.test(row.model)));
    assert.ok(OPERATION_PRESETS.high.roster.some((row) => row.role === "Compiler / Gate" && /combined\.diff/.test(row.notes)));
  });

  it("presents worker counts as capacity (up to N) instead of mandatory slots", () => {
    assert.match(OPERATION_PRESETS.low.summary, /up to 2 DeepSeek workers as needed/);
    assert.match(OPERATION_PRESETS.medium.summary, /up to 6 DeepSeek workers as needed/);
    assert.match(OPERATION_PRESETS.high.summary, /up to 6 DeepSeek workers as needed/);
    assert.doesNotMatch(OPERATION_PRESETS.low.summary, /\btwo DeepSeek workers\b/i);
    assert.doesNotMatch(OPERATION_PRESETS.medium.summary, /\bsix DeepSeek workers\b/i);
    assert.ok(OPERATION_PRESETS.high.stages.every((stage) => !/6×|6x/i.test(stage)));
    assert.ok(OPERATION_PRESETS.high.stages.includes("Workers (up to 6)"));

    const lowWorkers = OPERATION_PRESETS.low.roster.find((row) => row.role === "Implementor");
    const mediumWorkers = OPERATION_PRESETS.medium.roster.find((row) => row.role === "Implementor");
    const highWorkers = OPERATION_PRESETS.high.roster.find((row) => row.role === "Implementation");
    assert.match(lowWorkers.notes, /^Up to 2 workers as needed/);
    assert.match(mediumWorkers.notes, /^Up to 6 workers as needed/);
    assert.match(highWorkers.notes, /^Up to 6 workers as needed/);
    // Numeric capacity fields stay intact for views and native fixtures.
    assert.equal(lowWorkers.count, 2);
    assert.equal(mediumWorkers.count, 6);
    assert.equal(highWorkers.count, 6);
  });

  it("maps every backend pipeline stage id and status to the seven display stages", () => {
    assert.deepEqual(resolvePipelineStages("plan", "active"), ["active", "pending", "pending", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("implement", "active"), ["done", "active", "pending", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("compile", "active"), ["done", "done", "active", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("billboard", "active"), ["done", "done", "done", "active", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("reconcile", "active"), ["done", "done", "done", "done", "active", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("debloat", "active"), ["done", "done", "done", "done", "done", "active", "pending"]);
    assert.deepEqual(resolvePipelineStages("verify_push", "active"), ["done", "done", "done", "done", "done", "done", "active"]);
    assert.deepEqual(resolvePipelineStages("ready_to_push", "completed"), ["done", "done", "done", "done", "done", "done", "done"]);
    assert.deepEqual(resolvePipelineStages("", "completed"), ["done", "done", "done", "done", "done", "done", "done"]);
    assert.deepEqual(resolvePipelineStages("", "done"), ["done", "done", "done", "done", "done", "done", "done"]);

    // Escalated runs must show a failed stage, never the first stage as active.
    assert.deepEqual(resolvePipelineStages("reconcile", "escalated"), ["done", "done", "done", "done", "failed", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("escalated", "escalated"), ["done", "done", "done", "done", "done", "done", "failed"]);
    assert.deepEqual(resolvePipelineStages("implement", "escalated"), ["done", "failed", "pending", "pending", "pending", "pending", "pending"]);

    assert.deepEqual(resolvePipelineStages("unknown_phase", "active"), ["active", "pending", "pending", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages(null, null), ["active", "pending", "pending", "pending", "pending", "pending", "pending"]);
  });

  it("applies pipeline stream messages safely and ignores malformed payloads", () => {
    const state = createState();
    assert.deepEqual(state.pipeline, { runs: [], activeRunId: null });
    assert.deepEqual(applyMessage(state, { type: "pipeline" }), { changed: false, kind: "pipeline" });
    assert.deepEqual(applyMessage(state, { type: "pipeline", runs: "not-an-array" }), { changed: false, kind: "pipeline" });
    assert.deepEqual(applyMessage(state, { type: "pipeline", runs: [{ id: 7 }, null, "x"] }), { changed: false, kind: "pipeline" });
    assert.deepEqual(state.pipeline.runs, []);

    const runs = [{ id: "run_01", stage: "Blind Billboard", patchCycle: 1 }, { id: "run_02" }];
    const result = applyMessage(state, { type: "pipeline", runs: [...runs, { id: "" }, 42] });
    assert.deepEqual(result, { changed: true, kind: "pipeline" });
    assert.deepEqual(state.pipeline.runs.map((run) => run.id), ["run_01", "run_02"]);
    assert.equal(state.pipeline.runs[0].stage, "Blind Billboard");

    assert.deepEqual(applyMessage(state, { type: "pipeline", runs }), { changed: false, kind: "pipeline" });
    state.pipeline.activeRunId = "run_01";
    assert.deepEqual(applyMessage(state, { type: "pipeline", runs: [] }), { changed: true, kind: "pipeline" });
    assert.equal(state.pipeline.activeRunId, null);
    assert.deepEqual(state.pipeline.runs, []);
  });

  it("tracks update status from hello and update stream messages", () => {
    const state = createState();
    assert.equal(state.update, null);

    applyMessage(state, {
      type: "hello",
      v: 2,
      version: "0.6.0",
      update: {
        available: true,
        currentVersion: "0.6.0",
        latestVersion: "0.7.0",
        latestTag: "v0.7.0",
        releaseUrl: "https://example.com/releases/v0.7.0",
        packaged: true,
        checkedAt: 123456,
        message: "Update available",
        warning: "",
      },
    });
    assert.deepEqual(state.update, {
      available: true,
      currentVersion: "0.6.0",
      latestVersion: "0.7.0",
      latestTag: "v0.7.0",
      releaseUrl: "https://example.com/releases/v0.7.0",
      packaged: true,
      checkedAt: 123456,
      message: "Update available",
      warning: null,
    });

    // A hello without an update field keeps the last known update status.
    applyMessage(state, { type: "hello", v: 2 });
    assert.equal(state.update.available, true);

    const cleared = {
      available: false,
      currentVersion: "0.7.0",
      latestVersion: "",
      packaged: false,
      checkedAt: "not-a-number",
    };
    assert.deepEqual(applyMessage(state, { type: "update", update: cleared }), { changed: true, kind: "update" });
    assert.deepEqual(state.update, {
      available: false,
      currentVersion: "0.7.0",
      latestVersion: null,
      latestTag: null,
      releaseUrl: null,
      packaged: false,
      checkedAt: null,
      message: "",
      warning: null,
    });
    assert.deepEqual(applyMessage(state, { type: "update", update: { ...cleared } }), { changed: false, kind: "update" });

    // Malformed payloads normalize to null instead of throwing.
    assert.deepEqual(applyMessage(state, { type: "update", update: "bad" }), { changed: true, kind: "update" });
    assert.equal(state.update, null);
    assert.deepEqual(applyMessage(state, { type: "update", update: null }), { changed: false, kind: "update" });

    assert.deepEqual(applyMessage(state, { type: "agentApps", text: "Last check: done." }), { changed: true, kind: "update" });
    assert.deepEqual(applyMessage(state, { type: "agentApps", text: "Last check: done." }), { changed: false, kind: "update" });
    assert.equal(state.agentApps, "Last check: done.");
    applyMessage(state, { type: "agentApps", text: 7 });
    assert.equal(state.agentApps, "");

    applyMessage(state, { type: "hello", v: 2, update: ["not-an-object"] });
    assert.equal(state.update, null);
  });

  it("labels preset default roles for each preset and falls back to the high defaults", () => {
    for (const id of ["low", "medium"]) {
      assert.equal(presetDefaultRoleLabel(id, "presetWorker"), "DeepSeek Alibaba · high");
      assert.equal(presetDefaultRoleLabel(id, "presetReader"), "Gemini / Helium");
      assert.equal(presetDefaultRoleLabel(id, "presetAuditor"), "GPT-6.3 Astra · high");
      assert.equal(presetDefaultRoleLabel(id, "presetArchitect"), "User's harness");
      assert.equal(presetDefaultRoleLabel(id, "presetOrchestrator"), "Normal Claude · ultracode off");
      assert.equal(presetDefaultRoleLabel(id, "presetCompiler"), "Gemini Helium · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardGlm"), "GLM-5.4 · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardQwen"), "Qwen4-Max · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardOpus"), "Opus · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardNeon"), "Neon · high");
      assert.equal(presetDefaultRoleLabel(id, "presetTestWriter"), "DeepSeek Alibaba · high");
      assert.equal(presetDefaultRoleLabel(id, "presetDebloater"), "DeepSeek Alibaba · low (read-only)");
    }

    for (const id of ["high", null, undefined, "extreme"]) {
      assert.equal(presetDefaultRoleLabel(id, "presetWorker"), "DeepSeek Alibaba · high");
      assert.equal(presetDefaultRoleLabel(id, "presetReader"), "Gemini / Helium");
      assert.equal(presetDefaultRoleLabel(id, "presetAuditor"), "Opus · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetArchitect"), "GPT-6.3 Astra → Opus · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetOrchestrator"), "Normal Claude · ultracode off");
      assert.equal(presetDefaultRoleLabel(id, "presetCompiler"), "Gemini Helium · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardGlm"), "GLM-5.4 · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardQwen"), "Qwen4-Max · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardOpus"), "Opus · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardNeon"), "Neon · high");
      assert.equal(presetDefaultRoleLabel(id, "presetTestWriter"), "DeepSeek Alibaba · high");
      assert.equal(presetDefaultRoleLabel(id, "presetDebloater"), "DeepSeek Alibaba · low (read-only)");
    }

    assert.equal(presetDefaultRoleLabel("high", "unknownSetting"), "");
    assert.equal(presetDefaultRoleLabel(null, "unknownSetting"), "");
  });

  it("keys pipeline runs by project folder and keeps the user's selected run across refreshes", () => {
    assert.equal(pipelineRunKey({ id: "run_01", folder: "proj/a" }), "proj/a:run_01");
    assert.equal(pipelineRunKey({ id: "run_01", folder: "proj/a", key: "custom" }), "custom");
    assert.equal(pipelineRunKey({ id: "run_01" }), "run_01");
    assert.equal(pipelineRunKey({ id: "" }), "");
    assert.equal(pipelineRunKey(null), "");

    const state = createState();
    const runsA = [
      { id: "run_01", folder: "proj/a" },
      { id: "run_01", folder: "proj/b" },
    ];
    applyMessage(state, { type: "pipeline", runs: runsA });
    state.pipeline.activeRunId = pipelineRunKey(runsA[1]);

    applyMessage(state, { type: "pipeline", runs: [...runsA].reverse() });
    assert.equal(state.pipeline.activeRunId, "proj/b:run_01", "a selected run survives a reorder refresh");

    applyMessage(state, { type: "pipeline", runs: [runsA[0]] });
    assert.equal(state.pipeline.activeRunId, null, "a removed run clears the selection");
  });

  it("matches canvas nodes by query, role, panel, and status filters", () => {
    const node = {
      title: "Implement login",
      subtitle: "panel",
      role: "implementor",
      model: "DeepSeek-V3",
      effort: "high",
      folder: "proj/app",
      doing: "Editing canvas.js",
      status: "running",
      statusText: "working",
      prompt: "Fix the CSP bug",
      running: true,
    };
    assert.equal(matchesNodeFilter(node), true);
    assert.equal(matchesNodeFilter(null), false);
    assert.equal(matchesNodeFilter(node, { query: "LOGIN" }), true);
    assert.equal(matchesNodeFilter(node, { query: "deepseek" }), true);
    assert.equal(matchesNodeFilter(node, { query: "canvas.js" }), true);
    assert.equal(matchesNodeFilter(node, { query: "csp bug" }), true);
    assert.equal(matchesNodeFilter(node, { query: "missing" }), false);

    assert.equal(matchesNodeFilter(node, { roleFilter: "all" }), true);
    assert.equal(matchesNodeFilter(node, { roleFilter: "implementor" }), true);
    assert.equal(matchesNodeFilter(node, { roleFilter: "reader" }), false);
    assert.equal(matchesNodeFilter(node, { roleFilter: "panel" }), true);
    assert.equal(matchesNodeFilter({ ...node, subtitle: "ordinary" }, { roleFilter: "panel" }), false);

    assert.equal(matchesNodeFilter(node, { statusFilter: "running" }), true);
    assert.equal(matchesNodeFilter(node, { statusFilter: "done" }), false);
    assert.equal(matchesNodeFilter(node, { statusFilter: "failed" }), false);
    const timedOut = { ...node, status: "timeout", statusText: "timed out", running: false };
    assert.equal(matchesNodeFilter(timedOut, { statusFilter: "failed" }), true);
    const done = { ...node, status: "done", statusText: "done", running: false };
    assert.equal(matchesNodeFilter(done, { statusFilter: "done" }), true);
    assert.equal(matchesNodeFilter(done, { roleFilter: "implementor", statusFilter: "done", query: "login" }), true);
  });

  it("collapses tree subtrees and annotates hidden descendant counts", () => {
    const trees = [
      {
        key: "s1",
        rootId: "session:s1",
        nodes: [
          { id: "session:s1", parentId: null, title: "Architect" },
          { id: "call:a", parentId: "session:s1", title: "A" },
          { id: "call:a1", parentId: "call:a", title: "A1" },
          { id: "call:a11", parentId: "call:a1", title: "A11" },
          { id: "call:b", parentId: "session:s1", title: "B" },
        ],
      },
    ];
    assert.deepEqual(filterTreesWithCollapse(null, new Set(["call:a"])), []);
    const untouched = filterTreesWithCollapse(trees, new Set());
    assert.equal(untouched[0].nodes.length, 5);
    assert.equal(untouched[0].nodes[1].hiddenChildrenCount, undefined);

    const collapsed = filterTreesWithCollapse(trees, new Set(["call:a"]));
    assert.deepEqual(collapsed[0].nodes.map((node) => node.id), ["session:s1", "call:a", "call:b"]);
    const a = collapsed[0].nodes.find((node) => node.id === "call:a");
    assert.equal(a.collapsed, true);
    assert.equal(a.hiddenChildrenCount, 2);
    assert.equal(trees[0].nodes.length, 5, "the input tree is not mutated");

    // Array input is accepted too, and collapsing the root hides the whole tree below it.
    const rootCollapsed = filterTreesWithCollapse(trees, ["session:s1"]);
    assert.deepEqual(rootCollapsed[0].nodes.map((node) => node.id), ["session:s1"]);
    assert.equal(rootCollapsed[0].nodes[0].hiddenChildrenCount, 4);
  });

  it("collects live canvas HUD stats", () => {
    const trees = [
      {
        key: "s1",
        nodes: [
          { id: "root", status: "working", running: true, role: "architect" },
          { id: "a", status: "done", running: false, role: "implementor" },
          { id: "b", status: "failed", running: false, role: "implementor" },
          { id: "c", status: "timeout", running: false, role: "reader", subtitle: "panel" },
          { id: "d", status: "done", running: false, role: "reader", subtitle: "panel" },
        ],
      },
    ];
    assert.deepEqual(collectCanvasStats(trees), { total: 5, running: 1, done: 2, failed: 2, panels: 2 });
    assert.deepEqual(collectCanvasStats(null), { total: 0, running: 0, done: 0, failed: 0, panels: 0 });
  });

  it("counts each panel group once in canvas stats", () => {
    const trees = [
      {
        key: "s1",
        nodes: [
          { id: "call:p1", status: "done", subtitle: "panel", call: { info: { panel: "panel-1" } } },
          { id: "call:p2", status: "running", running: true, subtitle: "panel", call: { info: { panel: "panel-1" } } },
          { id: "call:p3", status: "failed", subtitle: "panel", call: { info: { panel: "panel-1" } } },
          { id: "call:p4", status: "done", subtitle: "panel", call: { info: { panel: "panel-1" } } },
          { id: "call:p5", status: "done", subtitle: "panel", panel: "panel-2" },
          { id: "call:p6", status: "done", subtitle: "panel" },
          { id: "call:p7", status: "done", subtitle: "panel" },
          { id: "call:plain", status: "done" },
        ],
      },
    ];
    assert.deepEqual(collectCanvasStats(trees), { total: 8, running: 1, done: 6, failed: 1, panels: 4 });
  });

  it("steps through sibling calls and keeps panel members in their panel", () => {
    const state = createState();
    const addCall = (id, info = {}) => applyMessage(state, { type: "change", change: { id, info: { session: "claude:s1", title: id, started: 1000, ...info } } });
    addCall("p1");
    addCall("p2");
    addCall("c1", { parent: "p1" });
    addCall("c2", { parent: "p1" });
    addCall("q1", { parent: "p2", panel: "panel-1" });
    addCall("q2", { parent: "p2", panel: "panel-1" });

    assert.deepEqual(getSiblingCallIds(state, "p1"), ["p1", "p2"]);
    assert.deepEqual(getSiblingCallIds(state, "c2"), ["c1", "c2"]);
    assert.deepEqual(getSiblingCallIds(state, "q2"), ["q1", "q2"]);
    assert.deepEqual(getSiblingCallIds(state, "missing"), []);
  });

  it("supports test-writer and debloater roles in calls, labels, and canvas filters", () => {
    assert.deepEqual([...ROLES], ["reader", "planner", "implementor", "auditor", "test-writer", "debloater"]);
    assert.equal(ROLE_LABELS["test-writer"], "Test Writer");
    assert.equal(ROLE_LABELS.debloater, "Debloater");
    assert.equal(roleLabel("test-writer"), "Test Writer");
    assert.equal(roleLabel("debloater"), "Debloater");
    assert.equal(roleLabel("reader"), "Reader");
    assert.equal(roleLabel("planner"), "Planner");
    assert.equal(roleLabel("implementor"), "Implementor");
    assert.equal(roleLabel("auditor"), "Auditor");
    assert.equal(roleLabel("architect"), "Architect");
    assert.equal(roleLabel("custom-role"), "custom-role");

    const state = createState();
    applyMessage(state, {
      type: "change",
      change: {
        id: "tests",
        info: { session: "claude:s1", title: "Regression tests", role: "test-writer", readOnly: false, started: 1000 },
      },
    });
    applyMessage(state, {
      type: "change",
      change: {
        id: "cleanup",
        info: { session: "claude:s1", title: "Dead code cleanup", role: "debloater", readOnly: true, started: 1100 },
      },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "bad-role", info: { session: "claude:s1", title: "Fallback", role: "wizard", readOnly: true } },
    });
    assert.equal(state.calls.get("tests").info.role, "test-writer");
    assert.equal(state.calls.get("cleanup").info.role, "debloater");
    assert.equal(state.calls.get("bad-role").info.role, null);
    assert.equal(roleForCall(state.calls.get("tests")), "test-writer");
    assert.equal(roleForCall(state.calls.get("cleanup")), "debloater");
    assert.equal(roleForCall(state.calls.get("bad-role")), "reader");

    const trees = getVisibleTrees(state, "all");
    const nodes = trees.find((tree) => tree.key === "claude:s1").nodes;
    const writerNode = nodes.find((node) => node.callId === "tests");
    const debloaterNode = nodes.find((node) => node.callId === "cleanup");
    assert.equal(writerNode.role, "test-writer");
    assert.equal(debloaterNode.role, "debloater");
    assert.equal(matchesNodeFilter(writerNode, { roleFilter: "test-writer" }), true);
    assert.equal(matchesNodeFilter(writerNode, { roleFilter: "debloater" }), false);
    assert.equal(matchesNodeFilter(debloaterNode, { roleFilter: "debloater" }), true);
    assert.equal(matchesNodeFilter(debloaterNode, { roleFilter: "test-writer" }), false);
    assert.equal(matchesNodeFilter(writerNode, { roleFilter: "all", query: "test writer" }), true);
    assert.equal(matchesNodeFilter(debloaterNode, { query: "debloater" }), true);
    // Existing roles keep their behavior.
    assert.equal(matchesNodeFilter({ ...writerNode, role: "auditor" }, { roleFilter: "auditor" }), true);
  });

  it("starts process state as loading and handles processes stream snapshots", () => {
    const state = createState();
    assert.deepEqual(state.processes, []);
    assert.equal(state.processesState, "loading");
    assert.equal(processesStateMessage(state.processesState, state.processes.length), "Looking for AI processes…");

    // While discovery is still loading, the server may already send restored records.
    const loadingResult = applyMessage(state, {
      type: "processes",
      state: "loading",
      processes: [{
        id: "session:claude:s1",
        pid: null,
        harness: "claude",
        name: "Claude Code",
        source: "mcp",
        status: "idle",
        description: "Idle · connected to Hub",
        lastSeenAt: 1700000000000,
      }],
    });
    assert.deepEqual(loadingResult, { changed: true, kind: "processes" });
    assert.equal(state.processesState, "loading");
    assert.equal(state.processes.length, 1);
    assert.equal(state.processes[0].pid, null);
    assert.equal(processesStateMessage(state.processesState, state.processes.length), "");

    const result = applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [
        {
          id: "mcp:4200",
          pid: 4200,
          harness: "claude",
          name: "Claude Code",
          source: "mcp",
          status: "working",
          description: "Building the canvas UI",
          lastSeenAt: 1700000000000,
        },
        {
          id: "foreign:5100",
          pid: 5100,
          harness: "codex",
          name: "codex",
          source: "foreign",
          status: "idle",
          description: "Running externally · activity unavailable",
        },
        {
          id: "foreign:5101",
          pid: 5101,
          harness: "codex",
          name: "codex",
          source: "foreign",
          status: "unknown",
          description: "  second   instance\nwith whitespace  ",
        },
      ],
    });
    assert.deepEqual(result, { changed: true, kind: "processes" });
    assert.equal(state.processesState, "ready");
    assert.equal(state.processes.length, 3, "two instances of the same harness stay separate");
    assert.deepEqual(state.processes[0], {
      id: "mcp:4200",
      pid: 4200,
      harness: "claude",
      name: "Claude Code",
      source: "mcp",
      status: "working",
      description: "Building the canvas UI",
      lastSeenAt: 1700000000000,
      chats: [],
      calls: [],
    });
    assert.equal(state.processes[1].lastSeenAt, null);
    assert.equal(state.processes[2].description, "second instance with whitespace");

    // An identical repeated snapshot reports no change.
    assert.deepEqual(applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [
        state.processes[0],
        state.processes[1],
        state.processes[2],
      ],
    }), { changed: false, kind: "processes" });

    // Invalid entries and malformed messages are dropped without disturbing the snapshot.
    const before = JSON.stringify(state.processes);
    for (const bad of [
      { type: "processes" },
      { type: "processes", state: "ready", processes: "nope" },
      { type: "processes", state: "broken", processes: [] },
      { type: "processes", state: 7, processes: [] },
      { type: "processes", state: null, processes: [] },
    ]) {
      assert.deepEqual(applyMessage(state, bad), { changed: false, kind: "processes" });
    }
    assert.equal(state.processesState, "ready");
    assert.equal(JSON.stringify(state.processes), before);

    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [
        null,
        "claude",
        [],
        { pid: 1, harness: "claude", source: "mcp", status: "working", description: "missing id" },
        { id: "", pid: 1, harness: "claude" },
        { id: "bad-pid:0", pid: 0, harness: "claude" },
        { id: "bad-pid:str", pid: "12", harness: "claude" },
        { id: "bad-pid:nan", pid: NaN, harness: "claude" },
        { id: "bad-pid:negative", pid: -3, harness: "claude" },
        { id: "bad-pid:missing", harness: "claude" },
        { id: "bad\nid", pid: 9, harness: "claude" },
        { id: "x".repeat(201), pid: 9, harness: "claude" },
        { id: "session-only", pid: null, harness: "deepseek", name: "DeepSeek Harness", source: "mcp", status: "idle", description: "Idle · connected to Hub" },
        { id: "odd-source", pid: 77, harness: "custom-app", source: "hacked", status: "sleeping", description: "" },
      ],
    });
    assert.equal(state.processesState, "ready");
    assert.deepEqual(state.processes.map((proc) => proc.id), ["session-only", "odd-source"]);
    assert.equal(state.processes[0].pid, null, "session-only evidence without a PID is kept");
    assert.equal(state.processes[1].source, "unknown");
    assert.equal(state.processes[1].status, "unknown");
    assert.equal(state.processes[1].description, "");
    assert.equal(state.processes[1].harness, "custom-app");

    // Duplicate ids keep the last entry for that id.
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [
        { id: "dup", pid: 1, harness: "claude", source: "mcp", status: "working", description: "old" },
        { id: "dup", pid: 1, harness: "claude", source: "mcp", status: "idle", description: "new" },
      ],
    });
    assert.equal(state.processes.length, 1);
    assert.equal(state.processes[0].description, "new");
    assert.equal(state.processes[0].status, "idle");

    // Explicit empty and unavailable snapshots clear the list.
    assert.deepEqual(applyMessage(state, { type: "processes", state: "empty", processes: [] }), { changed: true, kind: "processes" });
    assert.equal(state.processesState, "empty");
    assert.deepEqual(state.processes, []);
    assert.equal(processesStateMessage(state.processesState, 0), "No AI processes detected.");
    assert.deepEqual(applyMessage(state, { type: "processes", state: "empty", processes: [] }), { changed: false, kind: "processes" });

    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [{ id: "a", pid: 1, harness: "claude", source: "mcp", status: "working", description: "x" }],
    });
    assert.deepEqual(applyMessage(state, { type: "processes", state: "unavailable", processes: [] }), { changed: true, kind: "processes" });
    assert.equal(state.processesState, "unavailable");
    assert.deepEqual(state.processes, []);
    assert.match(processesStateMessage(state.processesState, 0), /unavailable/i);

    // A ready snapshot whose entries were all malformed becomes the empty state.
    applyMessage(state, { type: "processes", state: "ready", processes: [{ id: "bad", pid: -1 }] });
    assert.equal(state.processesState, "empty");
    assert.deepEqual(state.processes, []);
  });

  it("caps the process list at MAX_PROCESSES while keeping instances distinct", () => {
    const entries = Array.from({ length: MAX_PROCESSES + 25 }, (_, index) => ({
      id: `claude:${index}`,
      pid: 1000 + index,
      harness: "claude",
      name: "Claude Code",
      source: "mcp",
      status: "working",
      description: `Task ${index}`,
    }));
    const state = createState();
    applyMessage(state, { type: "processes", state: "ready", processes: entries });
    assert.equal(state.processes.length, MAX_PROCESSES);
    assert.equal(state.processes[0].id, "claude:0");
    assert.equal(state.processes[MAX_PROCESSES - 1].id, `claude:${MAX_PROCESSES - 1}`);
    assert.equal(new Set(state.processes.map((proc) => proc.id)).size, MAX_PROCESSES);
  });

  it("resets processes to loading on hello until the new snapshot arrives", () => {
    const state = createState();
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [{ id: "mcp:1", pid: 1, harness: "claude", name: "Claude Code", source: "mcp", status: "working", description: "Planning" }],
    });
    assert.equal(state.processes.length, 1);
    const result = applyMessage(state, { type: "hello", v: 2, settings: {} });
    assert.deepEqual(result, { changed: true, kind: "hello" });
    assert.deepEqual(state.processes, []);
    assert.equal(state.processesState, "loading");
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [{ id: "mcp:2", pid: 2, harness: "codex", name: "codex", source: "foreign", status: "idle", description: "External" }],
    });
    assert.equal(state.processesState, "ready");
    assert.equal(state.processes[0].id, "mcp:2");
  });

  it("formats process names, provenance badges, statuses, and fallback descriptions", () => {
    assert.equal(processDisplayName({ harness: "claude", name: "claude.exe" }), "Claude Code");
    assert.equal(processDisplayName({ harness: "codex", name: "" }), "OpenAI Codex");
    assert.equal(processDisplayName({ harness: "antigravity", name: "Antigravity" }), "Google Antigravity");
    assert.equal(processDisplayName({ harness: "deepseek", name: "dsh" }), "DeepSeek Harness");
    assert.equal(processDisplayName({ harness: "unknown", name: "node.exe" }), "node.exe");
    assert.equal(processDisplayName({ harness: "my-tool", name: "" }), "my-tool");
    assert.equal(processDisplayName({ harness: "unknown", name: "" }), "AI process");
    assert.equal(processDisplayName(null), "AI process");

    assert.equal(processSourceLabel("mcp"), "MCP native");
    assert.equal(processSourceLabel("foreign"), "Foreign AI");
    assert.equal(processSourceLabel("unknown"), "Unknown");
    assert.equal(processSourceLabel("something-else"), "Unknown");
    assert.equal(processStatusLabel("working"), "working");
    assert.equal(processStatusLabel("idle"), "idle");
    assert.equal(processStatusLabel("unknown"), "unknown");
    assert.equal(processStatusLabel("nonsense"), "unknown");
    assert.equal(processPidLabel(4242), "PID 4242");
    assert.equal(processPidLabel(null), "Session · no PID");
    assert.equal(processPidLabel(undefined), "Session · no PID");
    assert.equal(processPidLabel(0), "Session · no PID");

    assert.equal(
      processDescription({ source: "mcp", status: "working", description: "Writing tests for the parser" }),
      "Writing tests for the parser"
    );
    assert.equal(processDescription({ source: "foreign", status: "working", description: "" }), "Running externally · activity unavailable");
    assert.equal(processDescription({ source: "unknown", status: "unknown", description: "" }), "Running externally · activity unavailable");
    assert.equal(processDescription({ source: "mcp", status: "working", description: "" }), "Working through MCP");
    assert.equal(processDescription({ source: "mcp", status: "idle", description: "" }), "Connected through MCP · activity unavailable");
    assert.equal(processDescription({ source: "foreign", description: "A".repeat(500) }).length, 400);

    assert.equal(processesStateMessage("loading", 0), "Looking for AI processes…");
    assert.match(processesStateMessage("unavailable", 0), /unavailable/i);
    assert.equal(processesStateMessage("empty", 0), "No AI processes detected.");
    assert.equal(processesStateMessage("ready", 0), "No AI processes detected.");
    assert.equal(processesStateMessage("ready", 2), "");
  });

  it("projects processes onto a dedicated canvas lane without changing session trees", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", turn: 2, turnAt: 5000, startedAt: 1000 },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "old", info: { session: "claude:s1", title: "Old helper", started: 2000 }, end: { status: "done", at: 3000 } },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "cur", info: { session: "claude:s1", title: "Current helper", started: 6000 } },
    });
    const records = [
      {
        id: "mcp:4200", pid: 4200, harness: "claude", name: "claude.exe", source: "mcp", status: "working",
        description: "Building the canvas UI", lastSeenAt: 1700000000000,
      },
      {
        id: "foreign:5100", pid: 5100, harness: "codex", name: "codex", source: "foreign", status: "idle",
        description: "Running externally · activity unavailable",
      },
      {
        id: "foreign:5101", pid: 5101, harness: "codex", name: "codex", source: "foreign", status: "unknown",
        description: "Second instance",
      },
      {
        id: "session:deepseek:s1", pid: null, harness: "deepseek", name: "DeepSeek Harness", source: "mcp", status: "idle",
        description: "Idle · connected to Hub", lastSeenAt: 1700000000100,
      },
      {
        id: "odd:77", pid: 77, harness: "custom-app", source: "hacked", status: "sleeping",
        description: "  spaced   description\nwith whitespace  ",
      },
    ];
    const sessionOnly = getVisibleTrees(state, "all");
    applyMessage(state, { type: "processes", state: "ready", processes: records });
    assert.deepEqual(getVisibleTrees(state, "all"), sessionOnly, "getVisibleTrees stays session-only");

    const trees = getCanvasTrees(state, "all");
    assert.equal(trees.length, sessionOnly.length + 1);
    assert.deepEqual(trees.slice(0, -1), sessionOnly);
    const lane = trees.at(-1);
    assert.equal(lane.key, PROCESS_LANE_KEY);
    assert.equal(lane.lane, PROCESS_LANE);
    assert.equal(lane.rootId, null);
    assert.equal(lane.state, "ready");
    assert.equal(lane.refreshing, false);
    assert.equal(lane.message, "");
    assert.deepEqual(lane.nodes.map((node) => node.id), [
      "process:foreign:5100",
      "process:foreign:5101",
      "process:mcp:4200",
      "process:odd:77",
      "process:session:deepseek:s1",
    ]);
    const byId = new Map(lane.nodes.map((node) => [node.id, node]));
    assert.equal(byId.get("process:mcp:4200").title, "Claude Code");
    assert.equal(byId.get("process:mcp:4200").subtitle, "PID 4200");
    assert.equal(byId.get("process:mcp:4200").provenance, "MCP native");
    assert.equal(byId.get("process:mcp:4200").source, "mcp");
    assert.equal(byId.get("process:mcp:4200").status, "working");
    assert.equal(byId.get("process:mcp:4200").description, "Building the canvas UI");
    assert.equal(byId.get("process:mcp:4200").lastSeenAt, 1700000000000);
    assert.equal(byId.get("process:mcp:4200").pid, 4200);
    assert.equal(byId.get("process:mcp:4200").harness, "claude");
    assert.equal(byId.get("process:mcp:4200").kind, "process");
    assert.equal(byId.get("process:mcp:4200").role, PROCESS_ROLE);
    assert.equal(roleLabel(byId.get("process:mcp:4200").role), "AI Process");
    assert.equal(byId.get("process:mcp:4200").parentId, null);
    assert.equal(byId.get("process:mcp:4200").process.id, "mcp:4200");
    for (const node of lane.nodes) {
      assert.equal(node.parentId, null, "processes never become children of sessions");
      assert.equal("prompt" in node, false);
      assert.equal("steps" in node, false);
      assert.equal("startedAt" in node, false);
    }

    // Two instances with the same friendly name keep distinct stable ids.
    const codex = lane.nodes.filter((node) => node.title === "OpenAI Codex");
    assert.deepEqual(codex.map((node) => node.id), ["process:foreign:5100", "process:foreign:5101"]);
    assert.equal(byId.get("process:foreign:5100").statusText, "idle");
    assert.equal(byId.get("process:foreign:5101").statusText, "unknown");
    assert.equal(byId.get("process:foreign:5100").provenance, "Foreign AI");
    assert.equal(byId.get("process:session:deepseek:s1").pid, null);
    assert.equal(byId.get("process:session:deepseek:s1").subtitle, "Session · no PID");
    assert.equal(byId.get("process:session:deepseek:s1").title, "DeepSeek Harness");
    assert.equal(byId.get("process:odd:77").provenance, "Unknown");
    assert.equal(byId.get("process:odd:77").source, "unknown");
    assert.equal(byId.get("process:odd:77").status, "unknown");
    assert.equal(byId.get("process:odd:77").title, "custom-app");
    assert.equal(byId.get("process:odd:77").description, "spaced description with whitespace");

    // An activity-only refresh (even reordered) must not reshuffle the lane.
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: records.slice().reverse().map((record) => (
        record.id === "foreign:5101" ? { ...record, description: "Updated activity" } : record
      )),
    });
    const refreshed = getCanvasTrees(state, "all").at(-1);
    assert.deepEqual(refreshed.nodes.map((node) => node.id), lane.nodes.map((node) => node.id));
    assert.equal(refreshed.nodes.find((node) => node.id === "process:foreign:5101").description, "Updated activity");
    assert.deepEqual(getVisibleTrees(state, "all"), sessionOnly);

    // History show modes only filter calls; the process lane does not depend on them.
    for (const showMode of ["task", "active", "all"]) {
      assert.equal(getCanvasTrees(state, showMode).at(-1).nodes.length, 5, showMode);
    }
    assert.ok(getVisibleTrees(state, "active")[0].nodes.length < getVisibleTrees(state, "all")[0].nodes.length);

    // Collapsing a session hides only its descendants, never process cards.
    const collapsed = filterTreesWithCollapse(getCanvasTrees(state, "all"), new Set(["session:claude:s1"]));
    assert.equal(collapsed[0].nodes.length, 1);
    assert.equal(collapsed.at(-1).nodes.length, 5);
  });

  it("joins process cards with the chats and helpers they run", () => {
    const state = createState();
    const chat = (key, startedAt, status = "working") => applyMessage(state, {
      type: "session", session: { key, harness: "claude", title: "Claude Code", status, turn: 1, turnAt: 5000, startedAt },
    });
    chat("claude:s1", 1000);
    chat("claude:s2", 2000);
    chat("claude:s3", 3000, "closed");
    applyMessage(state, { type: "change", change: { id: "c1", info: { session: "claude:s1", title: "Look it up", started: 6000 } } });
    const record = (pid, extra) => ({
      id: `pid:${pid}`, pid, harness: "claude", name: "Claude Code", source: "mcp", status: "working", description: "x", ...extra,
    });
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        record(1), record(2, { chats: ["claude:s3"] }), record(3, { chats: ["claude:s2", "claude:gone"] }),
        record(4, { calls: ["c1", "c1", 7, ""] }), record(5, { chats: ["claude:s1"] }),
      ],
    });
    const trees = getCanvasTrees(state, "all");
    const cards = trees.at(-1).nodes;
    assert.deepEqual(cards.map((node) => [node.pid, node.links, node.linkText]), [
      [5, ["session:claude:s1"], "Runs The Architect"],
      [4, ["call:c1"], "Runs Look it up"],
      [3, ["session:claude:s2"], "Runs The Architect"],
      [2, ["session:claude:s3"], "Ran 1 closed chat"],
      [1, [], ""],
    ], "linked cards come first, in the order of their chats");
    const nodes = new Map(trees.flatMap((tree) => tree.nodes).map((node) => [node.id, node]));
    assert.equal(nodes.get("session:claude:s1").program, "PID 5");
    assert.equal(nodes.get("session:claude:s2").program, "PID 3");
    assert.equal(nodes.get("session:claude:s3").program, undefined);
    assert.equal(nodes.get("session:claude:s3").doing, "Chat closed · app still open");
    assert.equal(getVisibleTrees(state, "all").at(-1).nodes[0].doing, "Chat closed", "only the canvas knows the process cards");
    assert.deepEqual(processesOfNode(state, "session:claude:s2").map((proc) => proc.pid), [3]);
    assert.deepEqual(processesOfNode(state, "call:c1").map((proc) => proc.pid), [4]);
    assert.deepEqual(processesOfNode(null, "call:c1"), []);

    applyMessage(state, { type: "processes", state: "ready", processes: [record(9, { chats: ["claude:s1", "claude:s2", "claude:s3"] })] });
    assert.equal(getCanvasTrees(state, "all").at(-1).nodes[0].linkText, "Runs 2 chats");
    applyMessage(state, { type: "processes", state: "ready", processes: [record(9, { chats: "claude:s1", calls: { 0: "c1" } })] });
    assert.deepEqual(getCanvasTrees(state, "all").at(-1).nodes[0].links, [], "a malformed list links nothing");
    const withoutLane = getVisibleTrees(state, "all");
    assert.equal(linkProcesses(withoutLane), withoutLane);
  });

  it("shows the session of a chat without a pid as its process, without a made-up PID", () => {
    const state = createState();
    applyMessage(state, { type: "session", session: { key: "codex:s1", harness: "codex", title: "Codex", status: "idle", startedAt: 1 } });
    applyMessage(state, {
      type: "processes", state: "ready",
      processes: [{ id: "session:codex:s1", pid: null, harness: "codex", source: "mcp", status: "idle", description: "x", chats: ["codex:s1"] }],
    });
    const [chat, lane] = getCanvasTrees(state, "all");
    assert.equal(chat.nodes[0].program, undefined);
    assert.deepEqual(lane.nodes[0].links, ["session:codex:s1"]);
  });

  it("handles process-only, restored-loading, unavailable, and empty lane projections", () => {
    const state = createState();
    let trees = getCanvasTrees(state, "all");
    assert.equal(trees.length, 1);
    assert.equal(trees[0].lane, PROCESS_LANE);
    assert.equal(trees[0].state, "loading");
    assert.equal(trees[0].refreshing, true);
    assert.equal(trees[0].message, "Looking for AI processes…");
    assert.deepEqual(trees[0].nodes, []);

    // Loading can carry restored rows: cards stay visible with a refreshing flag.
    applyMessage(state, {
      type: "processes",
      state: "loading",
      processes: [{
        id: "session:claude:s1", pid: null, harness: "claude", name: "Claude Code", source: "mcp", status: "idle",
        description: "Idle · connected to Hub", lastSeenAt: 1700000000000,
      }],
    });
    let lane = getCanvasTrees(state, "all")[0];
    assert.equal(lane.state, "loading");
    assert.equal(lane.refreshing, true);
    assert.equal(lane.message, "");
    assert.equal(lane.nodes.length, 1);
    assert.equal(lane.nodes[0].refreshing, true);
    assert.equal(lane.nodes[0].subtitle, "Session · no PID");

    // Once a real session arrives it stays on the canvas in every lane state.
    applyMessage(state, {
      type: "session",
      session: { key: "codex:s2", harness: "codex", title: "Codex chat", status: "idle", turn: 0, startedAt: 1000 },
    });
    applyMessage(state, { type: "processes", state: "unavailable", processes: [] });
    trees = getCanvasTrees(state, "all");
    assert.equal(trees.length, 2);
    assert.equal(trees[0].key, "codex:s2");
    lane = trees.at(-1);
    assert.equal(lane.state, "unavailable");
    assert.equal(lane.refreshing, false);
    assert.equal(lane.nodes.length, 0);
    assert.match(lane.message, /unavailable/i);

    applyMessage(state, { type: "processes", state: "empty", processes: [] });
    trees = getCanvasTrees(state, "all");
    assert.equal(trees[0].key, "codex:s2");
    lane = trees.at(-1);
    assert.equal(lane.state, "empty");
    assert.equal(lane.message, "No AI processes detected.");
    assert.deepEqual(lane.nodes, []);

    // Ready with zero rows normalizes to the confirmed-empty lane.
    applyMessage(state, { type: "processes", state: "ready", processes: [] });
    lane = getCanvasTrees(state, "all").at(-1);
    assert.equal(lane.state, "empty");
    assert.equal(lane.nodes.length, 0);

    // Pure projection helpers reject malformed records and ignore stale rows in terminal states.
    assert.equal(buildProcessNode(null), null);
    assert.equal(buildProcessNode({ id: "", pid: 1 }), null);
    assert.equal(processNodeId("mcp:4200"), "process:mcp:4200");
    const good = { id: "mcp:1", pid: 1, harness: "claude", name: "Claude Code", source: "mcp", status: "working", description: "Planning" };
    assert.equal(buildProcessLane([good], "unavailable").nodes.length, 0);
    assert.equal(buildProcessLane([good], "empty").nodes.length, 0);
    const ready = buildProcessLane([good], "ready");
    assert.equal(ready.state, "ready");
    assert.equal(ready.nodes[0].refreshing, false);
    assert.equal(buildProcessLane([good]).state, "ready");
    assert.equal(buildProcessLane([], "loading").message, "Looking for AI processes…");
  });

  it("searches and filters processes separately from helper HUD statistics", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", turn: 1, turnAt: 1000, startedAt: 500 },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "call:one", info: { session: "claude:s1", title: "Implement login", started: 6000, role: "implementor", readOnly: false } },
    });
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [
        {
          id: "mcp:4200", pid: 4200, harness: "claude", name: "claude.exe", source: "mcp", status: "working",
          description: "Building the canvas UI",
        },
        {
          id: "foreign:5100", pid: 5100, harness: "codex", name: "codex", source: "foreign", status: "idle",
          description: "Running externally · activity unavailable",
        },
        {
          id: "session:deepseek:s1", pid: null, harness: "deepseek", name: "DeepSeek Harness", source: "mcp", status: "idle",
          description: "Idle · connected to Hub",
        },
      ],
    });
    const trees = getCanvasTrees(state, "all");
    const lane = trees.at(-1);
    const proc = lane.nodes.find((node) => node.id === "process:mcp:4200");
    const foreign = lane.nodes.find((node) => node.id === "process:foreign:5100");
    const noPid = lane.nodes.find((node) => node.id === "process:session:deepseek:s1");
    const session = trees[0].nodes[0];

    for (const query of [
      "Claude Code", "claude", "4200", "PID 4200", "mcp", "MCP native", "working", "Building the canvas UI", "AI Process",
    ]) {
      assert.equal(matchesNodeFilter(proc, { query }), true, query);
    }
    assert.equal(matchesNodeFilter(proc, { query: "missing activity" }), false);
    assert.equal(matchesNodeFilter(proc, { query: "codex" }), false);
    assert.equal(matchesNodeFilter(foreign, { query: "OpenAI Codex" }), true);
    assert.equal(matchesNodeFilter(foreign, { query: "Foreign AI" }), true);
    assert.equal(matchesNodeFilter(foreign, { query: "foreign" }), true);
    assert.equal(matchesNodeFilter(foreign, { query: "idle" }), true);
    assert.equal(matchesNodeFilter(foreign, { query: "activity unavailable" }), true);
    assert.equal(matchesNodeFilter(noPid, { query: "Session · no PID" }), true);
    assert.equal(matchesNodeFilter(noPid, { query: "deepseek" }), true);

    assert.equal(matchesNodeFilter(proc, { roleFilter: "all" }), true);
    assert.equal(matchesNodeFilter(proc, { roleFilter: "processes" }), true);
    assert.equal(matchesNodeFilter(proc, { roleFilter: "process" }), true);
    assert.equal(matchesNodeFilter(proc, { roleFilter: "processes", query: "canvas" }), true);
    assert.equal(matchesNodeFilter(proc, { roleFilter: "processes", query: "login" }), false);
    assert.equal(matchesNodeFilter(session, { roleFilter: "processes" }), false);
    assert.equal(session.kind, "session");
    for (const roleFilter of ["reader", "planner", "implementor", "auditor", "test-writer", "debloater", "panel"]) {
      assert.equal(matchesNodeFilter(proc, { roleFilter }), false, roleFilter);
    }
    assert.equal(matchesNodeFilter(proc, { statusFilter: "failed" }), false);
    assert.equal(matchesNodeFilter(foreign, { statusFilter: "failed" }), false);
    assert.equal(matchesNodeFilter(proc, { statusFilter: "done" }), false);

    // HUD stats count chats/calls only, unchanged by the process lane.
    assert.deepEqual(collectCanvasStats(trees), collectCanvasStats(trees.slice(0, -1)));
    assert.deepEqual(collectCanvasStats(trees), { total: 2, running: 2, done: 0, failed: 0, panels: 0 });
    assert.equal(listChats(state).length, 1);
    assert.deepEqual(getSiblingCallIds(state, "process:mcp:4200"), []);

    // Clearing finished calls never removes processes from the canvas projection.
    state.calls.clear();
    const afterClear = getCanvasTrees(state, "all").at(-1);
    assert.deepEqual(afterClear.nodes.map((node) => node.id), lane.nodes.map((node) => node.id));
  });

  it("parses canvas source settings and computes the next tab selection", () => {
    assert.deepEqual(CANVAS_SOURCES, ["mcp", "foreign", "unknown"]);
    assert.deepEqual(CANVAS_SOURCE_CHOICES, [
      "all", "mcp", "foreign", "unknown", "mcp+foreign", "mcp+unknown", "foreign+unknown",
    ]);
    assert.equal(DEFAULT_SETTINGS.canvasSources, "all");
    const state = createState();
    assert.equal(state.settings.canvasSources, "all");

    assert.deepEqual([...canvasSourceSet("all")], ["mcp", "foreign", "unknown"]);
    assert.deepEqual([...canvasSourceSet("mcp+foreign")], ["mcp", "foreign"]);
    assert.deepEqual([...canvasSourceSet("foreign+unknown")], ["foreign", "unknown"]);
    for (const invalid of ["", "mcp+foreign+unknown", "foreign+mcp", "MCP", 42, null, undefined]) {
      assert.deepEqual([...canvasSourceSet(invalid)], ["mcp", "foreign", "unknown"], String(invalid));
    }

    assert.equal(nextCanvasSources("mcp", "all"), "all");
    assert.equal(nextCanvasSources("foreign+unknown", "all", true), "all");
    assert.equal(nextCanvasSources("all", "mcp"), "mcp");
    assert.equal(nextCanvasSources("mcp+foreign", "unknown"), "unknown");
    assert.equal(nextCanvasSources("mcp", "mcp"), "all");
    assert.equal(nextCanvasSources("mcp+foreign", "foreign"), "foreign");
    assert.equal(nextCanvasSources("all", "mcp", true), "foreign+unknown");
    assert.equal(nextCanvasSources("all", "foreign", true), "mcp+unknown");
    assert.equal(nextCanvasSources("all", "unknown", true), "mcp+foreign");
    assert.equal(nextCanvasSources("mcp+foreign", "mcp", true), "foreign");
    assert.equal(nextCanvasSources("mcp+foreign", "unknown", true), "all");
    assert.equal(nextCanvasSources("foreign+unknown", "unknown", true), "foreign");
    assert.equal(nextCanvasSources("mcp", "mcp", true), "mcp", "the last source cannot be switched off");
    assert.equal(nextCanvasSources("unknown", "mcp", true), "mcp+unknown");
    assert.equal(nextCanvasSources("unknown", "foreign", true), "foreign+unknown");
    assert.equal(nextCanvasSources("bogus", "mcp"), "mcp");
    assert.equal(nextCanvasSources("bogus", "mcp", true), "foreign+unknown");
    assert.equal(nextCanvasSources("mcp", "bogus"), "mcp");
    assert.equal(nextCanvasSources("bogus", "bogus", true), "all");

    state.settings.canvasSources = "mcp";
    for (const choice of CANVAS_SOURCE_CHOICES) {
      const before = state.settings.canvasSources;
      if (choice === before) continue;
      assert.equal(mergeSettings(state.settings, { canvasSources: choice }), true, choice);
      assert.equal(state.settings.canvasSources, choice);
    }
    const kept = state.settings.canvasSources;
    for (const invalid of ["mcp+foreign+unknown", "foreign+mcp", "", null, 3, true]) {
      assert.equal(mergeSettings(state.settings, { canvasSources: invalid }), false, String(invalid));
      assert.equal(state.settings.canvasSources, kept);
    }
  });

  it("counts process sources and filters session trees and the process lane", () => {
    assert.deepEqual(countProcessSources(null), { mcp: 0, foreign: 0, unknown: 0 });
    assert.deepEqual(countProcessSources([]), { mcp: 0, foreign: 0, unknown: 0 });
    assert.deepEqual(countProcessSources([
      { id: "1", source: "mcp" },
      { id: "2", source: "mcp" },
      { id: "3", source: "foreign" },
      { id: "4", source: "unknown" },
      null,
    ]), { mcp: 2, foreign: 1, unknown: 1 });

    const sessionTree = {
      key: "claude:s1",
      rootId: "session:claude:s1",
      nodes: [{ id: "session:claude:s1", kind: "session" }],
    };
    const records = [
      { id: "mcp:1", pid: 1, harness: "claude", source: "mcp", status: "working" },
      { id: "foreign:2", pid: 2, harness: "codex", source: "foreign", status: "idle" },
      { id: "odd:3", pid: 3, harness: "unknown-app", source: "hacked", status: "unknown" },
    ];
    const lane = buildProcessLane(records, "ready");
    const trees = [sessionTree, lane];

    assert.equal(filterTreesBySource(trees, "all"), trees);
    assert.equal(filterTreesBySource(trees, "not-a-choice"), trees);
    assert.deepEqual(filterTreesBySource(null, "mcp"), []);

    const mcpOnly = filterTreesBySource(trees, "mcp");
    assert.equal(mcpOnly.length, 2);
    assert.equal(mcpOnly[0], sessionTree);
    assert.equal(mcpOnly[1].filtered, true);
    assert.deepEqual(mcpOnly[1].nodes.map((node) => node.source), ["mcp"]);
    assert.equal(lane.filtered, undefined, "input lane is not mutated");
    assert.equal(lane.nodes.length, 3);

    const foreignOnly = filterTreesBySource(trees, "foreign");
    assert.equal(foreignOnly.length, 1);
    assert.equal(foreignOnly[0].lane, PROCESS_LANE);
    assert.equal(foreignOnly[0].filtered, true);
    assert.deepEqual(foreignOnly[0].nodes.map((node) => node.id), ["process:foreign:2"]);
    assert.equal(foreignOnly[0].state, "ready");
    assert.equal(foreignOnly[0].message, "");

    const foreignUnknown = filterTreesBySource(trees, "foreign+unknown");
    assert.deepEqual(foreignUnknown[0].nodes.map((node) => node.source), ["foreign", "unknown"]);

    const mcpLane = buildProcessLane([records[0]], "ready");
    const noForeign = filterTreesBySource([mcpLane], "foreign");
    assert.deepEqual(noForeign[0].nodes, []);
    assert.equal(noForeign[0].filtered, true);
    assert.equal(noForeign[0].state, "empty");
    assert.equal(noForeign[0].message, "No Foreign AI processes detected.");

    const noForeignOrUnknown = filterTreesBySource([mcpLane], "foreign+unknown");
    assert.equal(noForeignOrUnknown[0].state, "empty");
    assert.equal(noForeignOrUnknown[0].message, "No Foreign AI or Unknown processes detected.");
    const noUnknown = filterTreesBySource([mcpLane], "unknown");
    assert.equal(noUnknown[0].message, "No Unknown processes detected.");

    const loadingLane = buildProcessLane([], "loading");
    const filteredLoading = filterTreesBySource([loadingLane], "mcp");
    assert.equal(filteredLoading[0].filtered, true);
    assert.equal(filteredLoading[0].state, "loading");
    assert.equal(filteredLoading[0].message, "Looking for AI processes…");
    const loadingWithRows = buildProcessLane([records[0]], "loading");
    const hiddenLoading = filterTreesBySource([loadingWithRows], "foreign");
    assert.equal(hiddenLoading[0].state, "empty");
    assert.equal(hiddenLoading[0].message, "No Foreign AI processes detected.");
    const unavailable = filterTreesBySource([buildProcessLane([], "unavailable")], "mcp");
    assert.equal(unavailable[0].state, "unavailable");
    assert.match(unavailable[0].message, /unavailable/i);
    const empty = filterTreesBySource([buildProcessLane([], "empty")], "mcp");
    assert.equal(empty[0].state, "empty");
    assert.equal(empty[0].message, "No AI processes detected.");
  });

  it("applies the canvasSources setting only to the canvas projection", () => {
    const state = createState();
    applyMessage(state, {
      type: "session",
      session: { key: "claude:s1", harness: "claude", title: "Claude Code", status: "working", startedAt: 1000 },
    });
    applyMessage(state, {
      type: "change",
      change: { id: "c1", info: { session: "claude:s1", title: "Helper", started: 2000 } },
    });
    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [
        { id: "mcp:1", pid: 1, harness: "claude", source: "mcp", status: "working" },
        { id: "foreign:2", pid: 2, harness: "codex", source: "foreign", status: "idle" },
      ],
    });
    assert.equal(getCanvasTrees(state, "all").length, 2, "default all keeps sessions and the lane");

    state.settings.canvasSources = "foreign";
    const trees = getCanvasTrees(state, "all");
    assert.equal(trees.length, 1);
    assert.equal(trees[0].lane, PROCESS_LANE);
    assert.equal(trees[0].filtered, true);
    assert.deepEqual(trees[0].nodes.map((node) => node.id), ["process:foreign:2"]);
    assert.equal(getVisibleTrees(state, "all").length, 1, "sidebar trees stay unfiltered");
    assert.equal(listChats(state).length, 1, "sidebar chats stay unfiltered");

    state.settings.canvasSources = "mcp";
    const mcpTrees = getCanvasTrees(state, "all");
    assert.equal(mcpTrees.length, 2);
    assert.equal(mcpTrees[0].key, "claude:s1");
    assert.equal(mcpTrees[1].filtered, true);
    assert.deepEqual(mcpTrees[1].nodes.map((node) => node.id), ["process:mcp:1"]);

    state.settings.canvasSources = "all";
    const allTrees = getCanvasTrees(state, "all");
    assert.equal(allTrees.length, 2);
    assert.equal(allTrees[1].filtered, undefined);
    assert.equal(allTrees[1].nodes.length, 2);
  });

  it("serializes settings saves and ignores stale responses from older local revisions", async () => {
    const deferred = () => {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const calls = [];
    const sent = [];
    const applied = [];
    const rejected = [];
    const state = { preset: "low", theme: "system" };
    const queue = createSettingsSaveQueue({
      send: (body, meta) => {
        const pending = deferred();
        calls.push({ body, meta, ...pending });
        sent.push([body, meta.revision]);
        return pending.promise;
      },
      onApply: (values, meta) => {
        Object.assign(state, values);
        if (meta.latest && meta.data && typeof meta.data.settings === "object" && meta.data.settings !== null) {
          Object.assign(state, meta.data.settings);
        }
        applied.push({ values, latest: meta.latest, revision: meta.revision });
      },
      onReject: (message, meta) => rejected.push({ message, ...meta }),
    });

    const first = queue.save({ preset: "low" });
    assert.equal(calls.length, 1, "only one POST is in flight");
    assert.equal(sent[0][1], 1);
    // The user picks another preset before the first response returns.
    state.preset = "high"; // the page updates the selection optimistically
    const second = queue.save({ preset: "high" });
    assert.equal(calls.length, 1, "the second save waits for the first to finish");
    assert.equal(sent.length, 1);
    assert.equal(queue.isPending("preset"), true);
    assert.equal(queue.pendingValue("preset"), "high");
    assert.equal(queue.revisionFor("preset"), 2);
    assert.equal(queue.pendingCount(), 2);

    // The delayed first response arrives: its older "low" choice must not overwrite "high".
    calls[0].resolve({ ok: true, status: 200, data: { settings: { preset: "low", theme: "system" } } });
    const firstResult = await first;
    assert.deepEqual(firstResult, {
      ok: true,
      error: null,
      stale: true,
      applied: [],
      latest: false,
      data: { settings: { preset: "low", theme: "system" } },
    });
    assert.equal(applied.length, 0, "stale response is not applied");
    assert.equal(state.preset, "high", "newest local selection survives the delayed older response");
    assert.equal(calls.length, 2, "the queued save is sent after the first settles");
    assert.equal(sent[1][1], 2);

    calls[1].resolve({ ok: true, status: 200, data: { settings: { preset: "high", theme: "system" } } });
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.error, null);
    assert.deepEqual(secondResult.applied, ["preset"]);
    assert.equal(applied.length, 1);
    assert.equal(applied[0].latest, true);
    assert.equal(state.preset, "high", "the newest selection wins");
    assert.equal(queue.isPending("preset"), false);
    assert.equal(queue.pendingValue("preset"), undefined);
    assert.equal(queue.pendingCount(), 0);
  });

  it("keeps saves of different keys in order and drains before restart-style actions", async () => {
    const deferred = () => {
      let resolve;
      const promise = new Promise((res) => { resolve = res; });
      return { promise, resolve };
    };
    const calls = [];
    const state = { preset: "low", theme: "system", presetTestWriter: null };
    const queue = createSettingsSaveQueue({
      send: (body, meta) => {
        const pending = deferred();
        calls.push({ body, meta, ...pending });
        return pending.promise;
      },
      onApply: (values, meta) => {
        Object.assign(state, values);
        if (meta.latest && meta.data?.settings) Object.assign(state, meta.data.settings);
      },
    });

    const first = queue.save({ preset: "medium" });
    const batch = queue.save({ presetTestWriter: { agent: "codex" }, presetDebloater: null });
    assert.equal(calls.length, 1);
    assert.equal(queue.isPending("presetTestWriter"), true);
    assert.deepEqual(queue.pendingValue("presetTestWriter"), { agent: "codex" });
    assert.equal(queue.pendingValue("presetDebloater"), null, "a pending null reset is still a pending value");

    let drained = false;
    const drainPromise = queue.drain().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);

    // First response is successful but stale for its own key only because a later batch exists globally:
    // its fresh keys still apply, but the older server snapshot is not merged over the queue.
    calls[0].resolve({ ok: true, status: 200, data: { settings: { preset: "medium", theme: "light" } } });
    const firstResult = await first;
    assert.equal(firstResult.latest, false);
    assert.deepEqual(firstResult.applied, ["preset"]);
    assert.equal(state.preset, "medium");
    assert.equal(state.theme, "system", "stale server snapshot did not leak older unrelated settings");
    assert.equal(calls.length, 2);

    calls[1].resolve({ ok: true, status: 200, data: { settings: { preset: "medium", presetTestWriter: { agent: "codex" }, presetDebloater: null, theme: "system" } } });
    const batchResult = await batch;
    assert.equal(batchResult.latest, true);
    assert.deepEqual(batchResult.applied, ["presetTestWriter", "presetDebloater"]);
    assert.deepEqual(state.presetTestWriter, { agent: "codex" });
    assert.equal(state.presetDebloater, null);
    await drainPromise;
    assert.equal(drained, true);
    assert.equal(queue.isPending("preset"), false);
  });

  it("reports errors only for saves that are still the newest local choice and keeps the queue moving", async () => {
    const calls = [];
    const rejected = [];
    const applied = [];
    const queue = createSettingsSaveQueue({
      send: (body) => new Promise((resolve, reject) => {
        calls.push({ body, resolve, reject });
      }),
      onApply: (values) => applied.push(values),
      onReject: (message, meta) => rejected.push({ message, ...meta }),
    });

    const first = queue.save({ preset: "low" });
    const second = queue.save({ preset: "high" });
    calls[0].resolve({ ok: false, status: 400, data: { error: "preset low failed" } });
    const firstResult = await first;
    assert.equal(firstResult.error, null, "a superseded save does not report its error");
    assert.equal(firstResult.stale, true);
    assert.equal(rejected.length, 0);

    // A rejected fetch still settles and the next save proceeds.
    calls[1].reject(new Error("offline"));
    const secondResult = await second;
    assert.equal(secondResult.error, "Could not reach Harness Hub to save setting.");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].message, "Could not reach Harness Hub to save setting.");
    assert.deepEqual(rejected[0].keys, ["preset"]);

    // A failure of the newest choice is reported and can be rolled back by the caller.
    const third = queue.save({ theme: "dark" });
    calls[2].resolve({ ok: false, status: 500, data: { error: "disk full" } });
    const thirdResult = await third;
    assert.equal(thirdResult.error, "disk full");
    assert.equal(rejected.length, 2);
    assert.equal(rejected[1].message, "disk full");
    assert.equal(applied.length, 0);

    // HTTP failures without a server message use the caller's prefix and status.
    const fourth = queue.save({ theme: "light" }, { errorPrefix: "Could not save settings" });
    calls[3].resolve({ ok: false, status: 503, data: {} });
    const fourthResult = await fourth;
    assert.equal(fourthResult.error, "Could not save settings (HTTP 503).");
    assert.equal(queue.pendingCount(), 0);
    assert.equal(queue.isPending("theme"), false);
  });
});

it("a delayed pipeline refresh cannot overwrite a save that was pending when it started", () => {
  const keys = ["preset", "presetWorker"];
  const startRevisions = new Map([["preset", 4], ["presetWorker", 0]]);
  const record = { preset: "low", presetWorker: null };
  const queue = {
    revisionFor: (key) => (key === "preset" ? 4 : 0),
    isPending: () => false,
  };
  assert.deepEqual(
    pipelineSettingsUpdates(record, keys, startRevisions, { ...queue, pendingAtStart: new Set(["preset"]) }),
    { presetWorker: null },
    "the pending preset save is excluded even after its POST has completed",
  );
  assert.deepEqual(
    pipelineSettingsUpdates(record, keys, startRevisions, { ...queue, pendingAtStart: new Set(), isPending: () => true }),
    {},
    "a save still pending at response time is excluded",
  );
  assert.deepEqual(
    pipelineSettingsUpdates(record, keys, startRevisions, {
      ...queue,
      pendingAtStart: new Set(),
      revisionFor: () => 5,
    }),
    {},
    "a newer local revision invalidates an older refresh",
  );
  assert.deepEqual(
    pipelineSettingsUpdates(record, keys, startRevisions, { ...queue, pendingAtStart: new Set() }),
    record,
    "an idle, unchanged refresh still merges server values",
  );
});

it("the Test Writer default label reflects an inherited worker override", () => {
  assert.equal(presetDefaultRoleLabel("medium", "presetTestWriter"), "DeepSeek Alibaba · high");
  assert.equal(
    presetDefaultRoleLabel("medium", "presetTestWriter", {
      presetWorker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    }),
    "gpt-6.3-astra (high) · inherits worker",
  );
  assert.equal(
    presetDefaultRoleLabel("medium", "presetTestWriter", {
      presetWorker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
      presetTestWriter: { agent: "claude", model: "opus", effort: "medium" },
    }),
    "gpt-6.3-astra (high) · inherits worker",
    "the label names what a reset leads to, not the current choice",
  );
  assert.equal(presetDefaultRoleLabel("medium", "presetDebloater", { presetWorker: { agent: "codex" } }),
    "DeepSeek Alibaba · low (read-only)");
});

describe("isTemplateInUse", () => {
  const template = { settings: { preset: "medium", presetWorker: { agent: "deepseek", effort: "high" }, presetAuditor: null } };
  it("compares the preset and every role model", () => {
    for (const [settings, expected] of [
      [{ preset: "medium", presetWorker: { effort: "high", agent: "deepseek" } }, true],
      [{ preset: "medium", presetWorker: { agent: "deepseek", effort: "high" }, presetAuditor: undefined, theme: "dark" }, true],
      [{ preset: "low", presetWorker: { agent: "deepseek", effort: "high" } }, false],
      [{ preset: "medium" }, false],
      [{ preset: "medium", presetWorker: { agent: "deepseek", effort: "low" } }, false],
      [{ preset: "medium", presetWorker: { agent: "deepseek", effort: "high" }, presetBillboardNeon: { agent: "claude" } }, false],
      [{}, false],
    ]) assert.equal(isTemplateInUse(template, settings), expected, JSON.stringify(settings));
  });
});

it("a choice that cannot be saved goes back to what the server has", async () => {
  // Each case: how the server answers the choices "active" and "all", made one right after the other.
  for (const [answers, expected] of [
    [[true, true], "all"],
    [[true, false], "active"],
    [[false, true], "all"],
    [[false, false], "task"],
  ]) {
    const waiting = [...answers];
    const settings = { show: "task", other: 1 };
    const queue = createSettingsSaveQueue({ send: async () => ({ ok: waiting.shift(), status: 200, data: {} }) });
    const shown = [];
    const saveChoice = createChoiceSaver({ queue, settings, onChange: () => shown.push(settings.show) });
    await Promise.all([saveChoice("show", "active"), saveChoice("show", "all")]);
    assert.deepEqual(settings, { show: expected, other: 1 }, String(answers));
    assert.deepEqual(shown.slice(0, 2), ["active", "all"], "both choices are shown before the server answers");
    assert.equal(shown.at(-1), expected);
  }
});

describe("chat review state", () => {
  const stored = (review) => {
    const state = createState();
    applyMessage(state, { type: "session", session: { key: "claude:s1", harness: "claude", ...(review === undefined ? {} : { review }) } });
    return state.sessions.get("claude:s1");
  };

  it("labels audit before debloat and nothing without a review", () => {
    assert.equal(reviewLabel(null), "");
    assert.equal(reviewLabel({ debloat: "skipped", audit: "done" }), "Audit done · debloat skipped");
    assert.equal(reviewLabel({ audit: "missing" }), "Audit missing");
    assert.equal(reviewLabel({ debloat: "done" }), "Debloat done");
  });

  it("validates the payload again", () => {
    assert.deepEqual(stored({ audit: "done", debloat: "later", extra: "done" }).review, { audit: "done" });
    for (const bad of [undefined, null, "done", ["done"], {}, { audit: "toString" }, { constructor: "done" }, Object.assign([], { audit: "done" })]) {
      assert.equal(stored(bad).review, null, JSON.stringify(bad));
    }
  });

  it("puts the label on the chat node", () => {
    assert.equal(buildSessionNode(stored({ audit: "skipped" }), []).reviewLabel, "Audit skipped");
    assert.equal(buildSessionNode(stored(), []).reviewLabel, "");
  });
});
