// Harness Hub main client: NDJSON stream, sidebar, topbar, shortcuts, theme, and view switching.
import { CanvasController, createIcon } from "./canvas.js";
import { InspectorController } from "./inspector.js";
import {
  applyMessage,
  countRunningHelpers,
  createState,
  getVisibleTrees,
  harnessLabel,
  listChats,
} from "./model.js";
import { loadChangelogView, renderSettingsView } from "./views.js";

const SIDEBAR_STATES = ["expanded", "icons", "hidden"];
const VIEW_TITLES = {
  canvas: "Canvas",
  changelog: "Changelog",
  settings: "Settings",
};
const BOUNDS_INTERVAL_MS = 2000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15000;

const state = createState();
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

const dom = {
  app: document.getElementById("app"),
  brandIcon: document.getElementById("brand-icon"),
  sidebarCollapseBtn: document.getElementById("sidebar-collapse-btn"),
  topbarSidebarBtn: document.getElementById("topbar-sidebar-btn"),
  navCanvas: document.getElementById("nav-canvas"),
  navChangelog: document.getElementById("nav-changelog"),
  navSettings: document.getElementById("nav-settings"),
  sidebarChats: document.getElementById("sidebar-chats"),
  openHarnesses: document.getElementById("open-harnesses"),
  sidebarVersion: document.getElementById("sidebar-version"),
  topbarTitle: document.getElementById("topbar-title"),
  connNote: document.getElementById("conn-note"),
  canvasControls: document.getElementById("canvas-controls"),
  clearBtn: document.getElementById("clear-btn"),
  arrangeBtn: document.getElementById("arrange-btn"),
  fitBtn: document.getElementById("fit-btn"),
  zoomOutBtn: document.getElementById("zoom-out-btn"),
  zoomInBtn: document.getElementById("zoom-in-btn"),
  zoomLabel: document.getElementById("zoom-label"),
  viewCanvas: document.getElementById("view-canvas"),
  viewChangelog: document.getElementById("view-changelog"),
  viewSettings: document.getElementById("view-settings"),
  changelogRoot: document.getElementById("changelog-root"),
  settingsRoot: document.getElementById("settings-root"),
  emptyIcon: document.getElementById("empty-icon"),
  liveRegion: document.getElementById("live-region"),
};

// Mount static inline SVG icons
dom.brandIcon.appendChild(createIcon("logo"));
dom.sidebarCollapseBtn.appendChild(createIcon("sidebar"));
dom.topbarSidebarBtn.appendChild(createIcon("sidebar"));
dom.navCanvas.querySelector(".icon-slot").appendChild(createIcon("canvas"));
dom.navChangelog.querySelector(".icon-slot").appendChild(createIcon("changelog"));
dom.navSettings.querySelector(".icon-slot").appendChild(createIcon("settings"));
dom.zoomOutBtn.appendChild(createIcon("minus"));
dom.zoomInBtn.appendChild(createIcon("plus"));
dom.emptyIcon.appendChild(createIcon("empty"));
document.getElementById("inspector-close-btn").appendChild(createIcon("close"));

const inspector = new InspectorController({
  panelEl: document.getElementById("inspector"),
  roleEl: document.getElementById("inspector-role"),
  titleEl: document.getElementById("inspector-title"),
  scrollEl: document.getElementById("inspector-scroll"),
  jumpBtn: document.getElementById("inspector-jump-btn"),
  closeBtn: document.getElementById("inspector-close-btn"),
  onSelectNode: (nodeId) => {
    canvas.setSelected(nodeId);
    inspector.open(nodeId, state);
  },
});

const canvas = new CanvasController({
  viewport: document.getElementById("canvas-viewport"),
  gridSvg: document.getElementById("canvas-grid"),
  worldEl: document.getElementById("canvas-world"),
  edgesSvg: document.getElementById("canvas-edges"),
  nodesEl: document.getElementById("canvas-nodes"),
  emptyEl: document.getElementById("canvas-empty"),
  minimapEl: document.getElementById("minimap"),
  minimapSvg: document.getElementById("minimap-svg"),
  zoomLabel: dom.zoomLabel,
  onSelectNode: (nodeId) => {
    inspector.open(nodeId, state);
  },
});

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

