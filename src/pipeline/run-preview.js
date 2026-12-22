// Shows what a preset would start, built from the same rules as the pipeline's own check.
// It starts nothing, writes nothing and changes no setting.
import { formatRoleOverride, getPreset } from "./presets.js";
import { preflightPreset } from "./preflight.js";

const ROUTE_FIELDS = ["agent", "model", "effort", "alibaba", "provider", "profile"];

function roleCount(role, workerLimit) {
  if (role === "worker") return { min: 0, max: workerLimit };
  return { min: role === "test-writer" ? 0 : 1, max: 1 };
}

/** `estimateRole` gives the estimated tokens that a helper in this role starts with. */
export function previewPresetRun(config, presetId, { overrides = {}, caller, commandExists, estimateRole } = {}) {
  const { preset, workerLimit, roles, blockers, warnings } = preflightPreset(config, presetId, overrides, { caller, commandExists });
  const resolved = preset ? getPreset(preset) : null;
  return {
    preset,
    label: resolved?.label ?? null,
    workerLimit,
    roles: roles.map((entry) => {
      const route = Object.fromEntries(ROUTE_FIELDS.filter((key) => entry[key] !== undefined).map((key) => [key, entry[key]]));
      const role = {
        role: entry.role,
        count: roleCount(entry.role, workerLimit),
        optional: entry.role === "test-writer",
        agent: entry.agent ?? null,
        model: entry.model ?? null,
        effort: entry.effort ?? null,
        route: formatRoleOverride(route) ?? entry.agent ?? "unknown route",
        access: entry.readOnly ? "read-only" : "can edit",
        available: entry.available,
        reasons: entry.reasons ?? [],
      };
      // A role without a usable agent has nothing to estimate.
      return { ...role, startTokens: estimateRole && config?.agents?.[role.agent] ? estimateRole(role) : null };
    }),
    order: (resolved?.stages ?? resolved?.roster ?? []).map((stage) => stage.id ?? stage.stage),
    maxPatchCycles: resolved?.maxPatchCycles ?? 0,
    blockers,
    warnings,
    willExecute: false,
  };
}

export function formatPresetPreview({ preset, label, workerLimit, roles, order, maxPatchCycles, blockers, warnings }) {
  const workers = `up to ${workerLimit} worker${workerLimit === 1 ? "" : "s"}`;
  const section = (title, items) => (items.length ? [title, ...items.map((item) => `- ${item}`)] : []);
  return [
    `Preset: ${label ?? preset ?? "unset"}`,
    ...section("Roles:", roles.map((role) => {
      const count = role.role === "worker" ? workers : role.optional ? "optional" : "1";
      const state = role.available ? "available" : `unavailable: ${role.reasons.join(" ")}`;
      const tokens = role.startTokens === null ? "" : `; starts with about ${role.startTokens} tokens of notes and skills`;
      return `${role.role} (${count}): ${role.route}, ${role.access}, ${state}${tokens}`;
    })),
    `Order: ${order.join(" -> ") || "(none)"}`,
    `Most patch cycles: ${maxPatchCycles}`,
    ...section("Blockers:", blockers),
    ...section("Warnings:", warnings),
    "Nothing was started; this is only a preview.",
  ].join("\n");
}
