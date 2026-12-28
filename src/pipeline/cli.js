// The `presets` CLI command, moved out of bin/hub.js so it can be tested without child processes.
// Returns the exit code (0 ok, 1 failed, 2 wrong usage) and never calls process.exit.
import { readFileSync, statSync } from "node:fs";
import { presetGuideOptions } from "../config.js";
import { readSettings, updateSettings } from "../harness-hub/settings.js";
import {
  MAX_PORTABLE_PRESET_BYTES,
  exportPortablePreset,
  formatPortablePreset,
  formatPortablePreview,
  parsePortablePreset,
  previewPresetImport,
  sameSettings,
} from "./portable.js";
import {
  PRESETS,
  PRESET_IDS,
  PRESET_ROLE_KEYS,
  PRESET_ROLE_SETTING_MAP,
  formatPresetGuide,
  getPreset,
  normalizePreset,
  presetOverridesFromSettings,
} from "./presets.js";
import { fetchPresetText } from "./remote-preset.js";
import { formatPresetPreview, previewPresetRun } from "./run-preview.js";
import { pluginPresets } from "../plugins/extensions.js";
import { getPresetTemplate, listPresetTemplates } from "./templates.js";

const IMPORT_USAGE = "Usage: node bin/hub.js presets import <file.json | https link | template:ID> --dry-run|--apply";
const VALIDATE_USAGE = "Usage: node bin/hub.js presets validate <file.json | https link | template:ID>";
const PREVIEW_USAGE = "Usage: node bin/hub.js presets preview [low|medium|high] [--json]";

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function readPresetFile(file) {
  let stat;
  try { stat = statSync(file); } catch { throw new Error(`Cannot read preset file: ${file}`); }
  if (!stat.isFile()) throw new Error(`Preset path is not a file: ${file}`);
  if (stat.size > MAX_PORTABLE_PRESET_BYTES) throw new Error("Preset file is too large.");
  try { return readFileSync(file, "utf8"); } catch { throw new Error(`Cannot read preset file: ${file}`); }
}

/** The preset behind a file name, an https link or template:ID. `host` is set for a link. */
async function readDocument(source, { fetch, stateDir }) {
  if (source.startsWith("template:")) {
    const id = source.slice("template:".length);
    const plugins = pluginPresets(stateDir);
    const template = getPresetTemplate(id, plugins);
    if (!template) throw new Error(unknownTemplate(id, plugins));
    return { document: template.document };
  }
  const isLink = /^[a-z][a-z0-9+.-]*:\/\//i.test(source);
  const parsed = parsePortablePreset(isLink ? await fetchPresetText(source, { fetch }) : readPresetFile(source));
  if (!parsed.ok) throw new Error(parsed.error);
  return { document: parsed.document, host: isLink ? new URL(source).hostname : undefined };
}

function unknownTemplate(id, plugins) {
  return `Unknown template ${JSON.stringify(id)}. Choose one of: ${listPresetTemplates(plugins).map((template) => template.id).join(", ")}.`;
}

function runListOrGuide(presetName, extra, { config, stdout, stderr, usage }) {
  if (extra.length) return usage("Usage: node bin/hub.js presets [low|medium|high]");
  const names = Object.keys(PRESETS);
  if (!presetName) {
    for (const name of names) {
      const preset = getPreset(name);
      const summary = preset?.summary ?? preset?.label ?? "";
      writeLine(stdout, `${name.padEnd(8)} ${summary}`.trimEnd());
    }
    return 0;
  }
  if (!names.includes(presetName)) {
    writeLine(stderr, `Unknown preset ${JSON.stringify(presetName)}. Choose one of: ${names.join(", ")}.`);
    return 2;
  }
  writeLine(stdout, formatPresetGuide(getPreset(presetName), {}, { agents: presetGuideOptions("", () => config).agents }));
  return 0;
}

function runTemplates(extra, { stateDir, stdout, stderr, usage }) {
  if (extra.length > 1) return usage("Usage: node bin/hub.js presets templates [ID]");
  const plugins = pluginPresets(stateDir);
  if (extra.length === 0) {
    for (const template of listPresetTemplates(plugins)) {
      writeLine(stdout, `${template.id.padEnd(18)} ${template.title}: ${template.summary}`);
    }
    return 0;
  }
  const id = extra[0];
  const template = getPresetTemplate(id, plugins);
  if (!template) {
    writeLine(stderr, unknownTemplate(id, plugins));
    return 2;
  }
  stdout.write(formatPortablePreset(template.document));
  return 0;
}

