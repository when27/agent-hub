import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HUB_ROOT } from "../config.js";
import { isWithinRoot } from "../gemini-files.js";
import { canonical } from "../locks.js";
import { realHome } from "../updater/platform.js";
import { atomicWriteJson, atomicWriteText, withRunLock } from "./locks.js";
import { assertContained, projectRootForRunDir, readBoundedFile } from "./run.js";

export const BILLBOARD_SLOTS = Object.freeze(["glm", "qwen", "neon", "opus"]);

export const BILLBOARD_FILES = Object.freeze({
  glm: "note_glm.md",
  qwen: "note_qwen.md",
  neon: "note_neon.md",
  opus: "note_opus.md",
});

export const SEVERITIES = Object.freeze(["blocking", "major", "minor", "nit"]);
export const VERDICT_DECISIONS = Object.freeze(["accept", "reject", "defer"]);
export const MAX_PATCH_CYCLES = 2;

const VAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const VAULT_HASH_PATTERN = /^[0-9a-f]{24}$/;

export const LOCATION_PATTERN = /^(?![A-Za-z]:)(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?:[A-Za-z0-9._@+-]+\/)*[A-Za-z0-9._@+-]+(?::[1-9]\d*(?:-[1-9]\d*)?|#L[1-9]\d*(?:-L?[1-9]\d*)?)$/;

function createError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function currentTime(now) {
  if (typeof now === "function") return now();
  return Number.isFinite(now) ? now : Date.now();
}

function runJsonPath(runDir) {
  return path.join(runDir, "run.json");
}

function readRun(runDir) {
  const file = runJsonPath(runDir);
  assertContained(runDir, file);
  let raw;
  try {
    raw = readBoundedFile(file);
  } catch (error) {
    if (error.code === "ENOENT") throw createError("RUN_NOT_FOUND", `No run.json found in ${runDir}.`);
    throw error;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw createError("INVALID_RUN", "run.json is not valid JSON.");
  }
}

function writeRun(runDir, run) {
  const file = runJsonPath(runDir);
  assertContained(runDir, file);
  atomicWriteJson(file, run);
}

function readOptionalText(rootDir, filePath) {
  assertContained(rootDir, filePath);
  try {
    return readBoundedFile(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function noteFilePath(runDir, slot) {
  return path.join(runDir, "billboard", BILLBOARD_FILES[slot]);
}

function vaultNotePath(vaultDir, slot) {
  return path.join(vaultDir, `note_${slot}.md`);
}

function vaultSlotPath(vaultDir, slot) {
  return path.join(vaultDir, `slot_${slot}.json`);
}

function isUsableRegularFile(rootDir, filePath) {
  assertContained(rootDir, filePath);
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) throw createError("SYMLINK_REJECTED", `Refusing symlink or junction: ${filePath}`);
    return stat.isFile();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

function isVaultFolder(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** When a file in the folder was last written, or the folder itself when it is empty. */
function lastWrittenMs(folder) {
  const names = fs.readdirSync(folder);
  return Math.max(...(names.length ? names : ["."]).map((name) => fs.lstatSync(path.join(folder, name)).mtimeMs));
}

function removeOldVaultFolders(currentVault, at) {
  const parent = path.dirname(currentVault);
  let entries;
  try { entries = fs.readdirSync(parent, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    // A link counts as no directory here, so it stays.
    if (!entry.isDirectory() || !VAULT_HASH_PATTERN.test(entry.name) || entry.name === path.basename(currentVault)) continue;
    const folder = path.join(parent, entry.name);
    try {
      if (at - lastWrittenMs(folder) > VAULT_MAX_AGE_MS) fs.rmSync(folder, { recursive: true, force: true });
    } catch { /* it stays until the next run */ }
  }
}

/** Isolated hub-side vault directory for one run, outside the project workspace when possible. */
export function vaultDirForRun(runDir, stateDir, { home } = {}) {
  let canonicalRunDir;
  try {
    canonicalRunDir = fs.realpathSync.native(runDir);
  } catch {
    canonicalRunDir = path.resolve(runDir);
  }
  const hash = createHash("sha256").update(canonicalRunDir, "utf8").digest("hex").slice(0, 24);
  const base = stateDir || process.env.AGENT_HUB_STATE_DIR || HUB_ROOT;
  const oldVault = path.join(base, "run", "pipeline-vault", hash);
  const projectRoot = projectRootForRunDir(runDir);
  if (!projectRoot || !isWithinRoot(canonical(projectRoot), canonical(oldVault))) return oldVault;
  const homeVault = path.join(realHome(home), ".agent-hub", "pipeline-vault", hash);
  if (!isVaultFolder(homeVault) && isVaultFolder(oldVault)) return oldVault;
  return homeVault;
}

function resolveVaultDir(runDir, vaultDir, { stateDir, home } = {}) {
  if (vaultDir === undefined || vaultDir === null) return vaultDirForRun(runDir, stateDir, { home });
  if (typeof vaultDir !== "string" || !vaultDir.trim()) {
    throw createError("INVALID_VAULT", "vaultDir must be a non-empty string.");
  }
  return path.resolve(vaultDir);
}

function createPendingSlot() {
  return {
    status: "pending",
    model: "",
    submittedAt: null,
  };
}

function createPendingSlots() {
  return Object.fromEntries(BILLBOARD_SLOTS.map(slot => [slot, createPendingSlot()]));
}

function ensureBillboard(run) {
  if (!run.billboard || typeof run.billboard !== "object" || Array.isArray(run.billboard)) run.billboard = {};
  const billboard = run.billboard;
  if (!Number.isFinite(billboard.cycle)) {
    billboard.cycle = Number.isFinite(run.patchCycle) ? run.patchCycle : 0;
  }
  if (typeof billboard.unlocked !== "boolean") billboard.unlocked = false;
  if (!billboard.unlockedAt) billboard.unlockedAt = null;
  if (!billboard.slots || typeof billboard.slots !== "object" || Array.isArray(billboard.slots)) {
    billboard.slots = createPendingSlots();
  } else {
    for (const slot of BILLBOARD_SLOTS) {
      const entry = billboard.slots[slot];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) billboard.slots[slot] = createPendingSlot();
    }
  }
  return billboard;
}

function pendingSlotNames(runDir, run, vault) {
  const slots = run?.billboard?.slots && typeof run.billboard.slots === "object" ? run.billboard.slots : {};
  const unlocked = run?.billboard?.unlocked === true;
  const pending = [];
  for (const slot of BILLBOARD_SLOTS) {
    const entry = slots[slot];
    if (entry?.status !== "locked") {
      pending.push(slot);
      continue;
    }
    if (unlocked) {
      if (!isUsableRegularFile(runDir, noteFilePath(runDir, slot))) pending.push(slot);
    } else if (!isUsableRegularFile(vault, vaultNotePath(vault, slot))) {
      pending.push(slot);
    }
  }
  return pending;
}

function blindError(pending) {
  return createError(
    "BILLBOARD_BLIND",
    `Blind billboard is locked until all 4 slots submit. Pending: ${pending.join(", ")}.`,
    { pendingSlots: [...pending] },
  );
}

function evidenceError(message) {
  return createError("EVIDENCE_REQUIRED", message);
}

function assertHighPreset(run) {
  if (run.preset !== "high") {
    throw createError(
      "PRESET_UNSUPPORTED",
      `Blind billboard requires the high preset; this run uses ${JSON.stringify(run.preset ?? null)}.`,
    );
  }
}

function assertNotEscalated(run) {
  if (run.status === "escalated") {
    throw createError("PATCH_CAP_REACHED", "Run is escalated; billboard operations are refused.");
  }
}

function assertCompiledForBillboard(run) {
  const patchCycle = Number.isFinite(run.patchCycle) ? run.patchCycle : 0;
  const compiledCycle = Number.isFinite(run.compiled?.cycle) ? run.compiled.cycle : null;
  if (!run.compiled || compiledCycle !== patchCycle || run.stage !== "billboard") {
    throw createError(
      "STALE_COMPILE",
      "Run must be compiled for the current patch cycle before blind billboard review.",
    );
  }
}

function assertBillboardPreconditions(run) {
  assertHighPreset(run);
  assertNotEscalated(run);
  assertCompiledForBillboard(run);
}

function readContextFiles(runDir) {
  const taskSpec = readOptionalText(runDir, path.join(runDir, "task_spec.md"));
  const compiledBrief = readOptionalText(runDir, path.join(runDir, "compiled_brief.md"));
  const combinedDiff = readOptionalText(runDir, path.join(runDir, "combined.diff"));
  if (!compiledBrief.trim()) {
    throw createError(
      "DIFF_REQUIRED",
      "compiled_brief.md is missing or empty; compile the run before blind billboard review.",
    );
  }
  if (!combinedDiff.trim()) {
    throw createError(
      "DIFF_REQUIRED",
      "combined.diff is missing or empty; blind billboard review requires the raw diff.",
    );
  }
  return { taskSpec, compiledBrief, combinedDiff };
}

function locationRange(location) {
  const colon = /:([1-9]\d*)(?:-([1-9]\d*))?$/.exec(location);
  if (colon) {
    const start = Number(colon[1]);
    const end = colon[2] === undefined ? start : Number(colon[2]);
    return { start, end };
  }
  const hash = /#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(location);
  if (hash) {
    const start = Number(hash[1]);
    const end = hash[2] === undefined ? start : Number(hash[2]);
    return { start, end };
  }
  return null;
}

export function validateFinding(finding) {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
    throw evidenceError("Finding must be an object with location, issue, severity and evidence.");
  }
  if (typeof finding.location !== "string") throw evidenceError("Finding location must be a string.");
  const location = finding.location.trim();
  if (!location || location.includes("..") || location.startsWith("/") || /^[A-Za-z]:/.test(location) ||
      location.includes("\\") || !LOCATION_PATTERN.test(location)) {
    throw evidenceError(
      "Finding location must be a relative file path with a line number, for example src/foo.js:12.",
    );
  }
  const range = locationRange(location);
  if (!range || range.end < range.start) {
    throw evidenceError("Finding location line range must start at line 1 or later and must not be reversed.");
  }
  if (typeof finding.issue !== "string") throw evidenceError("Finding issue must be a string.");
  const issue = finding.issue.trim();
  if (!issue || issue.length > 1000) {
    throw evidenceError("Finding issue must be non-empty and at most 1000 characters.");
  }
  if (!SEVERITIES.includes(finding.severity)) {
    throw evidenceError(`Finding severity must be one of: ${SEVERITIES.join(", ")}.`);
  }
  if (typeof finding.evidence !== "string") throw evidenceError("Finding evidence must be a string.");
  const evidence = finding.evidence.trim();
  if (evidence.length < 10 || evidence.length > 2000) {
    throw evidenceError("Finding evidence must be a concrete failure path between 10 and 2000 characters.");
  }
  return { location, issue, severity: finding.severity, evidence };
}

export function formatBillboardNote({ slot, model = "", cycle = 0, summary = "", findings = [] } = {}) {
  if (!BILLBOARD_SLOTS.includes(slot)) {
    throw createError("INVALID_SLOT", `slot must be one of: ${BILLBOARD_SLOTS.join(", ")}.`);
  }
  const list = Array.isArray(findings) ? findings : [];
  const lines = [
    `# Blind Billboard Note: ${slot}`,
    "",
    `- slot: ${slot}`,
    `- model: ${String(model ?? "") || "unknown"}`,
    `- cycle: ${Number.isFinite(cycle) ? cycle : 0}`,
    `- findings: ${list.length}`,
    "",
    "## Summary",
    String(summary ?? "").trim() || "(none)",
    "",
    "## Findings",
  ];
  if (!list.length) {
    lines.push("No findings.");
  } else {
    list.forEach((finding, index) => {
      lines.push(
        `${index + 1}. location: ${finding.location}`,
        `   - issue: ${finding.issue}`,
        `   - severity: ${finding.severity}`,
        `   - evidence: ${finding.evidence}`,
        "",
      );
    });
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

export function readBillboardContext(runDir) {
  const run = readRun(runDir);
  assertBillboardPreconditions(run);
  return readContextFiles(runDir);
}

function normalizeStoredFinding(finding, slot, index) {
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
    throw createError("INVALID_VAULT", `Stored finding ${index + 1} for slot "${slot}" is invalid.`);
  }
  let validated;
  try {
    validated = validateFinding(finding);
  } catch (error) {
    throw createError("INVALID_VAULT", `Stored finding ${index + 1} for slot "${slot}" is invalid: ${error.message}`);
  }
  return {
    id: typeof finding.id === "string" && finding.id ? finding.id : `${slot}-${index + 1}`,
    sourceSlot: BILLBOARD_SLOTS.includes(finding.sourceSlot) ? finding.sourceSlot : slot,
    location: validated.location,
    issue: validated.issue,
    severity: validated.severity,
    evidence: validated.evidence,
  };
}

function readVaultRecord(vaultDir, slot, expectedCycle) {
  const slotFile = vaultSlotPath(vaultDir, slot);
  const noteFile = vaultNotePath(vaultDir, slot);
  let raw;
  try {
    raw = readBoundedFile(slotFile);
  } catch (error) {
    if (error.code === "ENOENT") throw createError("INVALID_VAULT", `Vault record for slot "${slot}" is missing.`);
    throw error;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw createError("INVALID_VAULT", `Vault record for slot "${slot}" is not valid JSON.`);
  }
  if (!record || typeof record !== "object" || Array.isArray(record) || !Array.isArray(record.findings)) {
    throw createError("INVALID_VAULT", `Vault record for slot "${slot}" is invalid.`);
  }
  if (record.slot !== undefined && record.slot !== slot) {
    throw createError("INVALID_VAULT", `Vault record slot mismatch for "${slot}".`);
  }
  if (Number.isFinite(expectedCycle) && Number.isFinite(record.cycle) && record.cycle !== expectedCycle) {
    throw createError(
      "STALE_COMPILE",
      `Vault record for slot "${slot}" belongs to cycle ${record.cycle}, not ${expectedCycle}.`,
    );
  }
  let note;
  try {
    note = readBoundedFile(noteFile);
  } catch (error) {
    if (error.code === "ENOENT") throw createError("INVALID_VAULT", `Vault note for slot "${slot}" is missing.`);
    throw error;
  }
  const findings = record.findings.map((finding, index) => normalizeStoredFinding(finding, slot, index));
  return { record, note, findings };
}

function cycleOf(run) {
  if (Number.isFinite(run.billboard?.cycle)) return run.billboard.cycle;
  return Number.isFinite(run.patchCycle) ? run.patchCycle : 0;
}

function loadUnlockedFindings(vault, cycle) {
  const findings = [];
  for (const slot of BILLBOARD_SLOTS) {
    const { findings: slotFindings } = readVaultRecord(vault, slot, cycle);
    findings.push(...slotFindings);
  }
  return findings;
}

export function submitBillboardNote(
  runDir,
  { slot, model = "", summary = "", findings = [], now = Date.now, vaultDir, stateDir, home } = {},
) {
  if (!BILLBOARD_SLOTS.includes(slot)) {
    throw createError("INVALID_SLOT", `slot must be one of: ${BILLBOARD_SLOTS.join(", ")}.`);
  }
  if (!Array.isArray(findings)) throw evidenceError("findings must be an array.");
  return withRunLock(runDir, () => {
    const run = readRun(runDir);
    const billboard = ensureBillboard(run);
    if (billboard.slots[slot]?.status === "locked") {
      throw createError("SLOT_LOCKED", `Billboard slot "${slot}" is already locked for cycle ${billboard.cycle}.`);
    }
    assertBillboardPreconditions(run);
    readContextFiles(runDir);
    const normalizedFindings = findings.map((finding, index) => {
      try {
        return validateFinding(finding);
      } catch (error) {
        error.message = `Finding ${index + 1}: ${error.message}`;
        throw error;
      }
    });

    const at = currentTime(now);
    const durableFindings = normalizedFindings.map((finding, index) => ({
      id: `${slot}-${index + 1}`,
      sourceSlot: slot,
      location: finding.location,
      issue: finding.issue,
      severity: finding.severity,
      evidence: finding.evidence,
    }));
    const note = formatBillboardNote({
      slot,
      model,
      cycle: billboard.cycle,
      summary,
      findings: normalizedFindings,
    });
    const vault = resolveVaultDir(runDir, vaultDir, { stateDir, home });
    const isNew = Boolean(fs.mkdirSync(vault, { recursive: true, mode: 0o700 }));
    if (isNew && path.basename(path.dirname(vault)) === "pipeline-vault") removeOldVaultFolders(vault, at);
    const vaultNoteFile = vaultNotePath(vault, slot);
    const vaultSlotFile = vaultSlotPath(vault, slot);
    assertContained(vault, vaultNoteFile);
    assertContained(vault, vaultSlotFile);
    atomicWriteText(vaultNoteFile, note);
    atomicWriteJson(vaultSlotFile, {
      version: 1,
      slot,
      model: String(model ?? ""),
      cycle: billboard.cycle,
      submittedAt: at,
      summary: String(summary ?? "").trim(),
      findings: durableFindings,
    });

    billboard.slots[slot] = {
      status: "locked",
      model: String(model ?? ""),
      submittedAt: at,
    };
    const completedCount = BILLBOARD_SLOTS.filter(name => billboard.slots[name]?.status === "locked").length;
    const allLocked = completedCount === BILLBOARD_SLOTS.length;
    if (!allLocked) {
      for (const name of BILLBOARD_SLOTS) {
        const entry = billboard.slots[name] && typeof billboard.slots[name] === "object" ? billboard.slots[name] : {};
        billboard.slots[name] = entry.status === "locked"
          ? {
            status: "locked",
            model: typeof entry.model === "string" ? entry.model : "",
            submittedAt: entry.submittedAt ?? null,
          }
          : createPendingSlot();
      }
    } else {
      const records = {};
      for (const name of BILLBOARD_SLOTS) {
        records[name] = readVaultRecord(vault, name, billboard.cycle);
      }
      for (const name of BILLBOARD_SLOTS) {
        const noteFile = noteFilePath(runDir, name);
        assertContained(runDir, noteFile);
        atomicWriteText(noteFile, records[name].note);
      }
      for (const name of BILLBOARD_SLOTS) {
        const record = records[name].record;
        const slotFindings = records[name].findings;
        billboard.slots[name] = {
          status: "locked",
          file: `billboard/${BILLBOARD_FILES[name]}`,
          model: typeof record.model === "string" ? record.model : "",
          submittedAt: Number.isFinite(record.submittedAt) ? record.submittedAt : at,
          findingCount: slotFindings.length,
          blockingCount: slotFindings.filter(finding => finding.severity === "blocking").length,
        };
      }
      billboard.unlocked = true;
      billboard.unlockedAt = at;
      run.stage = "reconcile";
    }
    run.updatedAt = at;
    writeRun(runDir, run);
    return {
      slot,
      locked: true,
      completedCount,
      totalSlots: BILLBOARD_SLOTS.length,
      allLocked,
      unlocked: billboard.unlocked === true,
    };
  });
}

export function readBillboardNotes(runDir, { vaultDir, stateDir, home } = {}) {
  const run = readRun(runDir);
  assertHighPreset(run);
  const vault = resolveVaultDir(runDir, vaultDir, { stateDir, home });
  const pending = pendingSlotNames(runDir, run, vault);
  if (run.billboard?.unlocked !== true || pending.length) {
    throw blindError(pending.length ? pending : [...BILLBOARD_SLOTS]);
  }
  const cycle = cycleOf(run);
  const notes = {};
  for (const slot of BILLBOARD_SLOTS) {
    const noteFile = noteFilePath(runDir, slot);
    assertContained(runDir, noteFile);
    try {
      notes[slot] = readBoundedFile(noteFile);
    } catch (error) {
      if (error.code === "ENOENT") throw blindError([slot]);
      throw error;
    }
  }
  const findings = loadUnlockedFindings(vault, cycle);
  const context = readContextFiles(runDir);
  return {
    cycle,
    unlockedAt: run.billboard?.unlockedAt ?? null,
    notes,
    findings,
    context,
  };
}

function normalizeDecision(decision, index, findingById, seenIds) {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
    throw createError("INVALID_DECISION", `Decision ${index + 1} must be an object.`);
  }
  if (!VERDICT_DECISIONS.includes(decision.decision)) {
    throw createError(
      "INVALID_DECISION",
      `Decision ${index + 1} must be one of: ${VERDICT_DECISIONS.join(", ")}.`,
    );
  }
  if (typeof decision.id !== "string" || !decision.id.trim()) {
    throw createError("INVALID_DECISION", `Decision ${index + 1} must reference an authoritative finding id.`);
  }
  const id = decision.id.trim();
  const finding = findingById.get(id);
  if (!finding) {
    throw createError("INVALID_DECISION", `Decision ${index + 1} references unknown finding id "${id}".`);
  }
  if (seenIds.has(id)) {
    throw createError("INVALID_DECISION", `Duplicate decision for finding id "${id}".`);
  }
  seenIds.add(id);
  const rationale = typeof decision.rationale === "string"
    ? decision.rationale.trim()
    : String(decision.rationale ?? "").trim();
  const hasEvidence = decision.hasEvidence === true;
  let finalDecision = decision.decision;
  let autoDropped = false;
  if (finding.severity === "nit" && (!hasEvidence || !rationale) && finalDecision === "accept") {
    finalDecision = "reject";
    autoDropped = true;
  }
  return {
    id: finding.id,
    sourceSlot: finding.sourceSlot,
    location: finding.location,
    severity: finding.severity,
    decision: finalDecision,
    rationale,
    hasEvidence,
    autoDropped,
  };
}

function formatFinalVerdict(verdict, decisions) {
  const lines = [
    "# Final Verdict",
    "",
    `- summary: ${verdict.summary || "(none)"}`,
    `- approvePush: ${verdict.approvePush}`,
    `- acceptedBlockers: ${verdict.acceptedBlockers}`,
    `- autoDroppedNits: ${verdict.autoDroppedNits}`,
    `- counts: accept=${verdict.counts.accept}, reject=${verdict.counts.reject}, defer=${verdict.counts.defer}`,
    `- submittedAt: ${new Date(verdict.submittedAt).toISOString()}`,
    "",
    "## Decisions",
  ];
  if (!decisions.length) {
    lines.push("None.");
  } else {
    decisions.forEach((decision, index) => {
      lines.push(
        `${index + 1}. id: ${decision.id}`,
        `   - sourceSlot: ${decision.sourceSlot}`,
        `   - location: ${decision.location}`,
        `   - severity: ${decision.severity}`,
        `   - decision: ${decision.decision}`,
        `   - autoDropped: ${decision.autoDropped}`,
        `   - hasEvidence: ${decision.hasEvidence}`,
        `   - rationale: ${decision.rationale || "(none)"}`,
        "",
      );
    });
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

export function submitFinalVerdict(
  runDir,
  { summary = "", decisions = [], approvePush = false, now = Date.now, vaultDir, stateDir, home } = {},
) {
  return withRunLock(runDir, () => {
    const run = readRun(runDir);
    assertHighPreset(run);
    assertNotEscalated(run);
    if (run.status === "completed") {
      throw createError("RUN_COMPLETED", "The run is already cleared for the push. Use start_patch_cycle to change and review it again.");
    }
    const vault = resolveVaultDir(runDir, vaultDir, { stateDir, home });
    const pending = pendingSlotNames(runDir, run, vault);
    if (run.billboard?.unlocked !== true || pending.length) {
      throw blindError(pending.length ? pending : [...BILLBOARD_SLOTS]);
    }
    if (!Array.isArray(decisions)) {
      throw createError("INVALID_DECISION", "decisions must be an array.");
    }
    const findings = loadUnlockedFindings(vault, cycleOf(run));
    const findingById = new Map(findings.map(finding => [finding.id, finding]));
    const seenIds = new Set();
    const normalizedDecisions = decisions.map((decision, index) =>
      normalizeDecision(decision, index, findingById, seenIds));
    const counts = { accept: 0, reject: 0, defer: 0 };
    for (const decision of normalizedDecisions) counts[decision.decision] += 1;
    const acceptedBlockers = normalizedDecisions.filter(
      decision => decision.decision === "accept" && decision.severity === "blocking",
    ).length;
    const autoDroppedNits = normalizedDecisions.filter(decision => decision.autoDropped).length;
    if (approvePush === true) {
      const decisionById = new Map(normalizedDecisions.map(decision => [decision.id, decision]));
      const blockingFindings = findings.filter(finding => finding.severity === "blocking");
      const unresolved = blockingFindings.filter(finding => {
        const decision = decisionById.get(finding.id);
        return !decision || decision.decision !== "reject" || !decision.rationale;
      });
      if (unresolved.length) {
        throw createError(
          "BLOCKERS_REMAIN",
          `Cannot approve push while ${unresolved.length} blocking finding(s) remain unresolved: ${unresolved.map(finding => finding.id).join(", ")}.`,
          { acceptedBlockers, unresolvedBlockers: unresolved.map(finding => finding.id) },
        );
      }
    }

    const at = currentTime(now);
    const verdict = {
      summary: String(summary ?? "").trim(),
      approvePush: approvePush === true,
      acceptedBlockers,
      counts,
      autoDroppedNits,
      submittedAt: at,
    };
    const verdictFile = path.join(runDir, "billboard", "final_verdict.md");
    assertContained(runDir, verdictFile);
    atomicWriteText(verdictFile, formatFinalVerdict(verdict, normalizedDecisions));
    // The debloat step comes after the audit. Runs from before that step have no `debloat` field.
    const debloatFirst = verdict.approvePush && run.debloat?.status === "pending";
    run.stage = debloatFirst ? "debloat" : verdict.approvePush ? "ready_to_push" : "reconcile";
    run.status = verdict.approvePush && !debloatFirst ? "completed" : "active";
    run.verdict = verdict;
    run.updatedAt = at;
    writeRun(runDir, run);
    return verdict;
  });
}

export function startPatchCycle(runDir, { reason = "", blockers = [], now = Date.now } = {}) {
  return withRunLock(runDir, () => {
    const run = readRun(runDir);
    assertHighPreset(run);
    if (run.status === "escalated") {
      throw createError(
        "PATCH_CAP_REACHED",
        "Run is already escalated; escalation is irreversible.",
        { remainingBlockers: Array.isArray(run.remainingBlockers) ? [...run.remainingBlockers] : [] },
      );
    }
    const current = Number.isFinite(run.patchCycle) ? run.patchCycle : 0;
    const at = currentTime(now);
    const blockerList = Array.isArray(blockers) ? [...blockers] : (blockers == null ? [] : [blockers]);

    if (current >= MAX_PATCH_CYCLES) {
      run.status = "escalated";
      run.stage = "escalated";
      run.escalatedAt = at;
      run.escalationReason = String(reason ?? "");
      run.remainingBlockers = blockerList;
      run.updatedAt = at;
      writeRun(runDir, run);
      throw createError(
        "PATCH_CAP_REACHED",
        `Patch cycle cap of ${MAX_PATCH_CYCLES} reached; run escalated.`,
        { remainingBlockers: [...blockerList] },
      );
    }

    const previousCycle = current;
    const nextCycle = current + 1;
    const billboardDir = path.join(runDir, "billboard");
    const archiveDir = path.join(billboardDir, `cycle_${previousCycle}`);
    assertContained(runDir, archiveDir);
    fs.mkdirSync(archiveDir, { recursive: true });
    const archivedFiles = [];
    const archiveOne = (sourcePath, targetName) => {
      assertContained(runDir, sourcePath);
      assertContained(runDir, path.join(archiveDir, targetName));
      let stat;
      try {
        stat = fs.lstatSync(sourcePath);
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (stat.isSymbolicLink()) throw createError("SYMLINK_REJECTED", `Refusing symlink run file: ${sourcePath}`);
      if (!stat.isFile()) return;
      const target = path.join(archiveDir, targetName);
      fs.rmSync(target, { force: true });
      fs.renameSync(sourcePath, target);
      archivedFiles.push(targetName);
    };
    archiveOne(path.join(runDir, "combined.diff"), "combined.diff");
    archiveOne(path.join(runDir, "compiled_brief.md"), "compiled_brief.md");
    archiveOne(path.join(runDir, "debloat.md"), "debloat.md");
    for (const entry of fs.readdirSync(billboardDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/^note_.+\.md$/.test(entry.name) && entry.name !== "final_verdict.md") continue;
      const source = path.join(billboardDir, entry.name);
      assertContained(runDir, source);
      const target = path.join(archiveDir, entry.name);
      fs.rmSync(target, { force: true });
      fs.renameSync(source, target);
      archivedFiles.push(entry.name);
    }
    for (const name of ["combined.diff", "compiled_brief.md"]) {
      const stale = path.join(runDir, name);
      assertContained(runDir, stale);
      if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
    }

    run.patchCycle = nextCycle;
    run.compiled = null;
    run.verdict = null;
    if (run.debloat) run.debloat = { status: "pending" };
    if (run.workers && typeof run.workers === "object" && !Array.isArray(run.workers)) {
      for (const worker of Object.values(run.workers)) {
        // Slots the plan never used stay unassigned in every cycle.
        if (worker && typeof worker === "object" && !Array.isArray(worker) && worker.status !== "unassigned") worker.status = "pending";
      }
    }
    run.billboard = {
      ...(run.billboard && typeof run.billboard === "object" && !Array.isArray(run.billboard) ? run.billboard : {}),
      cycle: nextCycle,
      unlocked: false,
      unlockedAt: null,
      slots: createPendingSlots(),
    };
    run.stage = "implement";
    run.status = "active";
    run.updatedAt = at;
    writeRun(runDir, run);
    return {
      runId: run.runId ?? null,
      preset: run.preset ?? null,
      stage: run.stage,
      status: run.status,
      patchCycle: run.patchCycle,
      maxPatchCycles: MAX_PATCH_CYCLES,
      archivedTo: `billboard/cycle_${previousCycle}`,
      archivedFiles,
      billboard: {
        cycle: nextCycle,
        unlocked: false,
        unlockedAt: null,
        completedCount: 0,
        totalSlots: BILLBOARD_SLOTS.length,
        slots: createPendingSlots(),
      },
    };
  });
}
