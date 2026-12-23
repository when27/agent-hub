import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPlainObject } from "./utils.js";
import { createInstructionTransform } from "./instructions.js";
import {
  collectMarkedHookRoots, createAntigravityHooksTransform, createJsonHooksTransform, validateHookInputs,
} from "./json-hooks.js";
import { collectManagedJsonMcpRoots, createJsonMcpTransform } from "./json-mcp.js";
import { collectManagedCodexRoots, createTomlCodexTransform } from "./toml-codex.js";
import { collectManagedDshRoots, createDshProfileTransform } from "./dsh-profiles.js";
import {
  adapterFor, baseOverride, discoverManifests, HARNESS_ID, resolveBase,
} from "./manifests.js";
export { discoverManifests };

function resolveMcpPath(manifest, { base, home, env }) {
  const mcp = manifest.mcp;
  if (mcp.base === "home") return join(home, mcp.path);
  if (mcp.base === "config-or-home") {
    return join(baseOverride(manifest, env) !== undefined ? base : home, mcp.path);
  }
  return join(base, mcp.path);
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readRegularFile(path, maxBytes = 5 * 1024 * 1024) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function collectKnownRoots(manifest, { base, home, env, root }) {
  const roots = new Set([root]);
  const add = value => {
    if (typeof value === "string" && value.trim() !== "") roots.add(value);
  };
  if (manifest.mcp) {
    if (manifest.mcp.adapter === "toml-codex" || manifest.mcp.adapter === "json-mcp") {
      const path = resolveMcpPath(manifest, { base, home, env });
      const text = readRegularFile(path);
      if (text !== null) {
        try {
          const found = manifest.mcp.adapter === "toml-codex"
            ? collectManagedCodexRoots(text, { path, root })
            : collectManagedJsonMcpRoots(text, {
              path, root, caller: manifest.mcp.caller,
            });
          for (const item of found) add(item);
        } catch {
          // The actual transform will report malformed target files.
        }
      }
    } else if (manifest.mcp.adapter === "dsh-mcp" && manifest.lifecycle.adapter === "dsh-profiles") {
      const profilesDir = join(base, manifest.lifecycle.dir);
      for (const profile of manifest.lifecycle.profiles) {
        if (!profile.mcp) continue;
        const path = join(profilesDir, profile.name, "cordis.patch.yml");
        const text = readRegularFile(path);
        if (text === null) continue;
        try {
          for (const item of collectManagedDshRoots(text, {
            path, mcp: manifest.mcp, root,
          })) add(item);
        } catch {
          // The actual transform will report malformed target files.
        }
      }
    }
  }
  if (manifest.lifecycle.adapter === "json-hooks" ||
      manifest.lifecycle.adapter === "antigravity-hooks") {
    const path = join(base, manifest.lifecycle.path);
    const text = readRegularFile(path);
    if (text !== null) {
      try {
        for (const item of collectMarkedHookRoots(text, path)) add(item);
      } catch {
        // The actual transform will report malformed target files.
      }
    }
  }
  return [...roots];
}

function addTask(tasks, path, label, transform) {
  if (!isAbsolute(path)) throw new Error("Internal error: edit path is not absolute");
  tasks.push({ path, label, transform });
}

export async function planHarnesses({
  home, env, root, projectsDir, nodeCommand, skillsOnly, uninstall, pointer, edit, report, only, exclude,
  commandExists = () => false,
} = {}) {
  if (typeof home !== "string" || !isAbsolute(home)) throw new Error("home must be an absolute path");
  if (typeof root !== "string" || !isAbsolute(root)) throw new Error("root must be an absolute path");
  if (env !== undefined && !isPlainObject(env)) throw new Error("env must be an object");
  if (typeof nodeCommand !== "string" || nodeCommand.trim() === "") {
    throw new Error("nodeCommand must be a non-empty string");
  }
  if (projectsDir !== undefined &&
      (typeof projectsDir !== "string" || !isAbsolute(projectsDir) || projectsDir.includes("\0"))) {
    throw new Error("projectsDir must be an absolute path when provided");
  }
  if (typeof edit !== "function") throw new Error("edit must be a function");
  if (report !== undefined && typeof report !== "function") throw new Error("report must be a function");
  if (typeof commandExists !== "function") throw new Error("commandExists must be a function");
  const envObject = env ?? {};
  const reportMessage = report ?? (() => {});
  const installUninstall = Boolean(uninstall);
  if (!installUninstall && typeof pointer !== "string") throw new Error("pointer must be a string");
  if (only !== undefined && typeof only !== "string") throw new Error("only must be a harness id");
  if (exclude !== undefined && !Array.isArray(exclude)) {
    throw new Error("exclude must be an array of harness ids");
  }

  const { manifests, adapters } = await discoverManifests();
  const knownIds = new Set(manifests.map(manifest => manifest.id));
  if (only !== undefined && !knownIds.has(only)) throw new Error(`Unknown harness "${only}"`);
  const excluded = new Set();
  for (const value of exclude ?? []) {
    if (typeof value !== "string" || !HARNESS_ID.test(value)) {
      throw new Error("exclude must contain harness ids");
    }
    if (!knownIds.has(value)) throw new Error(`Unknown harness "${value}"`);
    excluded.add(value);
  }
  const selected = manifests.filter(manifest =>
    (only === undefined || manifest.id === only) && !excluded.has(manifest.id));
  const isProfileThere = manifest => isDirectory(resolveBase(manifest, home, envObject));
  const installedIds = new Set(selected
    .filter(manifest => isProfileThere(manifest) || (manifest.client?.command && commandExists(manifest.client.command)))
    .map(manifest => manifest.id));
  // Before the first edit, and only for agents that get such a command.
  if (selected.some(manifest => installedIds.has(manifest.id) &&
    (manifest.lifecycle.adapter === "json-hooks" || manifest.lifecycle.adapter === "antigravity-hooks"))) {
    validateHookInputs({ root, nodeCommand });
  }
  const globalRoots = new Set([root]);
  for (const manifest of selected) {
    const base = resolveBase(manifest, home, envObject);
    if (!isDirectory(base)) continue;
    for (const item of collectKnownRoots(manifest, { base, home, env: envObject, root })) {
      globalRoots.add(item);
    }
  }
  const results = [];

  for (const manifest of selected) {
    const id = manifest.id;
    const base = resolveBase(manifest, home, envObject);
    const profileExists = isProfileThere(manifest);
    const installed = installedIds.has(id);
    results.push({ id, version: manifest.version, installed });
    if (!installed) {
      reportMessage(id, `skipped: ${base} is not installed`);
      continue;
    }
    if (!profileExists && installUninstall) {
      const mcpFile = !skillsOnly && manifest.mcp &&
        (manifest.mcp.base === "home" || manifest.mcp.base === "config-or-home")
        ? resolveMcpPath(manifest, { base, home, env: envObject })
        : null;
      if (!mcpFile || !readRegularFile(mcpFile)) continue;
    }
    const knownRoots = [...globalRoots];
    const tasks = [];
    addTask(
      tasks,
      join(base, manifest.instructions),
      "instructions",
      createInstructionTransform({
        path: join(base, manifest.instructions),
        pointer,
        uninstall: installUninstall,
      }),
    );

    const lifecycle = manifest.lifecycle;
    if (lifecycle.adapter === "json-hooks") {
      const path = join(base, lifecycle.path);
      addTask(tasks, path, "lifecycle", createJsonHooksTransform({
        path, root, nodeCommand, knownRoots, uninstall: installUninstall, id, report: reportMessage,
      }));
    } else if (lifecycle.adapter === "antigravity-hooks") {
      const path = join(base, lifecycle.path);
      addTask(tasks, path, "lifecycle", createAntigravityHooksTransform({
        path, root, nodeCommand, knownRoots, uninstall: installUninstall, id, report: reportMessage,
      }));
    } else if (lifecycle.adapter === "dsh-profiles") {
      const profilesDir = join(base, lifecycle.dir);
      for (const profile of lifecycle.profiles) {
        const profileDir = join(profilesDir, profile.name);
        const path = join(profileDir, "cordis.patch.yml");
        if (!isDirectory(profileDir)) {
          if (profile.name === "desktop" && !installUninstall) {
            reportMessage(id, "Open DeepSeek Harness once, then run Install again.", "warning");
          } else {
            reportMessage(id, `skipped profile ${profile.name}: ${profileDir} is missing`);
          }
          continue;
        }
        const includeMcp = !skillsOnly && Boolean(profile.mcp) &&
          manifest.mcp?.adapter === "dsh-mcp" && manifest.mcp.profile === profile.name;
        addTask(tasks, path, `profile ${profile.name}`, createDshProfileTransform({
          path,
          profile,
          mcp: manifest.mcp,
          includeMcp,
          root,
          knownRoots,
          nodeCommand,
          projectsDir,
          uninstall: installUninstall,
          id,
          report: reportMessage,
        }));
      }
    } else {
      const adapter = adapterFor(adapters, lifecycle.adapter);
      const path = join(base, lifecycle.path);
      const transform = adapter.lifecycle({
        path,
        root,
        knownRoots,
        nodeCommand,
        projectsDir,
        uninstall: installUninstall,
        id,
        report: reportMessage,
        manifest,
        base,
        home,
        env: envObject,
        pointer,
        skillsOnly: Boolean(skillsOnly),
      });
      if (typeof transform !== "function") {
        throw new Error(`Invalid harness adapter ${lifecycle.adapter}`);
      }
      addTask(tasks, path, "lifecycle", transform);
    }

    if (!skillsOnly && manifest.mcp) {
      const mcp = manifest.mcp;
      if (mcp.adapter === "toml-codex") {
        const path = join(base, mcp.path);
        addTask(tasks, path, "mcp", createTomlCodexTransform({
          path, root, knownRoots, nodeCommand, projectsDir,
          uninstall: installUninstall, id, report: reportMessage,
        }));
      } else if (mcp.adapter === "json-mcp") {
        const path = resolveMcpPath(manifest, { base, home, env: envObject });
        addTask(tasks, path, "mcp", createJsonMcpTransform({
          path, root, knownRoots, caller: mcp.caller, nodeCommand, projectsDir,
          uninstall: installUninstall, id, report: reportMessage,
        }));
      } else if (mcp.adapter !== "dsh-mcp") {
        const adapter = adapterFor(adapters, mcp.adapter);
        const path = resolveMcpPath(manifest, { base, home, env: envObject });
        const transform = adapter.mcp({
          path,
          root,
          knownRoots,
          nodeCommand,
          projectsDir,
          uninstall: installUninstall,
          id,
          report: reportMessage,
          manifest,
          base,
          home,
          env: envObject,
        });
        if (typeof transform !== "function") {
          throw new Error(`Invalid harness adapter ${mcp.adapter}`);
        }
        addTask(tasks, path, "mcp", transform);
      }
    }

    const grouped = new Map();
    for (const task of tasks) {
      if (!grouped.has(task.path)) grouped.set(task.path, { path: task.path, label: task.label, transforms: [] });
      const group = grouped.get(task.path);
      group.transforms.push(task.transform);
      if (!group.label.includes(task.label)) group.label = `${group.label} + ${task.label}`;
    }
    for (const group of grouped.values()) {
      const transform = group.transforms.length === 1
        ? group.transforms[0]
        : text => group.transforms.reduce((value, fn) => fn(value), text);
      edit(group.path, id, group.label, transform);
    }
  }
  if (!installUninstall && selected.length > 0 && results.every(result => !result.installed)) {
    const anyElsewhere = manifests.some(manifest => {
      if (selected.includes(manifest)) return false;
      if (isDirectory(resolveBase(manifest, home, envObject))) return true;
      return Boolean(manifest.client?.command && commandExists(manifest.client.command));
    });
    if (!anyElsewhere) {
      reportMessage(
        "clients",
        "No agent clients found. Install one (for example with `agent-hub clients install claude` or from the vendor), then run Install again.",
        "warning",
      );
    }
  }
  return results;
}
