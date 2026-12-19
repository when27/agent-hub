import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS,
  OPERATION_PRESETS,
  applyMessage,
  callStatus,
  collectCanvasStats,
  countRunningForSession,
  countRunningHelpers,
  createState,
  filterTreesWithCollapse,
  folderShort,
  formatElapsed,
  formatRoleOverrideLabel,
  getSiblingCallIds,
  getVisibleTrees,
  listChats,
  matchesNodeFilter,
  mergeSettings,
  normalizeRoleOverride,
  pipelineRunKey,
  presetDefaultRoleLabel,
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
    assert.deepEqual(
      normalizeRoleOverride({ agent: "deepseek", alibaba: false, model: "deepseek-v3" }),
      { agent: "deepseek", model: "deepseek-v3", alibaba: false }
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

  it("defaults all ten role override settings to null and merges each one", () => {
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
    assert.deepEqual(resolveBillboardSlotLabels(), ["GLM-5.4", "Qwen4-Max", "Opus 5.5 (xhigh)", "Neon (high)"]);
    assert.deepEqual(resolveBillboardSlotLabels(null), ["GLM-5.4", "Qwen4-Max", "Opus 5.5 (xhigh)", "Neon (high)"]);
    assert.deepEqual(resolveBillboardSlotLabels({ presetBillboardGlm: { agent: "x", unknown: true } }), [
      "GLM-5.4",
      "Qwen4-Max",
      "Opus 5.5 (xhigh)",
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
    assert.deepEqual(partial, ["GLM-5.4", "Qwen4-Max", "Opus 5.5 (xhigh)", "Neon Custom (high)"]);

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
    assert.equal(OPERATION_PRESETS.high.stages.length, 6);
    assert.deepEqual(OPERATION_PRESETS.high.stages, [
      "Plan & Lock",
      "6× Workers",
      "Compile & Diff",
      "Blind Billboard",
      "Opus Judge",
      "Re-Verify & Push",
    ]);
    assert.deepEqual(OPERATION_PRESETS.high.billboardSlots, ["GLM-5.4", "Qwen4-Max", "Neon (high)", "Opus 5.5 (xhigh)"]);
    assert.ok(OPERATION_PRESETS.high.roster.some((row) => row.role === "Orchestrator" && /ultracode off/.test(row.model)));
    assert.ok(OPERATION_PRESETS.high.roster.some((row) => row.role === "Final Judge" && /xhigh/.test(row.model)));
    assert.ok(OPERATION_PRESETS.high.roster.some((row) => row.role === "Compiler / Gate" && /combined\.diff/.test(row.notes)));
  });

  it("maps every backend pipeline stage id and status to the six display stages", () => {
    assert.deepEqual(resolvePipelineStages("plan", "active"), ["active", "pending", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("implement", "active"), ["done", "active", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("compile", "active"), ["done", "done", "active", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("billboard", "active"), ["done", "done", "done", "active", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages("reconcile", "active"), ["done", "done", "done", "done", "active", "pending"]);
    assert.deepEqual(resolvePipelineStages("verify_push", "active"), ["done", "done", "done", "done", "done", "active"]);
    assert.deepEqual(resolvePipelineStages("ready_to_push", "completed"), ["done", "done", "done", "done", "done", "done"]);
    assert.deepEqual(resolvePipelineStages("", "completed"), ["done", "done", "done", "done", "done", "done"]);
    assert.deepEqual(resolvePipelineStages("", "done"), ["done", "done", "done", "done", "done", "done"]);

    // Escalated runs must show a failed stage, never the first stage as active.
    assert.deepEqual(resolvePipelineStages("reconcile", "escalated"), ["done", "done", "done", "done", "failed", "pending"]);
    assert.deepEqual(resolvePipelineStages("escalated", "escalated"), ["done", "done", "done", "done", "done", "failed"]);
    assert.deepEqual(resolvePipelineStages("implement", "escalated"), ["done", "failed", "pending", "pending", "pending", "pending"]);

    assert.deepEqual(resolvePipelineStages("unknown_phase", "active"), ["active", "pending", "pending", "pending", "pending", "pending"]);
    assert.deepEqual(resolvePipelineStages(null, null), ["active", "pending", "pending", "pending", "pending", "pending"]);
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
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardOpus"), "Opus 5.5 · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardNeon"), "Neon · high");
    }

    for (const id of ["high", null, undefined, "extreme"]) {
      assert.equal(presetDefaultRoleLabel(id, "presetWorker"), "DeepSeek Alibaba · high");
      assert.equal(presetDefaultRoleLabel(id, "presetReader"), "Gemini / Helium");
      assert.equal(presetDefaultRoleLabel(id, "presetAuditor"), "Opus 5.5 · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetArchitect"), "GPT-6.3 Astra → Opus 5.5 · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetOrchestrator"), "Normal Claude · ultracode off");
      assert.equal(presetDefaultRoleLabel(id, "presetCompiler"), "Gemini Helium · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardGlm"), "GLM-5.4 · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardQwen"), "Qwen4-Max · high");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardOpus"), "Opus 5.5 · xhigh");
      assert.equal(presetDefaultRoleLabel(id, "presetBillboardNeon"), "Neon · high");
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
});
