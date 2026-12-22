import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { readSettings, saveSettings, settingsPath } from "../harness-hub/settings.js";
import { presetsCommand } from "./cli.js";
import {
  exportPortablePreset,
  formatPortablePreset,
  parsePortablePreset,
} from "./portable.js";
import { getPreset, formatPresetGuide } from "./presets.js";
import { getPresetTemplate, listPresetTemplates } from "./templates.js";
import * as pipeline from "./index.js";

const config = loadConfig();
const CALLER = "unknown";
const TOKEN = "SECRET-LINK-TOKEN-8c1d";
const PRESET_TEMPLATE_COUNT = 5;
const allCommands = () => true;
const missingDsh = (command) => command !== "dsh";

function tempState(t, prefix = "hub-presets-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function capture() {
  const parts = [];
  return {
    stream: { write(chunk) { parts.push(String(chunk)); return true; } },
    text() { return parts.join(""); },
  };
}

async function run(args, options = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await presetsCommand(args, {
    config,
    caller: CALLER,
    commandExists: allCommands,
    stdout: stdout.stream,
    stderr: stderr.stream,
    ...options,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

function writePresetFile(stateDir, name, document) {
  const file = join(stateDir, name);
  writeFileSync(file, formatPortablePreset(parsePortablePreset(document).document));
  return file;
}

function assertNoToken(result, token = TOKEN) {
  assert.equal(result.stdout.includes(token), false, `stdout leaked token: ${result.stdout}`);
  assert.equal(result.stderr.includes(token), false, `stderr leaked token: ${result.stderr}`);
  assert.equal(result.stdout.includes(`token=${token}`), false);
  assert.equal(result.stderr.includes(`token=${token}`), false);
}

test("exports presetsCommand through the pipeline index", () => {
  assert.equal(pipeline.presetsCommand, presetsCommand);
});

test("lists presets and prints preset guides with the existing texts", async (t) => {
  const stateDir = tempState(t);
  const listed = await run([], { stateDir });
  assert.equal(listed.code, 0);
  assert.equal(listed.stderr, "");
  const lines = listed.stdout.trimEnd().split("\n");
  assert.deepEqual(lines, ["low", "medium", "high"].map((name) => `${name.padEnd(8)} ${getPreset(name).summary}`));
  assert.equal(readSettings(stateDir).preset, null);

  for (const id of ["low", "medium", "high"]) {
    const result = await run([id], { stateDir });
    assert.equal(result.code, 0, id);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `${formatPresetGuide(getPreset(id))}\n`, id);
  }

  const unknown = await run(["ultra"], { stateDir });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, "");
  assert.equal(unknown.stderr, 'Unknown preset "ultra". Choose one of: low, medium, high.\n');

  const extra = await run(["low", "extra"], { stateDir });
  assert.equal(extra.code, 2);
  assert.equal(extra.stdout, "");
  assert.equal(extra.stderr, "Usage: node bin/hub.js presets [low|medium|high]\n");
  assert.equal(existsSync(settingsPath(stateDir)), false);
});

test("lists templates and prints a template as portable JSON", async (t) => {
  const stateDir = tempState(t);
  const listed = await run(["templates"], { stateDir });
  assert.equal(listed.code, 0);
  assert.equal(listed.stderr, "");
  const lines = listed.stdout.trimEnd().split("\n");
  assert.equal(lines.length, PRESET_TEMPLATE_COUNT);
  for (const template of listPresetTemplates()) {
    const line = lines.find((entry) => entry.startsWith(`${template.id.padEnd(18)} `));
    assert.ok(line, template.id);
    assert.ok(line.includes(template.title), template.id);
    assert.ok(line.includes(template.summary), template.id);

    const expected = getPresetTemplate(template.id);
    const printed = await run(["templates", template.id], { stateDir });
    assert.equal(printed.code, 0, template.id);
    assert.equal(printed.stderr, "");
    assert.equal(printed.stdout, formatPortablePreset(expected.document), template.id);
    const parsed = parsePortablePreset(printed.stdout);
    assert.equal(parsed.ok, true, parsed.error);
    assert.deepEqual(parsed.document, expected.document);
    assert.equal(printed.stdout.includes('"label"'), false);
  }
  const unknown = await run(["templates", "nope"], { stateDir });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, "");
  assert.equal(
    unknown.stderr,
    `Unknown template "nope". Choose one of: ${listPresetTemplates().map((item) => item.id).join(", ")}.\n`,
  );
  const extra = await run(["templates", "small-change", "extra"], { stateDir });
  assert.equal(extra.code, 2);
  assert.equal(extra.stderr, "Usage: node bin/hub.js presets templates [ID]\n");
  assert.equal(existsSync(settingsPath(stateDir)), false);
});

