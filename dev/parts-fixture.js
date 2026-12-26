// Small real projects and runs for the tests of src/parts and for trying them by hand.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { confirmMerge, land, mergePart, rejectMerge, saveVersion, startRun } from "../src/parts/actions.js";

/** Lets the hub's own git calls see no personal settings either. For a test file that has its process to itself. */
export function hidePersonalGitSettings(folder) {
  process.env.HOME = folder;
  process.env.XDG_CONFIG_HOME = path.join(folder, "settings");
}

// Newer versions of git tidy up in the background after a commit, which changes .git while a test compares it.
const TEST_SETTINGS = ["user.name=Test", "user.email=test@example.com", "core.autocrlf=false", "maintenance.auto=false", "gc.auto=0"];

/** Runs git without the settings of the person whose computer this is. */
export function git(folder, ...args) {
  return execFileSync("git", [...TEST_SETTINGS.flatMap((setting) => ["-c", setting]), ...args], {
    cwd: folder, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(folder, "no-such-config"), GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/** Writes files given as { name: content }, and removes those with null. */
export function writeFiles(folder, files) {
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(folder, name);
    if (data === null) {
      fs.rmSync(file, { recursive: true, force: true });
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
  }
}

/** Every file below a folder with its content, without git's own folder. Links are named, not followed. */
export function listFiles(folder) {
  const found = [];
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, full).replaceAll("\\", "/");
    if (name === ".git" || name.startsWith(".git/") || entry.isDirectory()) continue;
    found.push([name, entry.isSymbolicLink() ? `link to ${fs.readlinkSync(full)}` : fs.readFileSync(full).toString("latin1")]);
  }
  return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** All names, times and contents below a folder, one line each, to see that nothing in it was written, or else what. */
export function fingerprint(folder) {
  return fs.readdirSync(folder, { recursive: true }).sort().map((name) => {
    const file = path.join(folder, name);
    const stat = fs.lstatSync(file);
    return stat.isFile() ? `${name} ${stat.mtimeMs} ${createHash("sha1").update(fs.readFileSync(file)).digest("hex")}` : `${name} folder`;
  }).join("\n");
}

/** For assert.rejects: a refusal with this code, and a message that names what it is about. */
export const refusal = (code, pattern = /./) => (error) => {
  assert.equal(error.code, code, error.stack);
  assert.match(error.message, pattern);
  return true;
};

/** A project with one commit, in a folder of its own below `base`. */
export function makeProject(base, files, name = "project") {
  const project = path.join(base, name);
  fs.mkdirSync(project, { recursive: true });
  git(project, "init", "-q", "-b", "main");
  writeFiles(project, files);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  return project;
}

/** A started run with short names for its steps: run.merge("api"), run.save(id), run.accept("api") and so on. */
export async function makeRun({ project, base, parts, owner = "chat-1", config = {}, stateDir = path.join(base, "hub"), root = path.join(base, "parts") }) {
  const context = { config, stateDir, root };
  const started = await startRun({ project, parts, owner }, context);
  return bindRun({ ...started, owner, context });
}

export function bindRun(run) {
  const { runDir, owner, context } = run;
  const step = (action, details) => action({ runDir, owner, ...details }, context);
  const bound = {
    ...run,
    merge: (part) => step(mergePart, { part }),
    save: (candidate) => step(saveVersion, { candidate }),
    confirm: (candidate, version, commands = [{ command: "npm test", exitCode: 0 }]) => step(confirmMerge, { candidate, version, commands }),
    reject: (candidate, reason = "a test fails") => step(rejectMerge, { candidate, reason }),
    land: () => step(land),
    /** Tests and confirms what is in `merged`, as a merger with passing tests would. */
    async pass(candidate) {
      const { version } = await bound.save(candidate);
      return bound.confirm(candidate, version);
    },
    /** Merges a part and confirms it at once. */
    async accept(part) {
      return bound.pass((await bound.merge(part)).candidate);
    },
  };
  return bound;
}
