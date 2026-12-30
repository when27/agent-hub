// Registers affected_tests, run_tests and replay_failure on full connections. The code behind them loads with the first call.
import { z } from "zod";
import { formatYieldedJob, resolveYieldMs } from "../async-jobs.js";
import { startProgress } from "../progress.js";

const reply = (result) => ({ content: [{ type: "text", text: JSON.stringify(result) }] });
const failure = (error) => ({ isError: true, content: [{ type: "text", text: error?.message || "The testing tool failed." }] });

export function registerTestingTools(server, { stateDir, config, isReadOnly, withProject, jobRegistry, defaultYieldSec, maxYieldSec, maxTimeoutSec }) {
  let testing;
  const load = async () => (testing ??= (await import("./service.js")).createTesting({ stateDir, config, isReadOnly, withProject }));
  const offset = z.number().int().min(0).optional().describe("Continue a long list at next_offset.");
  const timeoutSec = z.number().int().positive().max(maxTimeoutSec).optional().describe("Time limit for the whole run (default 600).");
  const background = z.boolean().optional().describe("Return a job_id at once; continue with wait_jobs.");

  /** Runs as a job, so that wait_jobs can wait for it or cancel it. */
  async function runAsJob(label, isInBackground, extra, action) {
    const started = Date.now();
    let current = "preparing";
    const describe = () => `${label}: ${current}, ${Math.round((Date.now() - started) / 1000)}s so far`;
    const stopProgress = startProgress(extra, describe);
    try {
      const outcome = await jobRegistry.startAndAwait({
        label,
        describeStatus: describe,
        yieldMs: resolveYieldMs({ background: isInBackground, defaultYieldSec, maxYieldSec }),
        requestSignal: extra?.signal,
        run: async (signal) => {
          const onPart = ({ paths, packageName }) => { current = packageName ? `testing cargo:${packageName}` : `running ${paths.length} test file(s)`; };
          return { isError: false, text: JSON.stringify(await action(await load(), { signal, onPart })) };
        },
      });
      if (outcome.yielded) return { content: [{ type: "text", text: formatYieldedJob(outcome.job) }] };
      return { ...(outcome.result.isError && { isError: true }), content: [{ type: "text", text: outcome.result.text }] };
    } finally {
      stopProgress();
    }
  }

  server.registerTool("affected_tests", {
    title: "Find the tests of a change",
    description: "Which tests exercise the current change, and why (Node.js test files, Cargo packages). Runs nothing. " +
      "Returns a plan_id for run_tests. gaps name what it could not judge. Needs project index (auto-opens).",
    inputSchema: {
      base: z.string().trim().min(1).max(200).optional().describe("Git ref to compare with (default HEAD)."),
      scope: z.enum(["working_tree", "branch"]).optional().describe("branch: only commits since base; needs a clean working tree."),
      paths: z.array(z.string().trim().min(1).max(1024)).min(1).max(100).optional().describe("Only these changed files or folders."),
      depth: z.number().int().min(1).max(20).optional().describe("Steps from a changed file to a test, by import or name (default 2). farther_tests counts the rest."),
      plan_id: z.string().max(40).optional().describe("Show an earlier plan again."),
      offset,
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args) => {
    try {
      return reply(await (await load()).affectedTests(args));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool("run_tests", {
    title: "Run selected tests",
    description: "Run a plan from affected_tests, or named tests, and return counts, the failures and a replay_id for each. " +
      "passed covers only the tests it ran. Executes the project's code.",
    inputSchema: {
      plan_id: z.string().max(40).optional(),
      targets: z.array(z.string().trim().min(1).max(1024)).min(1).max(200).optional().describe('Test files, or "cargo:PACKAGE".'),
      run_id: z.string().max(40).optional().describe("Read more failures of an earlier run; runs nothing."),
      offset,
      timeout_sec: timeoutSec,
      jobs: z.number().int().min(1).max(16).optional().describe("Test files at once (default up to 4)."),
      background,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, async ({ background: isInBackground, ...args }, extra) => {
    try {
      return await runAsJob("run_tests", isInBackground, extra, (service, options) => service.runTests(args, options));
    } catch (error) {
      return failure(error);
    }
  });

  server.registerTool("replay_failure", {
    title: "Repeat a failed test",
    description: "Run the file or package of one failure from run_tests again and compare. Any agent of this hub can use the replay_id in the same project for 24 hours.",
    inputSchema: {
      replay_id: z.string().max(60),
      mode: z.enum(["exact", "current"]).optional().describe("exact (default) refuses when files changed; current checks a fix."),
      timeout_sec: timeoutSec,
      background,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, async ({ background: isInBackground, ...args }, extra) => {
    try {
      return await runAsJob("replay_failure", isInBackground, extra, (service, options) => service.replayFailure(args, options));
    } catch (error) {
      return failure(error);
    }
  });
}