test("export prints portable JSON without labels and writes nothing", async (t) => {
  const stateDir = tempState(t);
  const empty = await run(["export"], { stateDir });
  assert.equal(empty.code, 0);
  assert.equal(empty.stderr, "");
  assert.equal(empty.stdout, formatPortablePreset(exportPortablePreset(readSettings(stateDir))));
  assert.equal(JSON.parse(empty.stdout).preset, null);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  saveSettings(stateDir, {
    preset: "medium",
    presetWorker: { agent: "deepseek", alibaba: true, effort: "high", label: "Local Worker Label" },
  });
  const exported = await run(["export"], { stateDir });
  assert.equal(exported.code, 0);
  const document = JSON.parse(exported.stdout);
  assert.equal(document.preset, "medium");
  assert.deepEqual(document.overrides.worker, { agent: "deepseek", effort: "high", alibaba: true });
  assert.equal(exported.stdout.includes("Local Worker Label"), false);

  const extra = await run(["export", "extra"], { stateDir });
  assert.equal(extra.code, 2);
  assert.equal(extra.stdout, "");
  assert.equal(extra.stderr, "Usage: node bin/hub.js presets export\n");
});

test("validate checks a portable file against preflight and writes nothing", async (t) => {
  const stateDir = tempState(t);
  const document = {
    version: 1,
    preset: "medium",
    overrides: { worker: { agent: "deepseek", alibaba: true, effort: "high" } },
  };
  const file = writePresetFile(stateDir, "portable.json", document);

  const valid = await run(["validate", file], { stateDir });
  assert.equal(valid.code, 0, valid.stdout + valid.stderr);
  assert.equal(valid.stderr, "");
  assert.match(valid.stdout, /^Preset: unset -> medium$/m);
  assert.match(valid.stdout, /^Import allowed\.$/m);
  assert.equal(existsSync(settingsPath(stateDir)), false, "validation writes nothing");

  const blocked = await run(["validate", file], { stateDir, commandExists: missingDsh });
  assert.equal(blocked.code, 1);
  assert.equal(blocked.stderr, "");
  assert.match(blocked.stdout, /command "dsh" for agent "deepseek" was not found on PATH/);
  assert.match(blocked.stdout, /^Import blocked\.$/m);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  const badFile = join(stateDir, "bad.json");
  writeFileSync(badFile, "not json");
  const bad = await run(["validate", badFile], { stateDir });
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /valid JSON object text/);

  const missing = await run(["validate", join(stateDir, "missing.json")], { stateDir });
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr, `Cannot read preset file: ${join(stateDir, "missing.json")}\n`);

  for (const args of [["validate"], ["validate", file, "--extra"]]) {
    const usage = await run(args, { stateDir });
    assert.equal(usage.code, 2, args.join(" "));
    assert.equal(usage.stdout, "");
    assert.equal(usage.stderr, "Usage: node bin/hub.js presets validate <file.json | https link | template:ID>\n");
  }
});

