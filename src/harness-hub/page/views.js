// Settings, Presets & Pipeline, and Changelog views (safe DOM-only Markdown parser).
// Links in the changelog with https: are shown as text with their address, never clickable.
import {
  OPERATION_PRESETS,
  ROLE_OVERRIDE_SETTINGS,
  formatRoleOverrideLabel,
  normalizeRoleOverride,
  isTemplateInUse,
  presetDefaultRoleLabel,
  pipelineRunKey,
  resolveBillboardSlotLabels,
  resolvePresetRoster,
  resolvePipelineStages,
} from "./model.js";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function settingControlValue(key, value) {
  return key === "preset" ? (value ?? "") : value;
}

function parseSettingControlValue(key, value) {
  return key === "preset" ? (value === "" ? null : value) : value;
}

const PRESET_ROLE_META = Object.freeze([
  Object.freeze({
    key: "presetWorker",
    role: "worker",
    label: "Preferred Worker (Implementor)",
    shortLabel: "Preferred worker",
    pool: "workers",
    desc: "Model used for Implementor workers (up to 2 in Low, up to 6 in Medium and High) as needed.",
  }),
  Object.freeze({
    key: "presetReader",
    role: "reader",
    label: "Preferred Reader",
    shortLabel: "Preferred reader",
    pool: "auditors",
    desc: "Dedicated read-only model for research and context gathering (Low and Medium presets).",
  }),
  Object.freeze({
    key: "presetAuditor",
    role: "auditor",
    label: "Preferred Auditor",
    shortLabel: "Preferred auditor",
    pool: "auditors",
    desc: "Model used for the Auditor (Low/Medium) and Final Judge (High) roles.",
  }),
  Object.freeze({
    key: "presetArchitect",
    role: "architect",
    label: "Architect (Planner)",
    shortLabel: "Architect (Planner)",
    pool: "auditors",
    desc: "Planning model for Low, Medium, and High presets.",
  }),
  Object.freeze({
    key: "presetOrchestrator",
    role: "orchestrator",
    label: "Orchestrator",
    shortLabel: "Orchestrator",
    pool: "workers",
    desc: "Coordinates the High single-branch pipeline.",
  }),
  Object.freeze({
    key: "presetCompiler",
    role: "compiler",
    label: "Compiler / Gate",
    shortLabel: "Compiler / Gate",
    pool: "auditors",
    desc: "Verifies worker reports against combined.diff in the High preset.",
  }),
  Object.freeze({
    key: "presetTestWriter",
    role: "test-writer",
    label: "Test Writer",
    shortLabel: "Test Writer",
    pool: "workers",
    desc: "Writes focused regression tests and coverage for auditor findings or requested scope.",
  }),
  Object.freeze({
    key: "presetDebloater",
    role: "debloater",
    label: "Debloater",
    shortLabel: "Debloater",
    pool: "workers",
    desc: "Simplifies dead code, duplication, and redundant branches while preserving behavior. Runs read-only unless the caller grants edits.",
  }),
  Object.freeze({
    key: "presetBillboardGlm",
    role: "billboard-glm",
    label: "Billboard Slot 1 (GLM)",
    shortLabel: "Billboard: GLM slot",
    pool: "auditors",
    desc: "Default: GLM-5.4",
  }),
  Object.freeze({
    key: "presetBillboardQwen",
    role: "billboard-qwen",
    label: "Billboard Slot 2 (Qwen)",
    shortLabel: "Billboard: Qwen slot",
    pool: "auditors",
    desc: "Default: Qwen4-Max",
  }),
  Object.freeze({
    key: "presetBillboardOpus",
    role: "billboard-opus",
    label: "Billboard Slot 3 (Opus)",
    shortLabel: "Billboard: Opus slot",
    pool: "auditors",
    desc: "Default: Opus (xhigh)",
  }),
  Object.freeze({
    key: "presetBillboardNeon",
    role: "billboard-neon",
    label: "Billboard Slot 4 (Neon)",
    shortLabel: "Billboard: Neon slot",
    pool: "auditors",
    desc: "Default: Neon (high)",
  }),
]);

const PRESET_ROLE_META_BY_KEY = new Map(PRESET_ROLE_META.map((entry) => [entry.key, entry]));
const CORE_PRESET_ROLE_KEYS = Object.freeze(["presetWorker", "presetReader", "presetAuditor"]);
const PIPELINE_PRESET_ROLE_KEYS = Object.freeze(["presetArchitect", "presetOrchestrator", "presetCompiler"]);
const SPECIALIST_PRESET_ROLE_KEYS = Object.freeze(["presetTestWriter", "presetDebloater"]);
const BILLBOARD_PRESET_ROLE_KEYS = Object.freeze([
  "presetBillboardGlm",
  "presetBillboardQwen",
  "presetBillboardOpus",
  "presetBillboardNeon",
]);
const EXTENDED_PRESET_ROLE_KEYS = Object.freeze([
  ...PIPELINE_PRESET_ROLE_KEYS,
  ...SPECIALIST_PRESET_ROLE_KEYS,
  ...BILLBOARD_PRESET_ROLE_KEYS,
]);
const PRESET_CARD_ROLE_KEYS = Object.freeze(["presetWorker", "presetReader", "presetAuditor", "presetCompiler"]);
const EXTRA_PRESET_CARD_ROLE_KEYS = Object.freeze(
  ROLE_OVERRIDE_SETTINGS.filter((key) => !PRESET_CARD_ROLE_KEYS.includes(key))
);

let presetRolesDetailsOpen = null;
let selectedTemplateId = null;

function normalizedRoleOverride(settings, key) {
  return normalizeRoleOverride(settings?.[key] ?? null) || null;
}

function roleOverrideLabel(settings, key) {
  const override = normalizedRoleOverride(settings, key);
  return override ? formatRoleOverrideLabel(override) : "";
}

function activeOverrideCount(settings, keys) {
  let count = 0;
  for (const key of keys) {
    if (normalizedRoleOverride(settings, key)) count += 1;
  }
  return count;
}

