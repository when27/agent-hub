// The skills that the Skills page of Harness Hub shows and changes. The hub's own ones are in its skills folder, the user's
// in the plugin "my" and others in their plugins. A file is only found by its key in the list made here, never by a path.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withMutex } from "../locks.js";
import { ID_PATTERN, MANIFEST_FILE, MAX_SKILLS, MAX_SKILL_DESCRIPTION_CHARS } from "../plugins/manifest.js";
import { editPlugin, listPlugins, pluginLockReason } from "../plugins/store.js";
import { CORE, CORE_LIMIT } from "../skills.js";
import { writeJsonFile, writeTextFile } from "./protocol.js";

export const MY_SKILLS = Object.freeze({
  id: "my",
  title: "My skills",
  description: "Skills that you added in Harness Hub.",
});
export const SKILL_TEXT_LIMIT = 256 * 1024;
const MAX_FILES = 500;
const DESCRIPTION_FILE_LIMIT = 4096;
const MAIN_FILE = "SKILL.md";
const FOLDER_NAME = /^[a-z0-9][a-z0-9-]*$/;
const TOPIC_FILE = /^[a-z0-9][a-z0-9-]*\.md$/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const CHANGED = "This skill was changed somewhere else since you opened it. Open it again to see the new text.";
const TOO_LONG = `The text is too long. ${SKILL_TEXT_LIMIT / 1024} KB fit.`;
const GONE = "This skill is gone.";

const isPage = (entry) => entry.isFile() && /\.md$/i.test(entry.name);
const toPlainText = (raw) => raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/** An error whose message is for the user. "CONFLICT" means that the file isn't what the user saw. */
function refusal(message, code = "REFUSED") {
  return Object.assign(new Error(message), { code });
}

/** The sorted names of what is wanted in a folder. A link is neither a file nor a folder here. */
function namesIn(folder, isWanted) {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter(isWanted).map(({ name }) => name).sort();
  } catch {
    return []; // no such folder
  }
}

/** The text of a file, or undefined when it is missing, a link or too large. */
function readText(path, limit = SKILL_TEXT_LIMIT) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= limit ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

const readDescription = (folder) => toPlainText(readText(join(folder, "description.txt"), DESCRIPTION_FILE_LIMIT) ?? "").trim();

/** What the user sees of a file, with a revision that tells later whether it is still the same. */
function readFile(folder, file) {
  const raw = readText(join(folder, file));
  if (raw === undefined) return undefined;
  const text = toPlainText(raw);
  const description = file === MAIN_FILE ? readDescription(folder) : "";
  const revision = createHash("sha256").update(`${text}\0${description}`).digest("hex").slice(0, 32);
  return { raw, text, description, revision };
}

/** The texts in the folder of a skill, its main one first. */
function textsIn(folder) {
  const pages = namesIn(folder, isPage);
  const topics = namesIn(folder, (entry) => entry.isDirectory() && entry.name === "topics")
    .flatMap((name) => namesIn(join(folder, name), (entry) => entry.isFile() && TOPIC_FILE.test(entry.name)));
  return [
    ...pages.filter((name) => name === MAIN_FILE),
    ...pages.filter((name) => name !== MAIN_FILE),
    ...topics.map((name) => `topics/${name}`),
  ];
}

/** The files of one skill. `shown` is what the window gets. */
function filesOfSkill({ group, plugin, skill, folder }) {
  return textsIn(folder).map((file) => {
    const topic = file.startsWith("topics/") ? file.slice("topics/".length, -".md".length) : "";
    const isMain = file === MAIN_FILE;
    const name = plugin ? `${plugin.id}-${skill}` : skill;
    return {
      folder, skill, plugin,
      shown: {
        key: `${group}/${skill}/${file}`,
        group,
        name: topic ? `${name}/${topic}` : name,
        title: topic || (isMain ? skill : file.slice(0, -".md".length)),
        topic,
        file,
        description: isMain ? readDescription(folder) : "",
        bytes: lstatSync(join(folder, file), { throwIfNoEntry: false })?.size ?? 0,
        isCore: !plugin && skill === CORE,
        canRemove: plugin?.id === MY_SKILLS.id && plugin.locked === "",
      },
    };
  });
}