function runPreview(extra, { config, stateDir, caller, commandExists, estimateRole, stdout, stderr, usage }) {
  let json = false;
  const positionals = [];
  for (const arg of extra) {
    if (arg === "--json") json = true;
    else if (arg.startsWith("-")) {
      return usage(PREVIEW_USAGE);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length > 1) return usage(PREVIEW_USAGE);
  const settings = readSettings(stateDir);
  let presetName;
  if (positionals.length === 1) {
    const normalized = normalizePreset(positionals[0]);
    if (normalized === null) {
      writeLine(stderr, "No preset selected; choose low, medium, or high.");
      return 1;
    }
    if (!normalized) {
      writeLine(stderr, `Unknown preset ${JSON.stringify(positionals[0])}. Choose one of: ${PRESET_IDS.join(", ")}.`);
      return 2;
    }
    presetName = normalized;
  } else {
    const saved = normalizePreset(settings.preset);
    if (!saved) {
      writeLine(stderr, "No preset is saved; choose low, medium, or high or pass one to preview.");
      return 1;
    }
    presetName = saved;
  }
  const overrides = presetOverridesFromSettings(settings);
  const preview = previewPresetRun(config, presetName, { overrides, caller, commandExists, estimateRole });
  if (json) stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
  else writeLine(stdout, formatPresetPreview(preview));
  return preview.blockers.length > 0 ? 1 : 0;
}

async function runPortable(kind, extra, context) {
  const { config, stateDir, caller, commandExists, fetch, stdout, stderr, usage } = context;
  const preview = async (source) => {
    const { document, host } = await readDocument(source, context);
    if (host) writeLine(stdout, `Preset link host: ${host}`);
    const checked = previewPresetImport(readSettings(stateDir), document, { config, caller, commandExists });
    writeLine(stdout, formatPortablePreview(checked));
    return checked;
  };
  if (kind === "export") {
    if (extra.length) return usage("Usage: node bin/hub.js presets export");
    stdout.write(formatPortablePreset(exportPortablePreset(readSettings(stateDir))));
    return 0;
  }
  if (kind === "validate") {
    const [source, ...flags] = extra;
    if (!source || flags.length) return usage(VALIDATE_USAGE);
    return (await preview(source)).ok ? 0 : 1;
  }
  const apply = extra.includes("--apply");
  const dryRun = extra.includes("--dry-run");
  const sources = extra.filter((arg) => arg !== "--apply" && arg !== "--dry-run");
  if (sources.length !== 1 || apply === dryRun) {
    return usage(IMPORT_USAGE);
  }
  const checked = await preview(sources[0]);
  if (!checked.ok) return 1;
  if (!apply) return 0;
  const patch = { preset: checked.document.preset };
  for (const role of PRESET_ROLE_KEYS) {
    patch[PRESET_ROLE_SETTING_MAP[role]] = checked.document.overrides[role];
  }
  const isUnchanged = (latest) => sameSettings(latest, checked.currentSettings);
  const isApplied = checked.changed
    ? await updateSettings(stateDir, patch, isUnchanged)
    : isUnchanged(readSettings(stateDir));
  if (!isApplied) {
    writeLine(stderr, "Preset settings changed while the import was being checked. Nothing was applied; retry.");
    return 1;
  }
  writeLine(stdout, "Import applied.");
  return 0;
}

/** The `presets` command. `args` are the words after it. */
export async function presetsCommand(args, {
  config, stateDir, caller, commandExists, estimateRole, fetch, stdout = process.stdout, stderr = process.stderr,
}) {
  const [name, ...extra] = args;
  const usage = (text) => {
    writeLine(stderr, text);
    return 2;
  };
  const context = { config, stateDir, caller, commandExists, estimateRole, fetch, stdout, stderr, usage };
  try {
    if (["export", "validate", "import"].includes(name)) return await runPortable(name, extra, context);
    if (name === "templates") return runTemplates(extra, context);
    if (name === "preview") return runPreview(extra, context);
    return runListOrGuide(name, extra, context);
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
}
