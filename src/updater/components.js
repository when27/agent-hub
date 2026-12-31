import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { read } from "./transaction.js";
import { root } from "./platform.js";

export function discover(folder = join(root, "src", "updater", "components")) {
  const ids = new Set();
  const result = [];
  for (const dir of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const file = join(folder, dir.name, "manifest.json");
    if (!fs.existsSync(file)) continue;
    const spec = JSON.parse(read(file));
    if (
      !/^[a-z][a-z0-9-]*$/.test(spec.id) ||
      spec.id !== dir.name ||
      ids.has(spec.id) ||
      !Number.isSafeInteger(spec.version) ||
      spec.version < 1 ||
      !Number.isSafeInteger(spec.order)
    )
      throw new Error("Invalid component manifest " + dir.name);
    ids.add(spec.id);
    result.push({ ...spec, url: pathToFileURL(join(folder, dir.name, "index.js")).href });
  }
  return result.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}
export async function reconcile(ctx, tx) {
  const components = discover();
  if (ctx.component && !components.some((c) => c.id === ctx.component)) throw new Error("Unknown component.");
  const changes = new Map();
  ctx.tasks = [];
  ctx.task = (id, label, apply) => ctx.tasks.push({ id, label, apply });
  ctx.edit = (file, id, label, transform) => {
    if (!ctx.only && !ctx.uninstall && ctx.action !== "install" && ctx.state.disabled?.includes(id)) return;
    const before = read(file);
    const next = transform(before ?? "");
    if (typeof next !== "string") throw new Error("Expected text from " + id);
    if (next === (before ?? "")) return;
    if (changes.has(file)) throw new Error("Conflicting changes to " + label);
    changes.set(file, { before, next });
    ctx.task(id, label, (transaction) => transaction.write(file, before, next));
    ctx.restarts.add(id);
  };
  for (const spec of components) {
    if (ctx.component && ctx.component !== spec.id) continue;
    const mod = await import(spec.url);
    const old = ctx.previous.components?.[spec.id] ?? 0;
    if (old > spec.version) throw new Error("Newer installed component: " + spec.id);
    if (ctx.uninstall) {
      if (ctx.only && spec.id !== "skills") continue;
      if (mod.uninstall) await mod.uninstall(ctx);
      if (!ctx.only) delete ctx.state.components[spec.id];
    } else {
      for (let v = old + 1; v <= spec.version; v++) await mod.migrations?.[v]?.(ctx);
      await mod.plan(ctx);
      ctx.state.components[spec.id] = spec.version;
    }
  }
  if (!ctx.component && !ctx.uninstall) {
    ctx.progress?.("Starting the hub once to check it…");
    const { probe } = await import("./probe.js");
    await probe(ctx);
  }
  for (const task of ctx.tasks) {
    ctx.report(task.id, task.label, ctx.preview ? "planned" : "applying");
    if (!ctx.preview) await task.apply(tx);
  }
  if (!ctx.preview)
    for (const [file, { next }] of changes)
      if (read(file) !== next) throw new Error("Post-write verification failed.");
  ctx.report("manager", ctx.tasks.length + " change(s) " + (ctx.preview ? "planned" : "applied"));
}
