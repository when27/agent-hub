// Installed plugins live in <stateDir>/local/plugins/<id>/; plugins.json remembers enabled plugins
// and the SHA-256 of the files that were enabled. A changed plugin counts as disabled until enabled again.
import { randomUUID } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isPlainObject, writeJsonFile } from "../harness-hub/protocol.js";
import { withMutex } from "../locks.js";
import { renameReplacing } from "../safe-files.js";
import {
  ID_PATTERN, MANIFEST_FILE, MAX_PLUGIN_BYTES, MAX_PLUGIN_DEPTH, MAX_PLUGIN_FILES, MAX_PLUGIN_FOLDERS,
  PLUGIN_VERSION,
  readPlugin,
} from "./manifest.js";

export const PLUGIN_STATE_VERSION = 1;
export const PLUGIN_STATE_FILE = "plugins.json";
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const OLD_FOLDER = /^\.old-([a-z0-9][a-z0-9-]{0,39})-\d+-[a-f0-9-]{36}$/; // see installPluginCopy
const STATE_KEYS = Object.freeze(["version", "plugins"]);
const ENTRY_KEYS = Object.freeze(["enabled", "hash"]);

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validStateDir(stateDir) {
  return typeof stateDir === "string" && stateDir !== "";
}

export function pluginsFolder(stateDir) {
  return join(stateDir, "local", "plugins");
}

export function pluginStatePath(stateDir) {
  return join(stateDir, "local", PLUGIN_STATE_FILE);
}

function readState(stateDir) {
  if (!validStateDir(stateDir)) {
    return { ok: false, entries: new Map(), error: "State folder is required." };
  }
  const file = pluginStatePath(stateDir);
  let stat;
  try {
    stat = lstatSync(file, { throwIfNoEntry: false });
  } catch {
    return { ok: false, entries: new Map(), error: "Plugin state file could not be checked." };
  }
  if (stat === undefined) return { ok: true, entries: new Map() };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, entries: new Map(), error: "Plugin state file is not a regular file." };
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { ok: false, entries: new Map(), error: "Plugin state file could not be read." };
  }
  let document;
  try {
    document = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return { ok: false, entries: new Map(), error: "Plugin state file is not valid JSON." };
  }
  if (!isPlainObject(document)) {
    return { ok: false, entries: new Map(), error: "Plugin state file must be a JSON object." };
  }
  const unknown = Object.keys(document).find((key) => !STATE_KEYS.includes(key));
  if (unknown !== undefined) {
    return { ok: false, entries: new Map(), error: "Plugin state file has an unknown key." };
  }
  if (document.version !== PLUGIN_STATE_VERSION || !isPlainObject(document.plugins)) {
    return { ok: false, entries: new Map(), error: "Plugin state file has an invalid shape." };
  }
  const entries = new Map();
  for (const id of Object.keys(document.plugins)) {
    const entry = document.plugins[id];
    if (!ID_PATTERN.test(id) || !isPlainObject(entry)) {
      return { ok: false, entries: new Map(), error: "Plugin state file has an invalid plugin entry." };
    }
    const extra = Object.keys(entry).find((key) => !ENTRY_KEYS.includes(key));
    if (
      extra !== undefined || entry.enabled !== true
      || typeof entry.hash !== "string" || !HASH_PATTERN.test(entry.hash)
    ) {
      return { ok: false, entries: new Map(), error: "Plugin state file has an invalid plugin entry." };
    }
    entries.set(id, { enabled: true, hash: entry.hash });
  }
  return { ok: true, entries };
}

function writeState(stateDir, entries) {
  const plugins = {};
  for (const id of [...entries.keys()].sort(compareIds)) {
    const entry = entries.get(id);
    Object.defineProperty(plugins, id, {
      value: { enabled: true, hash: entry.hash }, enumerable: true, configurable: true, writable: true,
    });
  }
  writeJsonFile(pluginStatePath(stateDir), { version: PLUGIN_STATE_VERSION, plugins });
}

