// Harness Hub main client: NDJSON stream, sidebar, topbar, shortcuts, theme, and view switching.
import { CanvasController, createIcon } from "./canvas.js";
import { canvasMenuOptions, closableCards, closeCard, createCardMarks, helpersToClear, isClosedChat } from "./cards.js";
import { InspectorController, nodeMarkdown } from "./inspector.js";
import { ContextMenu, canvasMenu, nodeMenu } from "./menu.js";
import {
  OPERATION_PRESETS,
  applyMessage,
  collectCanvasStats,
  countRunningHelpers,
  createChoiceSaver,
  createSettingsSaveQueue,
  createState,
  getCanvasTrees,
  getVisibleTrees,
  harnessLabel,
  listChats,
  matchesNodeFilter,
  mergeSettings,
  normalizeRoleOverride,
  pipelineSettingsUpdates,
  pipelineRunKey,
  ROLE_OVERRIDE_SETTINGS,
  sessionNodeId,
  syncCardMarks,
} from "./model.js";
import { OtherProgramsList } from "./programs.js";
import { loadChangelogView, renderPresetsView, renderSettingsView, tickLockCountdowns } from "./views.js";

const SIDEBAR_STATES = ["expanded", "icons", "hidden"];
const VIEW_TITLES = {
  canvas: "Canvas",
  presets: "Presets & Pipeline",
  changelog: "Changelog",
  settings: "Settings",
};
const BOUNDS_INTERVAL_MS = 2000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15000;
const NOTE_MS = 12000;
const CLOSED_NOTE = "Card closed. Right-click the empty canvas to bring it back.";
const ALL_CLOSED_NOTE = "Cards closed. Right-click the empty canvas to bring them back.";
const ROLE_OVERRIDE_ERROR_LABELS = {
  presetWorker: "preferred worker",
  presetReader: "preferred reader",
  presetAuditor: "preferred auditor",
  presetArchitect: "architect",
  presetOrchestrator: "orchestrator",
  presetCompiler: "compiler / gate",
  presetTestWriter: "test writer",
  presetDebloater: "debloater",
  presetBillboardGlm: "billboard GLM slot",
  presetBillboardQwen: "billboard Qwen slot",
  presetBillboardOpus: "billboard Opus slot",
  presetBillboardNeon: "billboard Neon slot",
};

const state = createState();
const collapsedIds = new Set();
const marks = createCardMarks();
const contextMenu = new ContextMenu();
let noteTimer = null;
let activeView = "canvas";
let activeChatKey = null;
let sidebarIdx = 0;
let changelogLoaded = false;
let retryDelayMs = RETRY_BASE_MS;
let retryTimer = null;
let streamAborted = false;
let lastBounds = null;
let renderQueued = false;
let syncing = false; // between "hello" and "synced" the page knows only part of the chats
let drawnChats = "";
let drawnPresets = "";
let canvasQuery = "";
let canvasFilterPill = "all";
let canvasMatches = [];
let pipelineFetchInFlight = false;
let presetTemplates = [];
let modelsFetchInFlight = false;
let modelsRefreshQueued = false;
let shortcutsOpen = false;
let modalReturnFocus = null;
let presetsRenderDeferred = false;
let settingsRenderDeferred = false;
let updateCheckInFlight = false;
let updateBusy = false;
let restartBusy = false;
let updateActionError = "";
const deferredBlurSelects = new WeakSet();

const dom = {
  app: document.getElementById("app"),
  brandIcon: document.getElementById("brand-icon"),
  sidebarCollapseBtn: document.getElementById("sidebar-collapse-btn"),
  topbarSidebarBtn: document.getElementById("topbar-sidebar-btn"),
  navCanvas: document.getElementById("nav-canvas"),
  navPresets: document.getElementById("nav-presets"),
  navChangelog: document.getElementById("nav-changelog"),
  navSettings: document.getElementById("nav-settings"),
  openManager: document.getElementById("open-manager"),
  sidebarChats: document.getElementById("sidebar-chats"),
  openHarnesses: document.getElementById("open-harnesses"),
  sidebarVersion: document.getElementById("sidebar-version"),
  sidebarUpdateBtn: document.getElementById("sidebar-update-btn"),
  topbarTitle: document.getElementById("topbar-title"),
  connNote: document.getElementById("conn-note"),
  actionNote: document.getElementById("action-note"),
  presetSwitcher: document.getElementById("preset-switcher"),
  canvasControls: document.getElementById("canvas-controls"),
  clearBtn: document.getElementById("clear-btn"),
  arrangeBtn: document.getElementById("arrange-btn"),
  fitBtn: document.getElementById("fit-btn"),
  zoomOutBtn: document.getElementById("zoom-out-btn"),
  zoomInBtn: document.getElementById("zoom-in-btn"),
  zoomLabel: document.getElementById("zoom-label"),
  viewCanvas: document.getElementById("view-canvas"),
  viewPresets: document.getElementById("view-presets"),
  viewChangelog: document.getElementById("view-changelog"),
  viewSettings: document.getElementById("view-settings"),
  presetsRoot: document.getElementById("presets-root"),
  changelogRoot: document.getElementById("changelog-root"),
  settingsRoot: document.getElementById("settings-root"),
  emptyIcon: document.getElementById("empty-icon"),
  emptyPresets: document.getElementById("empty-presets"),
  canvasSearch: document.getElementById("canvas-search"),
  canvasSearchClear: document.getElementById("canvas-search-clear"),
  canvasRoleFilters: Array.from(document.querySelectorAll(".filter-pill[data-role-filter]")),
  canvasMatchCount: document.getElementById("canvas-match-count"),
  hudStats: document.getElementById("hud-stats"),
  hudPreset: document.getElementById("hud-preset"),
  hudFollowBtn: document.getElementById("hud-follow-btn"),
  hudShortcutsBtn: document.getElementById("hud-shortcuts-btn"),
  inspectorEl: document.getElementById("inspector"),
  inspectorCloseBtn: document.getElementById("inspector-close-btn"),
  inspectorToolbar: document.getElementById("inspector-toolbar"),
  inspectorResizeHandle: document.getElementById("inspector-resize-handle"),
  shortcutsModal: document.getElementById("shortcuts-modal"),
  shortcutsCloseBtn: document.getElementById("shortcuts-close-btn"),
  liveRegion: document.getElementById("live-region"),
};

