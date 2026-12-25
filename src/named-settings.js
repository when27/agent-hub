// Settings files in <stateDir>/local that hold named entries: { "version": 1, "<kind>": { "NAME": { ... } } }.
// Bad entries are left out with a problem; a broken file is reported and never overwritten.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject, writeJsonFile } from "./harness-hub/protocol.js";
import { withMutex } from "./locks.js";

const VERSION = 1;

function label(name) {
  return String(name).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 60);
}

/** `kind` is the plural key in the file, `one` its singular; `entryError(name, entry)` says what is wrong with an entry. */
export function createNamedSettings({ kind, one, max, maxBytes, entryError }) {
  const title = kind[0].toUpperCase() + kind.slice(1);
  const pathOf = (stateDir) => join(stateDir, "local", `${kind}.json`);

  function shapeError(raw) {
    if (!isPlainObject(raw)) return `${title} settings file must contain a JSON object.`;
    const unknown = Object.keys(raw).find((key) => key !== "version" && key !== kind);
    if (unknown !== undefined) return `${title} settings file has an unknown top-level setting "${label(unknown)}".`;
    if (raw.version !== VERSION) return `${title} settings file must have version ${VERSION}.`;
    if (!isPlainObject(raw[kind])) return `${title} settings file needs a ${kind} object.`;
    if (Object.keys(raw[kind]).length > max) return `${title} settings file has more than ${max} ${kind}.`;
    return undefined;
  }

  /** `{ entries }` as they stand in the file, or `{ broken }` with the reason. */
  function load(stateDir) {
    const file = pathOf(stateDir);
    let text;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) return { broken: `${title} settings path is not a file.` };
      if (stat.size > maxBytes) return { broken: `${title} settings file is too large.` };
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { entries: {} };
      return { broken: `Could not read ${kind} settings file (${error.code ?? "error"}).` };
    }
    let raw;
    try {
      raw = JSON.parse(text.replace(/^\ufeff/, ""));
    } catch {
      return { broken: `${title} settings file is not valid JSON.` };
    }
    const broken = shapeError(raw);
    return broken ? { broken } : { entries: raw[kind] };
  }

  /** Changes the entries under the hub mutex. `change` gets a copy, edits it and returns the result; false saves nothing. */
  function update(stateDir, action, change) {
    return withMutex(join(stateDir, "locks"), () => {
      const { entries, broken } = load(stateDir);
      if (broken) throw new Error(`${title} settings file is broken; nothing was ${action}. ${broken}`);
      const next = { ...entries };
      const result = change(next);
      if (result !== false) writeJsonFile(pathOf(stateDir), { version: VERSION, [kind]: next });
      return result;
    });
  }

  return {
    pathOf,
    update,

    /** Every usable entry plus a problem line for each entry or file that could not be used. Never throws. */
    read(stateDir) {
      const { entries, broken } = load(stateDir);
      if (broken) return { [kind]: {}, problems: [broken] };
      const usable = {};
      const problems = [];
      for (const [name, entry] of Object.entries(entries)) {
        const error = entryError(name, entry);
        if (error) problems.push(`${one} "${label(name)}": ${error}`);
        else usable[name] = entry;
      }
      return { [kind]: usable, problems };
    },

    /** Saves or replaces one entry. `beforeSave` gets the old one, if there is any, while nobody else can change the file. */
    async save(stateDir, name, entry, beforeSave) {
      const error = entryError(name, entry);
      if (error) throw new Error(error);
      return update(stateDir, "saved", (entries) => {
        if (!Object.hasOwn(entries, name) && Object.keys(entries).length >= max) throw new Error(`At most ${max} ${kind} are allowed.`);
        beforeSave?.(entries[name]);
        entries[name] = entry;
        return entry;
      });
    },

    /** Removes one entry. True when it existed. */
    async remove(stateDir, name) {
      return update(stateDir, "removed", (entries) => Object.hasOwn(entries, name) && delete entries[name]);
    },
  };
}