test("import requires exactly one flag, previews on dry-run and applies only after a stale check", async (t) => {
  const stateDir = tempState(t);
  const document = {
    version: 1,
    preset: "medium",
    overrides: { worker: { agent: "deepseek", alibaba: true, effort: "high" } },
  };
  const file = writePresetFile(stateDir, "portable.json", document);
  saveSettings(stateDir, { theme: "dark" });
  const beforeFile = readFileSync(settingsPath(stateDir), "utf8");

  const dry = await run(["import", file, "--dry-run"], { stateDir });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^Preset: unset -> medium$/m);
  assert.match(dry.stdout, /^Import allowed\.$/m);
  assert.doesNotMatch(dry.stdout, /Import applied\./);
  assert.equal(readFileSync(settingsPath(stateDir), "utf8"), beforeFile, "dry-run writes nothing");

  for (const args of [
    ["import", file],
    ["import", file, "--dry-run", "--apply"],
    ["import", "--dry-run"],
  ]) {
    const usage = await run(args, { stateDir });
    assert.equal(usage.code, 2, args.join(" "));
    assert.equal(usage.stdout, "");
    assert.equal(usage.stderr, "Usage: node bin/hub.js presets import <file.json | https link | template:ID> --dry-run|--apply\n");
  }
  assert.equal(readFileSync(settingsPath(stateDir), "utf8"), beforeFile);

  const apply = await run(["import", file, "--apply"], { stateDir });
  assert.equal(apply.code, 0, apply.stdout + apply.stderr);
  assert.match(apply.stdout, /^Preset: unset -> medium$/m);
  assert.match(apply.stdout, /^Import allowed\.$/m);
  assert.match(apply.stdout, /^Import applied\.$/m);
  const saved = readSettings(stateDir);
  assert.equal(saved.preset, "medium");
  assert.deepEqual(saved.presetWorker, { agent: "deepseek", effort: "high", alibaba: true });
  assert.equal(saved.theme, "dark", "unrelated settings are kept");

  const afterApply = readFileSync(settingsPath(stateDir), "utf8");
  const again = await run(["import", file, "--apply"], { stateDir });
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /^No changes\.$/m);
  assert.match(again.stdout, /^Import applied\.$/m);
  assert.equal(readFileSync(settingsPath(stateDir), "utf8"), afterApply, "an unchanged import rewrites nothing");

  const blockedState = tempState(t);
  const blocked = await run(["import", file, "--apply"], { stateDir: blockedState, commandExists: missingDsh });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /^Import blocked\.$/m);
  assert.equal(existsSync(settingsPath(blockedState)), false, "a blocked import writes nothing");

  const staleState = tempState(t);
  saveSettings(staleState, { preset: "low" });
  let mutated = false;
  const stale = await run(["import", file, "--apply"], {
    stateDir: staleState,
    commandExists: () => {
      if (!mutated) {
        mutated = true;
        saveSettings(staleState, { theme: "dark" });
      }
      return true;
    },
  });
  assert.equal(stale.code, 1);
  assert.equal(
    stale.stderr,
    "Preset settings changed while the import was being checked. Nothing was applied; retry.\n",
  );
  const staleSaved = readSettings(staleState);
  assert.equal(staleSaved.preset, "low", "the stale import was not applied");
  assert.equal(staleSaved.theme, "dark", "the concurrent change stays");
});

test("validate and import accept template:ID sources", async (t) => {
  const stateDir = tempState(t);
  const validated = await run(["validate", "template:no-alibaba"], { stateDir });
  assert.equal(validated.code, 0, validated.stdout + validated.stderr);
  assert.equal(validated.stderr, "");
  assert.match(validated.stdout, /^Preset: unset -> medium$/m);
  assert.match(validated.stdout, /^Import allowed\.$/m);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  const dry = await run(["import", "template:no-gemini-api", "--dry-run"], { stateDir });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^Import allowed\.$/m);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  const apply = await run(["import", "template:no-gemini-api", "--apply"], { stateDir });
  assert.equal(apply.code, 0, apply.stdout + apply.stderr);
  assert.match(apply.stdout, /^Import applied\.$/m);
  const saved = readSettings(stateDir);
  assert.equal(saved.preset, "medium");
  assert.deepEqual(saved.presetReader, { agent: "antigravity", model: "gemini-helium-high", effort: "high" });

  const unknown = await run(["validate", "template:missing"], { stateDir });
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /^Unknown template "missing"\. Choose one of: /);
});

test("validate and import fetch https links, print the host first and never print the token", async (t) => {
  const stateDir = tempState(t);
  const document = {
    version: 1,
    preset: "medium",
    overrides: { worker: { agent: "deepseek", alibaba: true, effort: "high" } },
  };
  const url = `https://presets.example.com/raw/preset.json?token=${TOKEN}`;
  const calls = [];
  const fetch = async (requested, init) => {
    calls.push({ requested, init });
    return jsonResponse(document);
  };
  const validated = await run(["validate", url], { stateDir, fetch });
  assert.equal(validated.code, 0, validated.stdout + validated.stderr);
  assert.equal(validated.stderr, "");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requested, url);
  assert.equal(calls[0].init.redirect, "manual");
  const lines = validated.stdout.trimEnd().split("\n");
  assert.equal(lines[0], "Preset link host: presets.example.com");
  assert.ok(validated.stdout.indexOf("Preset link host: presets.example.com") < validated.stdout.indexOf("Preset:"));
  assert.match(validated.stdout, /^Import allowed\.$/m);
  assertNoToken(validated);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  const dry = await run(["import", url, "--dry-run"], { stateDir, fetch });
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.equal(dry.stdout.startsWith("Preset link host: presets.example.com\n"), true);
  assert.match(dry.stdout, /^Import allowed\.$/m);
  assertNoToken(dry);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  const apply = await run(["import", url, "--apply"], { stateDir, fetch });
  assert.equal(apply.code, 0, apply.stdout + apply.stderr);
  assert.equal(apply.stdout.startsWith("Preset link host: presets.example.com\n"), true);
  assert.match(apply.stdout, /^Import applied\.$/m);
  assertNoToken(apply);
  const saved = readSettings(stateDir);
  assert.equal(saved.preset, "medium");
  assert.equal(readFileSync(settingsPath(stateDir), "utf8").includes(TOKEN), false);
  assert.equal(calls.length, 3);
});