// Mount static inline SVG icons
dom.brandIcon.appendChild(createIcon("logo"));
dom.sidebarCollapseBtn.appendChild(createIcon("sidebar"));
dom.topbarSidebarBtn.appendChild(createIcon("sidebar"));
dom.navCanvas.querySelector(".icon-slot").appendChild(createIcon("canvas"));
dom.navPresets.querySelector(".icon-slot").appendChild(createIcon("presets"));
dom.navChangelog.querySelector(".icon-slot").appendChild(createIcon("changelog"));
dom.navSettings.querySelector(".icon-slot").appendChild(createIcon("settings"));
dom.openManager.querySelector(".icon-slot").appendChild(createIcon("open"));
dom.zoomOutBtn.appendChild(createIcon("minus"));
dom.zoomInBtn.appendChild(createIcon("plus"));
dom.emptyIcon.appendChild(createIcon("empty"));
dom.canvasSearchClear.appendChild(createIcon("close"));
dom.inspectorCloseBtn.appendChild(createIcon("close"));
dom.shortcutsCloseBtn.appendChild(createIcon("close"));

/** Keep local values for keys with a pending save; an older server snapshot must not undo them. */
function snapshotPendingSettings() {
  const saved = new Map();
  for (const key of Object.keys(state.settings)) {
    if (saveQueue.isPending(key)) saved.set(key, state.settings[key]);
  }
  return saved;
}

function applySavedSettings(values, meta) {
  Object.assign(state.settings, values);
  if (
    meta.latest
    && meta.data
    && typeof meta.data.settings === "object"
    && meta.data.settings !== null
    && !Array.isArray(meta.data.settings)
  ) {
    mergeSettings(state.settings, meta.data.settings);
  }
  scheduleRender();
  if (activeView === "settings") renderSettingsIfActive(true);
  if (activeView === "presets") renderPresetsIfNeeded(true);
}

/**
 * Settings writes are serialized by one queue so the server receives them in the order the user
 * made them. The page sends no X-Hub-Write number: the server reserves "<window>-<write>" for the
 * native window and always applies unnumbered page writes.
 */
const saveQueue = createSettingsSaveQueue({
  send: async (body) => {
    const res = await fetch("/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  },
  onApply: applySavedSettings,
  onReject: (message) => {
    dom.liveRegion.textContent = message;
  },
});
const saveChoice = createChoiceSaver({ queue: saveQueue, settings: state.settings, onChange: scheduleRender });

const inspector = new InspectorController({
  panelEl: dom.inspectorEl,
  roleEl: document.getElementById("inspector-role"),
  titleEl: document.getElementById("inspector-title"),
  scrollEl: document.getElementById("inspector-scroll"),
  jumpBtn: document.getElementById("inspector-jump-btn"),
  closeBtn: dom.inspectorCloseBtn,
  toolbarEl: dom.inspectorToolbar,
  resizeHandleEl: dom.inspectorResizeHandle,
  onSelectNode: (nodeId) => {
    canvas.setSelected(nodeId);
    inspector.open(nodeId, state);
  },
  onLocateNode: (nodeId) => {
    canvas.setSelected(nodeId);
    canvas.focusNode(nodeId);
    canvas.focusNodeElement(nodeId);
  },
  onResetNodePos: (nodeId) => {
    marks.pinned.delete(nodeId);
    canvas.resetNodePosition(nodeId);
    scheduleRender();
  },
  onChange: () => programsList.markActive(inspector.nodeId),
});

const programsList = new OtherProgramsList({
  countEl: document.getElementById("other-programs-count"),
  noteEl: document.getElementById("other-programs-note"),
  listEl: document.getElementById("other-programs-list"),
  menu: contextMenu,
  onOpen: openProgram,
  onMenuChoice: chooseShared,
});

const canvas = new CanvasController({
  viewport: document.getElementById("canvas-viewport"),
  gridSvg: document.getElementById("canvas-grid"),
  guidesSvg: document.getElementById("canvas-guides"),
  worldEl: document.getElementById("canvas-world"),
  edgesSvg: document.getElementById("canvas-edges"),
  nodesEl: document.getElementById("canvas-nodes"),
  emptyEl: document.getElementById("canvas-empty"),
  filterBar: document.getElementById("canvas-filter-bar"),
  minimapEl: document.getElementById("minimap"),
  minimapSvg: document.getElementById("minimap-svg"),
  hudEl: document.getElementById("canvas-hud"),
  zoomLabel: dom.zoomLabel,
  onSelectNode: (nodeId) => {
    inspector.open(nodeId, state);
  },
  onResetPosition: () => {
    inspector.updateToolbar();
    scheduleRender();
  },
  onDoubleClickNode: (nodeId) => {
    inspector.open(nodeId, state);
  },
  onToggleCollapse: toggleCollapsed,
  onFollowChange: (following) => {
    updateFollowButton(following);
  },
  onOpenMenu: openMenu,
  marks,
});

function toggleCollapsed(nodeId) {
  if (collapsedIds.has(nodeId)) collapsedIds.delete(nodeId);
  else collapsedIds.add(nodeId);
  scheduleRender();
}

/** The menu for a card, or for the empty canvas without a `nodeId`. */
function openMenu(nodeId, position, byKeyboard = false) {
  const node = nodeId ? canvas.nodeMap.get(nodeId) : null;
  if (nodeId && !node) return;
  const opener = document.activeElement;
  const groups = node
    ? nodeMenu(node, {
        color: marks.colors.get(nodeId) ?? null,
        isPinned: marks.pinned.has(nodeId),
        isMoved: canvas.placed.has(nodeId),
        isCollapsed: collapsedIds.has(nodeId),
        hasChildren: canvas.childCounts.has(nodeId),
      })
    : canvasMenu(canvasMenuOptions(getVisibleTrees(state, "all"), marks));
  contextMenu.open(groups, {
    ...position,
    label: node ? `${node.title} menu` : "Canvas menu",
    returnFocus: () => opener,
    onChoose: (item) => (node ? chooseForCard(node, item) : chooseForCanvas(item)),
    byKeyboard,
  });
}

function chooseForCard(node, { id: action, value }) {
  if (action === "open") {
    canvas.setSelected(node.id);
    inspector.open(node.id, state);
  } else if (action === "collapse") toggleCollapsed(node.id);
  else if (action === "pin") {
    if (!marks.pinned.delete(node.id)) { // an unpinned card stays where it is until the next arrange
      marks.pinned.add(node.id);
      canvas.holdNode(node.id);
    }
  } else if (action === "reset") canvas.resetNodePosition(node.id);
  else if (action === "highlight") {
    if (value) marks.colors.set(node.id, value);
    else marks.colors.delete(node.id);
  } else if (action === "copy") void copyText(nodeMarkdown(state, node.id));
  else if (action === "close") {
    closeCards([node], CLOSED_NOTE);
    return; // it is drawn already
  } else chooseShared({ id: action, value });
  scheduleRender();
}

function closeCards(nodes, note) {
  if (nodes.length === 0) return; // the chat came back while the menu was open
  const wasInspected = canvas.nodeMap.has(inspector.nodeId);
  for (const node of nodes) closeCard(marks, node);
  flushRender();
  if (wasInspected && !canvas.nodeMap.has(inspector.nodeId)) inspector.close(); // it may show a helper below a closed card
  showNote(note);
}

/** The menu items that a card and a program in the sidebar share. */
function chooseShared({ id: action, value }) {
  if (action === "copy-text") void copyText(value);
  else if (action === "update") void updateHarness(value);
}

function chooseForCanvas({ id: action, value }) {
  if (action === "reopen") {
    marks.closed.clear();
    hideClosedNote();
  } else if (action === "arrange") canvas.autoArrange();
  else if (action === "fit") canvas.fit();
  else if (action === "clear") void clearFinished();
  else if (action === "clear-role") void clearFinished({ only: helpersToClear(getVisibleTrees(state, "all"), marks.pinned, value) });
  else if (action === "clear-chats" || action === "close-all") {
    const closable = closableCards(getVisibleTrees(state, "all"), marks);
    closeCards(action === "clear-chats" ? closable.filter(isClosedChat) : closable, ALL_CLOSED_NOTE);
    return; // they are drawn already
  }
  scheduleRender();
}

/** A line at the bottom of the window about something the user just did. It goes away by itself unless `stays` is set. */
function showNote(text, { stays = false } = {}) {
  clearTimeout(noteTimer);
  dom.actionNote.textContent = text;
  dom.actionNote.classList.remove("hidden");
  if (!stays) noteTimer = setTimeout(() => dom.actionNote.classList.add("hidden"), NOTE_MS);
}

/** The card is back, so its note would be wrong. */
function hideClosedNote() {
  if ([CLOSED_NOTE, ALL_CLOSED_NOTE].includes(dom.actionNote.textContent)) dom.actionNote.classList.add("hidden");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showNote("Copied.");
  } catch {
    showNote("Could not copy to the clipboard.");
  }
}

async function updateHarness(id) {
  showNote(`Updating ${harnessLabel(id)}…`, { stays: true });
  try {
    const response = await fetch("/client-update", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
    });
    const answer = await response.json().catch(() => ({}));
    showNote(answer.message || answer.error || `Harness Hub answered HTTP ${response.status}.`);
  } catch {
    showNote("Harness Hub did not answer. The update may still be running.");
  }
}

