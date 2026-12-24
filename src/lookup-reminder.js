// Counts plain searches and file reads that follow each other without the hub, so that a hook can remind a main agent of
// the hub's tools while it works. Keeps one letter per tool call and nothing about it: no command, file or answer.
// Runs after many tool calls, so it loads nothing that it does not need.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chatFile } from "./review/chat-file.js";

const REMIND_AFTER = 6;
const MAX_REMINDERS = 3; // per prompt

const PLAIN_TOOLS = new Set(["Read", "Grep", "Glob"]);
const HUB_TOOL = /agent[-_]hub__(\w+)$/;
const HUB_SETUP = new Set(["get_skills", "list_agents", "list_models", "pipeline", "project_index"]);
// At the start of a command, not after a pipe: `npm test | tail` looks nothing up.
const READING_COMMAND = /(?:^|;|&&|\|\||\n)\s*(?:grep|rg|cat|sed\s+-n|head|tail|awk|find|fd|git\s+grep|get-content|gc|select-string|sls)\s(?![^;&|\n]*>)/i;

const countFile = (stateDir, chatId) => chatFile(stateDir, chatId, "lookups");
const claimFile = (stateDir, chatId, number) => chatFile(stateDir, chatId, `reminder-${number}`);

/** What a tool call was: "hub" for a hub search or helper, "plain" for a search or read without it, or undefined. */
export function lookupKind({ tool_name: tool, tool_input: input } = {}) {
  if (typeof tool !== "string") return undefined;
  const hubTool = HUB_TOOL.exec(tool)?.[1];
  if (hubTool) return HUB_SETUP.has(hubTool) ? undefined : "hub";
  if (PLAIN_TOOLS.has(tool)) return "plain";
  const command = Array.isArray(input?.command) ? input.command.join(" ") : input?.command;
  if (typeof command !== "string") return undefined;
  const [shown] = command.split("<<"); // the text of a here-document is not a command
  return READING_COMMAND.test(shown) ? "plain" : undefined;
}

/** A prompt starts from zero. Only called while a preset is selected: without the file nothing is counted. */
export function resetLookups(stateDir, chatId) {
  for (let number = 0; number < MAX_REMINDERS; number += 1) rmSync(claimFile(stateDir, chatId, number), { force: true });
  writeFileSync(countFile(stateDir, chatId), "");
}

/**
 * Notes a tool call and returns how many plain lookups came in a row when it is time for a reminder, otherwise 0.
 * Hooks of parallel calls run at the same time: adding a letter loses none, and the claim lets only one of them speak.
 */
export function noteLookup(stateDir, chatId, kind) {
  const file = countFile(stateDir, chatId);
  if (!existsSync(file)) return 0;
  appendFileSync(file, kind === "hub" ? "h" : "p");
  if (kind === "hub") return 0;
  const calls = readFileSync(file, "latin1");
  const reminders = calls.split("r").length - 1;
  const inRow = /p*$/.exec(calls)[0].length;
  if (inRow < REMIND_AFTER || reminders >= MAX_REMINDERS) return 0;
  try {
    writeFileSync(claimFile(stateDir, chatId, reminders), "", { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") return 0;
    throw error;
  }
  appendFileSync(file, "r");
  return inRow;
}
