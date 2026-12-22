// The `plugins` CLI command, kept out of bin/hub.js so it can be tested without child processes.
// Returns the exit code (0 ok, 1 failed, 2 wrong usage) and never calls process.exit.
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeJsonFile } from "../harness-hub/protocol.js";
import { ID_PATTERN, readPlugin } from "./manifest.js";
import {
  addPlugin, disablePlugin, enablePlugin, listPlugins, pluginStateError, removePlugin,
} from "./store.js";

const USAGE = Object.freeze({
  main: "Usage: agent-hub plugins <list|show|check|add|enable|disable|remove|new> ...",
  list: "Usage: agent-hub plugins list [--json]",
  show: "Usage: agent-hub plugins show ID",
  check: "Usage: agent-hub plugins check FOLDER",
  add: "Usage: agent-hub plugins add FOLDER [--replace] [--enable]",
  enable: "Usage: agent-hub plugins enable ID",
  disable: "Usage: agent-hub plugins disable ID",
  remove: "Usage: agent-hub plugins remove ID",
  new: "Usage: agent-hub plugins new FOLDER",
});

function writeLine(stream, text) {
  stream.write(`${text}\n`);
}

function usage(stderr, text) {
  writeLine(stderr, text);
  return 2;
}

function invalidId(id) {
  const shown = typeof id === "string" ? id.slice(0, 40) : String(typeof id);
  return `Invalid plugin id ${JSON.stringify(shown)}. Use lowercase letters, digits and dashes.`;
}

function stateArg(command, rest, stderr) {
  if (rest.length !== 1 || rest[0].startsWith("-")) return { code: usage(stderr, USAGE[command]) };
  if (!ID_PATTERN.test(rest[0])) {
    writeLine(stderr, invalidId(rest[0]));
    return { code: 2 };
  }
  return { id: rest[0] };
}

function runList(rest, { stateDir, stdout, stderr }) {
  let json = false;
  for (const arg of rest) {
    if (arg === "--json") json = true;
    else return usage(stderr, USAGE.list);
  }
  const plugins = listPlugins(stateDir);
  const stateError = pluginStateError(stateDir);
  if (stateError) writeLine(stderr, `Warning: ${stateError} No plugins are enabled until it is fixed.`);
  if (json) {
    stdout.write(`${JSON.stringify(plugins, null, 2)}\n`);
    return 0;
  }
  if (plugins.length === 0) {
    writeLine(stdout, "No plugins installed.");
    return 0;
  }
  for (const entry of plugins) {
    let line = `${entry.id}  ${entry.state}`;
    if (entry.title) line += `  ${entry.title}`;
    if (entry.description) line += ` - ${entry.description}`;
    if (entry.error) line += `  (${entry.error})`;
    writeLine(stdout, line);
  }
  return 0;
}

function runShow(rest, { stateDir, stdout, stderr }) {
  const parsed = stateArg("show", rest, stderr);
  if (parsed.code !== undefined) return parsed.code;
  const entry = listPlugins(stateDir).find((plugin) => plugin.id === parsed.id);
  if (entry === undefined) {
    writeLine(stderr, `Plugin "${parsed.id}" is not installed.`);
    return 1;
  }
  if (entry.state === "invalid") {
    writeLine(stderr, `Plugin "${parsed.id}" is invalid: ${entry.error}`);
    return 1;
  }
  const plugin = entry.plugin;
  writeLine(stdout, `Plugin: ${plugin.id}`);
  writeLine(stdout, `Title: ${plugin.title}`);
  writeLine(stdout, `Description: ${plugin.description}`);
  writeLine(stdout, `State: ${entry.state}`);
  writeLine(stdout, `Folder: ${plugin.folder}`);
  writeLine(stdout, `Hash: ${plugin.hash}`);
  writeLine(stdout, "");
  writeLine(stdout, "Skills:");
  if (plugin.skills.length === 0) writeLine(stdout, "- none");
  for (const skill of plugin.skills) writeLine(stdout, `- ${skill.name}`);
  writeLine(stdout, "Roles:");
  if (plugin.roles.length === 0) writeLine(stdout, "- none");
  for (const role of plugin.roles) {
    writeLine(stdout, `- ${role.id}: ${role.title} (base: ${role.base}, plugin role id: ${plugin.id}:${role.id})`);
    writeLine(stdout, `  Instructions: ${role.instructions}`);
  }
  writeLine(stdout, "Parsers:");
  if (plugin.parsers.length === 0) writeLine(stdout, "- none");
  for (const layout of plugin.parsers) {
    const extensions = Array.isArray(layout.extensions) && layout.extensions.length
      ? layout.extensions.join(", ") : "(content only)";
    writeLine(stdout, `- ${layout.id}: ${layout.title} (${extensions})`);
  }
  writeLine(stdout, "Presets:");
  if (plugin.presets.length === 0) writeLine(stdout, "- none");
  for (const preset of plugin.presets) writeLine(stdout, `- ${preset.name}`);
  return 0;
}