function updateFollowButton(following) {
  const active = Boolean(following);
  dom.hudFollowBtn.classList.toggle("is-active", active);
  dom.hudFollowBtn.setAttribute("aria-pressed", active ? "true" : "false");
  dom.hudFollowBtn.title = active ? "Auto-fit is on — click to stop following" : "Auto-fit tree to view";
}

function applyTheme(theme) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function setSidebarState(nextIdx) {
  sidebarIdx = ((nextIdx % SIDEBAR_STATES.length) + SIDEBAR_STATES.length) % SIDEBAR_STATES.length;
  dom.app.dataset.sidebar = SIDEBAR_STATES[sidebarIdx];
  dom.topbarSidebarBtn.classList.toggle("hidden", SIDEBAR_STATES[sidebarIdx] !== "hidden");
  canvas.scheduleMinimap();
}

/** In a narrow window the full sidebar would push the canvas controls out of view. */
function foldSidebarWhenNarrow(query) {
  if (query.matches && SIDEBAR_STATES[sidebarIdx] === "expanded") setSidebarState(SIDEBAR_STATES.indexOf("icons"));
}

function isSelectFocusedIn(root) {
  const active = document.activeElement;
  return active?.tagName === "SELECT" && Boolean(root?.contains(active));
}

function deferRenderUntilSelectBlur(select, flush) {
  if (!select || deferredBlurSelects.has(select)) return;
  deferredBlurSelects.add(select);
  select.addEventListener("blur", () => {
    deferredBlurSelects.delete(select);
    setTimeout(flush, 0);
  }, { once: true });
}

function renderSettingsIfActive(force = false) {
  if (!force && isSelectFocusedIn(dom.settingsRoot)) {
    settingsRenderDeferred = true;
    deferRenderUntilSelectBlur(document.activeElement, () => {
      if (!settingsRenderDeferred) return;
      settingsRenderDeferred = false;
      if (activeView === "settings") renderSettingsIfActive(false);
    });
    return;
  }
  settingsRenderDeferred = false;
  renderSettingsView(dom.settingsRoot, {
    settings: state.settings,
    canPin: Boolean(state.hello?.canPin),
    onSaveSetting: saveSetting,
    update: state.update,
    version: state.hello?.version || "",
    agentApps: state.agentApps,
    updateChecking: updateCheckInFlight,
    updateBusy,
    restartBusy,
    updateError: updateActionError,
    onCheckUpdate: () => checkForUpdates(true),
    onUpdateAndRestart: runUpdateAndRestart,
    onRestart: restartHarnessHub,
  });
}

function renderSidebarUpdateButton() {
  const update = state.update;
  const available = update?.available === true;
  const ver = update?.latestTag || (update?.latestVersion ? `v${update.latestVersion}` : "");
  dom.sidebarUpdateBtn.classList.toggle("hidden", !available);
  dom.sidebarUpdateBtn.textContent = updateBusy
    ? "Updating…"
    : (ver ? `Update & Restart (${ver})` : "Update & Restart");
  dom.sidebarUpdateBtn.disabled = updateBusy || restartBusy;
  dom.sidebarUpdateBtn.title = updateBusy
    ? "Updating Harness Hub…"
    : restartBusy
      ? "Restarting Harness Hub…"
      : ver
        ? `Update and restart Harness Hub to ${ver}`
        : "Update and restart Harness Hub";
}

