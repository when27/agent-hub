// The page of the new look: live messages, the frame around the canvas, the menus and the keyboard.
import { canvasMenuOptions, cardAndAbove, closableCards, closeCard, createCardMarks, helpersToClear, isClosedChat } from "../cards.js";
import { nodeMarkdown } from "../inspector.js";
import { canvasMenu, nodeMenu } from "../menu.js";
import {
  applyHubMessage,
  applyMessage,
  collectCanvasStats,
  countRunningHelpers,
  createSettingsSaver,
  createSettingsSaveQueue,
  createState,
  getCanvasTrees,
  getVisibleTrees,
  harnessLabel,
  matchesNodeFilter,
  syncCardMarks,
} from "../model.js";
import { OtherProgramsList } from "../programs.js";
import { tickLockCountdowns } from "../views.js";
import { FilterBar, StatusBar, TopBar } from "./bars.js";
import { ChangelogPage } from "./changelog.js";
import { SIDEBAR_STATES, sidebarFor } from "./frame-model.js";
import { IndexesPage } from "./indexes.js";
import { DetailsPanel } from "./panel.js";
import { PluginsPage } from "./plugins.js";
import { PresetsPage } from "./presets.js";
import { ReaPage, reaActionFeedback } from "./rea.js";
import { SettingsPage } from "./settings.js";
import { applyUpdateProgress, byId, ChatList } from "./sidebar.js";
import { SkillsPage } from "./skills.js";
import { TeamCanvas } from "./team-canvas.js";
import { TeamMenu } from "./team-menu.js";
import { ToolsPage } from "./tools.js";

const PAGE_TITLES = {
  canvas: "Canvas",
  presets: "Presets & Pipeline",
  plugins: "Plugins",
  skills: "Skills",
  tools: "Tools",
  indexes: "Indexes",
  rea: "REA",
  changelog: "Changelog",
  settings: "Settings",
};
const BOUNDS_INTERVAL_MS = 2000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15000;
const NOTE_MS = 12000;
const ZOOM_STEP = 1.15;
const REFIT_MS = 400;
const OFFLINE_NOTE = "Connection lost. Trying again…";
const CLOSED_NOTE = "Card closed. Right-click the empty canvas to bring it back.";
const ALL_CLOSED_NOTE = "Cards closed. Right-click the empty canvas to bring them back.";

const app = byId("app");
const liveRegion = byId("live-region");
const noteEl = byId("note");
const updateBtn = byId("update-btn");
const updateProgressEntry = {
  el: byId("update-progress"),
  stage: byId("update-progress-stage"),
  pct: byId("update-progress-pct"),
  fill: byId("update-progress-fill"),
};
const managerBtn = byId("open-manager");
const refreshBtn = byId("refresh-btn");
const shortcuts = byId("shortcuts");

const state = createState();
let templates = [];
let isLoadingPipeline = false;
const changelog = { version: "", markdown: "", isLoading: false, error: "" };
const plugins = { data: null, isLoading: false, error: "" };
const rea = {
  data: null,
  isLoading: false,
  error: "",
  busy: "",
  actionNote: "",
  actionError: "",
  identify: null,
  identifyBusy: false,
  identifyError: "",
};
const collapsedIds = new Set();
const marks = createCardMarks();
const contextMenu = new TeamMenu();
let activePage = "canvas";
let sidebarState = "expanded";
let matches = [];
let note = "";
let noteTimer = null;
let refitTimer = null;
let drawnCards = 0;
let isOffline = false;
let busy = ""; // "check", "update" or "restart" while the hub does that
let renderQueued = false;
let syncing = false; // between "hello" and "synced" the page knows only part of the chats
let retryDelayMs = RETRY_BASE_MS;
let retryTimer = null;
let streamAborted = false;
let streamController = null;
let streamSyncedResolve = null;
let isRefreshing = false;
let lastBounds = "";

// Settings

/** Settings go to the hub one after the other, in the order they were made. See the queue in ../model.js. */
const saveQueue = createSettingsSaveQueue({
  send: async (body) => {
    const response = await post("/settings", body);
    return { ok: response.ok, status: response.status, data: await response.json().catch(() => ({})) };
  },
  onReject: (message) => showNote(message),
});
const saveSettings = createSettingsSaver({ queue: saveQueue, state, onChange: scheduleRender });

