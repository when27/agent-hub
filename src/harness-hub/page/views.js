// Changelog Markdown parser, presets locks and billboard board data, and model option helpers.
// Links in the changelog with https: are shown as text with their address, never clickable.
import {
  OPERATION_PRESETS,
  normalizeRoleOverride,
  resolveBillboardSlotLabels,
} from "./model.js";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendInline(parent, text) {
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      parent.appendChild(document.createTextNode(buf));
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close !== -1) {
        flush();
        parent.appendChild(el("code", "", text.slice(i + 1, close)));
        i = close + 1;
        continue;
      }
    }

    if (ch === "[") {
      const mid = text.indexOf("](", i + 1);
      if (mid !== -1) {
        const end = text.indexOf(")", mid + 2);
        if (end !== -1) {
          const label = text.slice(i + 1, mid);
          const url = text.slice(mid + 2, end).trim();
          flush();
          if (url.toLowerCase().startsWith("https:")) {
            const span = el("span", "md-link-text", label ? `${label} (${url})` : url);
            parent.appendChild(span);
          } else {
            parent.appendChild(document.createTextNode(label || url));
          }
          i = end + 1;
          continue;
        }
      }
    }

    if (ch === "*" && text[i + 1] === "*") {
      const close = text.indexOf("**", i + 2);
      if (close !== -1 && close > i + 2) {
        flush();
        const strong = document.createElement("strong");
        appendInline(strong, text.slice(i + 2, close));
        parent.appendChild(strong);
        i = close + 2;
        continue;
      }
    }

    buf += ch;
    i += 1;
  }
  flush();
}

/** Whether a line carries on the paragraph or list item before it, as lines of a wrapped file do. */
function continuesText(line) {
  return Boolean(line?.trim()) && !/^#{1,6}\s|^\s*(`{3,}|~{3,}|[-*+]\s|\d+[.)]\s)/.test(line);
}

export function renderMarkdownToDom(markdown, installedVersion = "") {
  const container = el("div", "md");
  const versions = [];
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})/.exec(line.trim());
    if (fence) {
      const mark = fence[1];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(mark)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = document.createElement("pre");
      pre.appendChild(el("code", "", codeLines.join("\n")));
      container.appendChild(pre);
      continue;
    }

    // Headings
    const hMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      const h = document.createElement(`h${level}`);
      appendInline(h, text);
      if (level === 2) {
        const verMatch = /^(\d+\.\d+\.\d+)/.exec(text);
        const label = verMatch ? verMatch[1] : text;
        const isInstalled = Boolean(installedVersion && (label === installedVersion || text.startsWith(installedVersion)));
        versions.push({ label, installed: isInstalled });
      }
      container.appendChild(h);
      i += 1;
      continue;
    }

    // Lists
    const ulMatch = /^\s*[-*+]\s+(.*)$/.exec(line);
    const olMatch = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ulMatch || olMatch) {
      const isOrdered = Boolean(olMatch);
      const list = document.createElement(isOrdered ? "ol" : "ul");
      while (i < lines.length) {
        const m = isOrdered
          ? /^\s*\d+[.)]\s+(.*)$/.exec(lines[i])
          : /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        const item = [m[1]];
        i += 1;
        while (continuesText(lines[i])) {
          item.push(lines[i].trim());
          i += 1;
        }
        const li = document.createElement("li");
        appendInline(li, item.join(" "));
        list.appendChild(li);
      }
      container.appendChild(list);
      continue;
    }

    // Paragraph
    const para = [line];
    i += 1;
    while (continuesText(lines[i])) {
      para.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    appendInline(p, para.join(" "));
    container.appendChild(p);
  }

  return { container, versions };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toCount(value) {
  if (Array.isArray(value)) return value.length;
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 1;
  }
  return 0;
}

function formatLockTtl(remainingMs) {
  if (!Number.isFinite(remainingMs)) return { expired: false, text: "—" };
  if (remainingMs <= 0) return { expired: true, text: "Expired" };
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return { expired: false, text: `${totalSec}s left` };
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return { expired: false, text: `${mins}m ${String(secs).padStart(2, "0")}s left` };
}