async function checkForUpdates(force = false) {
  if (updateCheckInFlight) return;
  updateCheckInFlight = true;
  if (activeView === "settings") renderSettingsIfActive(false);
  try {
    const res = await fetch(force ? "/update?refresh=1" : "/update", { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(typeof data?.error === "string" && data.error ? data.error : `HTTP ${res.status}`);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("unexpected response");
    applyMessage(state, { type: "update", update: data });
    updateActionError = "";
    if (force) {
      dom.liveRegion.textContent = state.update?.available
        ? `Update available: ${state.update.latestTag || state.update.latestVersion || "new version"}`
        : (state.update?.warning || state.update?.message || "Harness Hub is up to date.");
    }
  } catch (err) {
    updateActionError = `Could not check for updates: ${err?.message || "network error"}`;
  } finally {
    updateCheckInFlight = false;
    renderSidebarUpdateButton();
    if (activeView === "settings") renderSettingsIfActive(false);
  }
}

async function openManager() {
  const label = dom.openManager.querySelector(".sidebar-text");
  dom.openManager.disabled = true;
  let ok = false;
  try { ok = (await fetch("/manager", { method: "POST" })).ok; } catch { /* shown below */ }
  dom.openManager.disabled = false;
  label.textContent = ok ? "Manage Agent Hub" : "Manager did not open";
  dom.liveRegion.textContent = ok ? "The manager opens in its own window." : "Could not open the manager. Run agent-hub gui.";
}

async function restartHarnessHub() {
  if (restartBusy || updateBusy) return null;
  restartBusy = true;
  updateActionError = "";
  renderSidebarUpdateButton();
  if (activeView === "settings") renderSettingsIfActive(true);
  const fail = (message) => {
    restartBusy = false;
    updateActionError = message;
    dom.liveRegion.textContent = message;
    renderSidebarUpdateButton();
    if (activeView === "settings") renderSettingsIfActive(true);
    return message;
  };
  try {
    await saveQueue.drain();
    const res = await fetch("/restart", { method: "POST" });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = typeof data?.error === "string" && data.error ? data.error : `HTTP ${res.status}`;
      return fail(`Could not restart Harness Hub: ${detail}`);
    }
    if (data?.ok === false) {
      const detail = typeof data?.error === "string" && data.error ? data.error : "restart failed";
      return fail(`Could not restart Harness Hub: ${detail}`);
    }
    if (data?.restarting === false) {
      restartBusy = false;
      renderSidebarUpdateButton();
      if (activeView === "settings") renderSettingsIfActive(false);
    }
    return null;
  } catch (err) {
    if (streamAborted || state.closed) return null;
    return fail(`Could not restart Harness Hub: ${err?.message || "network error"}`);
  }
}

async function runUpdateAndRestart() {
  if (updateBusy || restartBusy) return null;
  const fromSettings = activeView === "settings";
  updateBusy = true;
  updateActionError = "";
  renderSidebarUpdateButton();
  if (fromSettings) renderSettingsIfActive(true);
  const fail = (message) => {
    updateBusy = false;
    updateActionError = message;
    dom.liveRegion.textContent = message;
    renderSidebarUpdateButton();
    if (activeView === "settings") renderSettingsIfActive(true);
    else if (!fromSettings) setView("settings");
    return message;
  };
  try {
    await saveQueue.drain();
    const res = await fetch("/update", { method: "POST" });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const detail = typeof data?.error === "string" && data.error
        ? data.error
        : typeof data?.message === "string" && data.message
          ? data.message
          : `HTTP ${res.status}`;
      return fail(`Could not update Harness Hub: ${detail}`);
    }
    if (data?.ok === false) {
      const detail = typeof data?.error === "string" && data.error
        ? data.error
        : typeof data?.message === "string" && data.message
          ? data.message
          : "update failed";
      return fail(`Could not update Harness Hub: ${detail}`);
    }
    if (data?.restarting === false) {
      updateBusy = false;
      renderSidebarUpdateButton();
      if (activeView === "settings") renderSettingsIfActive(false);
    }
    return null;
  } catch (err) {
    if (streamAborted || state.closed) return null;
    return fail(`Could not update Harness Hub: ${err?.message || "network error"}`);
  }
}

function renderPresetsIfNeeded(force = false) {
  const sig = JSON.stringify([
    state.settings.preset,
    ...ROLE_OVERRIDE_SETTINGS.map((key) => state.settings[key]),
    state.pipeline.runs,
    state.pipeline.activeRunId,
    presetTemplates,
    state.models.loading,
    state.models.generatedAt,
    state.models.error,
    state.models.workers.map((m) => [m?.key, m?.efforts]),
    state.models.auditors.map((m) => [m?.key, m?.efforts]),
    state.models.agents.map((a) => [a?.agent, a?.source, a?.error ?? "", a?.fallback === true, a?.note ?? ""]),
  ]);
  if (!force && sig === drawnPresets) return;
  if (!force && isSelectFocusedIn(dom.presetsRoot)) {
    presetsRenderDeferred = true;
    deferRenderUntilSelectBlur(document.activeElement, () => {
      if (!presetsRenderDeferred) return;
      presetsRenderDeferred = false;
      if (activeView === "presets") renderPresetsIfNeeded(false);
    });
    return;
  }
  presetsRenderDeferred = false;
  drawnPresets = sig;
  renderPresetsView(dom.presetsRoot, {
    settings: state.settings,
    pipeline: state.pipeline,
    models: state.models,
    templates: presetTemplates,
    onSaveSetting: saveSetting,
    onSaveSettings: saveSettingsBatch,
    onRefreshPipeline: refreshPipeline,
    onRefreshModels: refreshModels,
  });
}

