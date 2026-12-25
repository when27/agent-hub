// Pretend helpers for the tests of src/parts/run.js: small functions that work in the real copies of a run instead of agents.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { openQuestions } from "../src/parts/next-steps.js";
import { startChain, RunDriver } from "../src/parts/run.js";
import { hidePersonalGitSettings, makeProject, writeFiles } from "./parts-fixture.js";

export const result = (fields = {}) => `I did it.\n\n\`\`\`json\n${JSON.stringify({ status: "done", summary: "done", commands: [], ...fields })}\n\`\`\``;
export const handoff = (findings = [], requestedRole = "none") => `Here you are.\n\n\`\`\`json\n${JSON.stringify({ version: 1, requestedRole, findings })}\n\`\`\``;
export const finding = (severity, issue) => ({ location: "app.txt:1", severity, issue, action: "fix it", evidence: "seen in the file" });

const read = (folder, name) => {
  try { return fs.readFileSync(path.join(folder, name), "utf8"); } catch { return undefined; }
};

/**
 * Services for a RunDriver. `play` has functions by role and place, such as "implementor api", "merger merged" or only
 * "auditor". Each gets { folder, prompt, call, options, read, write } and gives the answer. `test` stands for the project's
 * test command: it gets the folder and says what is wrong, or nothing.
 */
export function pretendServices({ context, play = {}, test = () => "", ...more }) {
  const calls = [], commands = [];
  const defaults = {
    implementor: ({ write, place }) => { write(`${place}.txt`, `${place} is built\n`); return result(); },
    merger: () => result({ commands: [{ command: "npm test", exitCode: 0 }] }),
    "test-writer": () => handoff(), auditor: () => handoff(), debloater: () => handoff(),
  };
  const services = {
    context, retryMs: 20, retryForMs: 20_000,
    routes: () => Object.fromEntries(["worker", "auditor", "test-writer", "debloater"].map((name) => [name, { agent: `${name}-agent` }])),
    async ask(config, agent, options) {
      const place = options.scope.split(":")[2];
      const call = { agent, role: options.role, place, count: calls.filter((one) => one.role === options.role && one.place === place).length + 1 };
      calls.push(call);
      const player = play[`${options.role} ${place}`] ?? play[options.role] ?? defaults[options.role];
      return player({
        folder: options.cwd, place, call, options, prompt: options.prompt,
        read: (name) => read(options.cwd, name),
        write: (name, text) => {
          fs.mkdirSync(path.dirname(path.join(options.cwd, name)), { recursive: true });
          fs.writeFileSync(path.join(options.cwd, name), text);
        },
      });
    },
    async runCommand(command, { cwd, signal }) {
      commands.push(command);
      const problem = await test({ folder: cwd, command, signal, read: (name) => read(cwd, name) });
      return { exitCode: problem ? 1 : 0, report: `\`${command}\`: ${problem || "all good"}`, leftBehind: false };
    },
    ...more,
  };
  return { services, calls, commands };
}

/** A started run with its driver. `parts` is { name: task }. */
export async function startPretendRun({ project, parts, services, workers = 6, helpers = 5, canMergerTest = true }) {
  const list = Object.entries(parts).map(([name, task]) => ({ name, task, files: [] }));
  const started = await startChain({ project, parts: list, workers, helpers, canMergerTest }, services);
  return { ...started, driver: await RunDriver.open(started.runDir, services) };
}

/** Places for the runs of one test file, in a folder that is removed at the end. */
export function pretendRuns(prefix) {
  let base, counter = 0;
  const drivers = new Set();
  before(() => {
    base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    hidePersonalGitSettings(base);
  });
  after(() => {
    for (const driver of drivers) driver.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return {
    /** Drivers in here are closed at the end. */
    drivers,
    /** A project, its hub folder and the pretend helpers. With `commands` the hub runs the project's tests itself. */
    setUp({ files = { "app.txt": "one\n" }, commands = {}, ...options } = {}) {
      const folder = path.join(base, String(counter += 1));
      const stateDir = path.join(folder, "hub");
      const project = makeProject(folder, files);
      const workspaces = { it: { path: project, settings: commands } };
      writeFiles(stateDir, { "local/workspaces.json": JSON.stringify({ version: 1, workspaces }) });
      return { project, ...pretendServices({ context: { config: { agents: {} }, stateDir, root: path.join(folder, "parts") }, ...options }) };
    },
    async begin(place, parts, options) {
      const started = await startPretendRun({ project: place.project, services: place.services, parts, ...options });
      drivers.add(started.driver);
      return started;
    },
  };
}

/** Works on until the architect is needed. */
export async function news(driver) {
  await driver.go();
  return driver.waitForNews(AbortSignal.timeout(60_000));
}

export const lastQuestion = (driver) => openQuestions(driver.chain).at(-1) ?? driver.chain.questions.at(-1);
