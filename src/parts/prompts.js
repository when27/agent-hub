// What each helper of a run is told, and how its answer is read. What other agents wrote goes in under marked headings,
// and every prompt says all that is needed, because the helper may be a new one that knows nothing of the last call.
import { isPlainObject } from "../harness-hub/protocol.js";
import { handoffError, lastJsonBlock } from "../handoff.js";
import { markedSections } from "../marked-sections.js";
import { YOUR_CHANGES } from "./store.js";

const SUMMARY_CHARS = 2000;
const MAX_COMMANDS = 40;
const ANSWER_TAIL_CHARS = 8000;

/** Which role does a step, and which saved route it uses. The merger is another copy of the worker. */
const ROLES = {
  work: { role: "implementor", route: "worker" }, fix: { role: "implementor", route: "worker" }, merger: { role: "merger", route: "worker" },
  tests: { role: "test-writer", route: "test-writer" },
  audit: { role: "auditor", route: "auditor" }, recheck: { role: "auditor", route: "auditor" },
  "combined-audit": { role: "auditor", route: "auditor" }, "combined-recheck": { role: "auditor", route: "auditor" },
  debloat: { role: "debloater", route: "debloater" },
};
export const ROLE_SKILLS = { auditor: ["auditing"], "test-writer": ["testing"], debloater: ["debloating"] };

const WHY_THE_BLOCK = "Without this block your answer does not count.";
const HANDOFF_ALWAYS = `Always end with the JSON block of your role contract, with an empty findings list when there is nothing. ${WHY_THE_BLOCK}`;

const resultBlock = (statuses) => "End your answer with one fenced ```json block: "
  + `{"status":${statuses.map((status) => JSON.stringify(status)).join("|")},"summary":"what you did, in one to three sentences",`
  + '"commands":[{"command":"npm test","exitCode":0}],"question":""}. '
  + '`commands` are the tests and checks you ran at the end, with their real exit codes. Use "stuck" with a question when something is '
  + `missing that you cannot find out or decide yourself. ${WHY_THE_BLOCK}`;

const RECHECK_RULE = "Report each problem again only if it is not solved. Also report blocking or major problems that the fixes brought in. Leave out everything else.";

const quoted = (names) => names.map((name) => JSON.stringify(name)).join(", ");

export function findingsText(findings) {
  return findings.map(({ id, part, location, severity, issue, action, evidence }, index) => (
    `${id ?? index + 1}. [${severity}]${part ? ` (part ${part})` : ""} ${location}: ${issue}\n   Suggested: ${action}\n   Evidence: ${evidence}`
  )).join("\n");
}

const commandsText = (commands) => commands.map(({ command, exitCode }) => `${command} -> exit code ${exitCode}`).join("\n");

function othersText(chain, name) {
  const others = Object.entries(chain.parts).filter(([other, part]) => other !== name && part.phase !== "dropped")
    .map(([other, { files }]) => `${other}${files.length ? ` (${files.join(", ")})` : ""}`);
  return others.length ? `Others build these parts at the same time in their own copies: ${others.join("; ")}.` : "It is the only part.";
}

const tasksText = (chain, names) => names.map((name) => `Part ${name}:\n${chain.parts[name].task}`).join("\n\n");

/** How tests can be run in a fresh copy. */
function testText(commands) {
  if (!commands) return "Installed packages did not come along into this copy, so install them first if the tests need them. Run the tests that cover your work.";
  const prepare = commands.prepare ? ` Installed packages did not come along into this copy: \`${commands.prepare}\` prepares it.` : "";
  return `The project is tested with \`${commands.test}\`.${prepare} Run at least the tests that cover your work.`;
}

const INTERRUPTED = "An earlier call for this same work was stopped halfway. Look at what is in the folder already, then go on from there.";
const KEEP_FILES = "Do not commit or push: your changes stay in the folder as files. Remove what only served your own trials.";
const INNER_REPOSITORIES = "Git repositories inside the project are in this folder as ordinary files, and git commands here see one project.";
const sparseNote = ({ count, folders }) => `Git keeps ${count} file${count === 1 ? "" : "s"} out of this copy (skip-worktree in a sparse checkout),`
  + ` for example in folders: ${folders.join(", ")}. Tests may need them.`;