async function refreshPipeline() {
  if (pipelineFetchInFlight) return;
  pipelineFetchInFlight = true;
  const presetKeys = ["preset", ...ROLE_OVERRIDE_SETTINGS];
  const startRevisions = new Map(presetKeys.map((key) => [key, saveQueue.revisionFor(key)]));
  const pendingAtStart = new Set(presetKeys.filter((key) => saveQueue.isPending(key)));
  try {
    const res = await fetch("/pipeline", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const record = data && typeof data === "object" && !Array.isArray(data) ? data : null;
    const runs = Array.isArray(data) ? data : (Array.isArray(record?.runs) ? record.runs : []);
    const settingUpdates = pipelineSettingsUpdates(record, presetKeys, startRevisions, {
      revisionFor: saveQueue.revisionFor,
      isPending: saveQueue.isPending,
      pendingAtStart,
    });
    if (Object.keys(settingUpdates).length > 0) mergeSettings(state.settings, settingUpdates);
    applyMessage(state, { type: "pipeline", runs });
    presetTemplates = Array.isArray(record?.templates) ? record.templates : [];
    // Only the initial selection follows the server; a run the user picked stays selected.
    if (!state.pipeline.activeRunId && typeof record?.activeRunId === "string" && record.activeRunId) {
      const preferred = state.pipeline.runs.find(
        (run) => run.id === record.activeRunId || pipelineRunKey(run) === record.activeRunId
      );
      if (preferred) state.pipeline.activeRunId = pipelineRunKey(preferred);
    }
    scheduleRender();
    if (activeView === "presets") renderPresetsIfNeeded();
    if (activeView === "settings") renderSettingsIfActive();
  } catch (err) {
    dom.liveRegion.textContent = `Could not refresh pipeline: ${err?.message || "network error"}`;
  } finally {
    pipelineFetchInFlight = false;
  }
}

async function refreshModels(force = false) {
  if (modelsFetchInFlight) {
    if (force) modelsRefreshQueued = true;
    return;
  }
  modelsFetchInFlight = true;
  state.models.loading = true;
  state.models.error = null;
  if (activeView === "presets") renderPresetsIfNeeded();
  try {
    const res = await fetch(force ? "/models?refresh=1" : "/models", { cache: "no-store" });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(typeof data?.error === "string" && data.error ? data.error : `HTTP ${res.status}`);
    }
    const catalog = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    state.models.workers = Array.isArray(catalog.workers) ? catalog.workers : [];
    state.models.auditors = Array.isArray(catalog.auditors) ? catalog.auditors : [];
    state.models.agents = Array.isArray(catalog.agents) ? catalog.agents : [];
    state.models.generatedAt = Number.isFinite(catalog.generatedAt) ? catalog.generatedAt : Date.now();
    state.models.error = null;
  } catch (err) {
    state.models.error = err?.message || "Could not discover models.";
  } finally {
    state.models.loading = false;
    modelsFetchInFlight = false;
    if (activeView === "presets") renderPresetsIfNeeded();
    if (modelsRefreshQueued) {
      modelsRefreshQueued = false;
      void refreshModels(true);
    }
  }
}

function setView(view) {
  activeView = view;
  dom.app.dataset.view = view;
  dom.topbarTitle.textContent = VIEW_TITLES[view] || "Harness Hub";

  dom.viewCanvas.classList.toggle("hidden", view !== "canvas");
  dom.viewPresets.classList.toggle("hidden", view !== "presets");
  dom.viewChangelog.classList.toggle("hidden", view !== "changelog");
  dom.viewSettings.classList.toggle("hidden", view !== "settings");
  dom.canvasControls.classList.toggle("hidden", view !== "canvas");

  for (const btn of [dom.navCanvas, dom.navPresets, dom.navChangelog, dom.navSettings]) {
    btn.classList.toggle("is-active", btn.dataset.view === view);
  }

  if (view === "canvas") {
    scheduleRender(); // nodes that came while the canvas was hidden have not been measured
  } else if (view === "presets") {
    renderPresetsIfNeeded(true);
    void refreshPipeline();
    if (state.models.generatedAt === null && !state.models.loading) void refreshModels(false);
  } else if (view === "settings") {
    renderSettingsIfActive(true);
  } else if (view === "changelog" && !changelogLoaded) {
    changelogLoaded = true;
    loadChangelogView(dom.changelogRoot, state.hello?.version || "");
  }
}