function choosePreset(value) {
  const preset = value || null;
  if (preset !== state.settings.preset) void saveSettings({ preset });
}

function chooseShow(value) {
  if (value !== state.settings.show) void saveSettings({ show: value });
}

function post(path, body) {
  if (body === undefined) return fetch(path, { method: "POST" });
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

// The parts of the window

const topBar = new TopBar({ onPreset: choosePreset, onShow: chooseShow });
const filterBar = new FilterBar({
  onChange: scheduleRender,
  onOpenFirst: () => {
    flushRender(); // the last letter may still wait for its picture
    if (matches.length === 0) return;
    openDetails(matches[0]);
    canvas.focusNode(matches[0]);
    canvas.focusNodeElement(matches[0]);
  },
});
const statusBar = new StatusBar();
const presetsPage = new PresetsPage({
  onPreset: choosePreset,
  onSave: (values) => void saveSettings(values),
  onRefreshModels: () => void loadModels(true),
  onRefreshRuns: () => void loadPipeline(),
  onCopy: (text) => void copyText(text),
});
const pluginsPage = new PluginsPage({ onRefresh: () => void loadPlugins(true) });
// As in the native window, see shell/app.rs.
const UNSAVED_QUESTION = "A skill has changes that aren't saved. They're lost when Harness Hub restarts.";
let isLeavingAgreed = false;
const skillsPage = new SkillsPage({
  api: {
    list: () => getJson("/skills"),
    read: (key) => getJson(`/skills/text?key=${encodeURIComponent(key)}`),
    save: (body) => postJson("/skills/save", body),
    remove: (body) => postJson("/skills/remove", body),
  },
  onChange: scheduleRender,
  onNote: showNote,
});
const toolsPage = new ToolsPage({ load: () => getJson("/tools"), onChange: scheduleRender });
const indexesPage = new IndexesPage({
  load: () => getJson("/indexes"),
  loadMap: (id) => getJson(`/indexes/map?id=${id}`),
  onChange: scheduleRender,
});
const reaPage = new ReaPage({
  onRefresh: () => void loadRea(true),
  onAction: (payload) => void runReaAction(payload),
  onIdentify: (filePath) => void runReaIdentify(filePath),
  onCopy: (text) => void copyText(text),
});
const changelogPage = new ChangelogPage({ onRetry: () => void loadChangelog() });
const settingsPage = new SettingsPage({
  onSave: (values) => void saveSettings(values),
  onCheck: () => void checkForUpdates(),
  onUpdate: () => void replaceWindow("update"),
  onRestart: () => void replaceWindow("restart"),
});

/** A click on a chat or a crew badge selects the card, shows it and opens its details. */
function selectFromList(nodeId) {
  bringBack(nodeId);
  setPage("canvas");
  flushRender();
  openDetails(nodeId);
  canvas.reveal(nodeId);
}

const chatList = new ChatList({
  listEl: byId("chats-list"),
  countEl: byId("chats-count"),
  onSelect: selectFromList,
});

const panel = new DetailsPanel({
  onOpen: selectFromList,
  onClose: closeDetails,
  onLocate: (nodeId) => {
    bringBack(nodeId);
    flushRender();
    canvas.setSelected(nodeId);
    canvas.focusNode(nodeId);
    canvas.focusNodeElement(nodeId);
  },
  onPutBack: (nodeId) => {
    marks.pinned.delete(nodeId);
    canvas.resetNodePosition(nodeId);
    scheduleRender();
  },
  onCopy: (text) => void copyText(text),
  onChange: () => {
    programsList.markActive(panel.nodeId);
    chatList.render(state, panel.nodeId);
  },
  isMoved: (nodeId) => canvas.placed.has(nodeId),
});

const programsList = new OtherProgramsList({
  countEl: byId("programs-count"),
  noteEl: byId("programs-note"),
  listEl: byId("programs-list"),
  menu: contextMenu,
  onOpen: (id) => {
    setPage("canvas"); // the details are a part of it
    openDetails(id);
    scheduleRender();
  },
  onMenuChoice: chooseShared,
});

const canvas = new TeamCanvas({
  viewport: byId("canvas-viewport"),
  guidesSvg: byId("canvas-guides"),
  worldEl: byId("canvas-world"),
  edgesSvg: byId("canvas-edges"),
  nodesEl: byId("canvas-nodes"),
  emptyEl: byId("canvas-empty"),
  minimapEl: byId("minimap"),
  minimapSvg: byId("minimap-svg"),
  zoomLabel: byId("zoom-label"),
  onSelectNode: (nodeId) => panel.open(nodeId, state),
  onDoubleClickNode: (nodeId) => panel.open(nodeId, state),
  onResetPosition: scheduleRender,
  onToggleCollapse: toggleCollapsed,
  onFollowChange: renderView,
  onOpenMenu: openMenu,
  onSelectCrew: selectFromList,
  marks,
});

/** While all cards are fitted to the window, a map of them would only cover some. */
function renderView() {
  const isFollowing = canvas.isFollowing();
  statusBar.showFollowing(isFollowing);
  canvas.setMinimapVisible(state.settings.minimap);
}

/** With auto-fit on, the cards also fit beside the details. Not at once: a double-click must find its card where it was. */
function scheduleRefit() {
  clearTimeout(refitTimer);
  refitTimer = setTimeout(() => {
    if (canvas.isFollowing() && !canvas.dragState) canvas.fit();
  }, REFIT_MS);
}

function openDetails(nodeId) {
  canvas.setSelected(nodeId);
  panel.open(nodeId, state);
}

function closeDetails() {
  panel.close();
  canvas.setSelected(null);
}

function toggleCollapsed(nodeId) {
  if (!collapsedIds.delete(nodeId)) collapsedIds.add(nodeId);
  scheduleRender();
}

// The right-click menu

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
  if (action === "open") openDetails(node.id);
  else if (action === "collapse") toggleCollapsed(node.id);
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

function closeCards(nodes, text) {
  if (nodes.length === 0) return; // the chat came back while the menu was open
  const wasOnCanvas = canvas.nodeMap.has(panel.nodeId);
  for (const node of nodes) closeCard(marks, node);
  flushRender();
  if (wasOnCanvas && !canvas.nodeMap.has(panel.nodeId)) panel.close(); // it may show a helper below a closed card
  showNote(text);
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

// Notes and requests

async function readAnswer(response) {
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw new Error(data?.error || `Harness Hub answered HTTP ${response.status}.`);
  return data;
}

async function getJson(path) {
  return readAnswer(await fetch(path, { cache: "no-store" }));
}

async function postJson(path, body) {
  return readAnswer(await post(path, body));
}

/** The models of all agents. The hub remembers them for a while, unless `isFresh` asks for new ones. */
async function loadModels(isFresh) {
  if (state.models.loading) return;
  Object.assign(state.models, { loading: true, error: null });
  scheduleRender();
  try {
    const { workers, auditors, agents, generatedAt } = await getJson(isFresh ? "/models?refresh=1" : "/models");
    Object.assign(state.models, { workers, auditors, agents, generatedAt: Number.isFinite(generatedAt) ? generatedAt : Date.now() });
  } catch (error) {
    state.models.error = error.message;
  }
  state.models.loading = false;
  scheduleRender();
}

/** The runs of High and the templates. */
async function loadPipeline() {
  if (isLoadingPipeline) return;
  isLoadingPipeline = true;
  try {
    const { runs, templates: found } = await getJson("/pipeline");
    applyMessage(state, { type: "pipeline", runs });
    templates = Array.isArray(found) ? found : [];
    scheduleRender();
  } catch (error) {
    showNote(`Could not load the pipeline: ${error.message}`);
  } finally {
    isLoadingPipeline = false;
  }
}

async function loadChangelog() {
  if (changelog.isLoading) return;
  Object.assign(changelog, { isLoading: true, error: "" });
  scheduleRender();
  try {
    const { version, markdown } = await getJson("/changelog");
    Object.assign(changelog, { version, markdown });
  } catch (error) {
    changelog.error = error.message;
  }
  changelog.isLoading = false;
  scheduleRender();
}

/** The hub's own plugins are read each time. Those of the apps are remembered for a while, unless `isFresh` asks for new ones. */
async function loadPlugins(isFresh) {
  if (plugins.isLoading) return;
  Object.assign(plugins, { isLoading: true, error: "" });
  scheduleRender();
  try {
    plugins.data = await getJson(isFresh ? "/plugins?refresh=1" : "/plugins");
  } catch (error) {
    plugins.error = error.message;
  }
  plugins.isLoading = false;
  scheduleRender();
}

/** The REA integration status. `isFresh` asks the installed launcher for current capabilities. */
async function loadRea(isFresh) {
  if (rea.isLoading) return;
  rea.isLoading = true;
  scheduleRender();
  try {
    rea.data = await getJson(isFresh ? "/rea?refresh=1" : "/rea");
    rea.error = "";
  } catch (error) {
    rea.error = error.message;
  }
  rea.isLoading = false;
  scheduleRender();
}

async function runReaAction(payload) {
  if (rea.busy) return;
  rea.busy = payload?.action || "action";
  rea.actionNote = "";
  rea.actionError = "";
  scheduleRender();
  try {
    const answer = await postJson("/rea/action", payload);
    const feedback = reaActionFeedback(answer, payload?.action);
    if (feedback.isError) rea.actionError = feedback.text;
    else rea.actionNote = feedback.text;
  } catch (error) {
    rea.actionError = error.message;
  }
  rea.busy = "";
  scheduleRender();
  await loadRea(true);
}

async function runReaIdentify(filePath) {
  if (rea.identifyBusy) return;
  rea.identifyBusy = true;
  rea.identifyError = "";
  scheduleRender();
  try {
    rea.identify = await postJson("/rea/identify", { filePath });
  } catch (error) {
    rea.identifyError = error.message;
  }
  rea.identifyBusy = false;
  scheduleRender();
  await loadRea(false);
}

/** A line in the top bar about something the user just did. It goes away by itself unless `stays` is set. */
function showNote(text, { stays = false } = {}) {
  clearTimeout(noteTimer);
  note = text;
  if (text) liveRegion.textContent = text; // the note itself is hidden until now, so a screen reader would miss it
  if (text && !stays) noteTimer = setTimeout(() => showNote(""), NOTE_MS);
  renderNote();
}

/** While the connection is lost, the top bar says so whenever nothing newer needs its place. */
function renderNote() {
  const text = note || (isOffline ? OFFLINE_NOTE : "");
  noteEl.textContent = text;
  noteEl.title = text;
  noteEl.classList.toggle("is-warning", isOffline && !note);
  noteEl.classList.toggle("hidden", !text);
}

/** Opens a card that was closed or folded away with one above it. */
function bringBack(nodeId) {
  const nodes = getCanvasTrees(state, "all").flatMap((tree) => tree.nodes);
  const [, ...above] = cardAndAbove(nodes, nodeId);
  for (const id of above) collapsedIds.delete(id);
  const wereClosed = [nodeId, ...above].filter((id) => marks.closed.delete(id));
  if (wereClosed.length > 0) hideClosedNote();
}

/** The card is back, so its note would be wrong. */
function hideClosedNote() {
  if (note === CLOSED_NOTE || note === ALL_CLOSED_NOTE) showNote("");
}

function setOffline(value) {
  if (value && !isOffline) liveRegion.textContent = OFFLINE_NOTE;
  isOffline = value;
  if (value) streamSyncedResolve?.(false);
  renderNote();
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
    const response = await post("/client-update", { id });
    const answer = await response.json().catch(() => ({}));
    showNote(answer.message || answer.error || `Harness Hub answered HTTP ${response.status}.`);
  } catch {
    showNote("Harness Hub did not answer. The update may still be running.");
  }
}

const pinnedHelpers = () => [...marks.pinned].filter((id) => id.startsWith("call:")).map((id) => id.slice("call:".length));

/** Removes all finished helpers but the pinned ones, or `only` the ones named, so that none goes that this page has not seen. */
async function clearFinished(which = { keep: pinnedHelpers() }) {
  try {
    const response = await post("/clear", which);
    if (!response.ok) showNote(`Could not clear the finished helpers: HTTP ${response.status}.`);
  } catch {
    showNote("Could not clear the finished helpers. Harness Hub did not answer.");
  }
}

async function openManager() {
  managerBtn.disabled = true;
  let ok = false;
  try { ok = (await post("/manager")).ok; } catch { /* said below */ }
  managerBtn.disabled = false;
  showNote(ok ? "The manager opens in its own window." : "Could not open the manager. Run agent-hub gui.");
}

function setBusy(value) {
  busy = value;
  scheduleRender();
}

function activeUpdateProgress() {
  if (state.updateProgress) return state.updateProgress;
  if (busy === "update") return { stage: "Starting update…", percent: null };
  return null;
}

async function checkForUpdates() {
  if (busy || state.updateProgress) return;
  setBusy("check");
  showNote("");
  try {
    applyMessage(state, { type: "update", update: await getJson("/update?refresh=1") });
  } catch (error) {
    showNote(`Could not check for updates: ${error.message}`);
  }
  if (busy === "check") setBusy(""); // the hub may have started anew in the meantime
}

/** Updates Harness Hub or starts it anew. Both close this window and open the next one. */
async function replaceWindow(action) {
  if (busy || state.updateProgress) return;
  if (skillsPage.hasUnsaved()) {
    if (!window.confirm(UNSAVED_QUESTION)) return;
    isLeavingAgreed = true;
  }
  setBusy(action);
  showNote("");
  const fail = (reason) => {
    isLeavingAgreed = false;
    setBusy("");
    showNote(`Could not ${action} Harness Hub: ${reason}`);
  };
  try {
    await saveQueue.drain();
    const response = await post(`/${action}`);
    const answer = await response.json().catch(() => null);
    if (!response.ok || answer?.ok === false) fail(answer?.error || answer?.message || `HTTP ${response.status}`);
    else if (answer?.restarting === false) {
      isLeavingAgreed = false;
      setBusy("");
    }
  } catch (error) {
    if (!streamAborted && !state.closed) fail(error?.message || "no answer");
  }
}

// Drawing

function renderUpdateButton() {
  const progress = activeUpdateProgress();
  if (progress) {
    updateBtn.classList.add("hidden");
    updateBtn.disabled = true;
    updateProgressEntry.el.classList.remove("hidden");
    applyUpdateProgress(updateProgressEntry, progress);
    return;
  }
  updateProgressEntry.el.classList.add("hidden");
  const update = state.update;
  const version = update?.latestVersion || update?.latestTag?.replace(/^v/, "") || "";
  const text = `Update${version ? ` to ${version}` : ""}`;
  updateBtn.classList.toggle("hidden", update?.available !== true);
  updateBtn.querySelector("span").textContent = text;
  updateBtn.setAttribute("aria-label", text);
  updateBtn.title = `${text} and restart Harness Hub`;
  updateBtn.disabled = busy !== "";
}

function applyTheme(theme) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

function findMatches(nodes) {
  if (!filterBar.isActive) return nodes.map((node) => node.id);
  const failedOnly = filterBar.chosen === "failed";
  const wanted = {
    query: filterBar.query,
    roleFilter: failedOnly ? "all" : filterBar.chosen,
    statusFilter: failedOnly ? "failed" : "all",
  };
  return nodes.filter((node) => matchesNodeFilter(node, wanted)).map((node) => node.id);
}

function flushRender() {
  renderQueued = false;
  if (syncing) return;
  applyTheme(state.settings.theme);
  const running = countRunningHelpers(state);
  document.title = running > 0 ? `${running} · Harness Hub` : "Harness Hub";
  byId("version").textContent = state.hello?.version ? `Version ${state.hello.version}` : "";

  syncCardMarks(state, marks);
  const trees = getCanvasTrees(state, state.settings.show, collapsedIds, marks);
  const nodes = trees.flatMap((tree) => tree.nodes);
  matches = findMatches(nodes);
  // The crew strip of a chat also shows the helpers that are folded away.
  canvas.update(trees, collapsedIds.size > 0 ? getCanvasTrees(state, state.settings.show, null, marks) : trees);
  canvas.setFilterMatch(filterBar.isActive ? new Set(matches) : null);

  topBar.render(state.settings);
  filterBar.render(nodes, matches.length);
  statusBar.render(collectCanvasStats(trees));
  renderView();
  if (nodes.length !== drawnCards) scheduleRefit();
  drawnCards = nodes.length;
  for (const button of document.querySelectorAll("[data-empty-preset]")) {
    const isChosen = button.dataset.emptyPreset === (state.settings.preset ?? "");
    button.setAttribute("aria-pressed", String(isChosen));
    button.classList.toggle("is-main", isChosen);
    button.classList.toggle("is-plain", !isChosen);
  }
  if (activePage === "presets") presetsPage.render({ settings: state.settings, models: state.models, pipeline: state.pipeline, templates });
  if (activePage === "plugins") pluginsPage.render({ ...plugins, openHarnesses: state.openHarnesses });
  if (activePage === "skills") skillsPage.render();
  if (activePage === "tools") toolsPage.render();
  if (activePage === "indexes") indexesPage.render();
  if (activePage === "rea") reaPage.render({ ...rea });
  if (activePage === "changelog") changelogPage.render(changelog);
  if (activePage === "settings") {
    const updateProgress = activeUpdateProgress();
    settingsPage.render({
      settings: state.settings,
      canPin: state.hello?.canPin === true,
      version: state.hello?.version ?? "",
      update: state.update,
      updateProgress,
      agentApps: state.agentApps,
      busy: busy || (updateProgress ? "update" : ""),
    });
  }
  renderUpdateButton();
  panel.render(state);
  if (!panel.nodeId) canvas.setSelected(null); // what it showed is gone
  chatList.render(state, panel.nodeId);
  programsList.render(state, panel.nodeId);
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(flushRender);
}

function setPage(page) {
  activePage = page;
  app.dataset.page = page;
  byId("page-title").textContent = PAGE_TITLES[page];
  for (const name of Object.keys(PAGE_TITLES)) byId(`${name}-page`).classList.toggle("hidden", name !== page);
  for (const row of document.querySelectorAll(".page-row[data-page]")) {
    if (row.dataset.page === page) row.setAttribute("aria-current", "page");
    else row.removeAttribute("aria-current");
  }
  scheduleRender(); // a page that was hidden has not been drawn, and its cards have not been measured
  if (page === "presets") {
    void loadPipeline();
    if (state.models.generatedAt === null) void loadModels(false);
  } else {
    presetsPage.leave();
  }
  if (page === "plugins") void loadPlugins(false);
  if (page === "skills") void skillsPage.refresh();
  if (page === "tools") void toolsPage.refresh();
  if (page === "indexes") void indexesPage.refresh();
  if (page === "rea") void loadRea(false);
  if (page === "changelog" && !changelog.markdown) void loadChangelog();
}

function setSidebar(next) {
  const active = document.activeElement;
  sidebarState = next;
  app.dataset.sidebar = next;
  // The button that was pressed may be gone. The one that brings the sidebar back is in the same corner.
  if (active?.id === "fold-btn" || active?.id === "hide-btn") byId("sidebar-btn").focus();
  else if (active?.id === "sidebar-btn") byId("fold-btn").focus();
  canvas.scheduleMinimap();
}

function nextSidebar() {
  setSidebar(SIDEBAR_STATES[(SIDEBAR_STATES.indexOf(sidebarState) + 1) % SIDEBAR_STATES.length]);
}

// Messages from the hub

function closeWindow() {
  streamAborted = true;
  streamController?.abort();
  streamController = null;
  streamSyncedResolve?.(false);
  streamSyncedResolve = null;
  clearTimeout(retryTimer);
  window.close(); // a browser that opened the page itself ignores it
}

function handleMessage(message) {
  const result = applyHubMessage(state, message, saveQueue.isPending);
  if (result.kind === "close") {
    closeWindow();
    return;
  }
  // Until everything has arrived again, the old picture stays: drawing half of it would close the details and move the cards.
  if (result.kind === "hello") {
    syncing = true;
    busy = "";
  }
  if (result.kind === "synced") {
    syncing = false;
    streamSyncedResolve?.(true);
    streamSyncedResolve = null;
  }
  if (result.changed) scheduleRender();
}

function handleLine(line) {
  if (!line.trim()) return;
  try {
    handleMessage(JSON.parse(line));
  } catch (error) {
    console.error("A message of the hub could not be shown.", error);
  }
}

async function connectStream() {
  retryTimer = null;
  if (streamAborted) return;
  const controller = new AbortController();
  streamController = controller;
  try {
    const response = await fetch("/stream", { cache: "no-store", signal: controller.signal });
    if (response.status === 410) return closeWindow(); // The hub is closing.
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    setOffline(false);
    retryDelayMs = RETRY_BASE_MS;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = "";
    while (!streamAborted && !controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      const lines = (rest + value).split("\n");
      rest = lines.pop();
      lines.forEach(handleLine);
    }
    if (!streamAborted && !controller.signal.aborted) handleLine(rest);
  } catch {
    // It tries again below.
  }
  if (streamAborted || state.closed || controller.signal.aborted) return;
  if (streamController === controller) streamController = null;
  setOffline(true);
  retryTimer = setTimeout(connectStream, retryDelayMs);
  retryDelayMs = Math.min(RETRY_MAX_MS, retryDelayMs * 2);
}

/** Drops the live stream and opens a new one, which sends the current state again. */
function restartStream() {
  clearTimeout(retryTimer);
  retryTimer = null;
  retryDelayMs = RETRY_BASE_MS;
  streamController?.abort();
  streamController = null;
  const synced = new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (streamSyncedResolve === finish) streamSyncedResolve = null;
      resolve({ ok });
    };
    timer = setTimeout(() => finish(false), 1500);
    streamSyncedResolve = finish;
  });
  void connectStream();
  return synced;
}

