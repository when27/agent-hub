import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { forRounds } from "../../../dev/generated-input.js";
import { closeCard, createCardMarks } from "./cards.js";
import {
  DEFAULT_SETTINGS,
  OPERATION_PRESETS,
  applyHubMessage,
  applyMessage,
  buildCallNode,
  buildSessionNode,
  callStatus,
  chatTitle,
  collectCanvasStats,
  countRunningForSession,
  countRunningHelpers,
  createChoiceSaver,
  createSettingsSaver,
  createSettingsSaveQueue,
  createState,
  filterTreesWithCollapse,
  folderShort,
  formatElapsed,
  formatRoleOverrideLabel,
  getCanvasTrees,
  getSiblingCallIds,
  getVisibleTrees,
  isPanelMember,
  listChats,
  matchesNodeFilter,
  MAX_PROCESSES,
  mergeSettings,
  isTemplateInUse,
  normalizeRoleOverride,
  otherPrograms,
  otherProgramsMessage,
  reviewLabel,
  pipelineSettingsUpdates,
  pipelineRunKey,
  presetDefaultRoleLabel,
  processDescription,
  processDisplayName,
  processLinkIds,
  processNodeId,
  processPidLabel,
  processSourceLabel,
  processStatusLabel,
  processesOfNode,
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

  it("supports test-writer, merger and debloater roles in calls, labels, and canvas filters", () => {
    assert.deepEqual([...ROLES], ["reader", "planner", "implementor", "auditor", "test-writer", "merger", "debloater"]);
    assert.equal(ROLE_LABELS["test-writer"], "Test Writer");
    assert.equal(ROLE_LABELS.debloater, "Debloater");
    assert.equal(roleLabel("test-writer"), "Test Writer");
    assert.equal(roleLabel("debloater"), "Debloater");
    assert.equal(roleLabel("merger"), "Merger");
    assert.equal(roleLabel("reader"), "Reader");
    assert.equal(roleLabel("planner"), "Planner");
    assert.equal(roleLabel("implementor"), "Implementor");
    assert.equal(roleLabel("auditor"), "Auditor");
    assert.equal(roleLabel("architect"), "Architect");
    assert.equal(roleLabel("process"), "AI Program");
    assert.equal(ROLE_LABELS.process, "AI Program");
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
      change: { id: "merge", info: { session: "claude:s1", title: "Merge login", role: "merger", readOnly: false, started: 1200 } },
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
    assert.equal(roleForCall(state.calls.get("merge")), "merger");
    assert.equal(roleForCall(state.calls.get("bad-role")), "reader");

    const trees = getVisibleTrees(state, "all");
    const nodes = trees.find((tree) => tree.key === "claude:s1").nodes;
    const writerNode = nodes.find((node) => node.callId === "tests");
    const debloaterNode = nodes.find((node) => node.callId === "cleanup");
    const mergerNode = nodes.find((node) => node.callId === "merge");
    assert.equal(matchesNodeFilter(mergerNode, { roleFilter: "merger" }), true);
    assert.equal(matchesNodeFilter(mergerNode, { roleFilter: "implementor" }), false);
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
    assert.equal(otherProgramsMessage(state.processesState, state.processes.length), "Looking for AI programs…");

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
    assert.equal(otherProgramsMessage(state.processesState, state.processes.length), "");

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
    assert.equal(otherProgramsMessage(state.processesState, 0), "No other AI programs open.");
    assert.deepEqual(applyMessage(state, { type: "processes", state: "empty", processes: [] }), { changed: false, kind: "processes" });

    applyMessage(state, {
      type: "processes",
      state: "ready",
      processes: [{ id: "a", pid: 1, harness: "claude", source: "mcp", status: "working", description: "x" }],
    });
    assert.deepEqual(applyMessage(state, { type: "processes", state: "unavailable", processes: [] }), { changed: true, kind: "processes" });
    assert.equal(state.processesState, "unavailable");
    assert.deepEqual(state.processes, []);
    assert.equal(otherProgramsMessage(state.processesState, 0), "AI programs can't be detected right now.");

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

    assert.equal(otherProgramsMessage("loading", 0), "Looking for AI programs…");
    assert.equal(otherProgramsMessage("unavailable", 0), "AI programs can't be detected right now.");
    assert.equal(otherProgramsMessage("empty", 0), "No other AI programs open.");
    assert.equal(otherProgramsMessage("ready", 0), "No other AI programs open.");
    assert.equal(otherProgramsMessage("ready", 2), "");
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

/** A page with these settings and its hub: `send` gives the hub's answer when `isSaved` says so. */
function pageAndHub(settings, isSaved) {
  const state = { settings: { ...settings }, hubSettings: { rev: 0, settings: { ...settings } } };
  let hub = { ...state.hubSettings, settings: { ...settings } };
  const store = (values) => { hub = { rev: hub.rev + 1, settings: { ...hub.settings, ...values } }; };
  const message = () => ({ type: "settings", settings: hub.settings, settingsRev: hub.rev });
  const queue = createSettingsSaveQueue({
    send: async (body) => {
      const result = await isSaved(body);
      if (result.ok) store(body);
      return result.ok ? { ...result, data: message() } : result;
    },
    onApply: (values, { data }) => applyHubMessage(state, data, queue.isPending),
  });
  /** Another window changes something, and this page hears of it. */
  const changeElsewhere = (values) => {
    store(values);
    applyHubMessage(state, message(), queue.isPending);
  };
  return { state, queue, changeElsewhere };
}

it("a choice that cannot be saved goes back to what the server has", async () => {
  // Each case: how the server answers the choices "active" and "all", made one right after the other.
  for (const [answers, expected] of [
    [[true, true], "all"],
    [[true, false], "active"],
    [[false, true], "all"],
    [[false, false], "task"],
  ]) {
    const waiting = [...answers];
    const { state, queue } = pageAndHub({ show: "task", other: 1 }, async () => ({ ok: waiting.shift(), status: 200, data: {} }));
    const { settings } = state;
    const shown = [];
    const saveChoice = createChoiceSaver({ queue, state, onChange: () => shown.push(settings.show) });
    await Promise.all([saveChoice("show", "active"), saveChoice("show", "all")]);
    assert.deepEqual(settings, { show: expected, other: 1 }, String(answers));
    assert.deepEqual(shown.slice(0, 2), ["active", "all"], "both choices are shown before the server answers");
    assert.equal(shown.at(-1), expected);
  }
});

describe("createSettingsSaver", () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    return { promise, resolve };
  };
  const setup = (initial) => {
    const calls = [];
    const changes = [];
    const { state, queue, changeElsewhere } = pageAndHub(initial, (body) => {
      const pending = deferred();
      calls.push({ body, ...pending });
      return pending.promise;
    });
    const { settings } = state;
    const saveSettings = createSettingsSaver({ queue, state, onChange: () => changes.push({ ...settings }) });
    return { settings, calls, changes, saveSettings, changeElsewhere };
  };

  it("shows several values at once and puts all of them back when the save fails", async () => {
    const { settings, calls, changes, saveSettings } = setup({ open: "prompt", theme: "system", minimap: true });
    const saving = saveSettings({ open: "helpers", theme: "dark" });
    assert.deepEqual(settings, { open: "helpers", theme: "dark", minimap: true });
    assert.deepEqual(changes, [{ open: "helpers", theme: "dark", minimap: true }]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { open: "helpers", theme: "dark" });
    calls[0].resolve({ ok: false, status: 500, data: { error: "disk full" } });
    await saving;
    assert.deepEqual(settings, { open: "prompt", theme: "system", minimap: true });
    assert.equal(changes.length, 2);
    assert.deepEqual(changes.at(-1), { open: "prompt", theme: "system", minimap: true });
  });

  it("puts everything back to the server's value when a single save and a later save of several keys both fail", async () => {
    const { settings, calls, saveSettings } = setup({ preset: "medium", theme: "system", minimap: true });
    const first = saveSettings({ preset: "low" });
    assert.equal(calls.length, 1, "only the first save is in flight");
    assert.deepEqual(calls[0].body, { preset: "low" });
    const second = saveSettings({ preset: "high", theme: "dark" });
    assert.equal(calls.length, 1, "the second save waits for the first");
    assert.deepEqual(settings, { preset: "high", theme: "dark", minimap: true });

    calls[0].resolve({ ok: false, status: 500, data: { error: "first failed" } });
    await first;
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body, { preset: "high", theme: "dark" });
    assert.deepEqual(settings, { preset: "high", theme: "dark", minimap: true }, "the newer choices stay shown while in flight");
    calls[1].resolve({ ok: false, status: 500, data: { error: "second failed" } });
    await second;
    assert.deepEqual(settings, { preset: "medium", theme: "system", minimap: true });
  });

  it("does not undo a newer save of one key when an older save of several fails", async () => {
    const { settings, calls, saveSettings } = setup({ preset: "medium", theme: "system" });
    const older = saveSettings({ preset: "low", theme: "dark" });
    const newer = saveSettings({ preset: "high" });
    assert.equal(calls.length, 1);
    assert.deepEqual(settings, { preset: "high", theme: "dark" });
    calls[0].resolve({ ok: false, status: 500, data: { error: "older failed" } });
    await older;
    assert.deepEqual(settings, { preset: "high", theme: "system" });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body, { preset: "high" });
    calls[1].resolve({ ok: true, status: 200, data: {} });
    await newer;
    assert.deepEqual(settings, { preset: "high", theme: "system" });
  });

  it("goes back to what another window saved meanwhile, not to its own old value", async () => {
    const { settings, calls, saveSettings, changeElsewhere } = setup({ preset: "medium", theme: "system" });
    const saving = saveSettings({ theme: "dark" });
    changeElsewhere({ theme: "light", preset: "low" });
    assert.deepEqual(settings, { preset: "low", theme: "dark" }, "the choice stays shown until its save has failed");
    calls[0].resolve({ ok: false, status: 500, data: { error: "disk full" } });
    await saving;
    assert.deepEqual(settings, { preset: "low", theme: "light" });
  });

  it("remembers a successful save as the value to go back to when a later overlapping save fails", async () => {
    const { settings, calls, saveSettings } = setup({ preset: "medium", theme: "system" });
    const first = saveSettings({ preset: "low" });
    const second = saveSettings({ preset: "high", theme: "dark" });
    assert.equal(calls.length, 1);
    calls[0].resolve({ ok: true, status: 200, data: {} });
    await first;
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body, { preset: "high", theme: "dark" });
    assert.deepEqual(settings, { preset: "high", theme: "dark" });
    calls[1].resolve({ ok: false, status: 500, data: { error: "second failed" } });
    await second;
    assert.deepEqual(settings, { preset: "low", theme: "system" });
  });
});

