// Made-up plugins for the Plugins page of the demos. The native window's demo has the same ones.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addPlugin, enablePlugin } from "../src/plugins/store.js";

const DEMO = JSON.parse(readFileSync(new URL("../rust/crates/harness-hub-ui/src/new_look/demo-plugins.json", import.meta.url), "utf8"));
export const DEMO_APP_PLUGINS = DEMO.apps;

/** Installs the hub's own ones in the made-up hub at `stateDir`. */
export async function makeDemoPlugins(stateDir) {
  for (const { id, title, description, state } of DEMO.hub) {
    const folder = join(stateDir, "made-up", id);
    const isLarge = state === "changed";
    const skills = isLarge ? ["guides", "notes"] : ["rules"];
    for (const skill of skills) {
      mkdirSync(join(folder, "skills", skill), { recursive: true });
      writeFileSync(join(folder, "skills", skill, "description.txt"), "Made up for the demo.\n");
      writeFileSync(join(folder, "skills", skill, "SKILL.md"), "# Made up\n\nFor the demo.\n");
    }
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({ version: 1, id, title, description: description || "Made up for the demo.", skills }));
    await addPlugin(stateDir, folder);
    if (state !== "off") await enablePlugin(stateDir, id);
    const copy = join(stateDir, "local", "plugins", id);
    if (state === "changed") appendFileSync(join(copy, "skills", "notes", "SKILL.md"), "One more line.\n");
    if (state === "broken") writeFileSync(join(copy, "plugin.json"), JSON.stringify({ version: 1, id, title, scripts: [] }));
  }
}
