// Runs the two commands that the user saved for a project, in the copies of a run. They start code that workers wrote, with
// the user's own permissions, so they get no keys, no hub settings and no SSH agent, and they end with all they started.
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { evaluateActionGates } from "../delegation/policy.js";
import { maskKeys } from "../progress.js";
import { runSupervised } from "../supervised-process.js";
import { projectCommands, resolveWorkspace } from "../workspaces/overlay.js";

const COMMAND_LIMIT_MS = 30 * 60_000;
const TAIL_CHARS = 6000;

/**
 * The saved commands of a run's project as { commands: { prepare, test, folder } }, with the folder inside a copy, or
 * { problem } when there are some that the hub must not or cannot run.
 */
export function commandsOfRun({ config, stateDir }, { project, subfolder }) {
  const folder = join(project, subfolder);
  const saved = projectCommands(stateDir, folder);
  if (!saved) return {};
  const { config: settings, problem } = resolveWorkspace(stateDir, config, folder);
  if (problem) return { problem };
  const { blocked } = evaluateActionGates(settings, { readOnly: false });
  if (blocked.length) {
    return { problem: `The hub does not run the saved test command, because approvalGates (${blocked.join(", ")}) take the shell away from helpers here.` };
  }
  const place = relative(project, saved.path);
  if (isAbsolute(place) || place.split(sep)[0] === "..") {
    return { problem: `The hub does not run the saved test command, because it belongs to ${saved.path}, and a run copies only ${project}.` };
  }
  return { commands: { prepare: saved.prepare, test: saved.test, folder: place } };
}

/**
 * Runs one command through the system's shell: { exitCode, report, leftBehind }. The exit code is null when it was stopped.
 * Rejects when `signal` ends it, or when it cannot start.
 */
export async function runCommand(command, { cwd, signal, timeoutMs = COMMAND_LIMIT_MS }) {
  signal?.throwIfAborted();
  if (!existsSync(cwd)) throw new Error(`The folder ${cwd} for the saved command is gone.`);
  let output = "";
  const { exitCode, stopped, leftBehind } = await runSupervised(command, [], {
    cwd, signal, timeoutMs, shell: true, onText: (stream, text) => { output = (output + text).slice(-4 * TAIL_CHARS); },
  });
  signal?.throwIfAborted();
  const text = maskKeys(stripVTControlCharacters(output)).trim();
  const shown = text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text;
  const ending = stopped ? `was stopped after ${Math.round(timeoutMs / 1000)} seconds` : `ended with exit code ${exitCode}`;
  return { exitCode, report: `\`${command}\` ${ending}.\n${shown}`.trim(), leftBehind };
}