function updateFilterButtons() {
  for (const btn of document.querySelectorAll(".seg-btn[data-show]")) {
    const active = btn.dataset.show === state.settings.show;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

function updatePresetUi() {
  const presetId = state.settings.preset && OPERATION_PRESETS[state.settings.preset] ? state.settings.preset : null;
  for (const btn of dom.presetSwitcher.querySelectorAll("button[data-preset]")) {
    const active = (btn.dataset.preset || "") === (presetId ?? "");
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  const definition = presetId ? OPERATION_PRESETS[presetId] : null;
  dom.hudPreset.textContent = definition ? `Preset: ${definition.label}` : "No preset";
  dom.hudPreset.dataset.preset = definition ? definition.id : "none";
  dom.hudPreset.classList.toggle("is-active", Boolean(definition));
  for (const btn of dom.emptyPresets.querySelectorAll("button[data-empty-preset]")) {
    const active = Boolean(definition && btn.dataset.emptyPreset === definition.id);
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

async function changePreset(rawValue) {
  const next = rawValue === "" || rawValue === null || rawValue === undefined ? null : String(rawValue);
  if (next !== null && !OPERATION_PRESETS[next]) return;
  if (state.settings.preset === next) return;
  const prev = state.settings.preset;
  state.settings.preset = next;
  updatePresetUi();
  scheduleRender();
  const err = await saveSetting("preset", next);
  if (err) {
    state.settings.preset = prev;
    updatePresetUi();
    scheduleRender();
    dom.liveRegion.textContent = err;
  }
}

function updateTitle() {
  const running = countRunningHelpers(state);
  document.title = running > 0 ? `${running} · Harness Hub` : "Harness Hub";
}

function renderSidebarChats() {
  const chats = listChats(state);
  // Live output redraws several times a second: rebuilding the buttons then would swallow clicks.
  const drawing = JSON.stringify([activeChatKey, chats]);
  if (drawing === drawnChats) return;
  drawnChats = drawing;
  dom.sidebarChats.textContent = "";
  for (const chat of chats) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chat-item" + (chat.key === activeChatKey ? " is-active" : "");
    btn.title = `${chat.harnessName} — ${chat.folderFull || chat.folder}`;

    const top = document.createElement("div");
    top.className = "chat-item-top";
    const name = document.createElement("span");
    name.className = "chat-item-name";
    name.textContent = chat.harnessName;
    top.appendChild(name);
    if (chat.running > 0) {
      const badge = document.createElement("span");
      badge.className = "chat-item-count";
      badge.textContent = String(chat.running);
      top.appendChild(badge);
    }

    const meta = document.createElement("div");
    meta.className = "chat-item-meta";
    const folder = document.createElement("span");
    folder.className = "chat-item-folder";
    folder.textContent = chat.folder;
    const status = document.createElement("span");
    status.className = "chat-item-status";
    status.textContent = chat.statusText;
    meta.appendChild(folder);
    meta.appendChild(status);

    btn.appendChild(top);
    btn.appendChild(meta);
    btn.addEventListener("click", () => {
      activeChatKey = chat.key;
      if (marks.closed.delete(sessionNodeId(chat.key))) { // choosing a closed chat brings its card back
        flushRender();
        hideClosedNote();
      }
      setView("canvas");
      canvas.centerOnTree(chat.key);
      renderSidebarChats();
    });
    dom.sidebarChats.appendChild(btn);
  }
}

function renderOpenHarnesses() {
  dom.openHarnesses.textContent = "";
  if (!Array.isArray(state.openHarnesses)) return;
  const label = document.createElement("div");
  label.className = "open-harnesses-label";
  label.textContent = "Open now";
  dom.openHarnesses.appendChild(label);

  const list = document.createElement("div");
  list.className = "open-harnesses-list";
  if (state.openHarnesses.length === 0) {
    const empty = document.createElement("span");
    empty.className = "harness-chip";
    empty.textContent = "None";
    list.appendChild(empty);
  } else {
    for (const h of state.openHarnesses) {
      const chip = document.createElement("span");
      chip.className = "harness-chip";
      chip.textContent = harnessLabel(h);
      list.appendChild(chip);
    }
  }
  dom.openHarnesses.appendChild(list);
}

function openProgram(id) {
  setView("canvas"); // the Inspector is a part of it
  canvas.setSelected(id);
  inspector.open(id, state);
  scheduleRender();
}

function currentFilterOptions() {
  if (canvasFilterPill === "failed") return { roleFilter: "all", statusFilter: "failed" };
  return { roleFilter: canvasFilterPill || "all", statusFilter: "all" };
}

function isCanvasFilterActive() {
  return canvasQuery.trim() !== "" || canvasFilterPill !== "all";
}

function collectMatchingNodeIds(trees) {
  const ids = [];
  if (!isCanvasFilterActive()) {
    for (const tree of trees) {
      for (const node of tree.nodes) ids.push(node.id);
    }
    return ids;
  }
  const options = { query: canvasQuery, ...currentFilterOptions() };
  for (const tree of trees) {
    for (const node of tree.nodes) {
      if (matchesNodeFilter(node, options)) ids.push(node.id);
    }
  }
  return ids;
}

function updateCanvasSearchClear() {
  dom.canvasSearchClear.classList.toggle("hidden", canvasQuery === "");
}

function updateCanvasFilterUi(total, matchCount) {
  updateCanvasSearchClear();
  for (const pill of dom.canvasRoleFilters) {
    const active = pill.dataset.roleFilter === canvasFilterPill;
    pill.classList.toggle("is-active", active);
    pill.setAttribute("aria-pressed", active ? "true" : "false");
  }
  const filtered = isCanvasFilterActive();
  if (filtered) {
    dom.canvasMatchCount.textContent = `${matchCount} / ${total} match`;
  } else {
    dom.canvasMatchCount.textContent = `${total} ${total === 1 ? "node" : "nodes"}`;
  }
  dom.canvasMatchCount.classList.toggle("has-filter", filtered);
}

function clearCanvasSearch(focus = false) {
  canvasQuery = "";
  dom.canvasSearch.value = "";
  if (focus) dom.canvasSearch.focus();
  scheduleRender();
}

function focusCanvasSearch() {
  if (activeView !== "canvas") setView("canvas");
  dom.canvasSearch.focus();
  dom.canvasSearch.select();
}

function formatHudStats(stats) {
  const parts = [`${stats.total} ${stats.total === 1 ? "node" : "nodes"}`];
  if (stats.running > 0) parts.push(`${stats.running} running`);
  if (stats.done > 0) parts.push(`${stats.done} done`);
  if (stats.failed > 0) parts.push(`${stats.failed} failed`);
  if (stats.panels > 0) parts.push(`${stats.panels} ${stats.panels === 1 ? "panel" : "panels"}`);
  return parts.join(" · ");
}

function stepInspectorSibling(delta) {
  if (!inspector.nodeId && canvas.selectedId) inspector.open(canvas.selectedId, state);
  inspector.stepSibling(delta);
}

function openShortcuts() {
  if (shortcutsOpen) return;
  shortcutsOpen = true;
  modalReturnFocus = document.activeElement && typeof document.activeElement.focus === "function"
    ? document.activeElement
    : null;
  dom.shortcutsModal.classList.remove("hidden");
  dom.shortcutsCloseBtn.focus();
}

function closeShortcuts() {
  if (!shortcutsOpen) return;
  shortcutsOpen = false;
  dom.shortcutsModal.classList.add("hidden");
  if (modalReturnFocus && modalReturnFocus.isConnected) modalReturnFocus.focus();
  modalReturnFocus = null;
}

function toggleShortcuts() {
  if (shortcutsOpen) closeShortcuts();
  else openShortcuts();
}

/** Keep Tab and Shift+Tab inside the open shortcuts dialog. */
function trapShortcutsFocus(event) {
  const focusables = Array.from(
    dom.shortcutsModal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => !node.classList.contains("hidden"));
  if (focusables.length === 0) {
    event.preventDefault();
    dom.shortcutsCloseBtn.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !dom.shortcutsModal.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !dom.shortcutsModal.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

function flushRender() {
  renderQueued = false;
  if (syncing) return;
  applyTheme(state.settings.theme);
  canvas.setMinimapVisible(state.settings.minimap);
  updateFilterButtons();
  updateTitle();
  if (state.hello?.version) {
    dom.sidebarVersion.textContent = `v${state.hello.version}`;
  }

  syncCardMarks(state, marks);
  const trees = getCanvasTrees(state, state.settings.show, collapsedIds, marks);
  const filtered = isCanvasFilterActive();
  let total = 0;
  for (const tree of trees) total += tree.nodes.length;
  canvasMatches = collectMatchingNodeIds(trees);
  canvas.update(trees);
  canvas.setFilterMatch(filtered ? new Set(canvasMatches) : null);
  updateCanvasFilterUi(total, canvasMatches.length);
  dom.hudStats.textContent = formatHudStats(collectCanvasStats(trees));
  updatePresetUi();
  renderSidebarUpdateButton();
  updateFollowButton(canvas.isFollowing());
  renderSidebarChats();
  renderOpenHarnesses();
  inspector.render(state);
  programsList.render(state, inspector.nodeId);
  if (!inspector.nodeId) canvas.setSelected(null); // what it showed is gone
  if (activeView === "presets") renderPresetsIfNeeded();
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(flushRender);
}

async function saveSetting(key, value) {
  let nextValue = value;
  if (ROLE_OVERRIDE_SETTINGS.includes(key)) {
    const normalized = normalizeRoleOverride(value);
    if (normalized === undefined) {
      return `Invalid ${ROLE_OVERRIDE_ERROR_LABELS[key] ?? "preset role"} selection.`;
    }
    nextValue = normalized;
  }
  const result = await saveQueue.save({ [key]: nextValue });
  return result.error;
}

async function saveSettingsBatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const body = {};
  if (patch.preset === null || Object.hasOwn(OPERATION_PRESETS, patch.preset ?? "")) body.preset = patch.preset;
  for (const [key, value] of Object.entries(patch)) {
    if (!ROLE_OVERRIDE_SETTINGS.includes(key)) continue;
    const normalized = normalizeRoleOverride(value);
    if (normalized === undefined) {
      return `Invalid ${ROLE_OVERRIDE_ERROR_LABELS[key] ?? "preset role"} selection.`;
    }
    body[key] = normalized;
  }
  const keys = Object.keys(body);
  if (keys.length === 0) return null;
  const result = await saveQueue.save(body, { errorPrefix: "Could not save settings" });
  return result.error;
}

async function setShowMode(mode) {
  if (!["task", "active", "all"].includes(mode)) return;
  if (state.settings.show === mode) return;
  await saveChoice("show", mode);
}

const pinnedHelpers = () => [...marks.pinned].filter((id) => id.startsWith("call:")).map((id) => id.slice("call:".length));

/** Removes all finished helpers but the pinned ones, or `only` the ones named, so that none goes that this page has not seen. */
async function clearFinished(which = { keep: pinnedHelpers() }) {
  try {
    await fetch("/clear", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(which) });
  } catch {
    // Ignore transient network errors; stream reflects authoritative state.
  }
}

async function reportBoundsIfChanged() {
  const bounds = {
    x: Math.round(window.screenX),
    y: Math.round(window.screenY),
    w: Math.round(window.outerWidth),
    h: Math.round(window.outerHeight),
  };
  if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) || bounds.w <= 0 || bounds.h <= 0) return;
  if (
    lastBounds &&
    lastBounds.x === bounds.x &&
    lastBounds.y === bounds.y &&
    lastBounds.w === bounds.w &&
    lastBounds.h === bounds.h
  ) {
    return;
  }
  lastBounds = bounds;
  try {
    await fetch("/window", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bounds }),
    });
  } catch {
    // Ignore
  }
}

