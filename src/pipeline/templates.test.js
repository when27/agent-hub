import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { readSettings, saveSettings } from "../harness-hub/settings.js";
import {
  PRESET_TEMPLATES,
  getPresetTemplate,
  listPresetTemplates,
} from "./templates.js";
import {
  exportPortablePreset,
  formatPortablePreset,
  parsePortablePreset,
} from "./portable.js";
import {
  PRESET_ROLE_KEYS,
  PRESET_ROLE_SETTING_MAP,
  presetOverridesFromSettings,
  resolvePreset,
} from "./presets.js";
import { preflightPreset } from "./preflight.js";
import * as pipeline from "./index.js";

const config = loadConfig();
const fakeCommandExists = () => true;

function tempState(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test("exports the template API through the pipeline index", () => {
  assert.equal(pipeline.PRESET_TEMPLATES, PRESET_TEMPLATES);
  assert.equal(pipeline.listPresetTemplates, listPresetTemplates);
  assert.equal(pipeline.getPresetTemplate, getPresetTemplate);
});

test("provides five frozen templates with the suggested ids", () => {
  assert.ok(Object.isFrozen(PRESET_TEMPLATES));
  assert.deepEqual(PRESET_TEMPLATES.map((entry) => entry.id), [
    "standard-medium",
    "small-change",
    "no-gemini-api",
    "no-alibaba",
    "thorough-review",
  ]);
  for (const template of PRESET_TEMPLATES) {
    assert.equal(typeof template.title, "string");
    assert.ok(template.title.trim().length > 0 && template.title.length <= 40, template.id);
    assert.equal(typeof template.summary, "string");
    assert.ok(template.summary.endsWith("."), `${template.id} summary should be one sentence`);
    assert.equal(template.summary.includes("\n"), false);
    assert.ok(template.summary.length <= 260, `${template.id} summary is too long`);
    assert.ok(Object.isFrozen(template));
    assert.ok(Object.isFrozen(template.document));
    assert.ok(Object.isFrozen(template.document.overrides));
    assert.throws(() => { template.document.preset = "low"; }, TypeError);
  }
});

test("every template document is a valid version 1 portable preset and round-trips losslessly", () => {
  for (const template of PRESET_TEMPLATES) {
    const parsed = parsePortablePreset(template.document);
    assert.equal(parsed.ok, true, `${template.id}: ${parsed.error}`);
    assert.deepEqual(parsed.document, template.document, template.id);
    assert.equal(parsed.document.version, 1);
    assert.deepEqual(Object.keys(parsed.document.overrides), [...PRESET_ROLE_KEYS]);
    const formatted = formatPortablePreset(template.document);
    const reparsed = parsePortablePreset(formatted);
    assert.equal(reparsed.ok, true, `${template.id}: ${reparsed.error}`);
    assert.deepEqual(reparsed.document, template.document, template.id);
    assert.equal(formatPortablePreset(reparsed.document), formatted, template.id);
  }
});

test("listPresetTemplates and getPresetTemplate return fresh copies and exact saveSettings changes", () => {
  const listed = listPresetTemplates();
  assert.equal(listed.length, PRESET_TEMPLATES.length);
  for (const [index, item] of listed.entries()) {
    const template = PRESET_TEMPLATES[index];
    assert.deepEqual(Object.keys(item).sort(), ["id", "preset", "settings", "summary", "title"]);
    assert.equal(item.id, template.id);
    assert.equal(item.title, template.title);
    assert.equal(item.summary, template.summary);
    assert.equal(item.preset, template.document.preset);
    assert.deepEqual(
      Object.keys(item.settings),
      ["preset", ...PRESET_ROLE_KEYS.map((role) => PRESET_ROLE_SETTING_MAP[role])],
    );
    assert.equal(item.settings.preset, template.document.preset);
    for (const role of PRESET_ROLE_KEYS) {
      assert.deepEqual(
        item.settings[PRESET_ROLE_SETTING_MAP[role]],
        template.document.overrides[role],
        `${template.id} ${role}`,
      );
    }
    assert.deepEqual(exportPortablePreset(item.settings), template.document, template.id);
  }

  listed[0].settings.preset = "high";
  listed[0].settings.presetWorker = { agent: "codex" };
  listed[0].title = "changed";
  const listedAgain = listPresetTemplates();
  assert.equal(listedAgain[0].title, PRESET_TEMPLATES[0].title);
  assert.equal(listedAgain[0].settings.preset, PRESET_TEMPLATES[0].document.preset);
  assert.equal(listedAgain[0].settings.presetWorker, null);

  const fresh = getPresetTemplate("no-alibaba");
  assert.deepEqual(Object.keys(fresh).sort(), ["document", "id", "summary", "title"]);
  assert.equal(fresh.id, "no-alibaba");
  assert.deepEqual(fresh.document, PRESET_TEMPLATES[3].document);
  fresh.document.preset = "low";
  fresh.document.overrides.worker.agent = "codex";
  const freshAgain = getPresetTemplate("no-alibaba");
  assert.equal(freshAgain.document.preset, "medium");
  assert.equal(freshAgain.document.overrides.worker.agent, "deepseek");
  for (const value of [null, undefined, "", "unknown", "__proto__", "Standard-medium", 1, {}]) {
    assert.equal(getPresetTemplate(value), null, JSON.stringify(value));
  }
});

test("every template settings change is accepted by saveSettings and kept by readSettings", (t) => {
  for (const item of listPresetTemplates()) {
    const stateDir = tempState(t, `hub-template-${item.id}-`);
    const saved = saveSettings(stateDir, item.settings);
    assert.equal(saved.preset, item.preset);
    const readBack = readSettings(stateDir);
    assert.equal(readBack.preset, item.preset, item.id);
    assert.equal(readBack.theme, "system", "unrelated settings keep their defaults");
    for (const role of PRESET_ROLE_KEYS) {
      const key = PRESET_ROLE_SETTING_MAP[role];
      assert.deepEqual(readBack[key], item.settings[key], `${item.id} ${key}`);
    }
  }
});

test("every template passes preflight with every agent command available", () => {
  for (const template of PRESET_TEMPLATES) {
    const { preset, overrides } = template.document;
    const result = preflightPreset(config, preset, overrides, { commandExists: fakeCommandExists });
    assert.equal(result.ok, true, `${template.id}: ${result.blockers.join("; ")}`);
    assert.deepEqual(result.blockers, [], template.id);
    assert.ok(result.roles.length > 0, template.id);
    for (const role of result.roles) {
      assert.equal(role.available, true, `${template.id} ${role.role}: ${(role.reasons || []).join(" ")}`);
    }
  }
});

test("templates use the requested routes and do not hide caller role conflicts", () => {
  const byId = Object.fromEntries(listPresetTemplates().map((item) => [item.id, item]));

  assert.equal(byId["standard-medium"].preset, "medium");
  for (const role of PRESET_ROLE_KEYS) assert.equal(byId["standard-medium"].settings[PRESET_ROLE_SETTING_MAP[role]], null);

  assert.equal(byId["small-change"].preset, "low");
  assert.deepEqual(byId["small-change"].settings.presetWorker, { agent: "deepseek", effort: "low", alibaba: true });

  assert.equal(byId["no-gemini-api"].preset, "medium");
  assert.deepEqual(byId["no-gemini-api"].settings.presetReader, {
    agent: "antigravity", model: "gemini-helium-high", effort: "high",
  });
  const noGemini = preflightPreset(
    config,
    byId["no-gemini-api"].preset,
    byId["no-gemini-api"].settings,
    { commandExists: fakeCommandExists },
  );
  assert.equal(noGemini.ok, true, noGemini.blockers.join("; "));
  assert.equal(noGemini.roles.some((role) => role.agent === "gemini"), false);

  assert.equal(byId["no-alibaba"].preset, "medium");
  const noAlibaba = preflightPreset(
    config,
    byId["no-alibaba"].preset,
    byId["no-alibaba"].settings,
    { commandExists: fakeCommandExists },
  );
  assert.equal(noAlibaba.ok, true, noAlibaba.blockers.join("; "));
  for (const role of noAlibaba.roles) {
    assert.notEqual(role.alibaba, true, `${role.role} must not use an Alibaba route`);
    assert.equal(["glm", "qwen"].includes(role.agent), false, `${role.role} uses ${role.agent}`);
  }
  const resolvedNoAlibaba = resolvePreset("medium", presetOverridesFromSettings(byId["no-alibaba"].settings));
  for (const [name, fields] of [
    ["implementation", resolvedNoAlibaba.implementation],
    ["testWriter", resolvedNoAlibaba.testWriter],
    ["debloater", resolvedNoAlibaba.debloater],
  ]) {
    assert.equal(fields.alibaba, undefined, name);
  }

  assert.equal(byId["thorough-review"].preset, "high");
  const thorough = preflightPreset(
    config,
    byId["thorough-review"].preset,
    byId["thorough-review"].settings,
    { commandExists: fakeCommandExists },
  );
  assert.equal(thorough.ok, true, thorough.blockers.join("; "));
  assert.deepEqual(
    thorough.roles.filter((role) => role.role.startsWith("billboard")).map((role) => role.role),
    ["billboardGlm", "billboardQwen", "billboardOpus", "billboardNeon"],
  );

  // A role that cannot be done by the calling agent itself stays blocked in preflight.
  const selfCall = preflightPreset(
    config,
    byId["no-alibaba"].preset,
    byId["no-alibaba"].settings,
    { commandExists: fakeCommandExists, caller: "deepseek" },
  );
  assert.equal(selfCall.ok, false);
  const worker = selfCall.roles.find((role) => role.role === "worker");
  assert.equal(worker.available, false);
  assert.match(worker.reasons.join(" "), /calling harness; self-calls are refused/);
});

test("templates reject the same settings keys as saved settings", () => {
  for (const item of listPresetTemplates()) {
    const settings = item.settings;
    assert.equal(Object.hasOwn(settings, "label"), false);
    assert.equal(JSON.stringify(settings).includes('"label"'), false);
  }
});

test("presets of plugins stand beside the ready-made ones and cannot replace them", () => {
  const document = getPresetTemplate("no-alibaba").document;
  const fromPlugins = [{ id: "game:unity", document }];
  assert.equal(listPresetTemplates().some(({ id }) => id === "game:unity"), false);
  assert.deepEqual(listPresetTemplates(fromPlugins).map(({ id }) => id), [...PRESET_TEMPLATES.map(({ id }) => id), "game:unity"]);
  assert.deepEqual(getPresetTemplate("game:unity", fromPlugins).document, document);
  assert.equal(getPresetTemplate("game:unity"), null);
});