function describeLockTtl(lock, nowMs = Date.now()) {
  if (lock.expired === true || lock.isExpired === true || lock.is_expired === true) {
    return { expired: true, text: "Expired", expiresAt: null };
  }
  let expiresAt = null;
  const expires = lock.expiresAt ?? lock.expires_at ?? lock.expires ?? lock.expiry ?? lock.until;
  if (Number.isFinite(expires)) {
    const expiresMs = expires < 1e11 ? expires * 1000 : expires;
    expiresAt = expiresMs;
  }
  if (expiresAt === null) {
    for (const key of ["ttlRemainingMs", "remainingMs", "ttl_remaining_ms"]) {
      if (Number.isFinite(lock[key])) {
        expiresAt = nowMs + lock[key];
        break;
      }
    }
  }
  if (expiresAt === null) {
    for (const key of ["ttlRemainingSec", "remainingSec", "ttlRemaining", "ttl_remaining_sec", "ttlSec", "ttl_sec", "ttl"]) {
      if (Number.isFinite(lock[key])) {
        expiresAt = nowMs + lock[key] * 1000;
        break;
      }
    }
  }
  if (expiresAt === null) {
    for (const key of ["ttlMs", "ttl_ms"]) {
      if (Number.isFinite(lock[key])) {
        expiresAt = nowMs + lock[key];
        break;
      }
    }
  }
  if (expiresAt === null) return { expired: false, text: "—", expiresAt: null };
  return { ...formatLockTtl(expiresAt - nowMs), expiresAt };
}

/** Update rendered lock TTL cells in place so the countdown ticks without rebuilding the view. */
export function tickLockCountdowns(root) {
  if (!root) return;
  const nowMs = Date.now();
  for (const span of root.querySelectorAll(".lock-ttl[data-expires-at]")) {
    const expiresAt = Number(span.getAttribute("data-expires-at"));
    if (!Number.isFinite(expiresAt)) continue;
    const { expired, text } = formatLockTtl(expiresAt - nowMs);
    if (span.textContent !== text) span.textContent = text;
    span.classList.toggle("is-expired", expired);
    span.classList.toggle("is-active", !expired);
    span.classList.remove("is-unknown");
  }
}

export function normalizeLocks(raw) {
  const locks = [];
  const push = (entry, fallbackWorker) => {
    if (typeof entry === "string") entry = { path: entry };
    if (!isPlainObject(entry)) return;
    const worker = String(entry.workerId ?? entry.worker_id ?? entry.worker ?? entry.id ?? entry.owner ?? fallbackWorker ?? "Unknown");
    let paths = entry.paths ?? entry.lockedPaths ?? entry.locked_paths ?? entry.directories ?? entry.dirs ?? entry.directory ?? entry.path ?? entry.dir ?? [];
    if (typeof paths === "string") paths = [paths];
    if (!Array.isArray(paths)) paths = [];
    const cleanPaths = paths.filter((value) => typeof value === "string" && value.trim());
    locks.push({ worker, paths: cleanPaths, ttl: describeLockTtl(entry) });
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) push(entry);
  } else if (isPlainObject(raw)) {
    const nested = raw.locks ?? raw.items ?? raw.entries;
    if (Array.isArray(nested)) {
      for (const entry of nested) push(entry);
    } else if (isPlainObject(nested)) {
      for (const [worker, entry] of Object.entries(nested)) push(entry, worker);
    } else {
      for (const [worker, entry] of Object.entries(raw)) push(entry, worker);
    }
  }
  return locks;
}