function closeWindow() {
  streamAborted = true;
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  try {
    window.close();
  } catch {
    // Ignore if blocked by browser
  }
}

function handleMessage(msg) {
  const pendingBefore = msg && (msg.type === "hello" || msg.type === "settings")
    ? snapshotPendingSettings()
    : null;
  const result = applyMessage(state, msg);
  if (result.kind === "close") {
    closeWindow();
    return;
  }
  // An older server snapshot must not undo a local choice that is still on its way to the server.
  if (pendingBefore) {
    for (const [key, value] of pendingBefore) state.settings[key] = value;
  }
  // Until everything has arrived again, the old picture stays: drawing half of it would close the
  // inspector and move the trees.
  if (result.kind === "hello") syncing = true;
  if (result.kind === "synced") {
    syncing = false;
    if (state.models.generatedAt === null && !state.models.loading) void refreshModels(false);
  }
  if (result.kind === "hello") {
    dom.connNote.classList.add("hidden");
    retryDelayMs = RETRY_BASE_MS;
    restartBusy = false;
    updateBusy = false;
    renderSidebarUpdateButton();
    if (activeView === "settings") renderSettingsIfActive();
    if (activeView === "presets") renderPresetsIfNeeded();
  }
  if (result.kind === "update") {
    renderSidebarUpdateButton();
    if (activeView === "settings") renderSettingsIfActive();
  }
  if (result.kind === "settings" && result.changed) {
    if (activeView === "settings") renderSettingsIfActive();
    if (activeView === "presets") renderPresetsIfNeeded();
  }
  if (result.kind === "pipeline" && result.changed && activeView === "presets") {
    renderPresetsIfNeeded();
  }
  if (result.changed) {
    scheduleRender();
  }
}

async function connectStream() {
  if (streamAborted) return;
  try {
    const res = await fetch("/stream", { cache: "no-store" });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    state.connected = true;
    dom.connNote.classList.add("hidden");
    retryDelayMs = RETRY_BASE_MS;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!streamAborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            handleMessage(JSON.parse(line));
          } catch {
            // Skip malformed NDJSON line
          }
        }
        nl = buffer.indexOf("\n");
      }
    }
    const tail = buffer.trim();
    if (tail && !streamAborted) {
      try { handleMessage(JSON.parse(tail)); } catch { /* ignore */ }
    }
  } catch {
    // Reconnect below
  }

  state.connected = false;
  if (streamAborted || state.closed) return;
  dom.connNote.classList.remove("hidden");
  const delay = retryDelayMs;
  retryDelayMs = Math.min(RETRY_MAX_MS, retryDelayMs * 2);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connectStream();
  }, delay);
}

