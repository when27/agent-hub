// A plugin is a folder with plugin.json and data files only. Nothing in it is ever imported or
// executed, so every file is checked and the folder gets a SHA-256 over its paths and contents.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { ROLES, isPlainObject } from "../harness-hub/protocol.js";
import { parsePortablePreset } from "../pipeline/portable.js";
import { displayKey, exceedsCharacters, layoutError } from "./layout.js";

export const PLUGIN_VERSION = 1;
export const MANIFEST_FILE = "plugin.json";
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_PLUGIN_FILES = 200;
export const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_DEPTH = 4;
export const MAX_PLUGIN_FOLDERS = 200;
export const MAX_LIST_ITEMS = 20;
export const MAX_SKILLS = 50;
export const MAX_DESCRIPTION_CHARS = 300;
export const MAX_SKILL_DESCRIPTION_CHARS = 180;
export const MAX_ROLE_INSTRUCTIONS_CHARS = 2000;
export const MAX_TITLE_CHARS = 200;
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

const MANIFEST_KEYS = Object.freeze([
  "version", "id", "title", "description", "skills", "roles", "parsers", "presets",
]);
const ROLE_KEYS = Object.freeze(["id", "title", "base", "instructions"]);
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const MULTILINE_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function singleLineProblem(value, { label, max, required = true }) {
  if (typeof value !== "string") return `${label} must be a string.`;
  if (required && value.trim() === "") return `${label} must not be empty.`;
  if (CONTROL_PATTERN.test(value)) return `${label} must not contain control characters.`;
  if (max !== undefined && exceedsCharacters(value.trim(), max)) return `${label} must be at most ${max} characters.`;
  return undefined;
}

function multilineProblem(value, { label, max, required = true }) {
  if (typeof value !== "string") return `${label} must be a string.`;
  if (required && value.trim() === "") return `${label} must not be empty.`;
  if (MULTILINE_CONTROL_PATTERN.test(value)) {
    return `${label} must not contain control characters other than line breaks and tabs.`;
  }
  if (max !== undefined && exceedsCharacters(value, max)) return `${label} must be at most ${max} characters.`;
  return undefined;
}

function idProblem(value, label) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    return `${label} must use 1 to 40 lowercase letters, digits and dashes, starting with a letter or digit.`;
  }
  return undefined;
}

function nameList(raw, label, problems, max = MAX_LIST_ITEMS) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`plugin.json ${label} must be a list of names.`);
    return [];
  }
  if (raw.length > max) {
    problems.push(`plugin.json ${label} can have at most ${max} entries.`);
    return [];
  }
  const seen = new Set();
  for (const value of raw) {
    const problem = idProblem(value, `plugin.json ${label} entry`);
    if (problem) {
      problems.push(problem);
      continue;
    }
    if (seen.has(value)) problems.push(`plugin.json ${label} repeats ${JSON.stringify(value)}.`);
    seen.add(value);
  }
  return raw;
}

