import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HUB_ROOT } from "./config.js";
import { pluginSkillFolders } from "./plugins/extensions.js";

// skills/core is inlined everywhere, including paid Gemini turns, so it must stay short.
// Every other folder is listed in the index by name and description, and its text is
// read only on request.
export const CORE = "core";
export const CORE_LIMIT = 2048;
export const DESCRIPTION_LIMIT = 180;
/** A skill, or one topic of a skill: "testing", "language-notes/rust". */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/;
const TOPICS = "topics";
const defaultRoot = join(HUB_ROOT, "skills");

function folders(root) {
  if (!lstatSync(root).isDirectory()) throw new Error("Expected a local skills directory.");
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9-]*$/.test(entry.name))
    .map(entry => entry.name).sort();
}

/** Skills of enabled plugins, only beside the hub's own ones. A plugin cannot replace a skill of the hub. */
function pluginSkills(root) {
  return root === defaultRoot ? pluginSkillFolders(process.env.AGENT_HUB_STATE_DIR || HUB_ROOT, { reserved: folders(root) }) : [];
}

function skillFolder(root, name) {
  const own = join(root, name);
  if (lstatSync(own, { throwIfNoEntry: false })) return own;
  return pluginSkills(root).find(skill => skill.name === name)?.folder ?? own;
}

/** Skills that appear in the index and can be loaded by name. Core is neither: it is always inlined. */
export function indexedSkills(root = defaultRoot) {
  return [...folders(root).filter(name => name !== CORE), ...pluginSkills(root).map(skill => skill.name)].sort();
}

/** Topics of a skill: Markdown files in its topics folder, each loaded alone as "skill/topic". */
export function skillTopics(name, root = defaultRoot) {
  const dir = join(skillFolder(root, name), TOPICS);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir).filter(file => /^[a-z0-9][a-z0-9-]*\.md$/.test(file)).map(file => file.slice(0, -3)).sort();
}

function readBody(path, file) {
  if (!lstatSync(path).isFile()) throw new Error("Expected a regular file: " + file);
  const body = readFileSync(path, "utf8").trim();
  if (!body) throw new Error("Empty skill file: " + file);
  return body;
}

/** The description.txt text, unshortened, or "" when it is missing, not a file or over 1 KiB. */
export function rawDescription(root, name) {
  const path = join(skillFolder(root, name), "description.txt");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size <= 1024 ? readFileSync(path, "utf8").trim().replace(/\s+/g, " ") : "";
}

// Descriptions are opt-in. Never use the body of an unloaded skill as metadata.
function describe(root, name) {
  const summary = rawDescription(root, name).slice(0, DESCRIPTION_LIMIT);
  // An undescribed skill stays visible, so a missing description never hides it.
  return "- " + name + ": " + (summary || "no description; load it to see what it covers.");
}

function markdown(root, name) {
  const dir = skillFolder(root, name);
  const files = readdirSync(dir)
    .filter(file => /\.md$/i.test(file) && !file.toLowerCase().endsWith(".new"))
    .sort();
  if (!files.length) throw new Error("No Markdown files in " + name);
  return files.map(file => ({ file, body: readBody(join(dir, file), file) }));
}

/** The always-on rules from skills/core, or "" when the folder is absent. Fails when over CORE_LIMIT. */
export function coreRules(root = defaultRoot) {
  if (!folders(root).includes(CORE)) return "";
  const text = markdown(root, CORE).map(part => part.body).join("\n\n");
  const size = Buffer.byteLength(text);
  if (size > CORE_LIMIT) {
    throw new Error(`skills/core is ${size} bytes, over the ${CORE_LIMIT}-byte limit. Move the rest into an indexed skill.`);
  }
  return text;
}

/** Core rules plus one line per other skill: what get_skills returns for {}. */
export function skillIndex(root = defaultRoot) {
  const core = coreRules(root);
  return [
    core && "Core rules (always apply):\n\n" + core,
    'Skill index. Load a skill\'s full text with get_skills {"names":["<name>"]} when its description matches your task:\n' +
      (indexedSkills(root).map(name => describe(root, name)).join("\n") || "- none"),
  ].filter(Boolean).join("\n\n");
}

/** Splits "skill" or "skill/topic" and checks both. Only names found under the hub pass, so a caller's path is never resolved. */
export function checkSkillName(wanted, known = indexedSkills(), root = defaultRoot) {
  const [name, topic] = SKILL_NAME.test(wanted) ? wanted.split("/") : [wanted];
  if (!known.includes(name)) {
    throw new Error(name === CORE ? "core is always included; it is not loaded by name." : "Missing or unknown skill: " + wanted);
  }
  const topics = skillTopics(name, root);
  if (topic !== undefined && !topics.includes(topic)) {
    throw new Error("Missing or unknown skill: " + wanted + (topics.length ? ". Topics of " + name + ": " + topics.join(", ") + "." : ""));
  }
  return { name, topic, topics };
}

export function readSkills(names, root = defaultRoot) {
  const known = indexedSkills(root);
  const parts = [];
  for (const wanted of new Set(names)) {
    const { name, topic, topics } = checkSkillName(wanted, known, root);
    if (topic !== undefined) {
      parts.push("## " + wanted + "\n" + readBody(join(skillFolder(root, name), TOPICS, topic + ".md"), topic + ".md"));
      continue;
    }
    for (const { file, body } of markdown(root, name)) parts.push("## " + name + "/" + file + "\n" + body);
    if (topics.length) parts.push("Topics, each loaded alone with get_skills: " + topics.map(item => name + "/" + item).join(", "));
  }
  return parts.join("\n\n");
}

/** The get_skills tool: no names gives the index, names give those skills' text. */
export function getSkills(names = [], root = defaultRoot) {
  return names?.length ? readSkills(names, root) : skillIndex(root);
}