test("refuses http links, private hosts and bad link responses without leaking the token", async (t) => {
  const stateDir = tempState(t);
  let fetchCalls = 0;
  const fetch = async () => {
    fetchCalls += 1;
    return jsonResponse({ version: 1, preset: "low", overrides: {} });
  };
  const httpUrl = `http://presets.example.com/raw/preset.json?token=${TOKEN}`;
  const http = await run(["validate", httpUrl], { stateDir, fetch });
  assert.equal(http.code, 1);
  assert.equal(http.stdout, "");
  assert.match(http.stderr, /https/i);
  assertNoToken(http);
  const httpImport = await run(["import", httpUrl, "--dry-run"], { stateDir, fetch });
  assert.equal(httpImport.code, 1);
  assert.match(httpImport.stderr, /https/i);
  assertNoToken(httpImport);
  assert.equal(fetchCalls, 0);

  const privateUrl = `https://127.0.0.1/raw/preset.json?token=${TOKEN}`;
  const local = await run(["validate", privateUrl], { stateDir, fetch });
  assert.equal(local.code, 1);
  assert.equal(local.stdout, "");
  assert.match(local.stderr, /private network|this computer/i);
  assert.match(local.stderr, /127\.0\.0\.1/);
  assertNoToken(local);
  assert.equal(fetchCalls, 0);

  const url = `https://presets.example.com/raw/preset.json?token=${TOKEN}`;
  const notFound = await run(["validate", url], {
    stateDir,
    fetch: async () => new Response("missing", { status: 404 }),
  });
  assert.equal(notFound.code, 1);
  assert.equal(notFound.stdout, "");
  assert.match(notFound.stderr, /presets\.example\.com/);
  assert.match(notFound.stderr, /status 404/);
  assertNoToken(notFound);

  const html = await run(["validate", url], {
    stateDir,
    fetch: async () => new Response("<!DOCTYPE html><html><body>page</body></html>", { status: 200 }),
  });
  assert.equal(html.code, 1);
  assert.equal(html.stdout, "");
  assert.match(html.stderr, /HTML page/i);
  assert.match(html.stderr, /raw file/i);
  assert.match(html.stderr, /presets\.example\.com/);
  assertNoToken(html);

  const failedFetch = await run(["validate", url], {
    stateDir,
    fetch: async () => {
      throw new Error(`network error for https://presets.example.com/raw/preset.json?token=${TOKEN}`);
    },
  });
  assert.equal(failedFetch.code, 1);
  assert.equal(failedFetch.stdout, "");
  assert.match(failedFetch.stderr, /Could not fetch preset from presets\.example\.com/);
  assertNoToken(failedFetch);

  const invalidJson = await run(["validate", url], {
    stateDir,
    fetch: async () => new Response("not json", { status: 200 }),
  });
  assert.equal(invalidJson.code, 1);
  assert.equal(invalidJson.stdout, "");
  assert.match(invalidJson.stderr, /valid JSON object text/);
  assertNoToken(invalidJson);
});

