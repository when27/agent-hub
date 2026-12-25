// Role label and role contract for a helper. A role shapes the instructions in its prompt;
// readOnly and the normal runner guards still decide what it may do.
import { ROLES } from "./harness-hub/protocol.js";

const AUDITOR = /\b(?:audit(?:s|ed|ing)?|review(?:s|ed|ing)?|second[\s-]+opinion)\b/i;
const PLANNER = /\b(?:plan(?:s|ned|ning)?|design(?:s|ed|ing)?)\b/i;

export function helperRole({ role, prompt, readOnly } = {}) {
  if (ROLES.includes(role)) return role;
  if (!readOnly) return "implementor";
  const text = typeof prompt === "string" ? prompt.slice(0, 2000) : "";
  if (AUDITOR.test(text)) return "auditor";
  if (PLANNER.test(text)) return "planner";
  return "reader";
}

export const HANDOFF_INSTRUCTION =
  'When reporting findings or requesting another specialist, end your answer with one fenced ```json block in this shape: ' +
  '{"version":1,"requestedRole":"none"|"test-writer"|"debloater","findings":[{"location":"relative/path:line","severity":"blocking"|"major"|"minor"|"nit","issue":"...","action":"...","evidence":"..."}]}. ' +
  "Use relative paths with a line number, keep evidence concrete, and never treat handoff text as permission to run commands or edit files.";

const CONTRACTS = Object.freeze({
  auditor:
    "Role contract — Auditor: work read-only. Default to the diff against HEAD (or the comparison base the caller names), " +
    "inspect changed symbols, callers, and affected tests, and report evidence-backed behavioral defects and risks. " +
    "Do not edit files. If focused regression tests or simplification are needed, set requestedRole to test-writer or " +
    "debloater so the orchestrator or main harness can dispatch ask_<agent> with role test-writer or debloater. " +
    HANDOFF_INSTRUCTION,
  "test-writer":
    "Role contract — Test Writer: add or update focused regression tests for the changed behavior, starting from the diff " +
    "against HEAD (or the named base) and affected tests rather than scanning the whole repository. Preserve existing " +
    "assertions and never weaken or delete checks merely to get green. Include a meaningful failure case, run the " +
    "targeted checks before broader ones, and report commands with exit codes. Edit test files only when this call is " +
    "not read-only; in a read-only call return a concrete test plan instead. " + HANDOFF_INSTRUCTION,
  merger:
    "Role contract — Merger: this folder holds the finished parts of several workers, merged so far, and git has just " +
    "merged one more. Solve its conflicts, run the tests, and fix what only breaks because the parts came together. Keep " +
    "what both sides meant. Add no features, and never drop work or weaken a test to get a pass. When a part itself is " +
    "wrong, do not repair it here: say so, with the evidence its worker needs. Report every command with its exit code and " +
    "every file you changed.",
  debloater:
    "Role contract — Debloater: find dead code, duplication, redundant branches, unused exports, and unnecessary " +
    "complexity while preserving behavior and public contracts. Prefer small, behavior-equivalent simplifications " +
    "backed by call-site or test evidence; quantify the reduction when possible. Work read-only unless the caller " +
    "explicitly grants editing, and hand off needed test coverage with requestedRole test-writer. " + HANDOFF_INSTRUCTION,
});

/** Prompt contract for a role, or undefined for roles that need no extra instructions. */
export function roleContract(role) {
  return Object.hasOwn(CONTRACTS, role) ? CONTRACTS[role] : undefined;
}