const SETTING_GROUPS = [
  {
    title: "Operation",
    items: [
      {
        key: "preset",
        label: "Operation preset",
        desc: "Orchestration scale (up to 6 workers as needed, reader, auditor, or High blind billboard pipeline). Leave unset for no default.",
        type: "select",
        options: [
          { value: "", label: "None (unset)" },
          { value: "low", label: "Low — up to 2 workers as needed" },
          { value: "medium", label: "Medium — up to 6 workers as needed" },
          { value: "high", label: "High — Blind Billboard pipeline" },
        ],
      },
    ],
  },
  {
    title: "Window",
    items: [
      {
        key: "open",
        label: "Open the window",
        desc: "When Harness Hub should open automatically.",
        type: "select",
        options: [
          { value: "prompt", label: "When I prompt a harness" },
          { value: "helpers", label: "When helpers run" },
          { value: "never", label: "Only by hand" },
        ],
      },
      {
        key: "reopen",
        label: "After I close it",
        desc: "Whether closing the window keeps it closed for that chat.",
        type: "select",
        options: [
          { value: "new-chat", label: "Stay closed for that chat" },
          { value: "prompt", label: "Open again at my next prompt" },
        ],
      },
      {
        key: "closeWithHarnesses",
        label: "Close when all harnesses are closed",
        desc: "Automatically exit after no recognised harness or helper is running.",
        type: "toggle",
      },
      {
        key: "alwaysOnTop",
        label: "Always on top",
        desc: "Keep this window above other normal windows.",
        type: "toggle",
        requiresPin: true,
      },
    ],
  },
  {
    title: "Appearance",
    items: [
      {
        key: "theme",
        label: "Theme",
        desc: "Follow your system appearance or choose light or dark.",
        type: "select",
        options: [
          { value: "system", label: "System" },
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
        ],
      },
      {
        key: "show",
        label: "Show helpers",
        desc: "Which helpers appear on the canvas by default.",
        type: "select",
        options: [
          { value: "task", label: "Current task" },
          { value: "active", label: "Running" },
          { value: "all", label: "All" },
        ],
      },
      {
        key: "minimap",
        label: "Minimap",
        desc: "Show the overview map in the bottom-left corner of the canvas.",
        type: "toggle",
      },
    ],
  },
];

