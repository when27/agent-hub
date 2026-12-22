// What the rest of the hub asks plugins for: extra skill folders, roles, file parsers and presets,
// all from enabled plugins whose files still match the hash saved when they were enabled.
import { ROLES } from "../harness-hub/protocol.js";
import { createLayoutParser } from "./layout.js";
import { enabledPlugins } from "./store.js";

/** Skill folders as "<plugin id>-<skill name>", leaving out names in options.reserved. */
export function pluginSkillFolders(stateDir, { reserved = [] } = {}) {
  const taken = new Set(reserved);
  const folders = [];
  for (const plugin of enabledPlugins(stateDir)) {
    for (const skill of plugin.skills) {
      const name = `${plugin.id}-${skill.name}`;
      if (taken.has(name)) continue;
      // "a-b" with "c" and "a" with "b-c" give the same name.
      taken.add(name);
      folders.push({ name, folder: skill.folder });
    }
  }
  return folders;
}

/** Roles added by enabled plugins, with ids "<plugin id>:<role id>". */
export function pluginRoles(stateDir) {
  const roles = [];
  for (const plugin of enabledPlugins(stateDir)) {
    for (const role of plugin.roles) {
      roles.push({
        id: `${plugin.id}:${role.id}`,
        title: role.title,
        base: role.base,
        instructions: role.instructions,
        plugin: plugin.id,
      });
    }
  }
  return roles;
}

/** Resolve a built-in role, a plugin role (base role plus note) or an absent role. Unknown roles throw. */
export function resolveRole(stateDir, role) {
  if (role === undefined) return { role: undefined };
  if (typeof role === "string" && ROLES.includes(role)) return { role };
  if (typeof role === "string") {
    const found = pluginRoles(stateDir).find((entry) => entry.id === role);
    if (found !== undefined) {
      return {
        role: found.base,
        note: `Plugin role — ${found.title} (from the plugin ${found.plugin}): ${found.instructions}`,
      };
    }
  }
  const shown = typeof role === "string" ? role.slice(0, 80) : typeof role;
  throw new Error(
    `Unknown role ${JSON.stringify(shown)}. Use one of: ${ROLES.join(", ")}, or a role from an enabled plugin.`,
  );
}

/** Parser objects built from the grammars of enabled plugins. */
export function pluginParsers(stateDir) {
  const parsers = [];
  for (const plugin of enabledPlugins(stateDir)) {
    for (const layout of plugin.parsers) {
      parsers.push(createLayoutParser(layout, { pluginId: plugin.id }));
    }
  }
  return parsers;
}

/** Portable preset documents added by enabled plugins, with ids "<plugin id>:<preset name>". */
export function pluginPresets(stateDir) {
  const presets = [];
  for (const plugin of enabledPlugins(stateDir)) {
    for (const preset of plugin.presets) {
      presets.push({ id: `${plugin.id}:${preset.name}`, document: preset.document });
    }
  }
  return presets;
}