function scan({ stateDir, skillsRoot }) {
  const plugins = listPlugins(stateDir).map((entry) => ({
    id: entry.id, title: entry.title || entry.id, description: entry.description,
    locked: pluginLockReason(entry), skills: entry.plugin?.skills ?? [],
  }));
  const mine = plugins.filter(({ id }) => id === MY_SKILLS.id);
  const others = plugins.filter(({ id, skills }) => id !== MY_SKILLS.id && skills.length > 0)
    .sort((left, right) => compare(left.title.toLowerCase(), right.title.toLowerCase()) || compare(left.id, right.id));
  const filesOfPlugin = (plugin, group) => plugin.skills.toSorted((left, right) => compare(left.name, right.name))
    .flatMap(({ name, folder }) => filesOfSkill({ group, plugin, skill: name, folder }));

  return {
    groups: [
      { ...MY_SKILLS, canAdd: true, locked: mine[0]?.locked ?? "" },
      { id: "hub", title: "Agent Hub", description: "Skills that come with Agent Hub.", canAdd: false, locked: "" },
      ...others.map(({ id, title, description, locked }) => ({ id: `plugin:${id}`, title, description, canAdd: false, locked })),
    ],
    files: [
      ...mine.flatMap((plugin) => filesOfPlugin(plugin, plugin.id)),
      ...namesIn(skillsRoot, (entry) => entry.isDirectory() && FOLDER_NAME.test(entry.name))
        .flatMap((skill) => filesOfSkill({ group: "hub", skill, folder: join(skillsRoot, skill) })),
      ...others.flatMap((plugin) => filesOfPlugin(plugin, `plugin:${plugin.id}`)),
    ].slice(0, MAX_FILES),
  };
}

function findFile(places, key) {
  return scan(places).files.find(({ shown }) => shown.key === key);
}

/** Every folder and file on the page. `places` is `{ stateDir, skillsRoot }`. */
export function listSkillFiles(places) {
  const { groups, files } = scan(places);
  return { groups, files: files.map(({ shown }) => shown) };
}

/** One text by its key, or undefined. */
export function readSkillFile(places, key) {
  const file = findFile(places, key);
  const found = file && readFile(file.folder, file.shown.file);
  return found && { key, text: found.text, description: found.description, revision: found.revision };
}

/** Why something can't be saved, or "". Without `name` it's an existing file, and without `description` it needs none. */
export function skillProblem({ name, description, text }) {
  if (name !== undefined) {
    const parts = name.split("/");
    if (parts.length > 2 || !parts.every((part) => ID_PATTERN.test(part))) {
      return "Use small letters, digits and dashes for the name, at most 40.";
    }
    const reserved = parts.find((part) => WINDOWS_DEVICE.test(part));
    if (reserved) return `Windows can't have files called ${reserved}. Choose another name.`;
  }
  if (description !== undefined) {
    const length = [...description.trim()].length;
    if (length === 0 || length > MAX_SKILL_DESCRIPTION_CHARS || CONTROL.test(description)) {
      return `Say in one line of at most ${MAX_SKILL_DESCRIPTION_CHARS} characters when agents should use it.`;
    }
  }
  if (text.trim() === "") return "Write the text of the skill.";
  if (CONTROL.test(text.replace(/[\t\n]/g, ""))) return "The text has control characters in it. Is it really a text file?";
  return Buffer.byteLength(text) > SKILL_TEXT_LIMIT ? TOO_LONG : "";
}

function changeManifest(plugin, change) {
  const file = join(plugin, MANIFEST_FILE);
  const manifest = JSON.parse(toPlainText(readFileSync(file, "utf8")));
  writeJsonFile(file, { ...manifest, skills: change(manifest.skills ?? []) });
}