function roleList(raw, problems) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push("plugin.json roles must be a list of role objects.");
    return [];
  }
  if (raw.length > MAX_LIST_ITEMS) {
    problems.push(`plugin.json roles can have at most ${MAX_LIST_ITEMS} entries.`);
    return [];
  }
  const seen = new Set();
  const roles = [];
  raw.forEach((entry, index) => {
    const label = `plugin.json roles[${index}]`;
    if (!isPlainObject(entry)) {
      problems.push(`${label} must be a plain object.`);
      return;
    }
    const unknown = Object.keys(entry).find((key) => !ROLE_KEYS.includes(key));
    if (unknown !== undefined) {
      problems.push(`${label} has unknown key ${displayKey(unknown)}. Allowed keys: ${ROLE_KEYS.join(", ")}.`);
      return;
    }
    let valid = true;
    for (const key of ROLE_KEYS) {
      if (!Object.hasOwn(entry, key)) {
        problems.push(`${label} is missing required field ${JSON.stringify(key)}.`);
        valid = false;
      }
    }
    if (!valid) return;
    const idText = idProblem(entry.id, `${label} id`);
    if (idText) {
      problems.push(idText);
      valid = false;
    } else if (seen.has(entry.id)) {
      problems.push(`${label} repeats the role id ${JSON.stringify(entry.id)}.`);
      valid = false;
    }
    const titleProblem = singleLineProblem(entry.title, { label: `${label} title`, max: MAX_TITLE_CHARS });
    if (titleProblem) {
      problems.push(titleProblem);
      valid = false;
    }
    if (typeof entry.base !== "string" || !ROLES.includes(entry.base)) {
      problems.push(`${label} base must be one of: ${ROLES.join(", ")}.`);
      valid = false;
    }
    const instructionProblem = multilineProblem(entry.instructions, {
      label: `${label} instructions`, max: MAX_ROLE_INSTRUCTIONS_CHARS,
    });
    if (instructionProblem) {
      problems.push(instructionProblem);
      valid = false;
    }
    if (!valid) return;
    seen.add(entry.id);
    roles.push({
      id: entry.id,
      title: entry.title.trim(),
      base: entry.base,
      instructions: entry.instructions,
    });
  });
  return roles;
}

