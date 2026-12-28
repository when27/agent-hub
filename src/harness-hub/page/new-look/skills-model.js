// The rules of the Skills page, as plain data. The native window has the same ones in
// rust/crates/harness-hub-ui/src/new_look/skills/model.rs, compared through rust/fixtures/skills.json.
import { countOf, matchesQuery, usedText } from "./library-model.js";

export const SKILL_TEXT_LIMIT = 256 * 1024;
export const DESCRIPTION_MOST = 180;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const OWN_GROUP = "my";
const OWN_EMPTY = "Drop Markdown files anywhere on this page, or press New skill.";
/** File names that say nothing about what is in them. */
const PLAIN_NAMES = ["skill", "readme", "index"];

const byteLength = (text) => new TextEncoder().encode(text).length;

export function sizeText(bytes) {
  if (bytes < 1024) return countOf(bytes, "byte", "bytes");
  const tenths = Math.floor((bytes * 10 + 512) / 1024);
  const rest = tenths % 10;
  return `${Math.floor(tenths / 10)}${rest === 0 ? "" : `.${rest}`} KB`;
}

export function isUnsaved(draft) {
  return draft.isNew || draft.text !== draft.savedText || draft.description !== draft.savedDescription;
}

/**
 * The list beside the text: a folder for the user's own skills, one for Agent Hub and one for each plugin. `drafts` are
 * the texts that the user has opened. New ones stand first in the user's own folder.
 */
export function skillFolders({ groups, files, uses }, drafts, query) {
  const fresh = drafts.filter((draft) => draft.isNew);
  const unsaved = new Set(drafts.filter(isUnsaved).map((draft) => draft.key));
  return groups.map((group) => {
    const own = files.filter((file) => file.group === group.id);
    const rows = own.filter((file) => matchesQuery(query, [file.name, file.description])).map((file) => ({
      key: file.key,
      title: file.topic || (file.file === "SKILL.md" ? file.title : `${file.title}/${file.file}`),
      isTopic: file.topic !== "",
      count: uses.skills[file.name]?.total ?? 0,
      isUnsaved: unsaved.has(file.key),
    }));
    if (group.id === OWN_GROUP) {
      rows.unshift(...fresh.map((draft) => ({ key: draft.key, title: draft.name || "New skill", isTopic: false, count: 0, isUnsaved: true })));
    }
    const isEmpty = rows.length === 0 && query === "";
    return { id: group.id, title: group.title, empty: isEmpty && group.id === OWN_GROUP ? OWN_EMPTY : "", rows };
  }).filter((group) => group.rows.length > 0 || group.empty !== "");
}

/** The name within its folder: "release-notes" or "release-notes/german". Agents know a plugin's skill by a longer one. */
export function shortName(key) {
  const [, skill, , topicFile] = key.split("/");
  return topicFile ? `${skill}/${topicFile.slice(0, -".md".length)}` : skill;
}

/** The names an agent can ask for. The core rules are always there, so nobody asks for them. */
export function skillNames({ files }) {
  return files.filter((file) => !file.isCore && (file.topic !== "" || file.file === "SKILL.md")).map((file) => file.name);
}

/** What stands below the title of an open text. */
export function skillFacts(file, uses, nowMs) {
  const size = sizeText(file.bytes);
  if (file.isCore) return `Every agent always has these rules · ${size}`;
  const longer = file.name === shortName(file.key) ? "" : `Agents load it as ${file.name}`;
  return [longer, size, usedText(uses.skills[file.name], nowMs)].filter(Boolean).join(" · ");
}

export function isTopicName(name) {
  return name.includes("/");
}

/** Why the draft can't be saved, or "". `files` are all files that exist. */
export function draftProblem(draft, files) {
  if (draft.isNew) {
    const [skill, topic, ...rest] = draft.name.split("/");
    if (draft.name === "") return "Give it a name, such as release-notes.";
    if (rest.length > 0 || ![skill, topic ?? "x"].every((part) => NAME_PATTERN.test(part))) {
      return "Use small letters, digits and dashes for the name, at most 40.";
    }
    const own = files.filter((file) => file.group === OWN_GROUP).map((file) => shortName(file.key));
    if (own.includes(draft.name)) return "You already have a skill with this name.";
    if (topic !== undefined && !own.includes(skill)) return `Save a skill called ${skill} first. This is a topic of it.`;
  }
  if (draft.hasDescription) {
    const length = [...draft.description.trim()].length;
    if (length === 0) return "Say when agents should use it. They only see this line until they load the skill.";
    if (length > DESCRIPTION_MOST) return `The line about when to use it has ${length} characters. ${DESCRIPTION_MOST} fit.`;
  }
  if (draft.text.trim() === "") return "Write the text of the skill.";
  if (byteLength(draft.text) > SKILL_TEXT_LIMIT) return `The text is too long. ${sizeText(SKILL_TEXT_LIMIT)} fit.`;
  return "";
}

function toName(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
}

function unquote(value) {
  const quote = value[0];
  return value.length > 1 && (quote === '"' || quote === "'") && value.endsWith(quote) ? value.slice(1, -1) : value;
}

/** The lines between two "---" at the start, as other programs write them above their skills. */
function readHeader(lines) {
  const end = lines[0].trim() === "---" ? lines.findIndex((line, index) => index > 0 && line.trim() === "---") : -1;
  if (end < 0) return { header: new Map(), body: lines };
  const header = new Map();
  let open = "";
  for (const line of lines.slice(1, end)) {
    const found = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(line);
    if (found) {
      const value = found[2].trim();
      open = found[1].toLowerCase();
      header.set(open, [">", ">-", "|", "|-"].includes(value) ? "" : unquote(value));
    } else if (open && /^\s+\S/.test(line)) {
      header.set(open, `${header.get(open)} ${line.trim()}`.trim()); // a long value goes on in the next line
    }
  }
  return { header, body: lines.slice(end + 1) };
}

/** A dropped Markdown file as a new skill that isn't saved yet: the user reads it first. */
export function readDroppedFile(fileName, text) {
  const { header, body } = readHeader(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n"));
  const plain = fileName.replace(/\.[^.]*$/, "");
  const name = header.get("name") || (PLAIN_NAMES.includes(plain.toLowerCase()) ? "" : plain);
  const description = (header.get("description") ?? "").replace(/\s+/g, " ").trim();
  return { name: toName(name), description, text: `${body.join("\n").trim()}\n`.replace(/^\n$/, "") };
}

/** Which of the dropped files can become a skill, and a sentence about the others. */
export function sortDroppedFiles(files) {
  const isText = ({ name }) => /\.(md|markdown|txt)$/i.test(name);
  const good = files.filter((file) => isText(file) && file.size <= SKILL_TEXT_LIMIT);
  const left = files.length - good.length;
  if (left === 0) return { good, note: "" };
  const others = files.filter((file) => !good.includes(file));
  if (left === 1) {
    const [{ name }] = others;
    return { good, note: isText(others[0]) ? `${name} is too large for a skill. ${sizeText(SKILL_TEXT_LIMIT)} fit.` : `${name} is not a Markdown file.` };
  }
  return { good, note: `${left} files were left out: only Markdown files up to ${sizeText(SKILL_TEXT_LIMIT)} can be skills.` };
}
