// Ready-made presets: a preset with fitting role models. Applying one replaces the preset and all role models.
import { deepFreeze, PRESET_ROLE_KEYS, PRESET_ROLE_SETTING_MAP } from "./presets.js";
import { PORTABLE_PRESET_VERSION } from "./portable.js";

function buildTemplate(id, title, summary, preset, overrides = {}) {
  const roles = PRESET_ROLE_KEYS.map((role) => [role, overrides[role] ?? null]);
  return { id, title, summary, document: { version: PORTABLE_PRESET_VERSION, preset, overrides: Object.fromEntries(roles) } };
}

export const PRESET_TEMPLATES = deepFreeze([
  buildTemplate("standard-medium", "Standard (medium)",
    "For everyday changes: the medium preset with its default models and up to 6 DeepSeek workers on Alibaba.",
    "medium"),
  buildTemplate("small-change", "Small change (low)",
    "For small, clearly described edits: the low preset with up to 2 DeepSeek workers on Alibaba at low effort.",
    "low", { worker: { agent: "deepseek", effort: "low", alibaba: true } }),
  buildTemplate("no-gemini-api", "No Gemini API",
    "The medium preset without the paid Gemini API: Antigravity reads the code with Helium instead.",
    "medium", { reader: { agent: "antigravity", model: "gemini-helium-high", effort: "high" } }),
  buildTemplate("no-alibaba", "No Alibaba",
    "The medium preset with DeepSeek's own service for the workers and the debloater, when you have no Alibaba key.",
    "medium", { worker: { agent: "deepseek", effort: "high" }, debloater: { agent: "deepseek", effort: "low" } }),
  buildTemplate("thorough-review", "Thorough review (high)",
    "For large or risky changes: the high preset with four independent reviewers and a final judge. Uses the most quota.",
    "high"),
]);

function withPlugins(pluginPresets) {
  return [...PRESET_TEMPLATES, ...pluginPresets.map(({ id, document }) => {
    const [plugin, name] = id.split(":");
    return { id, title: name, summary: `The ${document.preset ?? "unset"} preset with the role models of the plugin ${plugin}.`, document };
  })];
}

/**
 * Every template with the settings change that applies it: the preset and all role models.
 * `pluginPresets` are those of the enabled plugins (src/plugins/extensions.js).
 */
export function listPresetTemplates(pluginPresets = []) {
  return withPlugins(pluginPresets).map(({ id, title, summary, document }) => ({
    id,
    title,
    summary,
    preset: document.preset,
    settings: {
      preset: document.preset,
      ...Object.fromEntries(PRESET_ROLE_KEYS.map((role) => [PRESET_ROLE_SETTING_MAP[role], structuredClone(document.overrides[role] ?? null)])),
    },
  }));
}

/** A copy of one template with its portable preset, or null when the ID is unknown. */
export function getPresetTemplate(id, pluginPresets = []) {
  return structuredClone(withPlugins(pluginPresets).find((template) => template.id === id) ?? null);
}
