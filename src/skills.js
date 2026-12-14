import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HUB_ROOT } from "./config.js";

const required = "programming-principles";

// Descriptions are opt-in. Never use the body of an unselected skill as metadata.
function describe(root, name) {
  const path = join(root, name, "description.txt");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 1024) return name;
  const summary = readFileSync(path, "utf8").trim().replace(/\s+/g, " ").slice(0, 180);
  return summary ? name + " — " + summary : name;
}

// Only names discovered under the hub are selectable. Never resolve a caller's path.
export function getSkills(names = [], root = join(HUB_ROOT, "skills"), { optionalOnly = false } = {}) {
  if (!lstatSync(root).isDirectory()) throw new Error("Expected a local skills directory.");
  const folders = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]*$/.test(entry.name))
    .map(entry => entry.name).sort();
  const optional = folders.filter(name => name !== required);
  if (optionalOnly && (!names.length || names.includes(required))) {
    throw new Error("optional_only needs one or more optional skill names.");
  }
  const parts = optionalOnly ? [] : ["Required reading follows. Optional skills: " +
    (optional.map(name => describe(root, name)).join(", ") || "none")];
  for (const name of new Set(optionalOnly ? names : [required, ...names])) {
    if (!folders.includes(name)) throw new Error("Missing or unknown skill: " + name);
    const dir = join(root, name);
    const files = readdirSync(dir).filter(file => /\.md$/i.test(file)).sort();
    if (!files.length) throw new Error("No Markdown files in " + name);
    for (const file of files) {
      const path = join(dir, file);
      if (!lstatSync(path).isFile()) throw new Error("Expected a regular file: " + file);
      const body = readFileSync(path, "utf8").trim();
      if (!body) throw new Error("Empty skill file: " + file);
      parts.push("## " + name + "/" + file + "\n" + body);
    }
  }
  return parts.join("\n\n");
}
