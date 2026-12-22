import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../config.js";
import { PRESET_IDS, getPreset } from "./presets.js";
import { preflightPreset } from "./preflight.js";
import { formatPresetPreview, previewPresetRun } from "./run-preview.js";
import { listPresetTemplates } from "./templates.js";
import * as pipeline from "./index.js";

const config = loadConfig();
const fakeCommandExists = () => true;

function roleMap(preview) {
  return Object.fromEntries(preview.roles.map((role) => [role.role, role]));
}

function templateSettings(id) {
  return listPresetTemplates().find((item) => item.id === id).settings;
}

test("exports the run preview API through the pipeline index", () => {
  assert.equal(pipeline.previewPresetRun, previewPresetRun);
  assert.equal(pipeline.formatPresetPreview, formatPresetPreview);
});

test("previews all three presets without overrides using the resolved preflight routes", () => {
  for (const id of PRESET_IDS) {
    const preset = getPreset(id);
    const preview = previewPresetRun(config, id, { commandExists: fakeCommandExists });
    assert.equal(preview.preset, id);
    assert.equal(preview.label, preset.label);
    assert.equal(preview.workerLimit, preset.workerLimit);
    assert.equal(preview.maxPatchCycles, preset.maxPatchCycles);
    assert.equal(preview.willExecute, false);
    assert.deepEqual(preview.blockers, [], id);
    assert.deepEqual(preview.warnings, [], id);
    assert.equal(preview.roles.length > 0, true);
    const preflight = preflightPreset(config, id, {}, { commandExists: fakeCommandExists });
    assert.deepEqual(preview.roles.map((role) => role.role), preflight.roles.map((role) => role.role), id);
    const roles = roleMap(preview);
    for (const role of preview.roles) {
      assert.equal(role.available, true, `${id} ${role.role}`);
      assert.deepEqual(role.reasons, [], `${id} ${role.role}`);
      assert.equal(role.startTokens, null, `${id} ${role.role}`);
      assert.equal(typeof role.route, "string");
      assert.ok(role.route.length > 0, `${id} ${role.role}`);
      assert.equal(role.access === "read-only" || role.access === "can edit", true, `${id} ${role.role}`);
      assert.equal(role.optional, role.role === "test-writer", `${id} ${role.role}`);
      if (role.role === "worker") {
        assert.deepEqual(role.count, { min: 0, max: preset.workerLimit }, id);
      } else if (role.role === "test-writer") {
        assert.deepEqual(role.count, { min: 0, max: 1 }, id);
      } else {
        assert.deepEqual(role.count, { min: 1, max: 1 }, `${id} ${role.role}`);
      }
    }
    assert.deepEqual(roles.worker, {
      role: "worker",
      count: { min: 0, max: preset.workerLimit },
      optional: false,
      agent: "deepseek",
      model: null,
      effort: "high",
      route: "deepseek (alibaba, high)",
      access: "can edit",
      available: true,
      reasons: [],
      startTokens: null,
    }, id);
    assert.equal(roles["test-writer"].agent, "deepseek");
    assert.equal(roles["test-writer"].effort, "high");
    assert.equal(roles["test-writer"].access, "can edit");
    assert.equal(roles["test-writer"].route, "deepseek (alibaba, high)");
    assert.equal(roles.debloater.agent, "deepseek");
    assert.equal(roles.debloater.effort, "low");
    assert.equal(roles.debloater.access, "read-only");
    assert.equal(roles.debloater.route, "deepseek (alibaba, low)");
    if (id === "high") {
      assert.deepEqual(preview.order, preset.stages.map((stage) => stage.id));
      assert.deepEqual(preview.order, [
        "plan", "implement", "compile", "billboard", "reconcile", "debloat", "verify_push",
      ]);
      assert.deepEqual(
        preview.roles.filter((role) => role.role.startsWith("billboard")).map((role) => role.role),
        ["billboardGlm", "billboardQwen", "billboardOpus", "billboardNeon"],
      );
      assert.equal(roles.orchestrator.agent, "claude");
      assert.equal(roles.orchestrator.access, "can edit");
      assert.equal(roles.architect.agent, "codex");
      assert.equal(roles.architect.model, "gpt-6.3-astra");
      assert.equal(roles.architect.effort, null);
      assert.equal(roles.architect.access, "can edit");
      assert.equal(roles.compiler.agent, "antigravity");
      assert.equal(roles.compiler.model, "gemini-helium-high");
      assert.equal(roles.compiler.effort, "high");
      assert.equal(roles.compiler.access, "read-only");
      assert.equal(roles.billboardGlm.agent, "glm");
      assert.equal(roles.billboardGlm.model, "glm-5.4");
      assert.equal(roles.billboardGlm.effort, "high");
      assert.equal(roles.billboardGlm.access, "read-only");
      assert.equal(roles.billboardQwen.agent, "qwen");
      assert.equal(roles.billboardQwen.model, "qwen4-max");
      assert.equal(roles.billboardOpus.agent, "claude");
      assert.equal(roles.billboardOpus.model, "opus");
      assert.equal(roles.billboardOpus.effort, "xhigh");
      assert.equal(roles.billboardNeon.agent, "antigravity");
      assert.equal(roles.billboardNeon.model, "gemini-4-neon-high");
      assert.equal(roles.billboardNeon.effort, "high");
      assert.equal(roles.finalJudge.agent, "claude");
      assert.equal(roles.finalJudge.model, "opus");
      assert.equal(roles.finalJudge.effort, "xhigh");
      assert.equal(roles.finalJudge.access, "read-only");
      assert.equal(roles.finalJudge.role, "finalJudge");
    } else {
      assert.deepEqual(preview.order, preset.roster.map((row) => row.stage));
      assert.deepEqual(preview.order, [
        "Architect (Planner)", "Implementation", "Reader", "Auditor", "Debloater",
      ]);
      assert.equal(roles.reader.agent, "gemini");
      assert.equal(roles.reader.access, "read-only");
      assert.equal(roles.auditor.agent, "codex");
      assert.equal(roles.auditor.model, "gpt-6.3-astra");
      assert.equal(roles.auditor.effort, "high");
      assert.equal(roles.auditor.access, "read-only");
      assert.equal(roles.auditor.route, "codex / gpt-6.3-astra (high)");
    }
  }
});