/** The top-bar Refresh button and the R key: reload what the open page shows. */
async function refreshCurrentPage() {
  if (isRefreshing) return;
  isRefreshing = true;
  refreshBtn.classList.add("is-spinning");
  try {
    if (activePage === "canvas") {
      const { ok } = await restartStream();
      showNote(ok ? "Refreshed Canvas." : "Could not refresh Canvas.");
    } else if (activePage === "presets") {
      await Promise.all([loadModels(true), loadPipeline()]);
    } else if (activePage === "plugins") {
      await loadPlugins(true);
    } else if (activePage === "skills") {
      await skillsPage.reload();
    } else if (activePage === "tools") {
      await toolsPage.refresh();
    } else if (activePage === "indexes") {
      await indexesPage.refresh();
    } else if (activePage === "rea") {
      await loadRea(true);
    } else if (activePage === "changelog") {
      await loadChangelog();
    } else if (activePage === "settings") {
      await checkForUpdates();
    }
  } finally {
    isRefreshing = false;
    refreshBtn.classList.remove("is-spinning");
  }
}

/** The hub opens the next window where this one is. */
async function reportBounds() {
  const bounds = {
    x: Math.round(window.screenX),
    y: Math.round(window.screenY),
    w: Math.round(window.outerWidth),
    h: Math.round(window.outerHeight),
  };
  const text = JSON.stringify(bounds);
  if (text === lastBounds || !Object.values(bounds).every(Number.isFinite) || bounds.w <= 0 || bounds.h <= 0) return;
  lastBounds = text;
  try {
    await post("/window", { bounds });
  } catch {
    // The next change is sent again.
  }
}