export function renderSettingsView(root, {
  settings,
  canPin,
  onSaveSetting,
  update = null,
  version = "",
  agentApps = "",
  updateChecking = false,
  updateBusy = false,
  restartBusy = false,
  updateError = "",
  onCheckUpdate,
  onUpdateAndRestart,
  onRestart,
} = {}) {
  const focusedId = root.contains(document.activeElement) ? document.activeElement.id : "";
  root.textContent = "";
  const errorBox = el("div", "settings-error hidden");
  root.appendChild(errorBox);

  const showError = (msg) => {
    if (!msg) {
      errorBox.classList.add("hidden");
      errorBox.textContent = "";
    } else {
      errorBox.textContent = msg;
      errorBox.classList.remove("hidden");
    }
  };
  if (typeof updateError === "string" && updateError.trim()) showError(updateError.trim());

  for (const group of SETTING_GROUPS) {
    const visibleItems = group.items.filter((item) => !item.requiresPin || canPin);
    if (visibleItems.length === 0) continue;

    const card = el("section", "settings-group");
    card.appendChild(el("h2", "settings-group-title", group.title));

    for (const item of visibleItems) {
      const row = el("div", "setting-row");
      const copy = el("div", "setting-copy");
      const labelId = `setting-${item.key}`;
      const label = el("label", "setting-label", item.label);
      label.setAttribute("for", labelId);
      copy.appendChild(label);
      copy.appendChild(el("div", "setting-desc", item.desc));
      row.appendChild(copy);

      const control = el("div", "setting-control");
      if (item.type === "select") {
        const select = document.createElement("select");
        select.id = labelId;
        for (const opt of item.options) {
          const o = document.createElement("option");
          o.value = opt.value;
          o.textContent = opt.label;
          if (settingControlValue(item.key, settings[item.key]) === opt.value) o.selected = true;
          select.appendChild(o);
        }
        select.addEventListener("change", async () => {
          const prev = settings[item.key];
          const next = parseSettingControlValue(item.key, select.value);
          showError("");
          const err = await onSaveSetting(item.key, next);
          if (err) {
            select.value = settingControlValue(item.key, prev);
            showError(err);
          }
        });
        control.appendChild(select);
      } else {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = labelId;
        input.checked = Boolean(settings[item.key]);
        input.addEventListener("change", async () => {
          const prev = Boolean(settings[item.key]);
          const next = input.checked;
          showError("");
          const err = await onSaveSetting(item.key, next);
          if (err) {
            input.checked = prev;
            showError(err);
          }
        });
        control.appendChild(input);
      }
      row.appendChild(control);
      card.appendChild(row);
    }

    if (group.title === "Operation") {
      for (const meta of PRESET_ROLE_META) {
        const override = normalizedRoleOverride(settings, meta.key);
        if (!override) continue;
        const row = el("div", "setting-row");
        const copy = el("div", "setting-copy");
        copy.appendChild(el("span", "setting-label", meta.shortLabel));
        copy.appendChild(el("div", "setting-desc", "Set in Presets & Pipeline for preset runs."));
        row.appendChild(copy);

        const control = el("div", "setting-control setting-control-pref");
        control.appendChild(el("span", "setting-readonly-value", formatRoleOverrideLabel(override)));
        const resetBtn = el("button", "setting-reset-btn", "Reset");
        resetBtn.type = "button";
        resetBtn.title = `Reset ${meta.shortLabel.toLowerCase()} to preset default`;
        resetBtn.addEventListener("click", async () => {
          if (!onSaveSetting) return;
          showError("");
          const err = await onSaveSetting(meta.key, null);
          if (err) showError(err);
        });
        control.appendChild(resetBtn);
        row.appendChild(control);
        card.appendChild(row);
      }
    }

    root.appendChild(card);
  }

  const appUpdatesCard = el("section", "settings-group");
  appUpdatesCard.appendChild(el("h2", "settings-group-title", "App & Updates"));

  const updatesRow = el("div", "setting-row");
  const updatesCopy = el("div", "setting-copy");
  updatesCopy.appendChild(el("span", "setting-label", "Updates"));
  const installed = (typeof update?.currentVersion === "string" && update.currentVersion)
    || (typeof version === "string" && version)
    || "";
  updatesCopy.appendChild(el(
    "div",
    "setting-desc",
    installed ? `Installed version v${installed}. Checks GitHub releases on launch.` : "Checks GitHub releases on launch."
  ));
  const updateStatus = el("div", "settings-update-status");
  updateStatus.id = "setting-update-status";
  let updateStatusText = "Not checked yet";
  if (updateChecking) {
    updateStatusText = "Checking GitHub releases…";
  } else if (updateBusy) {
    updateStatusText = "Updating Harness Hub…";
  } else if (update?.available === true) {
    const tag = update.latestTag || (update.latestVersion ? `v${update.latestVersion}` : "a new version");
    updateStatusText = update.warning ? `Update available: ${tag} — ${update.warning}` : `Update available: ${tag}`;
  } else if (update?.warning) {
    updateStatusText = update.warning;
  } else if (update?.message) {
    updateStatusText = update.message;
  } else if (update?.checkedAt) {
    updateStatusText = "Up to date";
  }
  updateStatus.textContent = updateStatusText;
  updatesCopy.appendChild(updateStatus);
  updatesRow.appendChild(updatesCopy);

  const updatesControl = el("div", "setting-control settings-action-controls");
  if (update?.available === true) {
    const updateBtn = el("button", "settings-update-btn");
    updateBtn.id = "setting-update-btn";
    updateBtn.type = "button";
    const tag = update.latestTag || (update.latestVersion ? `v${update.latestVersion}` : "");
    updateBtn.textContent = updateBusy ? "Updating…" : (tag ? `Update & Restart (${tag})` : "Update & Restart");
    updateBtn.disabled = Boolean(updateBusy || restartBusy || typeof onUpdateAndRestart !== "function");
    updateBtn.addEventListener("click", () => {
      if (typeof onUpdateAndRestart === "function") void onUpdateAndRestart();
    });
    updatesControl.appendChild(updateBtn);
  }
  const checkUpdateBtn = el("button", "settings-restart-btn");
  checkUpdateBtn.id = "setting-check-update-btn";
  checkUpdateBtn.type = "button";
  checkUpdateBtn.textContent = updateChecking ? "Checking…" : "Check for updates";
  checkUpdateBtn.disabled = Boolean(updateChecking || updateBusy || restartBusy || typeof onCheckUpdate !== "function");
  checkUpdateBtn.addEventListener("click", () => {
    if (typeof onCheckUpdate === "function") void onCheckUpdate();
  });
  updatesControl.appendChild(checkUpdateBtn);
  updatesRow.appendChild(updatesControl);
  appUpdatesCard.appendChild(updatesRow);

  const agentAppsRow = el("div", "setting-row");
  const agentAppsCopy = el("div", "setting-copy");
  agentAppsCopy.appendChild(el("span", "setting-label", "Agent apps"));
  agentAppsCopy.appendChild(el("div", "setting-desc", "Your connected agents are updated when Harness Hub opens. The manager has a switch for it."));
  const agentAppsStatus = el("div", "settings-update-status", agentApps || "Not checked yet");
  agentAppsStatus.id = "setting-agent-apps-status";
  agentAppsCopy.appendChild(agentAppsStatus);
  agentAppsRow.appendChild(agentAppsCopy);
  appUpdatesCard.appendChild(agentAppsRow);

  const restartRow = el("div", "setting-row");
  const restartCopy = el("div", "setting-copy");
  restartCopy.appendChild(el("span", "setting-label", "Restart Harness Hub"));
  restartCopy.appendChild(el("div", "setting-desc", "Relaunch the Harness Hub window to reload its server and UI."));
  restartRow.appendChild(restartCopy);

  const restartControl = el("div", "setting-control settings-action-controls");
  const restartBtn = el("button", "settings-restart-btn");
  restartBtn.id = "setting-restart-btn";
  restartBtn.type = "button";
  restartBtn.textContent = restartBusy ? "Restarting…" : "Restart";
  restartBtn.disabled = Boolean(restartBusy || updateBusy || typeof onRestart !== "function");
  restartBtn.addEventListener("click", () => {
    if (typeof onRestart === "function") void onRestart();
  });
  restartControl.appendChild(restartBtn);
  restartRow.appendChild(restartControl);
  appUpdatesCard.appendChild(restartRow);
  root.appendChild(appUpdatesCard);

  if (focusedId) {
    const target = document.getElementById(focusedId);
    if (target && !target.disabled) target.focus();
  }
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
  let headingSeq = 0;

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
        headingSeq += 1;
        const id = `cl-v-${headingSeq}`;
        h.id = id;
        const verMatch = /^(\d+\.\d+\.\d+)/.exec(text);
        const label = verMatch ? verMatch[1] : text;
        const isInstalled = Boolean(installedVersion && (label === installedVersion || text.startsWith(installedVersion)));
        if (isInstalled) {
          h.appendChild(el("span", "version-badge", "installed"));
        }
        versions.push({ id, label, installed: isInstalled });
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

export async function loadChangelogView(root, fallbackVersion = "") {
  root.textContent = "";
  root.appendChild(el("div", "insp-box", "Loading changelog…"));

  let data;
  try {
    const res = await fetch("/changelog", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    root.textContent = "";
    root.appendChild(el("div", "settings-error", `Could not load changelog: ${err.message || "network error"}`));
    return;
  }

  const version = typeof data?.version === "string" ? data.version : fallbackVersion;
  const markdown = typeof data?.markdown === "string" ? data.markdown : "";
  const { container, versions } = renderMarkdownToDom(markdown, version);

  root.textContent = "";
  const layout = el("div", "changelog-layout");

  const toc = el("nav", "changelog-toc");
  toc.setAttribute("aria-label", "Versions");
  for (const v of versions) {
    const btn = el("button", "toc-item");
    btn.type = "button";
    btn.appendChild(el("span", "", v.label));
    if (v.installed) btn.appendChild(el("span", "toc-badge", "current"));
    btn.addEventListener("click", () => {
      const target = document.getElementById(v.id);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    toc.appendChild(btn);
  }

  const body = el("article", "changelog-body");
  body.appendChild(container);
  layout.appendChild(toc);
  layout.appendChild(body);
  root.appendChild(layout);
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

function resolveRunStages(run, stages) {
  const stageId = run.stage ?? run.currentStage ?? run.current_stage ?? run.phase ?? "";
  const status = run.status ?? "";
  return resolvePipelineStages(stageId, status).slice(0, stages.length);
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

function fallbackOptionForOverride(saved) {
  const base = baseOverrideForOption(saved);
  if (!base) return null;
  return {
    agent: saved.agent || "saved",
    model: saved.model || "",
    provider: saved.provider || "",
    profile: saved.profile || "",
    alibaba: saved.alibaba === true,
    efforts: saved.effort ? [saved.effort] : [],
    label: saved.label || "",
    key: overrideBaseKey(base),
    saved: true,
    override: saved,
    text: formatRoleOverrideLabel(saved),
  };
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

function buildModelPrefRow({
  role,
  label,
  description,
  defaultModelLabel,
  settingKey,
  current,
  options,
  models,
  onSaveSetting,
  showError,
  redraw,
  shouldRedraw,
}) {
  const saved = normalizeRoleOverride(current ?? null) || null;
  const row = el("div", "model-pref-row");
  const copy = el("div", "model-pref-copy");
  const selectId = `preset-${role}-model`;
  const labelEl = el("label", "model-pref-label", label);
  labelEl.setAttribute("for", selectId);
  copy.appendChild(labelEl);
  copy.appendChild(el("div", "model-pref-desc", description));
  row.appendChild(copy);

  const controls = el("div", "model-pref-controls");

  const savedKey = saved ? overrideBaseKey(saved) : "";
  const matched = savedKey ? (options.find((option) => option.key === savedKey) ?? null) : null;
  const fallback = saved && !matched ? fallbackOptionForOverride(saved) : null;

  const modelSelect = el("select", "model-pref-select");
  modelSelect.id = selectId;
  modelSelect.setAttribute("aria-label", label);
  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = defaultModelLabel ? `Preset default (${defaultModelLabel})` : "Preset default";
  modelSelect.appendChild(defaultOption);

  if (options.length === 0) {
    if (models?.loading) {
      const loadingOption = document.createElement("option");
      loadingOption.value = "";
      loadingOption.textContent = "Loading available models…";
      loadingOption.disabled = true;
      modelSelect.appendChild(loadingOption);
    } else if (!models?.error) {
      const emptyOption = document.createElement("option");
      emptyOption.value = "";
      emptyOption.textContent = "No models discovered — click Refresh models";
      emptyOption.disabled = true;
      modelSelect.appendChild(emptyOption);
    }
  }

  if (fallback) {
    const savedOption = document.createElement("option");
    savedOption.value = fallback.key;
    savedOption.textContent = fallback.text;
    savedOption.title = "Saved selection (not in the current model list)";
    savedOption.dataset.fallback = "true";
    savedOption.selected = true;
    modelSelect.appendChild(savedOption);
  }

  const titles = agentTitleMap(models);
  for (const group of groupModelOptions(options)) {
    const groupEl = document.createElement("optgroup");
    const title = titles[group.agent] || group.agent;
    groupEl.label = title && title.toLowerCase() !== group.agent.toLowerCase()
      ? `${title} (${group.agent})`
      : (title || group.agent);
    for (const option of group.options) {
      const optEl = document.createElement("option");
      optEl.value = option.key;
      optEl.textContent = modelOptionText(option);
      if (matched && option.key === matched.key) optEl.selected = true;
      groupEl.appendChild(optEl);
    }
    modelSelect.appendChild(groupEl);
  }
  if (!saved) defaultOption.selected = true;
  controls.appendChild(modelSelect);

  const declaredEfforts = matched ? matched.efforts : [];
  const savedEffort = saved?.effort || "";
  const showEffort = Boolean(saved && (declaredEfforts.length > 0 || savedEffort));
  const effortSelect = el("select", "model-pref-select model-pref-effort");
  effortSelect.id = `preset-${role}-effort`;
  effortSelect.setAttribute("aria-label", `Preferred ${role} effort`);
  effortSelect.title = "Reasoning effort for the preferred model";
  const defaultEffortOption = document.createElement("option");
  defaultEffortOption.value = "";
  defaultEffortOption.textContent = matched?.effortDefault
    ? `Default effort (${matched.effortDefault})`
    : "Default effort";
  effortSelect.appendChild(defaultEffortOption);
  for (const effort of declaredEfforts) {
    const effortOption = document.createElement("option");
    effortOption.value = effort;
    effortOption.textContent = effort;
    if (savedEffort === effort) effortOption.selected = true;
    effortSelect.appendChild(effortOption);
  }
  if (showEffort && savedEffort && !declaredEfforts.includes(savedEffort)) {
    const savedEffortOption = document.createElement("option");
    savedEffortOption.value = savedEffort;
    savedEffortOption.textContent = savedEffort;
    savedEffortOption.selected = true;
    effortSelect.appendChild(savedEffortOption);
  }
  if (!savedEffort) defaultEffortOption.selected = true;
  effortSelect.disabled = !showEffort;
  effortSelect.classList.toggle("hidden", !showEffort);
  controls.appendChild(effortSelect);

  const saveRole = async (nextValue) => {
    if (!onSaveSetting) return;
    showError("");
    const err = await onSaveSetting(settingKey, nextValue);
    if (err) {
      if (typeof shouldRedraw !== "function" || shouldRedraw()) {
        modelSelect.value = matched?.key ?? fallback?.key ?? "";
        effortSelect.value = savedEffort;
        showError(err);
      }
      return;
    }
    if (typeof shouldRedraw === "function" && !shouldRedraw()) return;
    if (typeof redraw === "function") redraw();
  };

  modelSelect.addEventListener("change", () => {
    if (modelSelect.value === "") {
      void saveRole(null);
      return;
    }
    const picked = (fallback && modelSelect.value === fallback.key ? fallback : null)
      || options.find((option) => option.key === modelSelect.value)
      || null;
    if (!picked) {
      showError("That model is no longer available.");
      return;
    }
    const keepEffort = saved?.effort && picked.efforts.includes(saved.effort) ? saved.effort : undefined;
    const next = overrideFromOption(picked, keepEffort);
    if (!next) {
      showError("That model cannot be used as a preferred override.");
      return;
    }
    void saveRole(next);
  });

  effortSelect.addEventListener("change", () => {
    if (!saved) return;
    const nextInput = { ...saved };
    if (effortSelect.value) nextInput.effort = effortSelect.value;
    else delete nextInput.effort;
    const next = normalizeRoleOverride(nextInput);
    if (!next) {
      showError("That effort level cannot be saved.");
      return;
    }
    void saveRole(next);
  });

  if (saved) {
    const resetBtn = el("button", "model-pref-reset", "Reset");
    resetBtn.type = "button";
    resetBtn.id = `preset-${role}-reset`;
    resetBtn.title = `Reset ${role} to preset default`;
    resetBtn.addEventListener("click", () => {
      void saveRole(null);
    });
    controls.appendChild(resetBtn);
  }

  row.appendChild(controls);
  return row;
}

/** Ready-made settings: a template sets the preset and every role model in one save. */
function buildTemplatesCard({ templates, settings, onSaveSettings, showError, redraw }) {
  const card = el("section", "presets-section");
  const head = el("div", "presets-section-head");
  head.appendChild(el("h2", "presets-section-title", "Start from a template"));
  card.appendChild(head);
  const body = el("div", "presets-section-body");
  const row = el("div", "model-pref-row");
  const select = el("select", "model-pref-select");
  select.id = "preset-template";
  select.setAttribute("aria-label", "Preset template");
  for (const template of templates) {
    const option = el("option", "", template.title);
    option.value = template.id;
    select.appendChild(option);
  }
  const chosen = templates.find((template) => template.id === selectedTemplateId) ?? templates[0];
  select.value = chosen.id;
  select.addEventListener("change", () => {
    selectedTemplateId = select.value;
    redraw();
  });
  const isInUse = isTemplateInUse(chosen, settings);
  const useBtn = el("button", "presets-refresh-btn", isInUse ? "In use" : "Use template");
  useBtn.type = "button";
  useBtn.id = "preset-template-use";
  useBtn.disabled = isInUse;
  useBtn.addEventListener("click", async () => {
    showError("");
    useBtn.disabled = true;
    const err = await onSaveSettings(chosen.settings);
    if (!useBtn.isConnected) return;
    useBtn.disabled = false;
    if (err) showError(err);
    else redraw();
  });
  row.append(select, useBtn);
  body.append(row, el("p", "presets-note", chosen.summary));
  card.appendChild(body);
  return card;
}

function buildModelPrefsCard({
  settings,
  models,
  activePresetId,
  onSaveSetting,
  onSaveSettings,
  onRefreshModels,
  showError,
  redraw,
  shouldRedraw,
}) {
  const card = el("section", "presets-section model-prefs-card");
  const head = el("div", "presets-section-head");
  head.appendChild(el("h2", "presets-section-title", "Preset Role Models"));

  const actions = el("div", "model-prefs-actions");
  if (activeOverrideCount(settings, ROLE_OVERRIDE_SETTINGS) > 0) {
    const resetAllBtn = el("button", "presets-refresh-btn model-pref-reset-all", "Reset all");
    resetAllBtn.type = "button";
    resetAllBtn.id = "preset-models-reset-all";
    resetAllBtn.title = "Reset all preset role models to preset defaults";
    resetAllBtn.addEventListener("click", async () => {
      if (typeof onSaveSettings !== "function" && typeof onSaveSetting !== "function") return;
      showError("");
      resetAllBtn.disabled = true;
      let err = null;
      try {
        if (typeof onSaveSettings === "function") {
          const patch = {};
          for (const key of ROLE_OVERRIDE_SETTINGS) patch[key] = null;
          err = await onSaveSettings(patch);
        } else {
          for (const key of ROLE_OVERRIDE_SETTINGS) {
            err = await onSaveSetting(key, null);
            if (err) break;
          }
        }
      } catch (failure) {
        err = failure?.message || "Could not reset preset role models.";
      } finally {
        if (resetAllBtn.isConnected) resetAllBtn.disabled = false;
      }
      if (err) {
        if (typeof shouldRedraw !== "function" || shouldRedraw()) showError(err);
        return;
      }
      presetRolesDetailsOpen = null;
      if (typeof shouldRedraw === "function" && !shouldRedraw()) return;
      if (typeof redraw === "function") redraw();
    });
    actions.appendChild(resetAllBtn);
  }

  const refreshBtn = el("button", "presets-refresh-btn model-pref-refresh", "Refresh models");
  refreshBtn.type = "button";
  refreshBtn.id = "preset-models-refresh";
  refreshBtn.title = "Discover available models via list_models";
  const loading = Boolean(models?.loading);
  if (loading) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = "Loading…";
  }
  refreshBtn.addEventListener("click", async () => {
    if (!onRefreshModels) return;
    refreshBtn.disabled = true;
    refreshBtn.textContent = "Loading…";
    try {
      await onRefreshModels(true);
    } catch (err) {
      showError(err?.message || "Could not refresh models.");
    } finally {
      if (refreshBtn.isConnected) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "Refresh models";
      }
    }
  });
  actions.appendChild(refreshBtn);
  head.appendChild(actions);
  card.appendChild(head);

  const body = el("div", "presets-section-body");
  const workers = normalizeModelOptions(models?.workers);
  const auditors = normalizeModelOptions(models?.auditors);
  const error = typeof models?.error === "string" ? models.error.trim() : "";
  if (error) {
    body.appendChild(el("div", "model-pref-meta is-error", `Could not discover models: ${error}`));
  } else if (loading) {
    body.appendChild(el("div", "model-pref-meta", "Loading models via list_models…"));
  } else if (models?.generatedAt !== null && models?.generatedAt !== undefined) {
    body.appendChild(el(
      "div",
      "model-pref-meta",
      `Discovered ${workers.length} worker model${workers.length === 1 ? "" : "s"}, ` +
      `${auditors.length} auditor model${auditors.length === 1 ? "" : "s"} via list_models`
    ));
  } else {
    body.appendChild(el("div", "model-pref-meta", "Models have not been discovered yet."));
  }

  const partialAgents = Array.isArray(models?.agents)
    ? models.agents.filter((entry) => entry && (entry.error || entry.fallback === true))
    : [];
  if (partialAgents.length > 0) {
    const parts = partialAgents.map((entry) => {
      const name = typeof entry.agent === "string" && entry.agent ? entry.agent : "unknown";
      const reasons = [];
      if (entry.fallback === true) reasons.push("fallback");
      if (entry.error) reasons.push("failed");
      return `${name} (${reasons.join(", ")})`;
    });
    body.appendChild(el("div", "model-pref-note", `Partial discovery: ${parts.join(", ")}.`));
  }

  for (const entry of Array.isArray(models?.agents) ? models.agents : []) {
    if (typeof entry?.note === "string" && entry.note) body.appendChild(el("div", "model-pref-note", entry.note));
  }

  const pools = { workers, auditors };
  const buildRoleRow = (key) => {
    const meta = PRESET_ROLE_META_BY_KEY.get(key);
    if (!meta) return null;
    return buildModelPrefRow({
      role: meta.role,
      label: meta.label,
      description: meta.desc,
      defaultModelLabel: presetDefaultRoleLabel(activePresetId, meta.key, settings),
      settingKey: meta.key,
      current: settings?.[meta.key] ?? null,
      options: pools[meta.pool] ?? [],
      models,
      onSaveSetting,
      showError,
      redraw,
      shouldRedraw,
    });
  };

  for (const key of CORE_PRESET_ROLE_KEYS) {
    const row = buildRoleRow(key);
    if (row) body.appendChild(row);
  }

  const extendedOverrideCount = activeOverrideCount(settings, EXTENDED_PRESET_ROLE_KEYS);
  const details = document.createElement("details");
  details.className = "model-prefs-details";
  details.open = presetRolesDetailsOpen === null
    ? (activePresetId === "high" || extendedOverrideCount > 0)
    : presetRolesDetailsOpen;
  let detailsReady = false;
  queueMicrotask(() => { detailsReady = true; });
  details.addEventListener("toggle", () => {
    if (detailsReady && details.isConnected) presetRolesDetailsOpen = details.open;
  });

  const summary = el("summary", "model-prefs-summary");
  summary.appendChild(el("span", "", "Preset & High Pipeline Roles"));
  if (extendedOverrideCount > 0) {
    summary.appendChild(el("span", "model-prefs-badge", `${extendedOverrideCount} customized`));
  }
  details.appendChild(summary);

  const groupBody = el("div", "model-prefs-group-body");
  for (const key of PIPELINE_PRESET_ROLE_KEYS) {
    const row = buildRoleRow(key);
    if (row) groupBody.appendChild(row);
  }
  groupBody.appendChild(el("div", "model-prefs-subhead", "Specialist Roles (Test Writer & Debloater)"));
  for (const key of SPECIALIST_PRESET_ROLE_KEYS) {
    const row = buildRoleRow(key);
    if (row) groupBody.appendChild(row);
  }
  groupBody.appendChild(el("div", "model-prefs-subhead", "Blind Billboard Slots (High Preset)"));
  for (const key of BILLBOARD_PRESET_ROLE_KEYS) {
    const row = buildRoleRow(key);
    if (row) groupBody.appendChild(row);
  }
  details.appendChild(groupBody);
  body.appendChild(details);

  card.appendChild(body);
  return card;
}

function buildPresetCard(def, active, onSelect, overrides = {}) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "preset-card" + (active ? " is-active" : "");
  card.dataset.presetCard = def.id ?? "none";
  card.setAttribute("aria-pressed", active ? "true" : "false");

  const head = el("div", "preset-card-head");
  head.appendChild(el("span", "preset-card-title", def.label));
  if (active) head.appendChild(el("span", "preset-card-badge", "Active"));
  card.appendChild(head);
  card.appendChild(el("div", "preset-card-desc", def.summary));

  const workerOverride = typeof overrides.workerLabel === "string" ? overrides.workerLabel : "";
  const readerOverride = typeof overrides.readerLabel === "string" ? overrides.readerLabel : "";
  const compilerOverride = typeof overrides.compilerLabel === "string" ? overrides.compilerLabel : "";
  const auditorOverride = typeof overrides.auditorLabel === "string" ? overrides.auditorLabel : "";
  const extraCount = Number.isFinite(overrides.extraCount) ? Math.max(0, Math.floor(overrides.extraCount)) : 0;
  const meta = el("div", "preset-card-meta");
  if (def.workers > 0) {
    const workerCount = `Up to ${def.workers} ${def.workers === 1 ? "worker" : "workers"} as needed`;
    const workerText = workerOverride
      ? `${workerCount} · ${workerOverride}`
      : workerCount;
    meta.appendChild(el("span", `preset-pill is-workers${workerOverride ? " is-override" : ""}`, workerText));
    if (def.billboard) {
      meta.appendChild(el(
        "span",
        `preset-pill${compilerOverride ? " is-override" : ""}`,
        `Compiler: ${compilerOverride || def.reader}`
      ));
    } else {
      meta.appendChild(el(
        "span",
        `preset-pill${readerOverride ? " is-override" : ""}`,
        `Reader: ${readerOverride || def.reader}`
      ));
    }
    meta.appendChild(el(
      "span",
      `preset-pill${auditorOverride ? " is-override" : ""}`,
      `Auditor: ${auditorOverride || def.auditor}`
    ));
    if (def.billboard) meta.appendChild(el("span", "preset-pill is-billboard", "Blind Billboard"));
  } else {
    const hasOverrides = Boolean(workerOverride || readerOverride || auditorOverride || extraCount > 0);
    if (!hasOverrides) {
      meta.appendChild(el("span", "preset-pill", "No default orchestration"));
    } else {
      if (workerOverride) meta.appendChild(el("span", "preset-pill is-workers is-override", `Worker: ${workerOverride}`));
      if (readerOverride) meta.appendChild(el("span", "preset-pill is-override", `Reader: ${readerOverride}`));
      if (auditorOverride) meta.appendChild(el("span", "preset-pill is-override", `Auditor: ${auditorOverride}`));
      if (extraCount > 0) meta.appendChild(el("span", "preset-pill is-override", `+${extraCount} more`));
    }
  }
  card.appendChild(meta);
  card.addEventListener("click", () => onSelect(def.id));
  return card;
}

function buildRosterTable(rows, defaultRows = []) {
  const table = document.createElement("table");
  table.className = "roster-table";
  const thead = table.appendChild(document.createElement("thead"));
  const headRow = thead.appendChild(document.createElement("tr"));
  for (const label of ["Role", "Model", "Capacity", "Notes"]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.appendChild(th);
  }
  const tbody = table.appendChild(document.createElement("tbody"));
  const defaults = Array.isArray(defaultRows) ? defaultRows : [];
  (Array.isArray(rows) ? rows : []).forEach((row, index) => {
    const tr = tbody.appendChild(document.createElement("tr"));
    const roleTd = tr.appendChild(document.createElement("td"));
    roleTd.className = "roster-role";
    roleTd.textContent = row.role;
    const modelTd = tr.appendChild(document.createElement("td"));
    const defaultModel = defaults[index]?.model;
    const overridden = typeof defaultModel === "string" && row.model !== defaultModel;
    modelTd.className = `roster-model${overridden ? " is-override" : ""}`;
    modelTd.textContent = row.model;
    const countTd = tr.appendChild(document.createElement("td"));
    countTd.className = "roster-count";
    const variableCapacity = row.role === "Implementor" || row.role === "Implementation";
    countTd.textContent = variableCapacity ? `Up to ${row.count}` : String(row.count);
    const notesTd = tr.appendChild(document.createElement("td"));
    notesTd.className = "roster-notes";
    notesTd.textContent = row.notes;
  });
  return table;
}

function renderPipelineRun(body, run, settings = {}) {
  const stages = OPERATION_PRESETS.high.stages;

  const stageStatuses = resolveRunStages(run, stages);
  const stepper = document.createElement("ol");
  stepper.className = "pipeline-stepper";
  stages.forEach((name, index) => {
    if (name === "Debloat" && run.debloat === null) return; // a run from before that step skipped it
    const status = stageStatuses[index];
    const item = el("li", `pipeline-stage is-${status}`);
    item.appendChild(el("span", "pipeline-stage-index", status === "done" ? "✓" : String(index + 1)));
    item.appendChild(el("span", "pipeline-stage-name", name));
    item.title = `${name} — ${status}`;
    stepper.appendChild(item);
  });
  body.appendChild(stepper);

  const locks = normalizeLocks(run.locks ?? run.folderLocks ?? run.folder_locks ?? null);
  const locksBlock = el("div", "pipeline-subsection");
  const locksHead = el("div", "pipeline-subhead");
  locksHead.appendChild(el("h3", "pipeline-subtitle", "Active Folder Locks"));
  locksHead.appendChild(el("span", "pipeline-file-note", `temporary/${run.id}/locks.json`));
  locksBlock.appendChild(locksHead);
  if (locks.length === 0) {
    locksBlock.appendChild(el("div", "presets-empty-line", "No active locks recorded for this run."));
  } else {
    const table = document.createElement("table");
    table.className = "locks-table";
    const thead = table.appendChild(document.createElement("thead"));
    const headRow = thead.appendChild(document.createElement("tr"));
    for (const label of ["Worker ID", "Locked paths", "TTL"]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      headRow.appendChild(th);
    }
    const tbody = table.appendChild(document.createElement("tbody"));
    for (const lock of locks) {
      const tr = tbody.appendChild(document.createElement("tr"));
      const workerTd = tr.appendChild(document.createElement("td"));
      workerTd.className = "lock-worker";
      workerTd.textContent = lock.worker;
      const pathTd = tr.appendChild(document.createElement("td"));
      const pathWrap = el("div", "lock-paths");
      if (lock.paths.length === 0) pathWrap.appendChild(el("span", "presets-muted", "—"));
      else for (const path of lock.paths) pathWrap.appendChild(el("span", "lock-path", path));
      pathTd.appendChild(pathWrap);
      const ttlTd = tr.appendChild(document.createElement("td"));
      const ttlClass = lock.ttl.expired ? "is-expired" : lock.ttl.text === "—" ? "is-unknown" : "is-active";
      const ttlSpan = el("span", `lock-ttl ${ttlClass}`, lock.ttl.text);
      if (Number.isFinite(lock.ttl.expiresAt)) {
        ttlSpan.setAttribute("data-expires-at", String(Math.round(lock.ttl.expiresAt)));
      }
      ttlTd.appendChild(ttlSpan);
    }
    locksBlock.appendChild(table);
  }
  body.appendChild(locksBlock);

  const board = resolveBillboard(run, settings);
  const boardBlock = el("div", "pipeline-subsection");
  const boardHead = el("div", "pipeline-subhead");
  boardHead.appendChild(el("h3", "pipeline-subtitle", "Blind Billboard"));
  if (board.unlocked) {
    const counts = el("div", "billboard-counts");
    counts.appendChild(el("span", "billboard-count", `Findings: ${board.findings}`));
    counts.appendChild(el("span", "billboard-count", `Blocking: ${board.blocking}`));
    boardHead.appendChild(counts);
  } else {
    boardHead.appendChild(el("span", "billboard-progress", `${board.lockedCount} / ${board.expected.length} locked`));
  }
  boardBlock.appendChild(boardHead);

  const grid = el("div", "billboard-grid");
  if (!board.unlocked) {
    grid.appendChild(el("div", "billboard-blind-note", "Blind — hidden until 4/4 locked"));
  }
  for (const slot of board.slots) {
    const slotEl = el("div", "billboard-slot" + (board.unlocked ? " is-unlocked" : ""));
    const slotHead = el("div", "billboard-slot-head");
    slotHead.appendChild(el("span", "billboard-slot-name", slot.name));
    slotHead.appendChild(el("span", "billboard-slot-status", board.unlocked ? "Unlocked" : "Blind"));
    slotEl.appendChild(slotHead);
    if (board.unlocked) {
      const counts = el("div", "billboard-counts");
      counts.appendChild(el("span", "billboard-count", `Findings: ${slot.findings}`));
      counts.appendChild(el("span", "billboard-count", `Blocking: ${slot.blocking}`));
      slotEl.appendChild(counts);
      if (slot.verdict) slotEl.appendChild(el("div", "billboard-slot-verdict", slot.verdict));
      else slotEl.appendChild(el("div", "billboard-slot-pending", slot.locked ? "Locked in" : "Awaiting lock"));
    } else {
      slotEl.appendChild(el("div", "billboard-blind-text", "Hidden until unlocked"));
    }
    grid.appendChild(slotEl);
  }
  boardBlock.appendChild(grid);
  if (board.unlocked) {
    const verdictBox = el("div", "billboard-verdict");
    verdictBox.appendChild(el("div", "billboard-verdict-label", "Opus final_verdict"));
    verdictBox.appendChild(el("div", "billboard-verdict-text", board.verdict || "No final verdict recorded."));
    boardBlock.appendChild(verdictBox);
  }
  body.appendChild(boardBlock);
}

export function renderPresetsView(root, { settings, pipeline, models, templates = [], onSaveSetting, onSaveSettings, onRefreshPipeline, onRefreshModels }) {
  if (!root) return;
  let selectedRunKey = pipeline?.activeRunId ?? null;

  const draw = () => {
    const activeEl = document.activeElement;
    const focusedId = activeEl && root.contains(activeEl) && activeEl.id ? activeEl.id : "";
    root.textContent = "";
    const errorBox = el("div", "settings-error hidden");
    root.appendChild(errorBox);
    const showError = (message) => {
      if (!message) {
        errorBox.classList.add("hidden");
        errorBox.textContent = "";
      } else {
        errorBox.textContent = message;
        errorBox.classList.remove("hidden");
      }
    };

    const activeId = settings?.preset && OPERATION_PRESETS[settings.preset] ? settings.preset : null;
    const cardOverrides = {
      workerLabel: roleOverrideLabel(settings, "presetWorker"),
      readerLabel: roleOverrideLabel(settings, "presetReader"),
      compilerLabel: roleOverrideLabel(settings, "presetCompiler"),
      auditorLabel: roleOverrideLabel(settings, "presetAuditor"),
      extraCount: activeOverrideCount(settings, EXTRA_PRESET_CARD_ROLE_KEYS),
    };
    const savePreset = async (id) => {
      if (!onSaveSetting) return;
      showError("");
      const err = await onSaveSetting("preset", id);
      if (!errorBox.isConnected) return;
      if (err) {
        showError(err);
        return;
      }
      draw();
    };

    const cards = el("div", "preset-cards");
    cards.appendChild(buildPresetCard({
      id: null,
      label: "None (Unset)",
      summary: "No default preset. Pick an operation scale per task, or choose one below.",
      workers: 0,
      reader: "",
      auditor: "",
      billboard: false,
    }, activeId === null, savePreset, cardOverrides));
    for (const preset of Object.values(OPERATION_PRESETS)) {
      cards.appendChild(buildPresetCard(preset, activeId === preset.id, savePreset, cardOverrides));
    }
    root.appendChild(cards);

    if (templates.length > 0) {
      root.appendChild(buildTemplatesCard({ templates, settings, onSaveSettings, showError, redraw: draw }));
    }
    root.appendChild(buildModelPrefsCard({
      settings,
      models,
      activePresetId: activeId,
      onSaveSetting,
      onSaveSettings,
      onRefreshModels,
      showError,
      redraw: draw,
      shouldRedraw: () => errorBox.isConnected,
    }));

    const detailId = activeId ?? "high";
    const detailPreset = OPERATION_PRESETS[detailId];
    const rosterSection = el("section", "presets-section");
    const rosterHead = el("div", "presets-section-head");
    rosterHead.appendChild(el(
      "h2",
      "presets-section-title",
      activeId ? `Selected Preset Roster — ${detailPreset.label}` : "Preset Roster — High Preview"
    ));
    const rosterBody = el("div", "presets-section-body");
    if (!activeId) {
      rosterBody.appendChild(el("p", "presets-note", "No preset is active. The High roster is shown for reference."));
    }
    rosterBody.appendChild(el("p", "presets-note", detailPreset.summary));
    rosterBody.appendChild(buildRosterTable(resolvePresetRoster(detailId, settings), detailPreset.roster));
    rosterSection.append(rosterHead, rosterBody);
    root.appendChild(rosterSection);

    const pipelineSection = el("section", "presets-section");
    const pipelineHead = el("div", "presets-section-head");
    pipelineHead.appendChild(el("h2", "presets-section-title", "High Pipeline & Blind Billboard Board"));
    const refreshBtn = el("button", "presets-refresh-btn", "Refresh");
    refreshBtn.type = "button";
    refreshBtn.title = "Fetch the latest pipeline runs";
    refreshBtn.addEventListener("click", async () => {
      if (!onRefreshPipeline) return;
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Refreshing…";
      try {
        await onRefreshPipeline();
      } catch (err) {
        showError(err?.message || "Could not refresh pipeline.");
      } finally {
        if (refreshBtn.isConnected) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = "Refresh";
        }
      }
    });
    pipelineHead.appendChild(refreshBtn);
    const pipelineBody = el("div", "presets-section-body");

    const runs = Array.isArray(pipeline?.runs) ? pipeline.runs.filter((run) => isPlainObject(run) && typeof run.id === "string" && run.id) : [];
    if (runs.length > 0) {
      const chosen = runs.find((run) => pipelineRunKey(run) === selectedRunKey)
        ?? runs.find((run) => pipelineRunKey(run) === pipeline.activeRunId)
        ?? runs[0];
      const chosenKey = pipelineRunKey(chosen);
      selectedRunKey = chosenKey;
      const folders = new Set(runs.map((run) => (typeof run.folder === "string" ? run.folder : "")).filter(Boolean));
      const showFolders = folders.size > 1;

      const runRow = el("div", "pipeline-status-row");
      const runPicker = el("div", "run-picker");
      runPicker.setAttribute("role", "group");
      runPicker.setAttribute("aria-label", "Pipeline runs");
      for (const run of runs) {
        const runKey = pipelineRunKey(run);
        const pill = el("button", "run-pill" + (runKey === chosenKey ? " is-active" : ""), null);
        pill.type = "button";
        pill.setAttribute("aria-pressed", runKey === chosenKey ? "true" : "false");
        pill.appendChild(el("span", "run-pill-id", run.id));
        if (showFolders && run.folder) {
          pill.appendChild(el("span", "run-pill-folder", run.folder));
        }
        pill.addEventListener("click", () => {
          selectedRunKey = runKey;
          if (pipeline) pipeline.activeRunId = runKey;
          draw();
        });
        runPicker.appendChild(pill);
      }
      runRow.appendChild(runPicker);

      const maxCycles = OPERATION_PRESETS.high.maxPatchCycles;
      const rawCycle = chosen.patchCycle ?? chosen.cycle ?? 0;
      const cycle = Number.isFinite(rawCycle) ? Math.max(0, Math.floor(rawCycle)) : 0;
      const escalated = Boolean(chosen.escalated) || cycle > maxCycles;
      runRow.appendChild(el(
        "span",
        "patch-badge" + (escalated ? " is-escalated" : ""),
        escalated ? "Escalated" : `Cycle ${cycle} / ${maxCycles}`
      ));
      pipelineBody.appendChild(runRow);

      renderPipelineRun(pipelineBody, chosen, settings);
    } else {
      const explainer = el("div", "pipeline-explainer");
      explainer.appendChild(el(
        "p",
        "presets-note",
        "No pipeline runs yet. High runs use one branch and a temporary workspace under temporary/run_01/ with up to 6 workers as needed, a blind billboard and an Opus judge."
      ));
      explainer.appendChild(el("h3", "pipeline-subtitle", "temporary/run_01/ Workspace Layout"));
      const tree = document.createElement("pre");
      tree.className = "pipeline-tree";
      tree.textContent = [
        "temporary/",
        "└── run_01/",
        "    ├── task_spec.md",
        "    ├── locks.json",
        "    ├── worker_01/",
        "    │   ├── report.md",
        "    │   └── scratch/",
        "    ├── worker_02/ ... worker_06/  (up to 6 workers as needed)",
        "    ├── compiled_brief.md",
        "    ├── combined.diff",
        "    └── billboard/",
        "        ├── note_glm.md",
        "        ├── note_qwen.md",
        "        ├── note_neon.md",
        "        ├── note_opus.md",
        "        └── final_verdict.md",
      ].join("\n");
      explainer.appendChild(tree);
      explainer.appendChild(el("h3", "pipeline-subtitle", "Baked-in MCP Guardrails"));
      const guardrails = el("div", "guardrail-grid");
      const guardrailDefs = [
        ["Stale-lock timeout", "Every lock in locks.json expires after a short TTL so a dead worker cannot block the pipeline forever."],
        ["Diff over prose", "Workers are judged on the raw combined.diff and test output, never their report summaries."],
        ["Enforced blindness", "Billboard slots stay read-isolated and hidden until all 4 models have locked in their findings."],
        ["Evidence-gated + 2-cycle cap", "Opus can only accept, reject, or defer with evidence, and re-verification is capped at 2 patch cycles before escalation."],
      ];
      for (const [title, desc] of guardrailDefs) {
        const card = el("div", "guardrail-card");
        card.appendChild(el("div", "guardrail-title", title));
        card.appendChild(el("div", "guardrail-desc", desc));
        guardrails.appendChild(card);
      }
      explainer.appendChild(guardrails);
      pipelineBody.appendChild(explainer);
    }
    pipelineSection.append(pipelineHead, pipelineBody);
    root.appendChild(pipelineSection);

    if (focusedId) {
      let target = document.getElementById(focusedId);
      if (!target && focusedId.endsWith("-reset")) {
        target = document.getElementById(`${focusedId.slice(0, -"-reset".length)}-model`);
      }
      if (target && target.isConnected && !target.disabled && typeof target.focus === "function") {
        target.focus();
      }
    }
  };

  draw();
}