test("applies overrides from template settings and from role-keyed maps identically", () => {
  const noAlibaba = templateSettings("no-alibaba");
  const preview = previewPresetRun(config, "medium", {
    commandExists: fakeCommandExists,
    overrides: noAlibaba,
  });
  assert.deepEqual(preview.blockers, []);
  const roles = roleMap(preview);
  assert.equal(roles.worker.agent, "deepseek");
  assert.equal(roles.worker.effort, "high");
  assert.equal(roles.worker.route, "deepseek (high)");
  assert.equal(roles.worker.model, null);
  assert.equal(roles["test-writer"].agent, "deepseek");
  assert.equal(roles["test-writer"].route, "deepseek (high)");
  assert.equal(roles.debloater.agent, "deepseek");
  assert.equal(roles.debloater.effort, "low");
  assert.equal(roles.debloater.route, "deepseek (low)");
  assert.equal(preview.roles.some((role) => role.route.includes("Alibaba")), false);

  const roleKeyed = {
    worker: { agent: "deepseek", effort: "high" },
    debloater: { agent: "deepseek", effort: "low" },
  };
  assert.deepEqual(
    previewPresetRun(config, "medium", { commandExists: fakeCommandExists, overrides: roleKeyed }),
    preview,
  );

  const custom = previewPresetRun(config, "low", {
    commandExists: fakeCommandExists,
    overrides: {
      worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
      testWriter: { agent: "claude", model: "opus", effort: "xhigh" },
      reader: { agent: "antigravity", model: "gemini-helium-high", effort: "high" },
      auditor: { agent: "deepseek", effort: "high" },
      debloater: { agent: "antigravity", model: "gemini-4-neon-low", effort: "low" },
    },
  });
  assert.deepEqual(custom.blockers, []);
  const customRoles = roleMap(custom);
  assert.equal(customRoles.worker.agent, "codex");
  assert.equal(customRoles.worker.model, "gpt-6.3-astra");
  assert.equal(customRoles.worker.effort, "high");
  assert.equal(customRoles.worker.route, "codex / gpt-6.3-astra (high)");
  assert.equal(customRoles["test-writer"].agent, "claude");
  assert.equal(customRoles["test-writer"].model, "opus");
  assert.equal(customRoles["test-writer"].effort, "xhigh");
  assert.equal(customRoles["test-writer"].route, "claude / opus (xhigh)");
  assert.equal(customRoles.reader.agent, "antigravity");
  assert.equal(customRoles.reader.model, "gemini-helium-high");
  assert.equal(customRoles.reader.effort, "high");
  assert.equal(customRoles.reader.access, "read-only");
  assert.equal(customRoles.auditor.agent, "deepseek");
  assert.equal(customRoles.auditor.effort, "high");
  assert.equal(customRoles.auditor.access, "read-only");
  assert.equal(customRoles.debloater.agent, "antigravity");
  assert.equal(customRoles.debloater.access, "read-only");

  const highOverrides = previewPresetRun(config, "high", {
    commandExists: fakeCommandExists,
    overrides: {
      worker: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
      billboardQwen: { agent: "claude", model: "opus", effort: "xhigh" },
      architect: { agent: "claude", model: "opus", effort: "xhigh" },
      compiler: { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
    },
  });
  assert.deepEqual(highOverrides.blockers, []);
  const highRoles = roleMap(highOverrides);
  assert.equal(highRoles.worker.agent, "codex");
  assert.equal(highRoles["test-writer"].agent, "codex");
  assert.equal(highRoles.billboardQwen.agent, "claude");
  assert.equal(highRoles.billboardQwen.model, "opus");
  assert.equal(highRoles.billboardQwen.effort, "xhigh");
  assert.equal(highRoles.architect.agent, "claude");
  assert.equal(highRoles.architect.effort, "xhigh");
  assert.equal(highRoles.compiler.agent, "codex");
  assert.equal(highOverrides.roles.length, previewPresetRun(config, "high", { commandExists: fakeCommandExists }).roles.length);
  assert.equal(highOverrides.workerLimit, 6);
});

test("reports unavailable roles with reasons and never hides self-call conflicts", () => {
  const missing = previewPresetRun(config, "medium", {
    commandExists: (command) => command !== "dsh",
  });
  assert.equal(missing.blockers.length > 0, true);
  const missingRoles = roleMap(missing);
  for (const name of ["worker", "test-writer", "debloater"]) {
    assert.equal(missingRoles[name].available, false, name);
    assert.match(missingRoles[name].reasons.join(" "), /command "dsh" for agent "deepseek" was not found on PATH/);
  }
  assert.equal(missingRoles.reader.available, true);
  assert.equal(missingRoles.auditor.available, true);
  assert.ok(missing.blockers.some((blocker) => /^worker \(presetWorker\): /i.test(blocker)));

  const selfWorker = previewPresetRun(config, "low", {
    commandExists: fakeCommandExists,
    caller: "deepseek",
  });
  assert.equal(selfWorker.blockers.length > 0, true);
  const selfRoles = roleMap(selfWorker);
  for (const name of ["worker", "test-writer", "debloater"]) {
    assert.equal(selfRoles[name].available, false, name);
    assert.match(selfRoles[name].reasons.join(" "), /agent "deepseek" is the calling harness; self-calls are refused/);
  }
  assert.ok(selfWorker.blockers.some((blocker) => blocker.startsWith("worker (")));
  assert.equal(selfRoles.auditor.available, true);

  const selfCaller = previewPresetRun(config, "high", {
    commandExists: fakeCommandExists,
    caller: "claude",
  });
  assert.deepEqual(selfCaller.blockers, []);
  const selfCallerRoles = roleMap(selfCaller);
  assert.equal(selfCallerRoles.orchestrator.available, true);
  assert.equal(selfCallerRoles.finalJudge.available, true);
  assert.equal(selfCallerRoles.billboardOpus.available, true);
  assert.ok(selfCaller.warnings.some((warning) => /Role orchestrator: .*calling harness.*own session/i.test(warning)));
  assert.ok(selfCaller.warnings.some((warning) => /Role finalJudge: .*calling harness.*own session/i.test(warning)));
  assert.ok(selfCaller.warnings.some((warning) => /Role billboardOpus: .*submit.*manually/i.test(warning)));
});

test("asks estimateRole once for every role", () => {
  const seen = [];
  const estimated = previewPresetRun(config, "low", {
    commandExists: fakeCommandExists,
    estimateRole: (role) => {
      seen.push(role.role);
      return role.role === "worker" ? 120 : 0;
    },
  });
  assert.deepEqual(seen, estimated.roles.map((role) => role.role));
  const roles = roleMap(estimated);
  assert.equal(roles.worker.startTokens, 120);
  assert.equal(roles.reader.startTokens, 0);
  assert.equal(roles.auditor.startTokens, 0);
  assert.equal(roles["test-writer"].startTokens, 0);
  assert.equal(roles.debloater.startTokens, 0);
});

test("handles unset, unknown and missing-config previews without throwing", () => {
  for (const input of [null, undefined, "", "none"]) {
    const preview = previewPresetRun(config, input, { commandExists: fakeCommandExists });
    assert.equal(preview.preset, null);
    assert.equal(preview.label, null);
    assert.equal(preview.workerLimit, 0);
    assert.deepEqual(preview.roles, []);
    assert.deepEqual(preview.order, []);
    assert.equal(preview.maxPatchCycles, 0);
    assert.equal(preview.willExecute, false);
    assert.deepEqual(preview.blockers, ["No preset selected; choose low, medium, or high."]);
  }
  const unknown = previewPresetRun(config, "ultra", { commandExists: fakeCommandExists });
  assert.equal(unknown.preset, null);
  assert.match(unknown.blockers[0], /Unknown preset "ultra"/);
  assert.equal(unknown.willExecute, false);

  const noConfig = previewPresetRun(null, "low", { commandExists: fakeCommandExists });
  assert.equal(noConfig.preset, "low");
  assert.equal(noConfig.label, "Low");
  assert.equal(noConfig.workerLimit, 2);
  assert.ok(noConfig.roles.length > 0);
  assert.equal(noConfig.roles.every((role) => role.available === false), true);
  assert.ok(noConfig.blockers.some((blocker) => /Hub config is missing or invalid/.test(blocker)));
});

test("formatPresetPreview prints access, unavailable reasons, estimates and that nothing ran", () => {
  const preview = previewPresetRun(config, "medium", {
    commandExists: fakeCommandExists,
    estimateRole: (role) => (role.role === "worker" ? 120 : null),
  });
  const text = formatPresetPreview(preview);
  assert.match(text, /^Preset: Medium$/m);
  assert.match(text, /^- worker \(up to 6 workers\): deepseek \(alibaba, high\), can edit, available; starts with about 120 tokens of notes and skills$/m);
  assert.match(text, /^- reader \(1\): gemini, read-only, available$/m);
  assert.match(text, /^- test-writer \(optional\): deepseek \(alibaba, high\), can edit, available$/m);
  assert.match(text, /^- debloater \(1\): deepseek \(alibaba, low\), read-only, available$/m);
  assert.match(text, /^Order: Architect \(Planner\) -> Implementation -> Reader -> Auditor -> Debloater$/m);
  assert.match(text, /^Most patch cycles: 0$/m);
  assert.match(text, /^Nothing was started; this is only a preview\.$/m);
  assert.doesNotMatch(text, /Blockers:/);
  assert.doesNotMatch(text, /Warnings:/);

  const unavailable = previewPresetRun(config, "low", {
    commandExists: (command) => command !== "dsh",
    estimateRole: () => 0,
  });
  const blockedText = formatPresetPreview(unavailable);
  assert.match(blockedText, /unavailable: command "dsh" for agent "deepseek" was not found on PATH\./);
  assert.match(blockedText, /starts with about 0 tokens/);
  assert.match(blockedText, /^Blockers:$/m);

  const high = previewPresetRun(config, "high", { commandExists: fakeCommandExists });
  const highText = formatPresetPreview(high);
  assert.match(highText, /^Preset: High$/m);
  for (const name of ["billboardGlm", "billboardQwen", "billboardOpus", "billboardNeon"]) {
    assert.match(highText, new RegExp(`^- ${name} \\(1\\): `, "m"), name);
  }
  assert.match(highText, /^Order: plan -> implement -> compile -> billboard -> reconcile -> debloat -> verify_push$/m);
  assert.match(highText, /^Most patch cycles: 2$/m);
  assert.match(highText, /^Nothing was started; this is only a preview\.$/m);
});