function walkPluginFolder(root) {
  const files = [];
  const folders = [];
  let totalBytes = 0;
  const visit = (directory, depth) => {
    const entries = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      const relPath = relative(root, fullPath).split(sep).join("/");
      const parts = relPath.split("/");
      if (parts.length > MAX_PLUGIN_DEPTH) {
        throw new Error(`Plugin folder is nested deeper than ${MAX_PLUGIN_DEPTH} levels (${relPath}).`);
      }
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Plugin folder must not contain links or junctions (${relPath}).`);
      }
      if (stat.isDirectory()) {
        folders.push(relPath);
        if (folders.length > MAX_PLUGIN_FOLDERS) {
          throw new Error(`Plugin folder can have at most ${MAX_PLUGIN_FOLDERS} folders.`);
        }
        visit(fullPath, depth + 1);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`Plugin folder contains a file type that is not allowed (${relPath}).`);
      }
      const lower = entry.name.toLowerCase();
      const allowed = lower.endsWith(".json") || lower.endsWith(".md") || lower.endsWith(".txt") || entry.name === "LICENSE";
      if (!allowed) {
        throw new Error(`Plugin folder has a file that is not allowed (${relPath}). Only .json, .md and .txt files and LICENSE are allowed.`);
      }
      if (files.length + 1 > MAX_PLUGIN_FILES) {
        throw new Error(`Plugin folder can have at most ${MAX_PLUGIN_FILES} files.`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_PLUGIN_BYTES) {
        throw new Error(`Plugin folder is larger than ${MAX_PLUGIN_BYTES} bytes.`);
      }
      files.push({ relPath, fullPath, size: stat.size });
    }
  };
  visit(root, 0);
  files.sort((left, right) => (left.relPath < right.relPath ? -1 : left.relPath > right.relPath ? 1 : 0));
  return files;
}

/** The bytes of a listed file, read once, so what was checked is also what goes into the hash. */
function bytesOf(file) {
  return (file.bytes ??= readFileSync(file.fullPath));
}

function readTextFile(file, label) {
  try {
    const raw = bytesOf(file).toString("utf8");
    return { text: raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw };
  } catch {
    return { error: `${label} could not be read.` };
  }
}

function readSkill(root, name, files) {
  const folder = join(root, "skills", name);
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (stat === undefined) return { error: `Listed skill "${name}" is missing (expected skills/${name}/).` };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { error: `Skill "${name}" must be a folder, not a link or a file.` };
  }
  const prefix = `skills/${name}/`;
  const description = files.find((file) => file.relPath === `${prefix}description.txt`);
  if (description === undefined) return { error: `Skill "${name}" is missing description.txt.` };
  if (description.size > 4096) return { error: `Skill "${name}" description.txt is too large.` };
  const descriptionRead = readTextFile(description, `Skill "${name}" description.txt`);
  if (descriptionRead.error) return { error: descriptionRead.error };
  const text = descriptionRead.text.trim();
  if (text === "") return { error: `Skill "${name}" description.txt must not be empty.` };
  if (CONTROL_PATTERN.test(text)) return { error: `Skill "${name}" description.txt must not contain control characters.` };
  if (exceedsCharacters(text, MAX_SKILL_DESCRIPTION_CHARS)) {
    return { error: `Skill "${name}" description.txt must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters.` };
  }
  const markdown = files.filter((file) => {
    if (!file.relPath.startsWith(prefix)) return false;
    const rest = file.relPath.slice(prefix.length);
    return !rest.includes("/") && rest.toLowerCase().endsWith(".md");
  });
  if (markdown.length === 0) return { error: `Skill "${name}" needs at least one .md file.` };
  for (const file of markdown) {
    const read = readTextFile(file, `Skill "${name}" Markdown file`);
    if (read.error) return { error: read.error };
    if (read.text.trim() === "") return { error: `Skill "${name}" has an empty Markdown file.` };
  }
  return { skill: { name, folder } };
}

function readParser(name, files) {
  const relPath = `parsers/${name}.json`;
  const file = files.find((entry) => entry.relPath === relPath);
  if (file === undefined) return { error: `Listed parser "${name}" is missing (expected ${relPath}).` };
  if (file.size > 64 * 1024) return { error: `Parser "${name}" is larger than its 64 KiB limit.` };
  const read = readTextFile(file, `Parser "${name}"`);
  if (read.error) return { error: read.error };
  const problem = layoutError(read.text);
  if (problem) return { error: `Parser "${name}" is invalid: ${problem}` };
  let layout;
  try {
    layout = JSON.parse(read.text);
  } catch {
    return { error: `Parser "${name}" must be valid JSON object text.` };
  }
  return { parser: layout };
}

function readPreset(name, files) {
  const relPath = `presets/${name}.json`;
  const file = files.find((entry) => entry.relPath === relPath);
  if (file === undefined) return { error: `Listed preset "${name}" is missing (expected ${relPath}).` };
  const read = readTextFile(file, `Preset "${name}"`);
  if (read.error) return { error: read.error };
  const parsed = parsePortablePreset(read.text);
  if (!parsed.ok) return { error: `Preset "${name}" is invalid: ${parsed.error}` };
  return { preset: { name, document: parsed.document } };
}

function hashFiles(files) {
  const hash = createHash("sha256");
  for (const file of files) {
    const content = bytesOf(file);
    hash.update(file.relPath, "utf8");
    hash.update("\0");
    hash.update(String(content.length), "utf8");
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Check a plugin folder and read its manifest, skills, roles, parsers and presets.
 * Never throws: returns { ok: true, plugin } or { ok: false, error }.
 */
export function readPlugin(folder) {
  try {
    if (typeof folder !== "string" || folder === "") return { ok: false, error: "Plugin folder must be a path." };
    const root = resolve(folder);
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (rootStat === undefined) return { ok: false, error: "Plugin folder does not exist." };
    if (rootStat.isSymbolicLink()) {
      return { ok: false, error: "Plugin folder must not be a link or junction." };
    }
    if (!rootStat.isDirectory()) return { ok: false, error: "Plugin folder is not a directory." };

    const files = walkPluginFolder(root);
    const manifestFile = files.find((file) => file.relPath === MANIFEST_FILE);
    if (manifestFile === undefined) return { ok: false, error: "Plugin folder is missing plugin.json." };
    if (manifestFile.size > MAX_MANIFEST_BYTES) {
      return { ok: false, error: `plugin.json is larger than ${MAX_MANIFEST_BYTES} bytes.` };
    }
    const manifestRead = readTextFile(manifestFile, "plugin.json");
    if (manifestRead.error) return { ok: false, error: manifestRead.error };
    let manifest;
    try {
      manifest = JSON.parse(manifestRead.text);
    } catch {
      return { ok: false, error: "plugin.json must be valid JSON object text." };
    }
    if (!isPlainObject(manifest)) return { ok: false, error: "plugin.json must be a plain JSON object." };
    const unknown = Object.keys(manifest).find((key) => !MANIFEST_KEYS.includes(key));
    if (unknown !== undefined) {
      return {
        ok: false,
        error: `plugin.json has unknown key ${displayKey(unknown)}. Allowed keys: ${MANIFEST_KEYS.join(", ")}.`,
      };
    }
    for (const key of ["version", "id", "title", "description"]) {
      if (!Object.hasOwn(manifest, key)) return { ok: false, error: `plugin.json is missing required field ${JSON.stringify(key)}.` };
    }
    if (manifest.version !== PLUGIN_VERSION) {
      return { ok: false, error: `plugin.json version must be exactly ${PLUGIN_VERSION}.` };
    }
    const idError = idProblem(manifest.id, "plugin.json id");
    if (idError) return { ok: false, error: idError };
    const titleError = singleLineProblem(manifest.title, { label: "plugin.json title", max: MAX_TITLE_CHARS });
    if (titleError) return { ok: false, error: titleError };
    const descriptionError = singleLineProblem(manifest.description, {
      label: "plugin.json description", max: MAX_DESCRIPTION_CHARS,
    });
    if (descriptionError) return { ok: false, error: descriptionError };

    const problems = [];
    const skillNames = nameList(manifest.skills, "skills", problems, MAX_SKILLS);
    const parserNames = nameList(manifest.parsers, "parsers", problems);
    const presetNames = nameList(manifest.presets, "presets", problems);
    const roles = roleList(manifest.roles, problems);
    if (problems.length > 0) return { ok: false, error: problems[0] };

    // Markdown files anywhere in the plugin are untrusted text too.
    for (const file of files) {
      if (!file.relPath.toLowerCase().endsWith(".md")) continue;
      const read = readTextFile(file, `Markdown file ${file.relPath}`);
      if (read.error) return { ok: false, error: read.error };
      if (MULTILINE_CONTROL_PATTERN.test(read.text)) {
        return {
          ok: false,
          error: `Markdown file ${file.relPath} must not contain control characters other than line breaks and tabs.`,
        };
      }
    }
    for (const file of files) {
      if (!file.relPath.toLowerCase().endsWith(".txt")) continue;
      const read = readTextFile(file, `Text file ${file.relPath}`);
      if (read.error) return { ok: false, error: read.error };
      if (CONTROL_PATTERN.test(read.text.trim())) {
        return { ok: false, error: `Text file ${file.relPath} must not contain control characters.` };
      }
    }

    const skills = [];
    for (const name of skillNames) {
      const result = readSkill(root, name, files);
      if (result.error) return { ok: false, error: result.error };
      skills.push(result.skill);
    }

    const parsers = [];
    const layoutIds = new Set();
    for (const name of parserNames) {
      const result = readParser(name, files);
      if (result.error) return { ok: false, error: result.error };
      if (layoutIds.has(result.parser.id)) {
        return { ok: false, error: `Parser "${name}" repeats the layout id ${JSON.stringify(result.parser.id)}.` };
      }
      layoutIds.add(result.parser.id);
      parsers.push(result.parser);
    }

    const presets = [];
    for (const name of presetNames) {
      const result = readPreset(name, files);
      if (result.error) return { ok: false, error: result.error };
      presets.push(result.preset);
    }

    const hash = hashFiles(files);
    return {
      ok: true,
      plugin: {
        id: manifest.id,
        title: manifest.title.trim(),
        description: manifest.description.trim(),
        folder: root,
        hash,
        skills,
        roles,
        parsers,
        presets,
      },
    };
  } catch (error) {
    return { ok: false, error: error?.message || "Plugin folder could not be read." };
  }
}