function setView(view) {
  activeView = view;
  dom.app.dataset.view = view;
  dom.topbarTitle.textContent = VIEW_TITLES[view] || "Harness Hub";

  dom.viewCanvas.classList.toggle("hidden", view !== "canvas");
  dom.viewChangelog.classList.toggle("hidden", view !== "changelog");
  dom.viewSettings.classList.toggle("hidden", view !== "settings");
  dom.canvasControls.classList.toggle("hidden", view !== "canvas");

  for (const btn of [dom.navCanvas, dom.navChangelog, dom.navSettings]) {
    btn.classList.toggle("is-active", btn.dataset.view === view);
  }

  if (view === "canvas") {
    scheduleRender(); // nodes that came while the canvas was hidden have not been measured
  } else if (view === "settings") {
    renderSettingsView(dom.settingsRoot, {
      settings: state.settings,
      canPin: Boolean(state.hello?.canPin),
      onSaveSetting: saveSetting,
    });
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

  const trees = getVisibleTrees(state, state.settings.show);
  canvas.update(trees);
  renderSidebarChats();
  renderOpenHarnesses();
  inspector.render(state);
  if (!inspector.nodeId) canvas.setSelected(null); // what it showed is gone
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(flushRender);
}

async function saveSetting(key, value) {
  try {
    const res = await fetch("/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [key]: value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return typeof data?.error === "string" ? data.error : `Could not save setting (HTTP ${res.status}).`;
    }
    state.settings[key] = value;
    scheduleRender();
    return null;
  } catch {
    return "Could not reach Harness Hub to save setting.";
  }
}

async function clearFinished() {
  try {
    await fetch("/clear", { method: "POST" });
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
  const result = applyMessage(state, msg);
  if (result.kind === "close") {
    closeWindow();
    return;
  }
  // Until everything has arrived again, the old picture stays: drawing half of it would close the
  // inspector and move the trees.
  if (result.kind === "hello") syncing = true;
  if (result.kind === "synced") syncing = false;
  if (result.kind === "hello") {
    dom.connNote.classList.add("hidden");
    retryDelayMs = RETRY_BASE_MS;
    if (activeView === "settings") {
      renderSettingsView(dom.settingsRoot, {
        settings: state.settings,
        canPin: Boolean(state.hello?.canPin),
        onSaveSetting: saveSetting,
      });
    }
  }
  if (result.kind === "settings" && result.changed && activeView === "settings") {
    renderSettingsView(dom.settingsRoot, {
      settings: state.settings,
      canPin: Boolean(state.hello?.canPin),
      onSaveSetting: saveSetting,
    });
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
dom.navChangelog.addEventListener("click", () => setView("changelog"));
dom.navSettings.addEventListener("click", () => setView("settings"));
dom.clearBtn.addEventListener("click", clearFinished);
dom.arrangeBtn.addEventListener("click", () => canvas.autoArrange());
dom.fitBtn.addEventListener("click", () => canvas.fit());
dom.zoomInBtn.addEventListener("click", () => canvas.zoomBy(1.15));
dom.zoomOutBtn.addEventListener("click", () => canvas.zoomBy(1 / 1.15));

document.getElementById("inspector-close-btn").addEventListener("click", () => {
  inspector.close();
  canvas.setSelected(null);
});

for (const btn of document.querySelectorAll(".seg-btn[data-show]")) {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.show;
    state.settings.show = mode;
    scheduleRender();
    const err = await saveSetting("show", mode);
    if (err) dom.liveRegion.textContent = err;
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
    if (inspector.nodeId) {
      e.preventDefault();
      inspector.close();
      canvas.setSelected(null);
    }
    return;
  }

  if (typing || activeView !== "canvas") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const key = e.key.toLowerCase();
  if (key === "f") {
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
}, 1000);
setInterval(reportBoundsIfChanged, BOUNDS_INTERVAL_MS);
connectStream();