function requireWritableState(stateDir) {
  const state = readState(stateDir);
  if (!state.ok) {
    throw new Error(`${state.error} Fix or remove ${pluginStatePath(stateDir)} before changing plugins.`);
  }
  return state;
}

function validateId(id) {
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    const shown = typeof id === "string" ? id.slice(0, 40) : String(typeof id);
    throw new Error(`Invalid plugin id ${JSON.stringify(shown)}. Use lowercase letters, digits and dashes.`);
  }
}

/** Removes a path without ever following a link or junction. Returns false when it was already gone. */
function removePath(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(path);
    } catch (error) {
      try {
        rmdirSync(path);
      } catch {
        throw error;
      }
    }
    return true;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) removePath(join(path, name));
    rmdirSync(path);
    return true;
  }
  unlinkSync(path);
  return true;
}

function copyPluginFolder(source, destination) {
  const counters = { files: 0, folders: 0, bytes: 0 };
  const copyDirectory = (from, to, depth) => {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const fromPath = join(from, entry.name);
      const toPath = join(to, entry.name);
      const stat = lstatSync(fromPath);
      if (stat.isSymbolicLink()) {
        throw new Error("The plugin folder changed while it was copied (found a link).");
      }
      if (stat.isDirectory()) {
        if (depth + 1 > MAX_PLUGIN_DEPTH) throw new Error("The plugin folder changed while it was copied (too deep).");
        counters.folders += 1;
        if (counters.folders > MAX_PLUGIN_FOLDERS) throw new Error("The plugin folder changed while it was copied (too many folders).");
        copyDirectory(fromPath, toPath, depth + 1);
        continue;
      }
      if (!stat.isFile()) throw new Error("The plugin folder changed while it was copied (not a regular file).");
      const lower = entry.name.toLowerCase();
      const allowed = lower.endsWith(".json") || lower.endsWith(".md") || lower.endsWith(".txt") || entry.name === "LICENSE";
      if (!allowed) throw new Error("The plugin folder changed while it was copied (file type not allowed).");
      counters.files += 1;
      if (counters.files > MAX_PLUGIN_FILES) throw new Error("The plugin folder changed while it was copied (too many files).");
      const content = readFileSync(fromPath);
      counters.bytes += content.length;
      if (counters.bytes > MAX_PLUGIN_BYTES) throw new Error("The plugin folder changed while it was copied (too large).");
      writeFileSync(toPath, content);
    }
  };
  copyDirectory(source, destination, 0);
}

function refusal(message) {
  const error = new Error(message);
  error.code = "REFUSED";
  return error;
}

/**
 * Why a listed plugin's files cannot be edited now, or "" when they can.
 * Takes an entry from listPlugins (or the same fields).
 */
export function pluginLockReason(entry) {
  if (!isPlainObject(entry)) return "";
  const id = typeof entry.id === "string" ? entry.id : "";
  const title = typeof entry.title === "string" && entry.title !== "" ? entry.title : id;
  if (entry.state === "invalid") {
    return typeof entry.error === "string" && entry.error !== ""
      ? entry.error
      : `Plugin "${title}" is invalid.`;
  }
  if (entry.state === "disabled") {
    return `"${title}" is off. Turn it on first: agent-hub plugins enable ${id}`;
  }
  if (entry.state === "changed") {
    return `The files of "${title}" were changed outside this window, so it is off. Read them, then run: agent-hub plugins enable ${id}`;
  }
  return "";
}

/**
 * A crash between the two moves of `installPluginCopy` leaves a plugin only under its .old name. This puts such plugins
 * back, so that the skills in them aren't lost. Only while holding the mutex: a swap may be under way.
 */
function takeBackPlugins(directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return; // nothing is installed yet
  }
  for (const name of names) {
    const id = OLD_FOLDER.exec(name)?.[1];
    if (id && !names.includes(id)) renameSync(join(directory, name), join(directory, id));
  }
}

