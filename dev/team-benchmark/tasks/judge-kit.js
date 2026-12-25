// What the judging tests share. JUDGE_ROOT is the folder with the delivered project.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.JUDGE_ROOT;
if (!root) throw new Error("JUDGE_ROOT must name the folder with the delivered project.");

export const fromProject = (path) => import(pathToFileURL(join(root, path)).href);

export function stateFolder(t) {
  const stateDir = mkdtempSync(join(tmpdir(), "team-benchmark-judge-"));
  mkdirSync(join(stateDir, "local"), { recursive: true });
  t.after(() => rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return stateDir;
}

export function saveJson(path, value) {
  writeFileSync(path, JSON.stringify(value));
}

/** Runs a command function of the project and returns its exit code and output. */
export async function call(command, args, context) {
  const output = () => ({ text: "", write(chunk) { this.text += String(chunk); return true; } });
  const stdout = output();
  const stderr = output();
  const code = await command(args, { ...context, stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text, lines: stdout.text.split("\n").filter((line) => line.trim()) };
}

/** The `triggers` command at a fixed time. */
export const triggersAt = (now) => async (stateDir, ...args) => {
  const { triggersCommand } = await fromProject("src/triggers/cli.js");
  return call(triggersCommand, args, { stateDir, now: () => now, env: {} });
};

const two = (value) => String(value).padStart(2, "0");
export const localDay = (ms) => {
  const date = new Date(ms);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
};
export const localTime = (ms) => {
  const date = new Date(ms);
  return `${localDay(ms)} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
};