// Controls

function on(id, handler) {
  byId(id).addEventListener("click", handler);
}

on("fold-btn", () => setSidebar("icons"));
on("hide-btn", () => setSidebar("hidden"));
on("sidebar-btn", () => setSidebar("expanded"));
for (const row of document.querySelectorAll(".page-row[data-page]")) {
  row.addEventListener("click", () => setPage(row.dataset.page));
}
on("open-manager", openManager);
on("update-btn", () => replaceWindow("update"));
on("refresh-btn", () => void refreshCurrentPage());
on("clear-btn", () => clearFinished());
on("arrange-btn", () => canvas.autoArrange());
on("fit-btn", () => canvas.fit());
on("zoom-out-btn", () => canvas.zoomBy(1 / ZOOM_STEP));
on("zoom-in-btn", () => canvas.zoomBy(ZOOM_STEP));
on("zoom-label", () => canvas.resetZoom());
on("follow-btn", () => {
  if (canvas.isFollowing()) canvas.setFollowing(false);
  else canvas.fit();
});
on("shortcuts-btn", () => shortcuts.showModal());
on("shortcuts-close", () => shortcuts.close());
shortcuts.addEventListener("click", (event) => {
  if (event.target === shortcuts) shortcuts.close(); // beside the dialog
});
for (const button of document.querySelectorAll("[data-empty-preset]")) {
  button.addEventListener("click", () => choosePreset(button.dataset.emptyPreset));
}