/** Repairs what a crash left behind, when Harness Hub starts. */
export function repairPlugins(stateDir) {
  return withMutex(join(stateDir, "locks"), () => takeBackPlugins(pluginsFolder(stateDir)));
}

/**
 * Put a prepared temp folder in place of the installed one and save the state, undoing both on failure.
 * The caller removes `temp` when this throws.
 */
function installPluginCopy({ stateDir, destination, existing, temp, old, nextEntries }) {
  // A virus scanner can hold a new file open for a moment.
  const move = (from, to) => renameReplacing({ renameSync }, from, to);
  let movedOld = false;
  let installed = false;
  try {
    if (existing !== undefined) {
      move(destination, old);
      movedOld = true;
    }
    move(temp, destination);
    installed = true;
    writeState(stateDir, nextEntries);
  } catch (error) {
    if (installed) {
      try {
        move(destination, temp);
        installed = false;
      } catch { /* the old folder is still beside it, so at least nothing was lost */ }
    }
    if (movedOld) {
      try {
        move(old, destination);
      } catch { /* keep the old folder beside the destination rather than lose it */ }
    }
    throw error;
  }
  if (movedOld) {
    try {
      removePath(old);
    } catch { /* an ignored .old folder is better than failing an installed replacement */ }
  }
}

/**
 * Installed plugins sorted by id, each with state "enabled", "disabled", "changed" or "invalid".
 * A broken plugins.json counts as nothing enabled (use pluginStateError to report it).
 */
export function listPlugins(stateDir) {
  try {
    if (!validStateDir(stateDir)) return [];
    const state = readState(stateDir);
    const entries = state.ok ? state.entries : new Map();
    const directory = pluginsFolder(stateDir);
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) return [];
    const plugins = [];
    for (const name of readdirSync(directory).filter((name) => ID_PATTERN.test(name)).sort(compareIds)) {
      const folder = join(directory, name);
      const folderStat = lstatSync(folder, { throwIfNoEntry: false });
      if (folderStat === undefined) continue;
      if (folderStat.isSymbolicLink()) {
        plugins.push({
          id: name, title: "", description: "", state: "invalid",
          error: "Plugin folder must not be a link or junction.",
        });
        continue;
      }
      if (!folderStat.isDirectory()) continue;
      const result = readPlugin(folder);
      if (!result.ok) {
        plugins.push({ id: name, title: "", description: "", state: "invalid", error: result.error });
        continue;
      }
      const plugin = result.plugin;
      const enabled = entries.get(name);
      const pluginState = enabled === undefined ? "disabled" : enabled.hash === plugin.hash ? "enabled" : "changed";
      plugins.push({
        id: name, title: plugin.title, description: plugin.description, state: pluginState, plugin,
      });
    }
    return plugins;
  } catch {
    return [];
  }
}

/** Why plugins.json is unusable, or undefined when it is missing or valid. Never throws. */
export function pluginStateError(stateDir) {
  try {
    const state = readState(stateDir);
    return state.ok ? undefined : state.error;
  } catch {
    return "Plugin state file could not be read.";
  }
}

/** Enabled plugins whose files still match the hash saved when they were enabled. Never throws. */
export function enabledPlugins(stateDir) {
  try {
    if (!validStateDir(stateDir)) return [];
    const state = readState(stateDir);
    if (!state.ok) return [];
    const directory = pluginsFolder(stateDir);
    const plugins = [];
    for (const id of [...state.entries.keys()].sort(compareIds)) {
      const entry = state.entries.get(id);
      if (entry?.enabled !== true || !ID_PATTERN.test(id)) continue;
      const result = readPlugin(join(directory, id));
      if (result.ok && result.plugin.hash === entry.hash) plugins.push(result.plugin);
    }
    return plugins;
  } catch {
    return [];
  }
}

