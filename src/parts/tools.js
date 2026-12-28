// The parts_* actions of the `pipeline` tool: an architect starts a run of parts, waits for news, answers and lands it.
// Offered only while `workerChain` is on in agents.config.json. The runs a chat drives end with its connection.
import fs from "node:fs";
import { basename, relative } from "node:path";
import { z } from "zod";
import { formatYieldedJob } from "../async-jobs.js";
import { evaluateActionGates } from "../delegation/policy.js";
import { prepareDelegation } from "../delegation/prepare.js";
import { askWithFallback } from "../fallback.js";
import { readSettings } from "../harness-hub/settings.js";
import { presetOverridesFromSettings, normalizePreset } from "../pipeline/presets.js";
import { preflightPreset } from "../pipeline/preflight.js";
import { skillNames } from "../skill-server.js";
import { resolveWorkspace } from "../workspaces/overlay.js";
import { rememberCaller } from "./actions.js";
import { commandsOfRun } from "./checks.js";
import { stateOf } from "./next-steps.js";
import { ROLE_SKILLS } from "./prompts.js";
import { PartsError, describeProject, someOf } from "./repository.js";
import { RunDriver, describeRun, readChain, startChain } from "./run.js";
import { listRuns, partsRoot, readRun } from "./store.js";

export const PARTS_ACTIONS = Object.freeze(["parts_start", "parts_run", "parts_land", "parts_status", "parts_end"]);
export const READ_ONLY_PARTS_ACTIONS = Object.freeze(["parts_status"]);

const HELPERS_AT_ONCE = 5;
/** How long parts_run waits itself before it hands out a job for wait_jobs. */
const YIELD_MS = 3000;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const line = (max) => z.string().min(1).max(max).refine((text) => !/[\r\n]/.test(text) && !CONTROL.test(text), "Use one line of plain text.");

export const partsFields = {
  parts: z.array(z.object({
    name: line(31).describe("Short name: small letters, digits and -."),
    task: z.string().min(1).max(40_000).describe("The whole task. The worker knows nothing else of this chat."),
    files: z.array(line(300)).max(50).optional().describe("Files or folders meant for this part."),
    skills: skillNames.describe("Skills for its worker."),
  }).strict()).optional().describe("Parts for parts_start: work that can be built side by side and does not wait for another part."),
  untested: z.boolean().optional().describe("true lets parts_start go on although nobody can run the project's tests."),
  answers: z.record(z.string(), z.string()).optional().describe('Answers for parts_run by question number, e.g. {"1":"again"}.'),
  apply: z.array(z.number().int().positive()).optional().describe("Numbers of the simplifications that parts_run should apply."),
  part: z.string().optional().describe("The one part that parts_end gives up. Without it the whole run ends."),
  discard: z.boolean().optional().describe("true lets parts_end delete work that never landed."),
};

export const PARTS_DESCRIPTION = " parts_*: several workers build parts at once in copies of the project, and the hub itself passes each part "
  + "through audit, fixes, tests and merge. parts_start makes the copies, parts_run works until there is a question or the result "
  + "(repeat it with answers), parts_land brings the tested result into the project, uncommitted.";

/** DeepSeek Harness blocks child processes on Windows, and the delete and network gates take the shell away. */
function canRunPrograms(config, agentName) {
  const { blocked } = evaluateActionGates(config, { readOnly: false });
  const isSandboxed = process.platform === "win32" && config.agents?.[agentName]?.responseFormat === "dsh";
  return !isSandboxed && !blocked.includes("delete") && !blocked.includes("network");
}

/** The saved routes of the roles in a run: { worker: { agent, model, … }, … } and how many workers the preset allows. */
function savedTeam({ config, stateDir, caller }) {
  const saved = readSettings(stateDir);
  const preset = normalizePreset(saved.preset);
  if (preset !== "low" && preset !== "medium") throw new PartsError("preset", "Runs of parts need the Low or Medium preset, which names the helpers.");
  const { roles, workerLimit } = preflightPreset(config, preset, presetOverridesFromSettings(saved), { caller });
  const routeOf = ({ agent, model, effort, alibaba, provider, profile }) => (
    Object.fromEntries(Object.entries({ agent, model, effort, alibaba, provider, profile }).filter(([, value]) => value !== undefined)));
  return { routes: Object.fromEntries(roles.map((role) => [role.role, routeOf(role)])), workers: Math.max(1, workerLimit) };
}