const CANVAS_KEYS = {
  "/": () => {
    filterBar.search.focus();
    filterBar.search.select();
  },
  0: () => canvas.resetZoom(),
  1: () => chooseShow("task"),
  2: () => chooseShow("active"),
  3: () => chooseShow("all"),
  "[": () => stepDetails(-1),
  "]": () => stepDetails(1),
  f: () => canvas.fit(),
  a: () => canvas.autoArrange(),
  "+": () => canvas.zoomBy(ZOOM_STEP),
  "=": () => canvas.zoomBy(ZOOM_STEP),
  "-": () => canvas.zoomBy(1 / ZOOM_STEP),
};
const KEYS = {
  "?": () => shortcuts.showModal(),
  p: () => setPage("presets"),
  r: () => void refreshCurrentPage(),
};

function stepDetails(delta) {
  if (!panel.nodeId && canvas.selectedId) panel.open(canvas.selectedId, state);
  panel.stepSibling(delta);
}

document.addEventListener("keydown", (event) => {
  const key = event.key.toLowerCase();
  if (shortcuts.open) { // the dialog closes with Escape by itself
    if (key === "?") {
      event.preventDefault();
      shortcuts.close();
    }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && key === "b") {
    event.preventDefault();
    nextSidebar();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && key === "s" && activePage === "skills") {
    event.preventDefault();
    void skillsPage.save();
    return;
  }
  const isTyping = event.target.matches?.("input:not([type=radio]), textarea, select") || event.target.isContentEditable;
  if (key === "escape") {
    if (activePage !== "canvas") return;
    if (event.target === filterBar.search && filterBar.query) {
      event.preventDefault();
      filterBar.clear();
      scheduleRender();
    } else if (panel.endSearch()) {
      event.preventDefault();
    } else if (!isTyping && panel.nodeId) {
      event.preventDefault();
      closeDetails();
    }
    return;
  }
  if (isTyping || event.ctrlKey || event.metaKey || event.altKey) return;
  const act = KEYS[key] ?? (activePage === "canvas" ? CANVAS_KEYS[key] : undefined);
  if (!act) return;
  event.preventDefault();
  act();
});

window.addEventListener("beforeunload", (event) => {
  if (skillsPage.hasUnsaved() && !isLeavingAgreed) event.preventDefault(); // the browser asks in its own words
});

/** The Skills page takes dropped files. Anywhere else, the browser would open the file in place of the window. */
for (const type of ["dragover", "drop"]) {
  window.addEventListener(type, (event) => {
    if (event.defaultPrevented || !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "none";
  });
}

// Start

const narrow = window.matchMedia("(max-width: 959.98px)");
const fold = () => setSidebar(sidebarFor(sidebarState, narrow.matches));
narrow.addEventListener("change", fold);
fold();
setPage("canvas");
flushRender();
new ResizeObserver(scheduleRefit).observe(byId("canvas-viewport"));
setInterval(() => {
  canvas.tickTimers();
  panel.tick();
  tickLockCountdowns(presetsPage.root);
}, 1000);
setInterval(reportBounds, BOUNDS_INTERVAL_MS);
if (window.location.pathname === "/open") window.history.replaceState(null, "", "/");
void connectStream();