function addSkill(plugin, { skill, topic, description, text }) {
  const folder = join(plugin, "skills", skill);
  const file = topic === undefined ? join(folder, MAIN_FILE) : join(folder, "topics", `${topic}.md`);
  if (existsSync(file)) throw refusal("You already have a skill with this name.");
  if (topic !== undefined && !existsSync(folder)) throw refusal(`Save a skill called ${skill} first. This is a topic of it.`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (topic !== undefined) return;
  writeFileSync(join(folder, "description.txt"), `${description.trim()}\n`);
  changeManifest(plugin, (skills) => {
    if (skills.length >= MAX_SKILLS) throw refusal(`You can have at most ${MAX_SKILLS} skills of your own.`);
    return [...skills, skill];
  });
}

/** Core is in every chat, so all its files together have to stay small. */
function checkCoreSize(folder, file, text) {
  const texts = namesIn(folder, isPage).map((name) => (name === file ? text : readText(join(folder, name)) ?? "").trim());
  const over = Buffer.byteLength(texts.join("\n\n")) - CORE_LIMIT;
  if (over > 0) throw refusal(`The core rules would be ${over} ${over === 1 ? "byte" : "bytes"} over their limit of ${CORE_LIMIT} bytes.`);
}

function changeFile(folder, { file, isCore }, { description, text, revision }) {
  const old = readFile(folder, file);
  if (old?.revision !== revision) throw refusal(CHANGED, "CONFLICT");
  if (text !== old.text) {
    const styled = old.raw.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
    if (Buffer.byteLength(styled) > SKILL_TEXT_LIMIT) throw refusal(TOO_LONG);
    if (isCore) checkCoreSize(folder, file, styled);
    writeTextFile(join(folder, file), styled);
  }
  if (description === undefined || description.trim() === old.description) return;
  try {
    writeTextFile(join(folder, "description.txt"), `${description.trim()}\n`);
  } catch (error) {
    writeTextFile(join(folder, file), old.raw); // both or none
    throw error;
  }
}

/**
 * Saves a text and says its key. An empty key adds a skill, or with a name like "notes/german" a topic, to the user's own.
 * What the user has to know is thrown, see `refusal`.
 */
export async function saveSkillFile(places, { key, name, description, text: typed, revision }) {
  const text = toPlainText(typed);
  const check = (parts) => {
    const problem = skillProblem({ ...parts, text });
    if (problem) throw refusal(problem);
  };
  if (key === "") {
    const [skill, topic] = name.split("/");
    check({ name, description: topic === undefined ? description : undefined });
    await editPlugin(places.stateDir, MY_SKILLS.id, (copy) => addSkill(copy, { skill, topic, description, text }), { create: MY_SKILLS });
    return { key: `${MY_SKILLS.id}/${skill}/${topic === undefined ? MAIN_FILE : `topics/${topic}.md`}` };
  }
  const found = findFile(places, key);
  if (!found) throw refusal(GONE);
  const { folder, skill, plugin, shown } = found;
  const change = { description: shown.file === MAIN_FILE && !shown.isCore ? description : undefined, text, revision };
  check({ description: change.description });
  if (plugin) await editPlugin(places.stateDir, plugin.id, (copy) => changeFile(join(copy, "skills", skill), shown, change));
  else await withMutex(join(places.stateDir, "locks"), () => changeFile(folder, shown, change));
  return { key };
}

/** Removes one of the user's own files. A skill that has other files stays until they are gone, so none goes unseen. */
export async function removeSkillFile(places, { key, revision }) {
  const found = findFile(places, key);
  if (!found) throw refusal(GONE);
  const { skill, plugin, shown } = found;
  if (plugin?.id !== MY_SKILLS.id) throw refusal("Only skills that you added in Harness Hub can be removed.");
  await editPlugin(places.stateDir, plugin.id, (copy) => {
    const folder = join(copy, "skills", skill);
    if (readFile(folder, shown.file)?.revision !== revision) throw refusal(CHANGED, "CONFLICT");
    if (shown.file !== MAIN_FILE) return rmSync(join(folder, shown.file));
    const others = textsIn(folder).filter((file) => file !== MAIN_FILE);
    if (others.length > 0) throw refusal(`Remove what belongs to it first: ${others.join(", ")}.`);
    rmSync(folder, { recursive: true });
    changeManifest(copy, (skills) => skills.filter((name) => name !== skill));
  });
  return { key };
}