const TEAM = [
  { route: "worker", role: "implementor" }, { route: "worker", role: "merger" }, { route: "test-writer", role: "test-writer" },
  { route: "auditor", role: "auditor", readOnly: true }, { route: "debloater", role: "debloater", readOnly: true },
];

/** The services a RunDriver needs: the saved team of the run's caller, the helpers' ask and test commands. */
export function partsServices({ config, stateDir, root, caller, reader, ask = askWithFallback, origin = () => undefined, ...more }) {
  return {
    context: { config, stateDir, root },
    routes: (run) => savedTeam({ config, stateDir, caller: run?.caller || caller }).routes,
    ask: (settings, agent, options) => ask(settings, agent, { ...options, origin: origin(), reader }),
    ...more,
  };
}

/** Every reason why a helper of this run could not be called, so that it is known now and not after an hour. */
async function teamProblems(config, routes, { cwd, caller, skills }) {
  const problems = await Promise.all(TEAM.map(async ({ route, role, readOnly = false }) => {
    const { agent, ...choice } = routes[route] ?? {};
    if (!agent) return `${role}: the preset names no agent.`;
    const isApi = config.agents?.[agent]?.provider === "gemini";
    if (isApi && !readOnly) return `${role} (${agent}): it can only read.`;
    const call = { ...choice, prompt: "Check.", role, readOnly, cwd, skills: isApi ? undefined : ROLE_SKILLS[role] ?? skills };
    try {
      const { policy, actions } = await prepareDelegation(config, agent, call, { caller, depth: 0 });
      if (!policy.allowedWithoutApproval) return `${role}: ${policy.reason}`;
      return actions.problem ? `${role}: ${actions.problem}` : undefined;
    } catch (error) {
      return `${role} (${agent}): ${error.message}`;
    }
  }));
  return [...new Set(problems.filter(Boolean))];
}

/**
 * The parts_* actions for one connection. `handle(args, { origin, signal })` answers with { isError, text }, or with
 * undefined for an action that is not one of them.
 */
