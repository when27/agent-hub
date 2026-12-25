// Try a run of parts by hand, without agents. The copies and locks go to a folder in the system's temp folder, never to
// ~/.agent-hub. Landing does change the project, so try it with a project that has nothing to lose.
//
//   node dev/parts.js start PROJECT PART [PART...]     prints the run's folder, which the other steps need as RUN
//   node dev/parts.js merge RUN PART
//   node dev/parts.js save RUN                         the version to test
//   node dev/parts.js confirm RUN COMMAND [ARG...]     runs the command in `merged` and confirms when it passes
//   node dev/parts.js reject RUN REASON
//   node dev/parts.js drop RUN PART
//   node dev/parts.js land RUN | back RUN | status RUN | end RUN [--discard]
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  confirmMerge, dropPart, endRun, land, mergePart, rejectMerge, runStatus, saveVersion, startRun, takeBackLanding,
} from "../src/parts/actions.js";
import { PartsError } from "../src/parts/repository.js";
import { runPaths } from "../src/parts/store.js";

const OWNER = "dev";

export async function main([command, target, ...rest], { base = path.join(os.tmpdir(), "agent-hub-parts") } = {}) {
  const context = { config: {}, stateDir: path.join(base, "hub"), root: path.join(base, "parts") };
  const runDir = target && path.resolve(target);
  const step = (action, details) => action({ runDir, owner: OWNER, ...details }, context);
  const waiting = () => {
    const { candidate } = runStatus({ runDir });
    if (!candidate) throw new PartsError("no_candidate", "No merge is waiting for a decision.");
    return candidate;
  };
  const steps = {
    start: () => startRun({ project: target, parts: rest, owner: OWNER }, context),
    merge: () => step(mergePart, { part: rest[0] }),
    save: () => step(saveVersion, { candidate: waiting().candidate }),
    async confirm() {
      if (!rest.length) throw new PartsError("usage", "Name the command that tests the merge.");
      const { candidate, version } = waiting();
      if (!version) throw new PartsError("other_version", "Save the version first.");
      const { status, error } = spawnSync(rest[0], rest.slice(1), { cwd: runPaths(runDir).merged, stdio: "inherit" });
      if (error) throw error;
      return step(confirmMerge, { candidate, version, commands: [{ command: rest.join(" "), exitCode: status ?? 1 }] });
    },
    reject: () => step(rejectMerge, { candidate: waiting().candidate, reason: rest.join(" ") }),
    drop: () => step(dropPart, { part: rest[0] }),
    land: () => step(land),
    back: () => step(takeBackLanding),
    status: () => runStatus({ runDir }),
    end: () => step(endRun, { discard: rest.includes("--discard") }),
  };
  if (!target || !Object.hasOwn(steps, command)) throw new PartsError("usage", `Use: node dev/parts.js ${Object.keys(steps).join("|")} ...`);
  return steps[command]();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
  } catch (error) {
    if (!(error instanceof PartsError)) throw error;
    console.error(`${error.code}: ${error.message}`);
    process.exitCode = 1;
  }
}
