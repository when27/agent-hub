import { discoverManifests, planHarnesses } from "../../harnesses/index.js";
import { pointer } from "../../pointer.js";
import { skillContext, largeIndexGuide } from "../../../skill-context.js";
import { hookOutput } from "../../../skill-hooks.js";
import { apply } from "../../../../dsh/skills.js";
import { commandExists } from "../../../config.js";

export async function plan(ctx) {
  const explicit = ctx.only || ctx.action === "install" || ctx.uninstall;
  const { manifests } = await discoverManifests();
  const available = new Set(manifests.map((item) => item.id));
  const exclude = explicit ? [] : (ctx.state.disabled ?? []).filter((id) => available.has(id));
  const selection =
    explicit || !ctx.state.selected
      ? [ctx.only]
      : ctx.state.selected.filter((id) => available.has(id) && !exclude.includes(id));
  const harnesses = [];
  const detect = ctx.commandExists ?? commandExists;
  const reportedNoClients = new Set();
  const reportHarness = (id, message, status) => {
    if (status === undefined && /^skipped: .* is not installed$/.test(message)) return;
    if (id === "clients" && status === "warning") {
      if (reportedNoClients.has(message)) return;
      reportedNoClients.add(message);
    }
    ctx.report?.(id, message, status);
  };
  for (const only of selection)
    harnesses.push(
      ...(await planHarnesses({
        ...ctx,
        only,
        pointer,
        exclude,
        commandExists: detect,
        skillsOnly: ctx.component === "skills",
        report: reportHarness,
      })),
    );
  if (ctx.only && !harnesses.some((h) => h.id === ctx.only)) throw new Error("Unknown harness.");
  for (const h of harnesses) {
    if (exclude.includes(h.id)) continue;
    if (ctx.uninstall) delete ctx.state.harnesses[h.id];
    else if (h.installed) {
      const old = ctx.previous.harnesses?.[h.id];
      if (old !== undefined && old !== h.version) ctx.report(h.id, "Adapter " + old + " → " + h.version);
      ctx.state.harnesses[h.id] = h.version;
    }
    ctx.report(h.id, h.installed ? "Detected" : "Not installed");
  }
  if (!ctx.component) {
    const disabled = new Set(ctx.state.disabled || []);
    if (ctx.only) {
      if (ctx.uninstall) disabled.add(ctx.only);
      else disabled.delete(ctx.only);
      if (!ctx.previous.version && !ctx.uninstall) ctx.state.selected = [ctx.only];
      else if (ctx.state.selected && !ctx.uninstall && !ctx.state.selected.includes(ctx.only))
        ctx.state.selected.push(ctx.only);
    } else if (ctx.action === "install" || ctx.uninstall) {
      delete ctx.state.selected;
      disabled.clear();
      if (ctx.uninstall) for (const h of harnesses) disabled.add(h.id);
    }
    ctx.state.disabled = [...disabled];
  }
  if (ctx.uninstall) return;
  const outputs = ["startup", "resume", "compact"].map(
    (source) => hookOutput({ hook_event_name: "SessionStart", source }).hookSpecificOutput?.additionalContext,
  );
  outputs.push(hookOutput({ hookEventName: "SessionStart" }).injectSteps?.[0]?.systemMessage.systemMessage);
  let provider;
  apply({
    systemPrompt: {
      context(entry) {
        provider = entry;
      },
    },
  });
  outputs.push(provider.text());
  if (
    !provider.required ||
    outputs.some((text) => !text?.includes(largeIndexGuide)) ||
    !skillContext("startup").includes("hybrid_search")
  )
    throw new Error("Lifecycle context self-test failed. Use a full client outside a delegated session.");
  ctx.report("skills", "Skill catalog and context providers verified");
}
export const uninstall = plan;
export const migrations = {
  2(ctx) {
    // Old installations did not record per-client versions. Seed the inventory
    // before the normal reconciliation reads the installed clients.
    ctx.state.harnesses ??= {};
    if (ctx.previous.components?.skills === 1) ctx.report("skills", "Migrating legacy client registrations");
  },
};