const PROMPTS = {
  work(chain, { part: name }, { commands }) {
    const { task, files } = chain.parts[name];
    return {
      text: [
        `You build one part of a larger change: ${name}. This folder is a copy of the project that was made for this part, so nobody else works in it. `
          + "When you are done, an auditor reads your changes, and they are merged with the other parts.",
        `${othersText(chain, name)} Leave their work to them, and rely only on what your task says about it.`,
        ...(files.length ? [`Meant for your part: ${files.join(", ")}. Change other files only when your task cannot work without it, and say so.`] : []),
        `${testText(commands)} If you cannot start programs here, say so in the summary and leave \`commands\` empty.`, KEEP_FILES,
      ],
      sections: [["your task", task]],
    };
  },
  fix(chain, { part: name }, options) {
    const { findings, report } = chain.parts[name];
    const { text, sections } = PROMPTS.work(chain, { part: name }, options);
    return {
      text: [
        `${text[0]} Your part was built already, and something in it has to change. Solve what is listed below at its cause, with a test where one is missing. `
          + 'If you are sure that something listed is wrong, leave the code as it is there and answer "stuck" with your reasons as the question.',
        ...text.slice(1),
      ],
      sections: [
        ...sections,
        ...(findings.length ? [["findings to solve", findingsText(findings)]] : []),
        ...(report ? [["why the merge of this part was sent back", report]] : []),
      ],
    };
  },
  tests(chain, { part: name }, { commands }) {
    const { task, findings, minor } = chain.parts[name];
    const asked = [...findings, ...minor];
    return {
      text: [
        `Write the missing tests for one part of a larger change: ${name}. This folder is a copy of the project in which only this part was built. `
          + "An auditor found that important behavior of it has no test.",
        `${testText(commands)} When a new test shows a real bug, leave the test in place and report the bug as a finding. ${KEEP_FILES}`,
      ],
      sections: [["the task of this part", task], ...(asked.length ? [["what the auditor found", findingsText(asked)]] : [])],
    };
  },
  audit(chain, { part: name }) {
    const { task, summary, commands } = chain.parts[name];
    const reported = [summary, commandsText(commands)].filter(Boolean).join("\n");
    return {
      text: [
        `Audit one part of a larger change: ${name}. This folder is a copy of the project in which only this part was built. Judge the changes by the task below.`,
        `${othersText(chain, name)} Something missing that belongs to one of them is no finding, and somebody else audits how the parts fit together.`,
        'Set requestedRole to "test-writer" when important behavior of this part has no test, and say in a finding what to test.',
      ],
      sections: [["the task of this part", task], ...(reported ? [["what its worker reports, not checked by anyone", reported]] : [])],
    };
  },
  recheck(chain, { part: name }) {
    const { task, findings } = chain.parts[name];
    return {
      text: [
        `Take a second look at one part of a larger change: ${name}. This folder is a copy of the project in which only this part was built. `
          + "An audit found the problems below, and the part was changed since.",
        RECHECK_RULE,
      ],
      sections: [["the task of this part", task], ["findings of the last audit", findingsText(findings)]],
    };
  },

  merger(chain, step, { commands }) {
    const { target, conflicts, report, tries } = chain.lane;
    const isPart = Object.hasOwn(chain.parts, target);
    const merged = mergedParts(chain);
    const inside = merged.length ? `the project with the parts ${merged.join(", ")}` : "the project";
    const { text, sections } = mergerTask(chain, { target, isPart, inside });
    const conflictText = conflicts.length
      ? `These files had conflicts: ${quoted(conflicts)}. Git marks most of them in the file. Without marks, one of the two versions lies there, and you decide which is right.`
      : "Git found no conflicts.";
    return {
      text: [
        text, ...(isPart || target === YOUR_CHANGES ? [`${conflictText} \`git diff\` in this folder shows exactly this merge.`] : []),
        chain.hasTests && commands
          ? `When you are done, the hub itself runs \`${commands.test}\` here and takes the result only if that passes. Its packages are installed.`
          : "Run the project's tests and report every command with its exit code. Install packages first if the tests need them.",
        KEEP_FILES,
      ],
      sections: [...sections, ...(report ? [[tries > 1 ? "what still fails" : "what fails", report]] : [])],
    };
  },

  "combined-audit"(chain) {
    const { open } = chain.final;
    return {
      text: [
        "Audit a finished change as a whole. Several workers built its parts separately, each was audited alone, and this folder holds them merged together.",
        "Look for what only shows now: names, formats and orders that do not match, the same thing built twice, something lost in a merge, a task that nobody finished."
          + (open.length ? " Also check that the findings below were solved, and report those that were not." : ""),
        'Set requestedRole to "test-writer" when important behavior across the parts has no test, and say in a finding what to test.',
      ],
      sections: [["the tasks", tasksText(chain, mergedParts(chain))], ...(open.length ? [["findings that were fixed and not looked at again", findingsText(open)]] : [])],
    };
  },
  "combined-recheck"(chain) {
    return {
      text: [
        "Take a second look at a finished change that several workers built in parts. An audit of the whole found the problems below, and it was changed since.",
        RECHECK_RULE,
      ],
      sections: [["findings of the last audit", findingsText(chain.final.findings)]],
    };
  },
  debloat(chain) {
    return {
      text: [
        "This folder holds a finished change that was audited and tested. Look in its changes for what can be simpler while everything still behaves the same.",
        "Only report. Somebody picks from your findings by number, so each has to make sense without the others. Report at most ten, the most valuable first, and only what is worth a change.",
      ],
      sections: [["what the change is for", tasksText(chain, mergedParts(chain))]],
    };
  },
};

const mergedParts = (chain) => Object.keys(chain.parts).filter((name) => chain.parts[name].phase === "merged");