describe("settings of the hub", () => {
  const settingsOf = (settingsRev, settings) => ({ type: "settings", settings, settingsRev });
  const shown = ({ settings }) => [settings.theme, settings.show];

  it("does not show an old value again when an older message arrives after the answer to a save", () => {
    const state = createState();
    applyMessage(state, { type: "hello", settings: { theme: "dark", show: "task" }, settingsRev: 3 });
    applyMessage(state, settingsOf(5, { theme: "light", show: "all" }));
    const late = applyMessage(state, settingsOf(4, { theme: "light", show: "task" }));
    assert.deepEqual(late, { changed: false, kind: "settings" });
    assert.deepEqual(shown(state), ["light", "all"]);
    applyMessage(state, settingsOf(5, { theme: "light", show: "all" }));
    assert.deepEqual(shown(state), ["light", "all"]);
    applyMessage(state, settingsOf(6, { theme: "dark", show: "all" }));
    assert.deepEqual(shown(state), ["dark", "all"]);
  });

  it("keeps a choice that is being saved, and then shows what another window saved after it", () => {
    const state = createState();
    const pending = new Set(["theme"]);
    const isPending = (key) => pending.has(key);
    applyMessage(state, { type: "hello", settings: { theme: "system", show: "task" }, settingsRev: 0 });
    state.settings.theme = "dark"; // saved as number 1, while another window saves number 2
    applyHubMessage(state, settingsOf(2, { theme: "light", show: "all" }), isPending);
    assert.deepEqual(shown(state), ["dark", "all"]);
    pending.clear();
    applyHubMessage(state, settingsOf(1, { theme: "dark", show: "task" }), isPending);
    assert.deepEqual(shown(state), ["light", "all"], "the late answer brings the newest settings, not its own");
  });

  it("starts counting again with a hub that restarted, and takes messages without a number", () => {
    const state = createState();
    applyMessage(state, settingsOf(9, { theme: "dark" }));
    applyMessage(state, { type: "hello", settings: { theme: "light" }, settingsRev: 0 });
    assert.equal(state.settings.theme, "light");
    applyMessage(state, settingsOf(1, { theme: "system" }));
    assert.equal(state.settings.theme, "system");
    applyMessage(state, { type: "settings", settings: { theme: "dark" } });
    assert.equal(state.settings.theme, "dark");
  });

  it("keeps the saved value when an answer has no settings in it", () => {
    const state = createState();
    applyMessage(state, { type: "hello", settings: { theme: "light" }, settingsRev: 0 });
    state.settings.theme = "dark";
    applyHubMessage(state, { type: "settings" }, () => false);
    assert.equal(state.settings.theme, "dark");
  });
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

describe("chat title", () => {
  const titled = (parts) => chatTitle({ key: "k", harness: "claude", prompt: null, folder: "", ...parts });

  it("uses the first line of the last prompt, else the short folder, else the app", () => {
    assert.equal(titled({ prompt: "  Fix the login bug\nsecond line" }), "Fix the login bug");
    assert.equal(titled({ prompt: "\n\n  Fix the login bug\nsecond" }), "Fix the login bug");
    assert.equal(titled({ prompt: "", folder: "/home/me/agent-hub" }), "me/agent-hub");
    assert.equal(titled({ prompt: "   \n\t ", folder: "C:\\work\\app" }), "work/app");
    assert.equal(titled({ prompt: "", folder: "" }), "Claude Code");
    assert.equal(titled({ prompt: null, folder: null, harness: "codex" }), "OpenAI Codex");
  });

  it("cleans control characters and counts letters, never splitting an emoji", () => {
    assert.equal(titled({ prompt: "Fix\u0000the\u001b bug\nmore" }), "Fix the bug");
    assert.equal(titled({ prompt: "Fix\u0007bug" }), "Fix bug");
    const eighty = "a".repeat(80);
    assert.equal(titled({ prompt: eighty }), eighty);
    const eightyOne = "a".repeat(81);
    assert.equal(titled({ prompt: eightyOne }), `${"a".repeat(79)}…`);
    assert.equal(Array.from(titled({ prompt: eightyOne })).length, 80);
    const withEmoji = `${"a".repeat(78)}😀zz`;
    const cut = titled({ prompt: withEmoji });
    assert.equal(cut, `${"a".repeat(78)}😀…`);
    assert.equal(cut.isWellFormed(), true);
    const eightyWithEmoji = `${"a".repeat(79)}😀`;
    assert.equal(Array.from(eightyWithEmoji).length, 80);
    assert.equal(titled({ prompt: eightyWithEmoji }), eightyWithEmoji);
    assert.equal(titled({ prompt: `${"a".repeat(60)} ${"b".repeat(30)}` }), `${"a".repeat(60)} ${"b".repeat(18)}…`);
  });

  it("builds a chat card from its title and folder, never from The Architect", () => {
    const session = {
      key: "claude:s1", harness: "claude", title: "Claude Code", model: null, effort: null, folder: "/home/me/project",
      status: "idle", turn: 1, turnAt: 1000, prompt: "Fix the login bug", startedAt: 1000, updatedAt: 2000, review: null,
    };
    const node = buildSessionNode(session, []);
    assert.equal(node.title, "Fix the login bug");
    assert.notEqual(node.title, "The Architect");
    assert.equal(node.subtitle, "me/project");
    assert.equal(roleLabel(node.role), "Architect");
    assert.equal(node.runsIn, null);

    const folderOnly = buildSessionNode({ ...session, prompt: "", folder: "/home/me/project" }, []);
    assert.equal(folderOnly.title, "me/project");
    assert.equal(folderOnly.subtitle, "", "the folder is not repeated as a subtitle when it is the title");
  });

  it("sets a helper's ownFolder only when it differs from its chat's folder", () => {
    const helper = (folder) => buildCallNode({
      id: "c1", info: { folder, title: "Look it up", agent: "codex", started: 1000 }, items: [], doing: "", end: null, order: 1,
    }, "session:claude:s1", { key: "claude:s1", folder: "/work/chat" });
    assert.equal(helper("/work/chat").ownFolder, "");
    assert.equal(helper("/other/place").ownFolder, "other/place");
    assert.equal(helper("").ownFolder, "");
  });
});

describe("AI programs", () => {
  const chat = (state, key, parts = {}) => applyMessage(state, {
    type: "session",
    session: { key, harness: "claude", title: "Claude Code", status: "working", turn: 1, turnAt: 5000, startedAt: 1000, ...parts },
  });
  const processRecord = (id, parts = {}) => ({
    id, pid: 5204, harness: "codex", name: "codex", source: "mcp", status: "working", description: "Building the canvas UI", ...parts,
  });
  const nodesOf = (state, showMode = "all", collapsed = null, marks = null) =>
    getCanvasTrees(state, showMode, collapsed, marks).flatMap((tree) => tree.nodes);
  const cardOf = (state, id, showMode = "all", collapsed = null, marks = null) =>
    nodesOf(state, showMode, collapsed, marks).find((node) => node.id === id);

  it("puts a running app on the one chat card it runs, not on the canvas or in the sidebar", () => {
    const state = createState();
    chat(state, "claude:s1");
    const sessionOnly = getVisibleTrees(state, "all");
    applyMessage(state, { type: "processes", state: "ready", processes: [processRecord("mcp:5204", { chats: ["claude:s1"] })] });
    assert.deepEqual(getVisibleTrees(state, "all"), sessionOnly, "getVisibleTrees stays session-only");
    assert.deepEqual(cardOf(state, "session:claude:s1").runsIn, {
      text: "OpenAI Codex · 5204",
      hint: "MCP native · PID 5204",
      shared: "",
      source: "mcp",
      pid: 5204,
    });
    assert.equal(nodesOf(state).every((node) => node.kind !== "process"), true, "programs are not canvas nodes");
    assert.deepEqual(otherPrograms(state), []);
    assert.equal(otherProgramsMessage(state.processesState, otherPrograms(state).length), "No other AI programs open.");
  });

  it("counts the other open chats of one app on every card, and marks a closed one", () => {
    const state = createState();
    chat(state, "claude:s1", { startedAt: 1000 });
    chat(state, "claude:s2", { startedAt: 2000 });
    chat(state, "claude:s3", { startedAt: 3000 });
    applyMessage(state, {
      type: "processes", state: "ready",
      processes: [processRecord("mcp:5204", { chats: ["claude:s1", "claude:s2", "claude:s3"] })],
    });
    for (const id of ["session:claude:s1", "session:claude:s2", "session:claude:s3"]) {
      assert.equal(cardOf(state, id).runsIn.shared, "+2 chats", id);
      assert.equal(cardOf(state, id).runsIn.text, "OpenAI Codex · 5204", id);
    }
    assert.deepEqual(otherPrograms(state), []);

    const oneClosed = createState();
    chat(oneClosed, "claude:s1", { startedAt: 1000 });
    chat(oneClosed, "claude:s2", { startedAt: 2000 });
    chat(oneClosed, "claude:s3", { startedAt: 3000, status: "closed" });
    applyMessage(oneClosed, {
      type: "processes", state: "ready",
      processes: [processRecord("mcp:5204", { chats: ["claude:s1", "claude:s2", "claude:s3"] })],
    });
    assert.equal(cardOf(oneClosed, "session:claude:s1").runsIn.shared, "+1 chat");
    assert.equal(cardOf(oneClosed, "session:claude:s2").runsIn.shared, "+1 chat");
    const closed = cardOf(oneClosed, "session:claude:s3");
    assert.equal(closed.status, "closed");
    assert.equal(closed.doing, "Chat closed · app still open");
    assert.deepEqual(closed.runsIn, { text: "Claude Code", hint: "", shared: "", source: null, pid: null });
    assert.deepEqual(otherPrograms(oneClosed), []);
    const visibleClosed = getVisibleTrees(oneClosed, "all")
      .flatMap((tree) => tree.nodes)
      .find((node) => node.id === "session:claude:s3");
    assert.equal(visibleClosed.doing, "Chat closed", "only the canvas lays the app info over the closed card");
  });

  it("puts a running helper's app on its card, and takes it off when the helper ends", () => {
    const state = createState();
    chat(state, "claude:s1");
    applyMessage(state, { type: "change", change: { id: "c1", info: { session: "claude:s1", title: "Look it up", started: 6000 } } });
    applyMessage(state, { type: "processes", state: "ready", processes: [processRecord("mcp:5204", { chats: [], calls: ["c1"] })] });
    assert.equal(cardOf(state, "call:c1").runsIn.text, "OpenAI Codex · 5204");
    assert.deepEqual(otherPrograms(state), []);

    applyMessage(state, { type: "change", change: { id: "c1", end: { status: "done", at: 7000 } } });
    assert.equal(cardOf(state, "call:c1").runsIn, null, "a finished helper names no app");
    assert.deepEqual(otherPrograms(state), [], "its app is in neither place until the next process message");

    applyMessage(state, { type: "processes", state: "ready", processes: [processRecord("mcp:5204", { chats: [], calls: [] })] });
    assert.deepEqual(otherPrograms(state).map((row) => row.id), ["process:mcp:5204"]);
  });

  it("shows +1 helper on both cards when one app runs two helpers", () => {
    const state = createState();
    chat(state, "claude:s1");
    applyMessage(state, { type: "change", change: { id: "c1", info: { session: "claude:s1", title: "First helper", started: 6000 } } });
    applyMessage(state, { type: "change", change: { id: "c2", info: { session: "claude:s1", title: "Second helper", started: 6100 } } });
    applyMessage(state, {
      type: "processes", state: "ready",
      processes: [processRecord("mcp:5204", { chats: [], calls: ["c1", "c2"] })],
    });
    for (const id of ["call:c1", "call:c2"]) {
      assert.equal(cardOf(state, id).runsIn.shared, "+1 helper", id);
    }
  });

  it("lists an app whose chats are all closed in the sidebar and marks its closed card", () => {
    const state = createState();
    chat(state, "claude:s1", { status: "closed", folder: "/work/app" });
    applyMessage(state, { type: "processes", state: "ready", processes: [processRecord("mcp:5204", { chats: ["claude:s1"] })] });
    assert.deepEqual(otherPrograms(state), [{
      id: "process:mcp:5204",
      name: "OpenAI Codex",
      harness: "codex",
      pid: 5204,
      source: "mcp",
      note: "Open, no active chat",
      hint: "MCP native · PID 5204 · Building the canvas UI",
    }]);
    const closed = cardOf(state, "session:claude:s1");
    assert.equal(closed.doing, "Chat closed · app still open");
    assert.equal(closed.runsIn.source, null);
    assert.equal(closed.runsIn.pid, null);
    assert.equal(closed.runsIn.text, "Claude Code");

    const bare = createState();
    chat(bare, "claude:s2", { status: "closed" });
    const bareCard = cardOf(bare, "session:claude:s2");
    assert.equal(bareCard.doing, "Chat closed", "no app record means no app is still open");
    assert.equal(bareCard.runsIn.source, null);
  });

  it("sorts the sidebar by source, then name, then pid", () => {
    const state = createState();
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        processRecord("unknown:1", { pid: 5, harness: "unknown", name: "beta", source: "unknown", description: "u" }),
        processRecord("foreign:2", { pid: 9, harness: "unknown", name: "zeta", source: "foreign", description: "f1" }),
        processRecord("foreign:3", { pid: 20, harness: "unknown", name: "alpha", source: "foreign", description: "f2" }),
        processRecord("foreign:4", { pid: 10, harness: "unknown", name: "alpha", source: "foreign", description: "f3" }),
        processRecord("mcp:5", { pid: 30, harness: "unknown", name: "zzz", source: "mcp", description: "m1" }),
        processRecord("mcp:6", { pid: 40, harness: "unknown", name: "aaa", source: "mcp", description: "m2" }),
        processRecord("unknown:7", { pid: 1, harness: "unknown", name: "beta", source: "unknown", description: "u2" }),
      ],
    });
    const rows = otherPrograms(state);
    assert.deepEqual(rows.map((row) => row.id), [
      "process:mcp:6", "process:mcp:5", "process:foreign:4", "process:foreign:3", "process:foreign:2",
      "process:unknown:7", "process:unknown:1",
    ]);
    assert.equal(rows[2].hint, "Foreign AI · PID 10 · f3");
    assert.equal(rows[0].name, "aaa");
  });

  it("orders rows with the same source, name and pid by id", () => {
    const state = createState();
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        processRecord("foreign:9", { pid: 7, harness: "unknown", name: "same", source: "foreign", description: "a" }),
        processRecord("foreign:10", { pid: 7, harness: "unknown", name: "same", source: "foreign", description: "b" }),
        processRecord("foreign:2", { pid: 7, harness: "unknown", name: "same", source: "foreign", description: "c" }),
      ],
    });
    assert.deepEqual(otherPrograms(state).map((row) => row.id), [
      "process:foreign:10", "process:foreign:2", "process:foreign:9",
    ]);
  });

  it("shows restored foreign programs while loading and hides restored MCP records", () => {
    const state = createState();
    applyMessage(state, {
      type: "processes", state: "loading", processes: [
        processRecord("mcp:1", { pid: 11 }),
        processRecord("foreign:2", { pid: 12, harness: "unknown", name: "foreign app", source: "foreign", description: "external" }),
      ],
    });
    assert.equal(state.processesState, "loading");
    assert.equal(state.processes.length, 2, "restored records are kept while loading");
    assert.deepEqual(otherPrograms(state).map((row) => row.id), ["process:foreign:2"]);
    assert.equal(otherProgramsMessage(state.processesState, otherPrograms(state).length), "");

    const onlyMcp = createState();
    applyMessage(onlyMcp, { type: "processes", state: "loading", processes: [processRecord("mcp:1")] });
    assert.deepEqual(otherPrograms(onlyMcp), []);
    assert.equal(otherProgramsMessage(onlyMcp.processesState, 0), "Looking for AI programs…");
  });

  it("keeps a record without a pid and names it without a made-up number", () => {
    const state = createState();
    chat(state, "codex:s1", { harness: "codex", title: "OpenAI Codex" });
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        {
          id: "session:codex:s1", pid: null, harness: "codex", name: "Codex", source: "mcp", status: "idle",
          description: "Idle · connected to Hub", chats: ["codex:s1"],
        },
      ],
    });
    assert.deepEqual(cardOf(state, "session:codex:s1").runsIn, {
      text: "OpenAI Codex",
      hint: "MCP native · Session · no PID",
      shared: "",
      source: "mcp",
      pid: null,
    });

    const side = createState();
    applyMessage(side, {
      type: "processes", state: "ready", processes: [
        {
          id: "session:1", pid: null, harness: "deepseek", name: "DeepSeek Harness", source: "mcp", status: "idle",
          description: "Idle · connected to Hub",
        },
      ],
    });
    assert.deepEqual(otherPrograms(side), [{
      id: "process:session:1",
      name: "DeepSeek Harness",
      harness: "deepseek",
      pid: null,
      source: "mcp",
      note: "",
      hint: "MCP native · Session · no PID · Idle · connected to Hub",
    }]);
  });

  it("puts the app of an orphan chat on the card made for its helpers", () => {
    const state = createState();
    applyMessage(state, { type: "change", change: { id: "c1", info: { caller: "claude", title: "Orphan helper", started: 1000 } } });
    const [tree] = getVisibleTrees(state, "all");
    assert.equal(tree.key, "orphan:claude");
    applyMessage(state, { type: "processes", state: "ready", processes: [processRecord("mcp:5204", { chats: ["orphan:claude"] })] });
    const node = cardOf(state, "session:orphan:claude");
    assert.equal(node.runsIn.text, "OpenAI Codex · 5204");
    assert.equal(node.runsIn.source, "mcp");
    assert.deepEqual(otherPrograms(state), []);
  });

  it("keeps an app off the sidebar while the card that runs it is hidden, folded or closed", () => {
    const state = createState();
    chat(state, "claude:s1", { turnAt: 5000 });
    applyMessage(state, {
      type: "change",
      change: { id: "old", info: { session: "claude:s1", title: "Old helper", started: 1000 }, end: { status: "done", at: 2000 } },
    });
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        processRecord("mcp:5204", { chats: [], calls: ["old"] }),
        processRecord("mcp:5205", { pid: 5205, chats: ["claude:s1"], calls: [] }),
      ],
    });
    assert.deepEqual(nodesOf(state, "task").map((node) => node.id), ["session:claude:s1"], "the old helper is hidden by the task filter");
    assert.deepEqual(otherPrograms(state), [], "a hidden helper still keeps its app off the sidebar");
    assert.deepEqual(
      nodesOf(state, "all", new Set(["session:claude:s1"])).map((node) => node.id),
      ["session:claude:s1"],
      "the helper is folded under its chat"
    );
    assert.deepEqual(otherPrograms(state), [], "a folded helper still keeps its app off the sidebar");
    const marks = createCardMarks();
    closeCard(marks, cardOf(state, "session:claude:s1"));
    assert.deepEqual(nodesOf(state, "all", null, marks), []);
    assert.deepEqual(otherPrograms(state), [], "a closed card still keeps its app off the sidebar");
  });

  it("finds a card by app name, by pid 5204 and by MCP native", () => {
    const state = createState();
    chat(state, "claude:s1", { prompt: "Fix the login bug" });
    applyMessage(state, { type: "processes", state: "ready", processes: [processRecord("mcp:5204", { chats: ["claude:s1"] })] });
    const node = cardOf(state, "session:claude:s1");
    for (const query of ["OpenAI Codex", "pid 5204", "mcp native", "5204"]) {
      assert.equal(matchesNodeFilter(node, { query }), true, query);
    }
    assert.equal(matchesNodeFilter(node, { query: "4200" }), false);
    assert.equal(matchesNodeFilter(node, { roleFilter: "process" }), false, "a chat is not an AI program card");

    const bare = createState();
    chat(bare, "claude:s2");
    const bareNode = cardOf(bare, "session:claude:s2");
    assert.equal(matchesNodeFilter(bareNode, { query: "claude code" }), true);
    assert.equal(matchesNodeFilter(bareNode, { query: "mcp native" }), false);
  });

  it("does not count or filter a chat in a folder called panel as a panel member", () => {
    const state = createState();
    chat(state, "claude:s1", { prompt: "Fix the layout", folder: "panel", startedAt: 1000, turnAt: 1000 });
    applyMessage(state, {
      type: "change",
      change: { id: "p1", info: { session: "claude:s1", title: "Panel member", started: 2000, panel: "group-1" } },
    });
    const trees = getCanvasTrees(state, "all");
    const nodes = trees.flatMap((tree) => tree.nodes);
    const chatNode = nodes.find((node) => node.id === "session:claude:s1");
    const panelNode = nodes.find((node) => node.id === "call:p1");
    assert.equal(chatNode.subtitle, "panel", "the folder is called panel");
    assert.equal(chatNode.kind, "session");
    assert.equal(isPanelMember(chatNode), false);
    assert.equal(isPanelMember(panelNode), true);
    assert.equal(matchesNodeFilter(chatNode, { roleFilter: "panel" }), false);
    assert.equal(matchesNodeFilter(panelNode, { roleFilter: "panel" }), true);
    assert.equal(collectCanvasStats(trees).panels, 1);
  });

  it("normalizes process links and keeps processesOfNode for the Inspector", () => {
    const state = createState();
    chat(state, "claude:s1");
    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        processRecord("mcp:5204", { chats: "claude:s1", calls: { 0: "c1" } }),
      ],
    });
    assert.deepEqual(state.processes[0].chats, []);
    assert.deepEqual(state.processes[0].calls, []);
    assert.deepEqual(processLinkIds(state.processes[0]), []);
    assert.deepEqual(processesOfNode(state, "session:claude:s1"), []);
    assert.equal(processNodeId("mcp:5204"), "process:mcp:5204");
    assert.deepEqual(processesOfNode(null, "call:c1"), []);
    assert.deepEqual(getSiblingCallIds(state, "process:mcp:5204"), []);

    applyMessage(state, {
      type: "processes", state: "ready", processes: [
        processRecord("mcp:5204", { chats: ["claude:s1", "claude:s1", 7, ""], calls: ["c1", "c1"] }),
      ],
    });
    assert.deepEqual(state.processes[0].chats, ["claude:s1"]);
    assert.deepEqual(state.processes[0].calls, ["c1"]);
    assert.deepEqual(processLinkIds(state.processes[0]), ["session:claude:s1", "call:c1"]);
    assert.deepEqual(processesOfNode(state, "session:claude:s1").map((proc) => proc.id), ["mcp:5204"]);
  });

  it("accepts no canvasSources setting any more", () => {
    const state = createState();
    assert.equal(DEFAULT_SETTINGS.canvasSources, undefined);
    assert.equal(state.settings.canvasSources, undefined);
    assert.equal(mergeSettings(state.settings, { canvasSources: "foreign" }), false);
    assert.equal(state.settings.canvasSources, undefined);
  });

  it("puts every program record in exactly one place in generated states", async () => {
    let sidebarRounds = 0;
    let placedRounds = 0;
    await forRounds(150, (random, round) => {
      const state = createState();
      const sessionKeys = [];
      const sessionTotal = 1 + random.int(6);
      for (let index = 0; index < sessionTotal; index += 1) {
        const key = `claude:s${index}`;
        sessionKeys.push(key);
        applyMessage(state, {
          type: "session",
          session: {
            key, harness: random.pick(["claude", "codex", "deepseek"]), title: "Claude Code",
            status: random.pick(["working", "idle", "closed"]), turn: random.int(4), turnAt: 5000,
            startedAt: 1000 + index, prompt: random.chance(0.5) ? `Task ${index}` : "",
          },
        });
      }
      const callIds = [];
      const callTotal = random.int(6);
      for (let index = 0; index < callTotal; index += 1) {
        const id = `c${index}`;
        callIds.push(id);
        const session = random.chance(0.8) ? random.pick(sessionKeys) : null;
        const change = {
          id,
          info: { title: `Helper ${index}`, caller: random.pick(["claude", "codex"]), started: 2000 + index, ...(session ? { session } : {}) },
          ...(random.chance(0.5) ? { end: { status: "done", at: 9000 } } : {}),
        };
        applyMessage(state, { type: "change", change });
      }
      const openKeys = new Set(
        nodesOf(state).filter((node) => node.kind === "session" && node.status !== "closed").map((node) => node.sessionKey)
      );
      const processes = [];
      const processTotal = 1 + random.int(7);
      for (let index = 0; index < processTotal; index += 1) {
        const chats = [];
        for (let n = 0; n < random.int(4); n += 1) chats.push(random.chance(0.8) ? random.pick(sessionKeys) : `missing:${n}`);
        const calls = [];
        for (let n = 0; n < random.int(4); n += 1) {
          calls.push(callIds.length > 0 && random.chance(0.8) ? random.pick(callIds) : `missing-call:${n}`);
        }
        processes.push({
          id: `p${index}`, pid: random.chance(0.3) ? null : 100 + index,
          harness: "unknown", name: `program-${index}`, source: random.pick(["mcp", "foreign", "unknown"]),
          status: random.pick(["working", "idle", "unknown"]), description: `Program ${index}`, chats, calls,
        });
      }
      applyMessage(state, { type: "processes", state: "ready", processes });
      const rows = otherPrograms(state);
      const rowIds = new Set(rows.map((row) => row.id));
      assert.equal(rowIds.size, rows.length, `round ${round}: sidebar lists a program twice`);
      for (const proc of state.processes) {
        const inSidebar = rowIds.has(processNodeId(proc.id));
        const onOpenChat = proc.chats.some((key) => openKeys.has(key));
        const onKnownHelper = proc.calls.some((id) => state.calls.has(id));
        const placed = onOpenChat || onKnownHelper;
        assert.notEqual(inSidebar, placed, `round ${round}: ${proc.id} inSidebar=${inSidebar} placed=${placed}`);
      }
      if (rows.length > 0) sidebarRounds += 1;
      if (state.processes.some((proc) => !rowIds.has(processNodeId(proc.id)))) placedRounds += 1;
    });
    if (!process.env.FUZZ_ROUNDS) {
      assert.ok(sidebarRounds > 0 && placedRounds > 0, `sidebar ${sidebarRounds}, on cards ${placedRounds}`);
    }
  });
});
