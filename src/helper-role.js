// Label for a helper node in the Harness Hub tree. It never changes what a helper may do.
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