function runCheck(rest, { cwd, stdout, stderr }) {
  if (rest.length !== 1 || rest[0].startsWith("-")) return usage(stderr, USAGE.check);
  const result = readPlugin(resolve(cwd, rest[0]));
  if (!result.ok) {
    writeLine(stderr, result.error);
    return 1;
  }
  const plugin = result.plugin;
  writeLine(stdout, `Plugin "${plugin.id}" is valid: ${plugin.title}`);
  writeLine(stdout, `Description: ${plugin.description}`);
  writeLine(stdout, `Hash: ${plugin.hash}`);
  writeLine(stdout, `Skills: ${plugin.skills.length ? plugin.skills.map((skill) => skill.name).join(", ") : "none"}`);
  writeLine(stdout, `Roles: ${plugin.roles.length ? plugin.roles.map((role) => role.id).join(", ") : "none"}`);
  writeLine(stdout, `Parsers: ${plugin.parsers.length ? plugin.parsers.map((layout) => layout.id).join(", ") : "none"}`);
  writeLine(stdout, `Presets: ${plugin.presets.length ? plugin.presets.map((preset) => preset.name).join(", ") : "none"}`);
  return 0;
}

async function runAdd(rest, { stateDir, cwd, stdout, stderr }) {
  const positionals = [];
  let replace = false;
  let enable = false;
  for (const arg of rest) {
    if (arg === "--replace") replace = true;
    else if (arg === "--enable") enable = true;
    else if (arg.startsWith("-")) return usage(stderr, USAGE.add);
    else positionals.push(arg);
  }
  if (positionals.length !== 1) return usage(stderr, USAGE.add);
  const installed = await addPlugin(stateDir, resolve(cwd, positionals[0]), { replace });
  if (enable) {
    await enablePlugin(stateDir, installed.id);
    writeLine(stdout, `Enabled plugin "${installed.id}". Restart agent apps to load it.`);
  } else {
    writeLine(stdout, `Added plugin "${installed.id}". Enable it with: agent-hub plugins enable ${installed.id}`);
  }
  return 0;
}

async function runEnable(rest, { stateDir, stdout, stderr }) {
  const parsed = stateArg("enable", rest, stderr);
  if (parsed.code !== undefined) return parsed.code;
  await enablePlugin(stateDir, parsed.id);
  writeLine(stdout, `Enabled plugin "${parsed.id}". Restart agent apps to load it.`);
  return 0;
}

async function runDisable(rest, { stateDir, stdout, stderr }) {
  const parsed = stateArg("disable", rest, stderr);
  if (parsed.code !== undefined) return parsed.code;
  const changed = await disablePlugin(stateDir, parsed.id);
  writeLine(stdout, changed
    ? `Disabled plugin "${parsed.id}". Restart agent apps to unload it.`
    : `Plugin "${parsed.id}" was not enabled.`);
  return 0;
}