function summarizeVerdict(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (isPlainObject(value)) {
    for (const key of ["summary", "verdict", "decision", "reason", "text", "message"]) {
      if (typeof value[key] === "string" && value[key].trim()) return value[key].trim();
    }
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

const BILLBOARD_SLOT_KEYS = Object.freeze(["glm", "qwen", "opus", "neon"]);
// Position of each backend slot key in OPERATION_PRESETS.high.billboardSlots (glm, qwen, neon, opus).
const BILLBOARD_SLOT_DEFAULT_INDEX = Object.freeze({ glm: 0, qwen: 1, opus: 3, neon: 2 });

function normalizeSlotToken(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function billboardSlotAliases(entry) {
  if (!isPlainObject(entry)) return [];
  return [entry.slot, entry.slotKey, entry.slot_key, entry.key, entry.id, entry.name, entry.model, entry.label]
    .filter((value) => typeof value === "string" && value.trim());
}

function billboardSlotSpecs(settings) {
  const defaults = OPERATION_PRESETS.high.billboardSlots;
  const labels = resolveBillboardSlotLabels(settings);
  return BILLBOARD_SLOT_KEYS.map((key, index) => {
    const defaultIndex = BILLBOARD_SLOT_DEFAULT_INDEX[key];
    const defaultName = typeof defaults?.[defaultIndex] === "string" && defaults[defaultIndex]
      ? defaults[defaultIndex]
      : key;
    return { key, defaultName, label: labels[index], defaultIndex };
  });
}

export function resolveBillboard(run, settings = {}) {
  const specs = billboardSlotSpecs(settings);
  const expected = specs.map((spec) => spec.label);
  const raw = run?.billboard ?? run?.blindBillboard ?? run?.blind_billboard ?? run?.billboardBoard ?? null;
  const rawSlots = isPlainObject(raw) ? (raw.slots ?? raw.entries ?? raw.models ?? raw.results) : raw;

  const entries = [];
  if (Array.isArray(rawSlots)) {
    for (const item of rawSlots) {
      if (typeof item === "string") {
        entries.push({ value: { model: item }, aliases: [item], raw: item });
      } else if (isPlainObject(item)) {
        entries.push({ value: item, aliases: billboardSlotAliases(item), raw: item });
      } else {
        entries.push(null);
      }
    }
  } else if (isPlainObject(rawSlots)) {
    for (const [key, item] of Object.entries(rawSlots)) {
      const value = isPlainObject(item)
        ? item
        : { status: typeof item === "string" ? item : item ? "done" : "pending" };
      entries.push({ value, aliases: [key, ...billboardSlotAliases(item)], raw: item });
    }
  }

  const claimed = new Set();
  const findEntry = (spec) => {
    const wanted = new Set([spec.key, spec.defaultName, spec.label].map(normalizeSlotToken).filter(Boolean));
    for (const entry of entries) {
      if (!entry || claimed.has(entry)) continue;
      if (entry.aliases.some((alias) => wanted.has(normalizeSlotToken(alias)))) return entry;
    }
    return null;
  };

  const slots = specs.map((spec) => {
    let entry = findEntry(spec);
    if (entry) {
      claimed.add(entry);
    } else if (Array.isArray(rawSlots)) {
      // Legacy arrays ordered like billboardSlots with no identifying fields.
      const positional = entries[spec.defaultIndex];
      if (
        positional
        && !claimed.has(positional)
        && (typeof positional.raw === "string" || positional.aliases.length === 0)
      ) {
        claimed.add(positional);
        entry = typeof positional.raw === "string"
          ? { value: { model: spec.defaultName, status: positional.raw }, aliases: [], raw: positional.raw }
          : positional;
      }
    }
    const obj = isPlainObject(entry?.value) ? entry.value : {};
    const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";
    const locked = obj.locked === true
      || obj.done === true
      || obj.complete === true
      || obj.completed === true
      || /lock|done|complete|finish|ready/.test(status);
    return {
      name: spec.label,
      locked,
      findings: toCount(obj.findings ?? obj.findingCount ?? obj.finding_count ?? obj.findingsCount ?? obj.issues),
      blocking: toCount(obj.blocking ?? obj.blockingCount ?? obj.blocking_count ?? obj.blockers ?? obj.blockingIssues),
      verdict: summarizeVerdict(obj.final_verdict ?? obj.finalVerdict ?? obj.verdict ?? obj.summary ?? null),
    };
  });

  const board = isPlainObject(raw) ? raw : {};
  const lockedRaw = board.lockedCount ?? board.locked_count ?? board.lockedSlots ?? board.locked;
  let lockedCount = NaN;
  if (lockedRaw === true) lockedCount = expected.length;
  else if (Number.isFinite(lockedRaw)) lockedCount = Math.floor(lockedRaw);
  else if (typeof lockedRaw === "string") {
    const match = /^(\d+)\s*\/\s*(\d+)$/.exec(lockedRaw.trim());
    if (match) lockedCount = Number(match[1]);
  }
  if (!Number.isFinite(lockedCount)) lockedCount = slots.filter((slot) => slot.locked).length;
  lockedCount = Math.max(0, Math.min(expected.length, lockedCount));

  const unlockedRaw = board.unlocked ?? board.isUnlocked ?? board.is_unlocked ?? run.billboardUnlocked ?? run.billboard_unlocked;
  const unlocked = unlockedRaw === true || (unlockedRaw !== false && lockedCount >= expected.length);
  const findings = toCount(board.findingsCount ?? board.findings_count ?? board.findings)
    || slots.reduce((sum, slot) => sum + slot.findings, 0);
  const blocking = toCount(board.blockingCount ?? board.blocking_count ?? board.blocking)
    || slots.reduce((sum, slot) => sum + slot.blocking, 0);
  const verdict = summarizeVerdict(
    board.final_verdict ?? board.finalVerdict ?? board.verdict
      ?? run.final_verdict ?? run.finalVerdict ?? run.verdict
      ?? slots.find((slot) => slot.verdict)?.verdict ?? null
  );
  return { expected, slots, lockedCount, unlocked, findings, blocking, verdict };
}

const ROLE_AGENT_TITLES = Object.freeze({
  claude: "Claude Code",
  codex: "OpenAI Codex",
  antigravity: "Google Antigravity",
  deepseek: "DeepSeek Harness",
  gemini: "Gemini / Helium",
  qwen: "Qwen",
  glm: "GLM",
});

export function agentTitleMap(models) {
  const map = { ...ROLE_AGENT_TITLES };
  const list = Array.isArray(models?.agents) ? models.agents : [];
  for (const entry of list) {
    if (!isPlainObject(entry)) continue;
    const agent = typeof entry.agent === "string" && entry.agent
      ? entry.agent
      : (typeof entry.name === "string" && entry.name ? entry.name : "");
    if (!agent) continue;
    const title = typeof entry.title === "string" && entry.title
      ? entry.title
      : (typeof entry.label === "string" && entry.label ? entry.label : "");
    if (title) map[agent] = title;
  }
  return map;
}

export function overrideBaseKey(base) {
  return JSON.stringify([
    typeof base?.agent === "string" ? base.agent : "",
    typeof base?.model === "string" ? base.model : "",
    typeof base?.provider === "string" ? base.provider : "",
    typeof base?.profile === "string" ? base.profile : "",
    base?.alibaba === true ? 1 : 0,
  ]);
}

function baseOverrideForOption(option) {
  const raw = {};
  if (typeof option.agent === "string" && option.agent) raw.agent = option.agent;
  if (option.alibaba === true) {
    raw.alibaba = true;
  } else {
    if (typeof option.model === "string" && option.model) raw.model = option.model;
    if (typeof option.provider === "string" && option.provider) raw.provider = option.provider;
    if (typeof option.profile === "string" && option.profile) raw.profile = option.profile;
  }
  return normalizeRoleOverride(raw) ?? null;
}

function normalizeModelOption(raw, inheritedAgent = "") {
  if (!isPlainObject(raw)) return null;
  const agent = typeof raw.agent === "string" && raw.agent ? raw.agent : inheritedAgent;
  if (!agent) return null;
  const model = typeof raw.model === "string" ? raw.model : (typeof raw.id === "string" ? raw.id : "");
  const provider = typeof raw.provider === "string" ? raw.provider : "";
  const profile = typeof raw.profile === "string" ? raw.profile : "";
  const alibaba = raw.alibaba === true;
  const efforts = Array.isArray(raw.efforts)
    ? raw.efforts.filter((level) => typeof level === "string" && level)
    : [];
  const effortDefault = typeof raw.effortDefault === "string" && raw.effortDefault.trim()
    ? raw.effortDefault.trim()
    : "";
  const label = typeof raw.label === "string"
    ? raw.label
    : (typeof raw.name === "string"
      ? raw.name
      : (typeof raw.displayName === "string" ? raw.displayName : ""));
  const option = { agent, model, provider, profile, alibaba, efforts, effortDefault, label };
  const base = baseOverrideForOption(option);
  if (!base) return null;
  option.key = overrideBaseKey(base);
  if (!option.key) return null;
  return option;
}

export function normalizeModelOptions(rawList) {
  const options = [];
  const seen = new Set();
  const expand = (entry, inheritedAgent = "") => {
    if (!isPlainObject(entry)) return;
    if (!Object.hasOwn(entry, "model") && !Object.hasOwn(entry, "id") && Array.isArray(entry.models)) {
      const agent = typeof entry.agent === "string" && entry.agent ? entry.agent : inheritedAgent;
      for (const child of entry.models) expand(child, agent);
      return;
    }
    const option = normalizeModelOption(entry, inheritedAgent);
    if (!option || seen.has(option.key)) return;
    seen.add(option.key);
    options.push(option);
  };
  for (const entry of Array.isArray(rawList) ? rawList : []) expand(entry);
  return options;
}

export function groupModelOptions(options) {
  const groups = new Map();
  for (const option of options) {
    let group = groups.get(option.agent);
    if (!group) {
      group = { agent: option.agent, options: [] };
      groups.set(option.agent, group);
    }
    group.options.push(option);
  }
  return [...groups.values()];
}

export function modelOptionText(option) {
  let text = option.label;
  if (!text) {
    if (option.provider && option.model) text = `${option.provider}/${option.model}`;
    else text = option.model || option.provider || option.agent;
  }
  if (option.alibaba && !/alibaba/i.test(text)) text = `${text} (Alibaba)`;
  return text;
}

export function overrideFromOption(option, effort) {
  if (option.saved && option.override) {
    const copy = { ...option.override };
    if (effort) copy.effort = effort;
    else delete copy.effort;
    return normalizeRoleOverride(copy) ?? null;
  }
  const raw = {};
  if (option.agent && option.agent !== "saved") raw.agent = option.agent;
  if (option.alibaba === true) {
    raw.alibaba = true;
  } else {
    if (option.model) raw.model = option.model;
    if (option.provider) raw.provider = option.provider;
    if (option.profile) raw.profile = option.profile;
  }
  if (effort) raw.effort = effort;
  return normalizeRoleOverride(raw) ?? null;
}
