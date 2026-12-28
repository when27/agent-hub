// Plain-data comparison of two recorded runs and terminal formatting for runs, trees and
// comparisons. Everything printed has control characters stripped, because answers and prompts
// come from other programs.

const SETTING_KEYS = Object.freeze([
  "caller", "agent", "model", "effort", "role", "readOnly", "alibaba", "provider", "profile", "skills",
  "timeoutSec", "folder",
]);

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

export function clean(value) {
  return String(value ?? "").replace(CONTROL, "");
}

export function shortLine(value, max = 200) {
  const text = String(value ?? "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sameJson(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function findingsOf(run) {
  const findings = run?.handoff?.findings;
  return Array.isArray(findings) ? findings.filter((finding) => finding !== null && typeof finding === "object") : [];
}

function changesOf(run) {
  const files = run?.checkpoint?.files;
  return Array.isArray(files) ? files.filter((change) => change !== null && typeof change === "object") : [];
}

function groupByLocation(findings) {
  const groups = new Map();
  for (const finding of findings) {
    const location = typeof finding.location === "string" ? finding.location : "";
    if (!groups.has(location)) groups.set(location, []);
    groups.get(location).push(finding);
  }
  return groups;
}

/** Compare two runs as plain data: settings, status, timing, findings and changed files. */
export function compareRuns(a, b) {
  const left = a ?? {};
  const right = b ?? {};
  const settings = [];
  for (const key of SETTING_KEYS) {
    const va = left[key] ?? null;
    const vb = right[key] ?? null;
    if (!sameJson(va, vb)) settings.push({ key, a: va, b: vb });
  }
  const msA = Number.isFinite(left.ms) ? left.ms : null;
  const msB = Number.isFinite(right.ms) ? right.ms : null;
  const answerLength = (run) => (typeof run?.answer === "string" ? run.answer.length : 0);

  const findingsA = findingsOf(left);
  const findingsB = findingsOf(right);
  const groupsA = groupByLocation(findingsA);
  const groupsB = groupByLocation(findingsB);
  const bothLocations = [...groupsA.keys()].filter((location) => groupsB.has(location));
  const findings = {
    both: bothLocations.map((location) => {
      const aFindings = groupsA.get(location);
      const bFindings = groupsB.get(location);
      return { location, a: aFindings, b: bFindings, identical: sameJson(aFindings, bFindings) };
    }),
    onlyA: findingsA.filter((finding) => !groupsB.has(finding.location)),
    onlyB: findingsB.filter((finding) => !groupsA.has(finding.location)),
  };

  const changesA = changesOf(left);
  const changesB = changesOf(right);
  const filesA = new Map(changesA.map((change) => [change.path, change]));
  const filesB = new Map(changesB.map((change) => [change.path, change]));
  const bothPaths = [...filesA.keys()].filter((path) => filesB.has(path));
  const files = {
    both: bothPaths.map((path) => {
      const ca = filesA.get(path);
      const cb = filesB.get(path);
      return {
        path,
        a: ca,
        b: cb,
        identical: ca.kind === cb.kind && ca.after === cb.after && ca.before === cb.before,
        sameResult: ca.kind === cb.kind && ca.after === cb.after,
      };
    }),
    onlyA: changesA.filter((change) => !filesB.has(change.path)),
    onlyB: changesB.filter((change) => !filesA.has(change.path)),
  };

  return {
    a: { id: left.id ?? null, at: left.at ?? null, status: left.status ?? null, agent: left.agent ?? null },
    b: { id: right.id ?? null, at: right.at ?? null, status: right.status ?? null, agent: right.agent ?? null },
    settings,
    status: { a: left.status ?? null, b: right.status ?? null, same: left.status === right.status },
    duration: {
      a: msA,
      b: msB,
      delta: msA !== null && msB !== null ? msB - msA : null,
    },
    answers: { a: answerLength(left), b: answerLength(right) },
    findings,
    files,
  };
}

function formatValue(value) {
  if (Array.isArray(value)) return `[${value.map((item) => clean(item)).join(", ")}]`;
  if (value === null || value === undefined) return "null";
  return clean(value);
}

function runSummary(run) {
  const prompt = shortLine(run.prompt, 60);
  return [
    clean(run.id), clean(run.at), clean(run.status), clean(run.agent), `${Number.isFinite(run.ms) ? run.ms : 0}ms`,
    clean(run.folder), prompt,
  ].filter((part) => part !== "").join("  ");
}

/** One run as terminal text. */
export function formatRun(run) {
  if (!run || typeof run !== "object") return "No run.";
  const lines = [];
  lines.push(`Run ${clean(run.id)}`);
  lines.push(`  at: ${clean(run.at)}  status: ${clean(run.status)}  duration: ${Number.isFinite(run.ms) ? run.ms : 0} ms`);
  lines.push(`  caller: ${clean(run.caller)}  agent: ${clean(run.agent)}  model: ${clean(run.model)}  effort: ${clean(run.effort)}`);
  lines.push(`  role: ${clean(run.role)}  readOnly: ${run.readOnly === true}  alibaba: ${run.alibaba === true}`);
  lines.push(`  provider: ${clean(run.provider)}  profile: ${clean(run.profile)}  timeoutSec: ${clean(run.timeoutSec)}`);
  lines.push(`  folder: ${clean(run.folder)}`);
  if (typeof run.prompt === "string") lines.push(`  prompt: ${shortLine(run.prompt, 160)}`);
  lines.push(`  answer: ${typeof run.answer === "string" ? `${run.answer.length} chars` : "none"}`);
  if (run.error) lines.push(`  error: ${shortLine(run.error, 200)}`);
  if (run.handoff) {
    const findings = findingsOf(run);
    lines.push(`  handoff: ${findings.length} finding(s), requestedRole ${clean(run.handoff.requestedRole)}`);
  }
  if (run.checkpoint) {
    const files = changesOf(run);
    lines.push(`  checkpoint: ${clean(run.checkpoint.state)}  files: ${files.length}  notCovered: ${(run.checkpoint.notCovered ?? []).length}`);
    if (files.length > 0) {
      lines.push("  files changed:");
      const shown = files.slice(0, 50);
      for (const change of shown) {
        const renamed = change.from ? `  (was named ${clean(change.from)})` : "";
        lines.push(`    ${clean(change.kind)} ${clean(change.path)}${renamed}`);
      }
      if (files.length > shown.length) lines.push(`    ... and ${files.length - shown.length} more file(s)`);
    }
  } else {
    lines.push("  checkpoint: none");
  }
  const steps = Array.isArray(run.steps) ? run.steps : [];
  if (steps.length > 0) {
    lines.push("  steps:");
    const shown = steps.slice(0, 50);
    for (const step of shown) {
      lines.push(`    [${clean(step.kind)}] ${clean(step.state)} ${shortLine(step.text, 200)}`);
    }
    if (steps.length > shown.length) lines.push(`    ... ${steps.length - shown.length} more step(s)`);
  }
  return lines.join("\n");
}

/** A list of runs as terminal text, one line each. */
export function formatRuns(list) {
  if (!Array.isArray(list) || list.length === 0) return "No recorded runs.";
  return list.map(runSummary).join("\n");
}

/** Runs under their parent run, indented. Parent ids that are not in the list stay at the root. */
export function formatTree(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return "No recorded runs.";
  const byId = new Map(runs.filter((run) => run && typeof run.id === "string").map((run) => [run.id, run]));
  const children = new Map();
  const roots = [];
  for (const run of runs) {
    if (!run || typeof run.id !== "string") continue;
    const parent = typeof run.parent === "string" && run.parent !== run.id && byId.has(run.parent) ? run.parent : null;
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(run);
    } else {
      roots.push(run);
    }
  }
  const time = (run) => {
    const parsed = Date.parse(run.at);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const order = (list) => list.slice().sort((a, b) => time(a) - time(b) || String(a.id).localeCompare(String(b.id)));
  const lines = [];
  const seen = new Set();
  const walk = (run, depth) => {
    if (!run || seen.has(run.id)) return;
    seen.add(run.id);
    lines.push(`${"  ".repeat(depth)}${runSummary(run)}`);
    for (const child of order(children.get(run.id) ?? [])) walk(child, depth + 1);
  };
  for (const root of order(roots)) walk(root, 0);
  // A parent loop leaves its runs unvisited; print them at the root so nothing disappears.
  for (const run of order(runs)) walk(run, 0);
  return lines.join("\n");
}

/** A comparison from compareRuns as terminal text. */
export function formatComparison(result) {
  if (!result || typeof result !== "object") return "No comparison.";
  const lines = [];
  lines.push(`Compare ${clean(result.a?.id)} with ${clean(result.b?.id)}`);
  lines.push("Settings that differ:");
  if (!result.settings || result.settings.length === 0) {
    lines.push("  (none)");
  } else {
    for (const setting of result.settings) {
      lines.push(`  ${clean(setting.key)}: ${formatValue(setting.a)} -> ${formatValue(setting.b)}`);
    }
  }
  lines.push(`Status: ${clean(result.status?.a)} -> ${clean(result.status?.b)}${result.status?.same ? " (same)" : ""}`);
  const delta = result.duration?.delta;
  lines.push(`Duration: ${formatValue(result.duration?.a)} ms -> ${formatValue(result.duration?.b)} ms${delta === null || delta === undefined ? "" : ` (${delta >= 0 ? "+" : ""}${delta} ms)`}`);
  lines.push(`Answer length: ${formatValue(result.answers?.a)} chars -> ${formatValue(result.answers?.b)} chars`);
  lines.push("Findings:");
  const findings = result.findings ?? { both: [], onlyA: [], onlyB: [] };
  if (findings.both.length === 0 && findings.onlyA.length === 0 && findings.onlyB.length === 0) {
    lines.push("  (none)");
  }
  for (const match of findings.both) {
    const describe = (list) => list.map((finding) => `${clean(finding.severity)}: ${shortLine(finding.issue, 60)}`).join("; ");
    lines.push(`  both ${clean(match.location)}: a=[${describe(match.a)}] b=[${describe(match.b)}]${match.identical ? " (identical)" : ""}`);
  }
  for (const finding of findings.onlyA) {
    lines.push(`  only a ${clean(finding.location)}: ${clean(finding.severity)} ${shortLine(finding.issue, 80)}`);
  }
  for (const finding of findings.onlyB) {
    lines.push(`  only b ${clean(finding.location)}: ${clean(finding.severity)} ${shortLine(finding.issue, 80)}`);
  }
  lines.push("Files changed:");
  const files = result.files ?? { both: [], onlyA: [], onlyB: [] };
  if (files.both.length === 0 && files.onlyA.length === 0 && files.onlyB.length === 0) {
    lines.push("  (none)");
  }
  for (const file of files.both) {
    lines.push(`  both ${clean(file.path)}: ${clean(file.a?.kind)} / ${clean(file.b?.kind)} (${file.identical ? "identical" : "different"})`);
  }
  for (const change of files.onlyA) lines.push(`  only a ${clean(change.path)}: ${clean(change.kind)}`);
  for (const change of files.onlyB) lines.push(`  only b ${clean(change.path)}: ${clean(change.kind)}`);
  return lines.join("\n");
}