function mergerTask(chain, { target, isPart, inside }) {
  if (isPart) {
    const others = mergedParts(chain);
    return {
      text: `This folder holds ${inside}, and git has just merged one more part: ${target}. Make the result right. `
        + 'When the part itself is wrong, change nothing for that and answer "part_wrong": its worker gets your summary.',
      sections: [
        ["the task of this part", chain.parts[target].task],
        // Otherwise it searches the history for what the other side meant.
        ...(others.length ? [["the tasks of the parts that are already in", tasksText(chain, others)]] : []),
      ],
    };
  }
  if (target === YOUR_CHANGES) {
    return {
      text: `This folder holds ${inside}. The owner of the project changed files there meanwhile, and git has just merged those changes on top. `
        + 'Keep what the owner meant. When both cannot stand together, answer "stuck" and say what has to be decided.',
      sections: [["the tasks of the parts", tasksText(chain, mergedParts(chain))]],
    };
  }
  if (target === "combined") {
    return {
      text: `This folder holds ${inside}. An auditor read the result as a whole. Solve these findings at their cause, and write the tests that are missing.`,
      sections: [["findings to solve", findingsText(chain.final.findings)]],
    };
  }
  const { proposals, picked } = chain.final;
  return {
    text: `This folder holds ${inside}, audited and tested. Make exactly these simplifications and nothing else. Everything has to behave as before.`,
    sections: [["simplifications to make", findingsText(proposals.filter(({ id }) => picked.includes(id)))]],
  };
}

const statusesOf = (chain, { kind }) => (
  kind === "merger" && Object.hasOwn(chain.parts, chain.lane.target) ? ["done", "stuck", "part_wrong"] : ["done", "stuck"]);

/**
 * The call for one step: { route, role, readOnly, skills, prompt, statuses }. `commands` are the project's saved commands,
 * and `skills` those that the architect chose for each part.
 */
export function stepCall(chain, step, { commands, skills = {} } = {}) {
  const { role, route } = ROLES[step.kind];
  const isReading = role === "auditor" || role === "debloater";
  const isWorker = route === "worker";
  const { text, sections } = PROMPTS[step.kind](chain, step, { commands });
  const { note, isInterrupted } = step.part ? chain.parts[step.part] : (step.kind === "merger" ? chain.lane : chain.final);
  const target = step.part ?? chain.lane?.target;
  const chosen = Object.hasOwn(chain.parts, target ?? "") ? skills[target] : Object.values(skills).flat();
  const statuses = isWorker ? statusesOf(chain, step) : undefined;
  return {
    route, role, statuses, readOnly: isReading,
    skills: isWorker ? [...new Set(chosen ?? [])] : ROLE_SKILLS[role],
    prompt: [
      ...text,
      ...(chain.inner > 0 ? [INNER_REPOSITORIES] : []),
      ...(chain.sparse ? [sparseNote(chain.sparse)] : []),
      ...(isInterrupted ? [INTERRUPTED] : []), isWorker ? resultBlock(statuses) : HANDOFF_ALWAYS,
      markedSections([...sections, ...(note ? [["instruction from the architect, who leads this work", note]] : [])]),
    ].join("\n\n"),
  };
}

/** The prompt that asks once more for the block, also for a helper that does not remember its answer. */
export function blockPrompt({ statuses }, { answer, error }) {
  return [
    `Your last answer could not be read by the program that waits for it: ${error} Do no new work. Answer only with the block that was missing.`,
    statuses ? resultBlock(statuses) : HANDOFF_ALWAYS,
    markedSections([["the end of your last answer", answer.slice(-ANSWER_TAIL_CHARS)]]),
  ].join("\n\n");
}

function resultError(value, statuses) {
  if (!isPlainObject(value)) return "the JSON block must be an object.";
  if (!statuses.includes(value.status)) return `status must be one of ${quoted(statuses)}.`;
  if (typeof value.summary !== "string" || !value.summary.trim()) return "summary is missing.";
  const { commands = [], question = "" } = value;
  if (!Array.isArray(commands) || !commands.every((entry) => typeof entry?.command === "string" && Number.isInteger(entry.exitCode))) {
    return "commands must be a list of {command, exitCode} with whole numbers.";
  }
  return typeof question === "string" ? undefined : "question must be text.";
}

/** What an answer means for the chain: { outcome }, or { error } when it has no valid block. */
export function readAnswer({ statuses }, answer) {
  const value = lastJsonBlock(answer);
  if (value === undefined) return { error: "it does not end with a valid JSON block." };
  const error = statuses ? resultError(value, statuses) : handoffError(value);
  if (error) return { error };
  if (!statuses) return { outcome: { findings: value.findings, wantsTests: value.requestedRole === "test-writer" } };
  const summary = value.summary.trim().slice(0, SUMMARY_CHARS);
  if (value.status === "stuck") return { outcome: { problem: value.question?.trim().slice(0, SUMMARY_CHARS) || summary } };
  const commands = (value.commands ?? []).slice(0, MAX_COMMANDS).map(({ command, exitCode }) => ({ command: command.slice(0, 300), exitCode }));
  return { outcome: { summary, commands, isPartWrong: value.status === "part_wrong" } };
}