// Wire controls
dom.sidebarCollapseBtn.addEventListener("click", () => setSidebarState(sidebarIdx + 1));
dom.topbarSidebarBtn.addEventListener("click", () => setSidebarState(0));
dom.navCanvas.addEventListener("click", () => setView("canvas"));
dom.navPresets.addEventListener("click", () => setView("presets"));
dom.navChangelog.addEventListener("click", () => setView("changelog"));
dom.navSettings.addEventListener("click", () => setView("settings"));
dom.openManager.addEventListener("click", openManager);
dom.sidebarUpdateBtn.addEventListener("click", () => {
  void runUpdateAndRestart();
});
dom.clearBtn.addEventListener("click", () => clearFinished());
dom.arrangeBtn.addEventListener("click", () => canvas.autoArrange());
dom.fitBtn.addEventListener("click", () => canvas.fit());
dom.zoomInBtn.addEventListener("click", () => canvas.zoomBy(1.15));
dom.zoomOutBtn.addEventListener("click", () => canvas.zoomBy(1 / 1.15));
dom.zoomLabel.addEventListener("click", () => canvas.resetZoom());

for (const btn of dom.presetSwitcher.querySelectorAll("button[data-preset]")) {
  btn.addEventListener("click", () => {
    void changePreset(btn.dataset.preset ?? "");
  });
}
for (const btn of dom.emptyPresets.querySelectorAll("button[data-empty-preset]")) {
  btn.addEventListener("click", () => {
    void changePreset(btn.dataset.emptyPreset ?? "");
  });
}

dom.canvasSearch.addEventListener("input", () => {
  canvasQuery = dom.canvasSearch.value;
  updateCanvasSearchClear();
  scheduleRender();
});
dom.canvasSearch.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const trees = getCanvasTrees(state, state.settings.show, collapsedIds, marks);
  const matches = collectMatchingNodeIds(trees);
  if (matches.length === 0) return;
  const firstId = matches[0];
  canvas.setSelected(firstId);
  canvas.focusNode(firstId);
  canvas.focusNodeElement(firstId);
  inspector.open(firstId, state);
});
dom.canvasSearchClear.addEventListener("click", () => clearCanvasSearch(true));
for (const pill of dom.canvasRoleFilters) {
  pill.addEventListener("click", () => {
    canvasFilterPill = pill.dataset.roleFilter || "all";
    scheduleRender();
  });
}
dom.hudFollowBtn.addEventListener("click", () => {
  if (canvas.isFollowing()) canvas.setFollowing(false);
  else canvas.fit();
});
dom.hudPreset.setAttribute("role", "button");
dom.hudPreset.tabIndex = 0;
dom.hudPreset.addEventListener("click", () => setView("presets"));
dom.hudPreset.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  setView("presets");
});
dom.hudShortcutsBtn.addEventListener("click", () => toggleShortcuts());
dom.shortcutsCloseBtn.addEventListener("click", () => closeShortcuts());
dom.shortcutsModal.addEventListener("click", (e) => {
  if (e.target === dom.shortcutsModal) closeShortcuts();
});

dom.inspectorCloseBtn.addEventListener("click", () => {
  inspector.close();
  canvas.setSelected(null);
});

for (const btn of document.querySelectorAll(".seg-btn[data-show]")) {
  btn.addEventListener("click", () => {
    void setShowMode(btn.dataset.show);
  });
}

// Keyboard shortcuts
document.addEventListener("keydown", (e) => {
  const tag = e.target?.tagName?.toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable;

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
    e.preventDefault();
    setSidebarState(sidebarIdx + 1);
    return;
  }

  if (e.key === "Escape") {
    if (shortcutsOpen) {
      e.preventDefault();
      closeShortcuts();
      return;
    }
    if (document.activeElement === dom.canvasSearch && dom.canvasSearch.value) {
      e.preventDefault();
      clearCanvasSearch(true);
      return;
    }
    if (inspector.nodeId) {
      e.preventDefault();
      inspector.close();
      canvas.setSelected(null);
    }
    return;
  }

  if (shortcutsOpen) {
    if (e.key === "Tab") {
      trapShortcutsFocus(e);
      return;
    }
    if (e.key === "?") {
      e.preventDefault();
      closeShortcuts();
    }
    return;
  }

  if (typing) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const key = e.key.toLowerCase();
  if (key === "?") {
    e.preventDefault();
    openShortcuts();
    return;
  }
  if (key === "p") {
    e.preventDefault();
    setView("presets");
    return;
  }
  if (activeView !== "canvas") return;

  if (key === "/") {
    e.preventDefault();
    focusCanvasSearch();
  } else if (e.key === "0") {
    e.preventDefault();
    canvas.resetZoom();
  } else if (e.key === "1") {
    e.preventDefault();
    void setShowMode("task");
  } else if (e.key === "2") {
    e.preventDefault();
    void setShowMode("active");
  } else if (e.key === "3") {
    e.preventDefault();
    void setShowMode("all");
  } else if (e.key === "[") {
    e.preventDefault();
    stepInspectorSibling(-1);
  } else if (e.key === "]") {
    e.preventDefault();
    stepInspectorSibling(1);
  } else if (key === "f") {
    e.preventDefault();
    canvas.fit();
  } else if (key === "a") {
    e.preventDefault();
    canvas.autoArrange();
  } else if (e.key === "+" || e.key === "=") {
    e.preventDefault();
    canvas.zoomBy(1.15);
  } else if (e.key === "-") {
    e.preventDefault();
    canvas.zoomBy(1 / 1.15);
  }
});

// Start
const narrow = window.matchMedia("(max-width: 900px)");
narrow.addEventListener("change", foldSidebarWhenNarrow);
foldSidebarWhenNarrow(narrow);
setView("canvas");
flushRender();
setInterval(() => {
  canvas.tickTimers();
  inspector.tick();
  if (activeView === "presets" && state.pipeline.runs.length > 0) {
    tickLockCountdowns(dom.presetsRoot);
  }
}, 1000);
setInterval(reportBoundsIfChanged, BOUNDS_INTERVAL_MS);
if (window.location.pathname === "/open") {
  try {
    window.history.replaceState(null, "", "/");
  } catch {
    // Ignore; browsers that block history updates will keep the current URL.
  }
}
connectStream();