test("preview uses the saved preset and role choices, supports --json and writes nothing", async (t) => {
  const stateDir = tempState(t);
  const noneSaved = await run(["preview"], { stateDir });
  assert.equal(noneSaved.code, 1);
  assert.equal(noneSaved.stdout, "");
  assert.match(noneSaved.stderr, /No preset is saved/);
  assert.equal(existsSync(settingsPath(stateDir)), false, "preview writes nothing");

  const explicit = await run(["preview", "low"], {
    stateDir,
    estimateRole: (role) => (role.role === "worker" ? 55 : null),
  });
  assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr);
  assert.equal(explicit.stderr, "");
  assert.match(explicit.stdout, /^Preset: Low$/m);
  assert.match(explicit.stdout, /worker \(up to 2 workers\): .*; starts with about 55 tokens/);
  assert.match(explicit.stdout, /^Nothing was started; this is only a preview\.$/m);
  assert.equal(existsSync(settingsPath(stateDir)), false, "explicit preview writes nothing");

  const json = await run(["preview", "high", "--json"], { stateDir });
  assert.equal(json.code, 0, json.stdout + json.stderr);
  assert.equal(json.stderr, "");
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.preset, "high");
  assert.equal(parsed.label, "High");
  assert.equal(parsed.workerLimit, 6);
  assert.equal(parsed.willExecute, false);
  assert.deepEqual(parsed.blockers, []);
  assert.deepEqual(
    parsed.roles.filter((role) => role.role.startsWith("billboard")).map((role) => role.role),
    ["billboardGlm", "billboardQwen", "billboardOpus", "billboardNeon"],
  );
  assert.equal(parsed.roles.every((role) => "startTokens" in role), true);
  assert.equal(existsSync(settingsPath(stateDir)), false);

  saveSettings(stateDir, {
    theme: "dark",
    preset: "low",
    presetWorker: { agent: "deepseek", effort: "high", label: "Local Native Worker" },
  });
  const before = readFileSync(settingsPath(stateDir), "utf8");
  const savedPreview = await run(["preview"], { stateDir });
  assert.equal(savedPreview.code, 0, savedPreview.stdout + savedPreview.stderr);
  assert.equal(savedPreview.stderr, "");
  assert.match(savedPreview.stdout, /^Preset: Low$/m);
  assert.match(savedPreview.stdout, /deepseek \(high\), can edit, available/);
  assert.doesNotMatch(savedPreview.stdout, /Alibaba/);
  assert.equal(readFileSync(settingsPath(stateDir), "utf8"), before, "preview never changes settings");

  const explicitWithSaved = await run(["preview", "high", "--json"], { stateDir });
  assert.equal(explicitWithSaved.code, 0, explicitWithSaved.stdout + explicitWithSaved.stderr);
  const savedJson = JSON.parse(explicitWithSaved.stdout);
  assert.equal(savedJson.preset, "high");
  const worker = savedJson.roles.find((role) => role.role === "worker");
  assert.equal(worker.agent, "deepseek");
  assert.equal(worker.effort, "high");
  assert.equal(worker.route, "deepseek (high)");
  const testWriter = savedJson.roles.find((role) => role.role === "test-writer");
  assert.equal(testWriter.route, "deepseek (high)");
  assert.equal(readFileSync(settingsPath(stateDir), "utf8"), before, "explicit preview never changes settings");

  const blocked = await run(["preview", "medium", "--json"], { stateDir, commandExists: missingDsh });
  assert.equal(blocked.code, 1);
  const blockedJson = JSON.parse(blocked.stdout);
  assert.ok(blockedJson.blockers.length > 0);
  assert.equal(blockedJson.roles.find((role) => role.role === "worker").available, false);
  assert.match(blockedJson.roles.find((role) => role.role === "worker").reasons.join(" "), /was not found on PATH/);

  for (const args of [
    ["preview", "low", "high"],
    ["preview", "--bogus"],
  ]) {
    const usage = await run(args, { stateDir });
    assert.equal(usage.code, 2, args.join(" "));
    assert.equal(usage.stdout, "");
    assert.equal(usage.stderr, "Usage: node bin/hub.js presets preview [low|medium|high] [--json]\n");
  }
  const unknown = await run(["preview", "ultra"], { stateDir });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, "");
  assert.equal(unknown.stderr, 'Unknown preset "ultra". Choose one of: low, medium, high.\n');
  const none = await run(["preview", "none"], { stateDir });
  assert.equal(none.code, 1);
  assert.equal(none.stdout, "");
  assert.match(none.stderr, /No preset selected/);
  const flagFirst = await run(["preview", "--json", "low"], { stateDir });
  assert.equal(flagFirst.code, 0, flagFirst.stdout + flagFirst.stderr);
  assert.equal(JSON.parse(flagFirst.stdout).preset, "low");
  assert.equal(readFileSync(settingsPath(stateDir), "utf8"), before);
});