/** Copy a checked plugin into the state folder. An enabled plugin with that id becomes disabled. */
export async function addPlugin(stateDir, sourceFolder, { replace = false } = {}) {
  if (!validStateDir(stateDir)) throw new Error("State folder is required.");
  return withMutex(join(stateDir, "locks"), async () => {
    const state = requireWritableState(stateDir);
    const checked = readPlugin(sourceFolder);
    if (!checked.ok) throw new Error(`Cannot add plugin: ${checked.error}`);
    const plugin = checked.plugin;
    const directory = pluginsFolder(stateDir);
    mkdirSync(directory, { recursive: true });
    takeBackPlugins(directory);
    const destination = join(directory, plugin.id);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        throw new Error(`Cannot replace plugin "${plugin.id}": its folder is a link or junction.`);
      }
      if (!existing.isDirectory()) throw new Error(`Cannot replace plugin "${plugin.id}": its path is not a folder.`);
      if (!replace) throw new Error(`Plugin "${plugin.id}" is already installed. Use --replace to replace it.`);
    }
    const suffix = `${process.pid}-${randomUUID()}`;
    const temp = join(directory, `.tmp-${plugin.id}-${suffix}`);
    const old = join(directory, `.old-${plugin.id}-${suffix}`);
    let installed = false;
    try {
      copyPluginFolder(plugin.folder, temp);
      const copy = readPlugin(temp);
      if (!copy.ok) throw new Error(`The copied plugin is invalid: ${copy.error}`);
      if (copy.plugin.id !== plugin.id) throw new Error("The plugin id changed while it was copied.");
      const nextEntries = new Map(state.entries);
      nextEntries.delete(plugin.id);
      installPluginCopy({ stateDir, destination, existing, temp, old, nextEntries });
      installed = true;
      const installedPlugin = readPlugin(destination);
      if (!installedPlugin.ok) throw new Error(`The installed plugin could not be read: ${installedPlugin.error}`);
      return installedPlugin.plugin;
    } catch (error) {
      if (!installed) {
        try {
          removePath(temp);
        } catch { /* keep the original error */ }
      }
      throw error;
    }
  });
}

/**
 * Change an installed, enabled plugin whose files still match the pinned hash.
 * The change runs on a checked copy beside the plugin; the copy is validated and swapped in, and its
 * hash is pinned. With `create` ({ title, description }), a missing plugin folder starts from a new
 * manifest with no skills. A failure at any step leaves the installed plugin and its state as before.
 */