export function createPartsActions({ config, stateDir, caller, reader, jobRegistry, ask = askWithFallback, root, ...more }) {
  const drivers = new Map(); // run folder -> promise of its driver, so that two calls at once share one
  const opened = new Set();
  let origin, isClosed = false;
  const services = partsServices({
    config, stateDir, root, caller, reader, ask, origin: () => origin,
    // Without the pool: a waiting helper process would keep the folder of its copy in use.
    ...more,
  });

  function findRun(id) {
    if (!id) throw new PartsError("no_run", "Pass run_id. parts_status without it lists the runs of this project.");
    const found = listRuns(root ?? partsRoot()).find(({ runDir }) => basename(runDir) === id);
    if (!found) throw new PartsError("no_run", `There is no run ${JSON.stringify(id)}.`);
    if (found.problem) throw new PartsError("unreadable_run", found.problem);
    return found.runDir;
  }

  async function driverOf(id) {
    const runDir = findRun(id);
    if (!drivers.has(runDir)) {
      const opening = (async () => {
        const run = readRun(runDir);
        const driver = await RunDriver.open(runDir, services);
        try {
          if (!run.caller) await rememberCaller({ runDir }, caller);
        } catch (error) {
          driver.close();
          throw error;
        }
        opened.add(driver);
        if (isClosed) driver.close();
        return driver;
      })();
      drivers.set(runDir, opening);
      opening.catch(() => drivers.delete(runDir));
    }
    return drivers.get(runDir);
  }

  async function start({ cwd = process.cwd(), parts, untested }) {
    if (!parts?.length) throw new PartsError("names", "Pass parts: each with a name and its task.");
    const { config: settings, problem } = resolveWorkspace(stateDir, config, cwd);
    if (problem) throw new PartsError("settings", problem);
    const { routes, workers } = savedTeam({ config, stateDir, caller });
    const problems = await teamProblems(settings, routes, { cwd, caller, skills: [...new Set(parts.flatMap((part) => part.skills ?? []))] });
    if (problems.length) throw new PartsError("team", `The run cannot start:\n- ${problems.join("\n- ")}`);
    const { root: project } = await describeProject(cwd);
    const { commands, problem: noCommand } = commandsOfRun(services.context, { project, subfolder: relative(project, fs.realpathSync.native(cwd)) });
    const canMergerTest = canRunPrograms(settings, routes.worker.agent);
    if (!commands && !canMergerTest && !untested) {
      throw new PartsError("no_tests", `${noCommand ?? `Nobody could test this run: no test command is saved, and ${routes.worker.agent} cannot start programs here.`} `
        + "The user can save one in a terminal: agent-hub workspaces add NAME FOLDER, then agent-hub workspaces set NAME testCommand \"npm test\" "
        + "(and prepareCommand \"npm ci\"). Or pass untested: true.");
    }
    const helpers = Math.max(1, Math.min(HELPERS_AT_ONCE, (config.maxInFlight ?? 3) - 1));
    const list = parts.map(({ name, task, files = [], skills = [] }) => ({ name, task, files, skills }));
    const { runDir, run } = await startChain({ project: cwd, parts: list, workers, helpers, canMergerTest, caller }, services);
    await driverOf(run);
    const { notes } = readChain(runDir).chain;
    let tests = "Nobody runs tests.";
    if (commands) tests = `The hub runs \`${commands.test}\` before the first merge and after every one.`;
    else if (canMergerTest) tests = "The merger runs the project's tests after every merge.";
    return {
      run_id: run, tests, ...(notes.length ? { notes } : {}),
      next: `pipeline {"action":"parts_run","run_id":"${run}"} (or in a terminal: agent-hub parts run ${run})`,
    };
  }

  async function run(args, { signal }) {
    const driver = await driverOf(args.run_id);
    if (args.answers) driver.answer(args.answers);
    if (args.apply) driver.apply(args.apply);
    await driver.go();
    const { yielded, job, result } = await jobRegistry.startAndAwait({
      label: "parts_run", describeStatus: () => driver.status(), yieldMs: YIELD_MS, requestSignal: signal,
      run: async (stop) => {
        try {
          await driver.waitForNews(stop);
          return { isError: false, text: JSON.stringify(await describeRun(driver.runDir), null, 2) };
        } catch (error) {
          return { isError: true, text: error.message };
        }
      },
    });
    return yielded ? { text: formatYieldedJob(job) } : result;
  }

  async function bringIn({ run_id }) {
    const driver = await driverOf(run_id);
    const { outcome, files, isReviewed, notReviewed, stopped, conflicts } = await driver.land();
    const { project } = await describeRun(driver.runDir);
    if (outcome === "merge") {
      return {
        outcome: "not landed yet", reason: "Files in the project changed since the run started. Those changes were merged on top and have to be tested.",
        ...(conflicts.length ? { conflicts } : {}), next: "parts_run, then parts_land again.",
      };
    }
    if (outcome === "stopped") return { outcome, stopped, next: "Clear the way for the file that is named, then parts_land goes on where it was." };
    let review = "Not all of it went through every review step, so the change counts as not reviewed.";
    if (isReviewed) review = "Audited and debloated by the run. Only later changes need another review.";
    if (notReviewed.length) review += ` These files also hold other changes, which the run did not review: ${someOf(notReviewed)}.`;
    return {
      outcome, project, files: files.map(({ path, hash }) => (hash ? path : `${path} (deleted)`)),
      review, next: "Look at the diff. Commit only when the user wants that. parts_end deletes the copies.",
    };
  }

  async function status({ run_id, cwd = process.cwd() }) {
    if (run_id) return describeRun(findRun(run_id));
    const { root: project } = await describeProject(cwd);
    const runs = listRuns(root ?? partsRoot()).filter(({ run: found }) => found?.project === project);
    return { project, runs: runs.map(({ runDir, run: found }) => ({ run_id: found.id, started: found.createdAt, ...summaryOf(runDir) })) };
  }

  async function end({ run_id, part, discard = false }) {
    const driver = await driverOf(run_id);
    if (part) {
      await driver.drop(part);
      return describeRun(driver.runDir);
    }
    const { kept } = await driver.end({ discard });
    opened.delete(driver);
    drivers.delete(driver.runDir);
    return { run_id, outcome: "ended", ...(kept.length ? { changed_since_and_left_alone: kept } : {}) };
  }

  const actions = { parts_start: start, parts_run: run, parts_land: bringIn, parts_status: status, parts_end: end };
  return {
    async handle(args, extra = {}) {
      if (!Object.hasOwn(actions, args.action)) return undefined;
      origin = extra.origin ?? origin;
      const answer = await actions[args.action](args, extra);
      return typeof answer.text === "string" ? answer : { isError: false, text: JSON.stringify(answer, null, 2) };
    },
    /** The connection is closing, perhaps with its process: nothing here may wait. */
    close() {
      isClosed = true;
      for (const driver of opened) driver.close();
    },
  };
}

function summaryOf(runDir) {
  try {
    const { chain } = readChain(runDir);
    return { state: stateOf(chain), parts: Object.keys(chain.parts) };
  } catch (error) {
    return { problem: error.message };
  }
}
