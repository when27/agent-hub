// Antigravity takes per-session settings from a JSON file (agy --settings). The templates in agy/
// use {home} and {hubRoot} so the repo stays machine-independent; this expands them into a file
// under local/agy/ named by its content hash, so concurrent calls never see a half-written file.
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agyDenyRules } from "./delegation/action-gates.js";

const TEMPLATES = new Set(["edit", "read-only"]);

// agy grants take absolute paths; forward slashes work on Windows (verified live).
function slashes(path) {
  return path.replaceAll("\\", "/").replace(/\/+$/, "");
}

/** The template with every {home} and {hubRoot} in its strings replaced. */
export function expandAgySettings(template, { home = homedir(), hubRoot }) {
  const values = { home: slashes(home), hubRoot: slashes(hubRoot) };
  return JSON.parse(JSON.stringify(template), (_key, value) =>
    typeof value === "string" ? value.replace(/\{(home|hubRoot)\}/g, (_match, name) => values[name]) : value);
}

/** Path of the expanded settings file for agy/<name>.settings.json, written on first use. `blocked`: see action-gates.js. */
export function agySettingsPath(name, { hubRoot, home, outDir = join(hubRoot, "local", "agy"), blocked = [] }) {
  if (!TEMPLATES.has(name)) throw new Error(`Unknown agy settings template "${name}".`);
  const template = JSON.parse(readFileSync(join(hubRoot, "agy", `${name}.settings.json`), "utf8"));
  if (blocked.length) template.permissions.deny.push(...agyDenyRules(blocked));
  const text = JSON.stringify(expandAgySettings(template, { home, hubRoot }), null, 2) + "\n";
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const path = join(outDir, `${name}-${hash}.json`);
  // Same content, same name: an existing file is already right, and agy may have it open.
  if (existsSync(path)) return path;
  mkdirSync(outDir, { recursive: true });
  // Write a unique temp file and rename it into place, so a reader never sees half a file.
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    // Another hub process won the race with the same content.
    if (!existsSync(path)) throw error;
  }
  return path;
}