export async function editPlugin(stateDir, id, change, { create } = {}) {
  validateId(id);
  if (!validStateDir(stateDir)) throw new Error("State folder is required.");
  if (typeof change !== "function") throw new Error("A change function is required.");
  return withMutex(join(stateDir, "locks"), async () => {
    const state = requireWritableState(stateDir);
    const directory = pluginsFolder(stateDir);
    const localFolder = dirname(directory);
    const directoryExisted = lstatSync(directory, { throwIfNoEntry: false }) !== undefined;
    const localExisted = lstatSync(localFolder, { throwIfNoEntry: false }) !== undefined;
    takeBackPlugins(directory);
    const destination = join(directory, id);
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    const entry = state.entries.get(id);
    const suffix = `${process.pid}-${randomUUID()}`;
    const temp = join(directory, `.tmp-${id}-${suffix}`);
    const old = join(directory, `.old-${id}-${suffix}`);
    const creating = existing === undefined && create !== undefined;
    let installed = false;
    try {
      mkdirSync(directory, { recursive: true });
      let plugin;
      if (creating) {
        if (!isPlainObject(create) || typeof create.title !== "string" || typeof create.description !== "string") {
          throw refusal("A new plugin needs a title and a description.");
        }
        mkdirSync(temp, { recursive: true });
        writeJsonFile(join(temp, MANIFEST_FILE), {
          version: PLUGIN_VERSION,
          id,
          title: create.title,
          description: create.description,
          skills: [],
        });
        const started = readPlugin(temp);
        if (!started.ok) throw refusal(started.error);
        plugin = started.plugin;
      } else {
        if (existing === undefined) throw refusal(`Plugin "${id}" is not installed.`);
        const checked = readPlugin(destination);
        if (!checked.ok) throw refusal(pluginLockReason({ id, state: "invalid", error: checked.error }));
        if (entry === undefined || entry.enabled !== true) {
          throw refusal(pluginLockReason({ id, title: checked.plugin.title, state: "disabled" }));
        }
        if (entry.hash !== checked.plugin.hash) {
          throw refusal(pluginLockReason({ id, title: checked.plugin.title, state: "changed" }));
        }
        copyPluginFolder(checked.plugin.folder, temp);
        const copy = readPlugin(temp);
        if (!copy.ok || copy.plugin.hash !== entry.hash) {
          throw refusal(pluginLockReason({ id, title: checked.plugin.title, state: "changed" }));
        }
        plugin = copy.plugin;
      }

      await change(temp, plugin);

      const validated = readPlugin(temp);
      if (!validated.ok) throw refusal(validated.error);
      if (creating) {
        const appeared = lstatSync(destination, { throwIfNoEntry: false });
        if (appeared !== undefined) throw refusal(`Plugin "${id}" was installed while it was being created.`);
      } else {
        const again = readPlugin(destination);
        if (!again.ok || again.plugin.hash !== entry.hash) {
          throw refusal(pluginLockReason({ id, title: plugin.title, state: "changed" }));
        }
      }
      const nextEntries = new Map(state.entries);
      nextEntries.set(id, { enabled: true, hash: validated.plugin.hash });
      installPluginCopy({ stateDir, destination, existing, temp, old, nextEntries });
      installed = true;
      return { ...validated.plugin, folder: destination };
    } finally {
      if (!installed) {
        try {
          removePath(temp);
        } catch { /* keep the original error */ }
        if (creating && !directoryExisted) {
          try {
            rmdirSync(directory);
          } catch { /* not empty or already gone */ }
          if (!localExisted) {
            try {
              rmdirSync(localFolder);
            } catch { /* not empty or already gone */ }
          }
        }
      }
    }
  });
}

/** Enable a plugin by id, saving the current hash of its files. */
export async function enablePlugin(stateDir, id) {
  validateId(id);
  if (!validStateDir(stateDir)) throw new Error("State folder is required.");
  return withMutex(join(stateDir, "locks"), async () => {
    const state = requireWritableState(stateDir);
    const folder = join(pluginsFolder(stateDir), id);
    const result = readPlugin(folder);
    if (!result.ok) throw new Error(`Plugin "${id}" is not installed or is invalid: ${result.error}`);
    const existing = state.entries.get(id);
    if (existing === undefined || existing.hash !== result.plugin.hash) {
      const nextEntries = new Map(state.entries);
      nextEntries.set(id, { enabled: true, hash: result.plugin.hash });
      writeState(stateDir, nextEntries);
    }
    return result.plugin;
  });
}

/** Disable a plugin. True when it was enabled before. */
export async function disablePlugin(stateDir, id) {
  validateId(id);
  if (!validStateDir(stateDir)) throw new Error("State folder is required.");
  return withMutex(join(stateDir, "locks"), async () => {
    const state = requireWritableState(stateDir);
    const nextEntries = new Map(state.entries);
    const changed = nextEntries.delete(id);
    if (changed) writeState(stateDir, nextEntries);
    return changed;
  });
}

/** Remove an installed plugin folder and its enabled state. True when the folder existed. */
export async function removePlugin(stateDir, id) {
  validateId(id);
  if (!validStateDir(stateDir)) throw new Error("State folder is required.");
  return withMutex(join(stateDir, "locks"), async () => {
    const state = requireWritableState(stateDir);
    const directory = pluginsFolder(stateDir);
    const destination = join(directory, id);
    if (basename(destination) !== id) throw new Error("Invalid plugin id.");
    let removed;
    try {
      removed = removePath(destination);
    } catch (error) {
      throw new Error(`Could not remove plugin "${id}": ${error?.message || String(error)}`);
    }
    const nextEntries = new Map(state.entries);
    if (nextEntries.delete(id)) writeState(stateDir, nextEntries);
    return removed;
  });
}