async function runRemove(rest, { stateDir, stdout, stderr }) {
  const parsed = stateArg("remove", rest, stderr);
  if (parsed.code !== undefined) return parsed.code;
  const before = listPlugins(stateDir).find((plugin) => plugin.id === parsed.id);
  const wasEnabled = before?.state === "enabled";
  const removed = await removePlugin(stateDir, parsed.id);
  if (!removed) {
    writeLine(stdout, `Plugin "${parsed.id}" is not installed.`);
    return 0;
  }
  writeLine(stdout, `Removed plugin "${parsed.id}".${wasEnabled ? " Restart agent apps to unload it." : ""}`);
  return 0;
}

function writeExamplePlugin(folder) {
  const existing = lstatSync(folder, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) throw new Error("The target must not be a link or junction.");
    if (!existing.isDirectory()) throw new Error("The target path is not a folder.");
    if (readdirSync(folder).length > 0) throw new Error("The target folder is not empty.");
  } else {
    mkdirSync(folder, { recursive: true });
  }
  const skillFolder = join(folder, "skills", "example-skill");
  mkdirSync(skillFolder, { recursive: true });
  writeFileSync(join(skillFolder, "description.txt"), "A short example skill for the plugin system.");
  writeFileSync(join(skillFolder, "SKILL.md"),
    "# Example skill\n\nThis skill shows how a plugin adds instructions for agents.\n\n" +
    "- Describe when the agent should load this skill.\n- Keep the text short and useful.\n");
  writeJsonFile(join(folder, "plugin.json"), {
    version: 1,
    id: "example-plugin",
    title: "Example plugin",
    description: "An example plugin with one skill, one role and one parser.",
    skills: ["example-skill"],
    roles: [{
      id: "example-role",
      title: "Example role",
      base: "reader",
      instructions: "Read the files named by the caller and report what they contain.",
    }],
    parsers: ["example"],
  });
  writeJsonFile(join(folder, "parsers", "example.json"), {
    version: 1,
    id: "example",
    title: "Example binary file",
    extensions: [".example"],
    endian: "little",
    magic: [{ offset: 0, hex: "4558414d" }],
    fields: [
      { name: "Version", type: "u8" },
      { name: "Flags", type: "u8", format: "hex" },
    ],
  });
}

function runNew(rest, { cwd, stdout, stderr }) {
  if (rest.length !== 1 || rest[0].startsWith("-")) return usage(stderr, USAGE.new);
  const folder = resolve(cwd, rest[0]);
  writeExamplePlugin(folder);
  const checked = readPlugin(folder);
  if (!checked.ok) throw new Error(`The example plugin is invalid: ${checked.error}`);
  writeLine(stdout, `Created example plugin "${checked.plugin.id}" in ${folder}.`);
  return 0;
}

/** The `plugins` command. `args` are the words after it. */
export async function pluginsCommand(args = [], context = {}) {
  const options = context ?? {};
  const stateDir = options.stateDir;
  const cwd = typeof options.cwd === "string" ? options.cwd : process.cwd();
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const words = Array.isArray(args) ? args : [];
  const [command, ...rest] = words;
  const needsState = ["list", "show", "add", "enable", "disable", "remove"].includes(command);
  if (needsState && (typeof stateDir !== "string" || stateDir === "")) {
    writeLine(stderr, "State folder is required.");
    return 1;
  }
  try {
    if (command === "list") return runList(rest, { stateDir, stdout, stderr });
    if (command === "show") return runShow(rest, { stateDir, stdout, stderr });
    if (command === "check") return runCheck(rest, { cwd, stdout, stderr });
    if (command === "add") return await runAdd(rest, { stateDir, cwd, stdout, stderr });
    if (command === "enable") return await runEnable(rest, { stateDir, stdout, stderr });
    if (command === "disable") return await runDisable(rest, { stateDir, stdout, stderr });
    if (command === "remove") return await runRemove(rest, { stateDir, stdout, stderr });
    if (command === "new") return runNew(rest, { cwd, stdout, stderr });
    return usage(stderr, USAGE.main);
  } catch (error) {
    writeLine(stderr, error?.message || String(error));
    return 1;
  }
}
