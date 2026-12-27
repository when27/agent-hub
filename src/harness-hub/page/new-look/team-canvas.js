// The canvas of the new look: cards with the new structure, zoomed-out layers and the minimap rule on top of
// today's CanvasController (../canvas.js), which keeps the drag, selection, layout and lines.
import { CanvasController } from "../canvas.js";
import { formatElapsed, isPanelMember, roleLabel } from "../model.js";
import { crewShown, hasJustJoined, isTeamDone, ROLE_ICONS, stepMarks, zoomStep } from "./frame-model.js";
import { DONE_MS, JOIN_LINE_MS, JOIN_MS, move, popIn, turnMs } from "./motion.js";
import { fillCrewBadge, make, makeBadge, makeIcon } from "./sidebar.js";

const CREW_MOST = 8;
/** Everybody is done: the last check starts and how long each one takes, then the spark starts. */
const LAST_CHECK_MS = 70;
const CHECK_MS = 80;
const SPARK_MS = LAST_CHECK_MS + CHECK_MS;

function createBadge(...classes) {
  const badge = makeBadge("unknown");
  badge.classList.remove("is-small");
  badge.classList.add(...classes);
  return badge;
}

function createSpark() {
  const spark = makeIcon("spark");
  spark.classList.add("card-spark", "hidden");
  return spark;
}

function setBadgeRole(badge, role) {
  if (badge.dataset.role === role) return;
  badge.dataset.role = role;
  badge.replaceChildren(makeIcon(ROLE_ICONS[role] ?? "unknown"));
}

const capitalize = (text) => (typeof text === "string" && text ? text[0].toUpperCase() + text.slice(1) : "");

function setText(el, value) {
  const text = value === undefined || value === null ? "" : String(value);
  if (el.textContent !== text) el.textContent = text;
}

function setTitle(el, value) {
  if (value) {
    if (el.title !== value) el.title = value;
  } else if (el.hasAttribute("title")) {
    el.removeAttribute("title");
  }
}

function setAttr(el, name, value) {
  if (value === undefined || value === null || value === "") {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== String(value)) {
    el.setAttribute(name, String(value));
  }
}

/** The arrow keys move the card that has the keyboard, not the card around a button that has it. */
function keepArrows(event) {
  if (event.key.startsWith("Arrow")) event.stopPropagation();
}

function setStyleProperty(el, name, value) {
  if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
}

export class TeamCanvas extends CanvasController {
  constructor(options) {
    super(options);
    this.onSelectCrew = options.onSelectCrew;
    this.crewByNode = new Map();
    this.minimapSetting = false;
    this.refreshZoom();
    this.syncMinimapVisibility();
  }

  applyTransform() {
    super.applyTransform();
    const step = zoomStep(this.transform.scale);
    if (this.viewport.dataset.zoom !== step) {
      this.viewport.dataset.zoom = step;
      this.refreshZoom();
    }
    this.syncMinimapVisibility();
  }

  /** `unfolded` holds the same trees with the helpers that folded cards hide. */
  update(trees, unfolded = trees) {
    this.crewByNode = new Map(unfolded.map(({ rootId, nodes }) => [rootId, nodes.filter((node) => node.id !== rootId)]));
    const before = new Set(this.nodeEls.keys());
    super.update(trees);
    if (before.size > 0) this.showJoined(before);
    this.fitZoomedCards();
    this.syncMinimapVisibility();
  }

  /** The helpers that joined since the canvas had the cards `before`: first comes the line, then the badge. */
  showJoined(before) {
    const now = Date.now();
    for (const node of this.nodeMap.values()) {
      if (before.has(node.id) || !hasJustJoined(node, now)) continue;
      const path = this.edgeEls.get(`${node.parentId}->${node.id}`)?.path;
      if (path) {
        const length = path.getTotalLength();
        const frames = [`0 ${length}`, `${length} 0`].map((strokeDasharray) => ({ strokeDasharray, strokeDashoffset: 0 }));
        move(path, frames, { lengthMs: JOIN_LINE_MS });
      }
      const { badge, middleBadge, farBadge } = this.nodeEls.get(node.id);
      for (const each of [badge, middleBadge, farBadge]) popIn(each, JOIN_LINE_MS, JOIN_MS - JOIN_LINE_MS);
    }
  }

  updateEmptyVisibility() {
    if (this.minimapEl) this.syncMinimapVisibility();
    super.updateEmptyVisibility();
  }

  setMinimapVisible(setting) {
    this.minimapSetting = Boolean(setting);
    this.syncMinimapVisibility();
  }

  syncMinimapVisibility() {
    if (!this.minimapEl || !this.nodeMap) return;
    const visible = Boolean(this.minimapSetting) && !this.following && this.nodeMap.size > 0
      && this.isBoundsOutsideViewport();
    const changed = this.showMinimap !== visible;
    this.showMinimap = visible;
    this.minimapEl.classList.toggle("hidden", !visible);
    if (visible && changed) this.scheduleMinimap();
  }

  setSelected(nodeId) {
    const before = this.selectedId;
    super.setSelected(nodeId);
    if (this.selectedId !== before) this.refreshCrewSelection();
  }

  refreshCrewSelection() {
    for (const [id, entry] of this.nodeEls.entries()) {
      const node = this.nodeMap.get(id);
      if (node) this.drawCrew(entry, node);
    }
  }

  refreshZoom() {
    if (!this.nodeEls) return;
    const step = this.viewport.dataset.zoom || "near";
    for (const [id, entry] of this.nodeEls.entries()) {
      const node = this.nodeMap.get(id);
      if (node) this.applyTooltip(entry, node, step);
    }
    this.fitZoomedCards();
  }

  /** The zoomed-out layers follow the size of their cards. */
  fitZoomedCards() {
    const step = this.viewport.dataset.zoom || "near";
    for (const [id, entry] of this.nodeEls.entries()) {
      const node = this.nodeMap.get(id);
      if (!node) continue;
      const size = this.sizes.get(id);
      if (size && size.w > 0 && size.h > 0) {
        setStyleProperty(entry.el, "--far-side", `${Math.min(size.w, size.h)}px`);
      }
      if (step === "middle") {
        const height = size?.h ?? entry.el.offsetHeight;
        const lineHeight = node.role === "architect" ? 34 : 30;
        const lines = Math.max(1, Math.floor((height - 70) / lineHeight)); // the title starts at 66 in canvas.css
        setStyleProperty(entry.middleTitle, "-webkit-line-clamp", String(lines));
      }
    }
  }

  applyTooltip(entry, node, step) {
    if (step === "near") {
      if (entry.el.hasAttribute("title")) entry.el.removeAttribute("title");
      return;
    }
    const state = capitalize(node.statusText ?? "");
    const text = `${node.title}\n${roleLabel(node.role)}${state ? `, ${state}` : ""}`;
    if (entry.el.title !== text) entry.el.title = text;
  }

  tickTimers() {
    for (const [id, entry] of this.nodeEls.entries()) {
      const node = this.nodeMap.get(id);
      if (!node || !node.running || !node.startedAt) continue;
      setText(entry.elapsed, formatElapsed(node.startedAt, null));
    }
  }

  createNodeEntry(nodeId) {
    const el = make("div", "uml-node");
    el.setAttribute("role", "button");
    el.tabIndex = 0;
    el.dataset.nodeId = nodeId;

    const content = make("div", "card-content");
    const badge = createBadge("is-large", "card-badge");
    const spark = createSpark();

    const roleRow = make("div", "card-role-row");
    const roleName = make("span", "card-role");
    const pin = makeIcon("pinned");
    pin.classList.add("card-pin", "hidden");
    const state = make("span", "state card-state");
    const stateWord = make("span");
    state.append(makeIcon("unknown"), stateWord);
    roleRow.append(roleName, pin, state);

    const meta = make("div", "card-meta");

    const body = make("div", "card-body");
    const title = make("div", "card-title");
    const folder = make("div", "card-folder hidden");
    const folderText = make("span", "card-folder-text");
    folder.append(makeIcon("folder"), folderText);
    const crew = make("div", "card-crew hidden");
    crew.setAttribute("role", "group");
    crew.addEventListener("keydown", keepArrows);
    const doing = make("div", "card-doing hidden");
    const review = make("div", "card-review hidden");
    const reviewText = make("span", "card-review-text");
    review.append(makeIcon("checklist"), reviewText);
    const steps = make("div", "card-steps");
    const marks = make("div", "card-step-marks");
    const stepsLabel = make("span", "card-steps-label");
    const elapsed = make("span", "card-elapsed");
    steps.append(marks, stepsLabel, elapsed);
    body.append(title, folder, crew, doing, review, steps);

    const runsIn = make("div", "card-runs-in hidden");
    const runsName = make("span", "card-runs-name");
    const runsShared = make("span", "card-runs-shared hidden");
    const runsPid = make("span", "card-runs-pid hidden");
    runsIn.append(runsName, runsShared, runsPid);

    content.append(badge, spark, roleRow, meta, body, runsIn);

    const middle = make("div", "card-zoom card-middle");
    middle.setAttribute("aria-hidden", "true");
    const middleBadge = createBadge("is-large", "card-zoom-badge");
    const middleSpark = createSpark();
    const middleState = make("span", "state card-zoom-state");
    const middleStateWord = make("span");
    middleState.append(makeIcon("unknown"), middleStateWord);
    const middleTitle = make("div", "card-zoom-title");
    middle.append(middleBadge, middleSpark, middleState, middleTitle);

    const far = make("div", "card-zoom card-far");
    far.setAttribute("aria-hidden", "true");
    const farBox = make("div", "card-far-box");
    const farMark = make("div", "card-far-mark hidden");
    const farBadge = createBadge("card-far-square");
    const farSpark = createSpark();
    const farState = make("span", "state card-far-state");
    farState.append(makeIcon("unknown"));
    farBox.append(farMark, farBadge, farSpark, farState);
    far.append(farBox);

    const collapseBtn = make("button", "uml-collapse-btn hidden");
    collapseBtn.type = "button";
    collapseBtn.addEventListener("keydown", keepArrows);

    el.append(content, middle, far, collapseBtn);
    this.bindNodeElement(el, nodeId, collapseBtn);

    return {
      el,
      badge,
      spark,
      roleName,
      pin,
      state,
      stateWord,
      meta,
      title,
      folder,
      folderText,
      crew,
      doing,
      review,
      reviewText,
      marks,
      stepsLabel,
      elapsed,
      runsIn,
      runsName,
      runsShared,
      runsPid,
      collapseBtn,
      middleBadge,
      middleSpark,
      middleState,
      middleStateWord,
      middleTitle,
      farMark,
      farBadge,
      farSpark,
      farState,
      wasDone: null,
      lastStatus: null,
      lastRole: null,
      lastMarks: "",
      lastCrew: "",
      lastCollapse: "",
    };
  }

  showMarks(entry, nodeId) {
    const isPinned = this.marks.pinned.has(nodeId);
    entry.pin.classList.toggle("hidden", !isPinned);
    if (entry.el.getAttribute("aria-description") !== (isPinned ? "Pinned" : "")) {
      entry.el.setAttribute("aria-description", isPinned ? "Pinned" : "");
    }
    const mark = this.marks.colors.get(nodeId) ?? "";
    if (entry.el.dataset.mark !== mark) entry.el.dataset.mark = mark;
    entry.farMark.classList.toggle("hidden", !mark);
  }

  updateNodeEntry(entry, node) {
    const status = node.status ?? "";
    const role = node.role ?? "";
    if (entry.el.dataset.role !== role) entry.el.dataset.role = role;
    if (entry.el.dataset.status !== status) entry.el.dataset.status = status;
    entry.el.classList.toggle("is-selected", node.id === this.selectedId);
    entry.el.classList.toggle("is-failed", status === "failed");
    entry.el.classList.toggle("is-timeout", status === "timeout");

    if (entry.lastRole !== role) {
      entry.lastRole = role;
      setBadgeRole(entry.badge, role);
      setBadgeRole(entry.middleBadge, role);
      setBadgeRole(entry.farBadge, role);
    }
    if (entry.lastStatus !== status) {
      entry.lastStatus = status;
      const stateIcon = makeIcon(status);
      entry.state.replaceChildren(stateIcon, entry.stateWord);
      entry.state.dataset.status = status;
      const middleIcon = makeIcon(status);
      entry.middleState.replaceChildren(middleIcon, entry.middleStateWord);
      entry.middleState.dataset.status = status;
      entry.farState.replaceChildren(makeIcon(status));
      entry.farState.dataset.status = status;
    }

    const statusWord = capitalize(node.statusText ?? "");
    setText(entry.stateWord, statusWord);
    setText(entry.middleStateWord, statusWord);

    const review = node.reviewLabel || "";
    const program = node.runsIn;
    const label = [
      `${roleLabel(role)} ${node.title}`,
      node.statusText,
      review,
      program && `runs in ${program.text}`,
      program?.shared,
    ].filter(Boolean).join(", ");
    if (entry.el.getAttribute("aria-label") !== label) entry.el.setAttribute("aria-label", label);

    setText(entry.roleName, roleLabel(role));
    const facts = [node.model, node.effort, node.access, isPanelMember(node) ? "panel" : ""].filter(Boolean).join(" · ");
    setText(entry.meta, facts);
    setTitle(entry.meta, facts);

    setText(entry.title, node.title ?? "");
    setTitle(entry.title, node.title ?? "");
    setText(entry.middleTitle, node.title ?? "");

    const folder = node.kind === "session" ? (node.subtitle || "") : (node.ownFolder || "");
    entry.folder.classList.toggle("hidden", !folder);
    setText(entry.folderText, folder);
    setTitle(entry.folder, node.folderFull || "");

    this.drawCrew(entry, node);

    const isDone = isTeamDone(node, this.crewByNode.get(node.id) ?? []);
    const sparks = [entry.spark, entry.middleSpark, entry.farSpark];
    for (const spark of sparks) spark.classList.toggle("hidden", !isDone);
    if (isDone && entry.wasDone === false) {
      const crew = [...entry.crew.querySelectorAll("button")].filter((helper) => helper.dataset.status === "done");
      crew.forEach((helper, index) => popIn(helper.lastElementChild, turnMs(index, crew.length, LAST_CHECK_MS), CHECK_MS));
      for (const spark of sparks) popIn(spark, SPARK_MS, DONE_MS - SPARK_MS);
    }
    entry.wasDone = isDone;

    const doing = node.doing && node.doing !== node.statusText ? node.doing : "";
    entry.doing.classList.toggle("hidden", !doing);
    entry.doing.classList.toggle("is-failed", status === "failed" || status === "timeout");
    setText(entry.doing, doing);
    setTitle(entry.doing, doing);

    entry.review.classList.toggle("hidden", !review);
    entry.review.classList.toggle("is-warning", /missing|skipped/.test(review));
    setText(entry.reviewText, review);
    setTitle(entry.review, review);

    const marks = stepMarks(node.steps, node.running);
    const marksKey = marks.map((current) => (current ? "1" : "0")).join("");
    if (entry.lastMarks !== marksKey) {
      entry.lastMarks = marksKey;
      entry.marks.replaceChildren(...marks.map((current) => make("span", current ? "card-step is-current" : "card-step")));
    }
    setText(entry.stepsLabel, node.stepsLabel ?? "");
    setText(entry.elapsed, formatElapsed(node.startedAt, node.endedAt));

    const hasProgram = Boolean(program?.text);
    entry.runsIn.classList.toggle("hidden", !hasProgram);
    if (hasProgram) {
      const name = String(program.text).replace(/ · \d+$/, "");
      const shared = program.shared || "";
      const pid = program.pid ? String(program.pid) : "";
      setText(entry.runsName, name);
      setText(entry.runsShared, shared);
      entry.runsShared.classList.toggle("hidden", !shared);
      setText(entry.runsPid, pid);
      entry.runsPid.classList.toggle("hidden", !pid);
      setTitle(entry.runsIn, program.hint || "");
    } else {
      setText(entry.runsName, "");
      setText(entry.runsShared, "");
      entry.runsShared.classList.add("hidden");
      setText(entry.runsPid, "");
      entry.runsPid.classList.add("hidden");
      setTitle(entry.runsIn, "");
    }

    const childCount = this.childCounts.get(node.id) ?? 0;
    const collapsed = Boolean(node.collapsed);
    const hasChildren = collapsed || childCount > 0;
    entry.collapseBtn.classList.toggle("hidden", !hasChildren);
    // Screen readers may leave out buttons inside a button, so a card that has some is a group.
    setAttr(entry.el, "role", hasChildren ? "group" : "button");
    setAttr(entry.el, "aria-roledescription", hasChildren ? "card" : "");
    if (hasChildren) {
      const hiddenCount = node.hiddenChildrenCount ?? 0;
      const key = collapsed ? `c:${hiddenCount}` : `o:${childCount}`;
      if (entry.lastCollapse !== key) {
        entry.lastCollapse = key;
        if (collapsed) entry.collapseBtn.replaceChildren(make("span", "card-collapse-count", `+${hiddenCount}`));
        else entry.collapseBtn.replaceChildren(makeIcon("minus"));
      }
      const title = collapsed
        ? `Expand ${hiddenCount} hidden ${hiddenCount === 1 ? "helper" : "helpers"}`
        : `Collapse ${childCount} ${childCount === 1 ? "helper" : "helpers"}`;
      setAttr(entry.collapseBtn, "title", title);
      setAttr(entry.collapseBtn, "aria-label", title);
      setAttr(entry.collapseBtn, "aria-expanded", collapsed ? "false" : "true");
    }

    this.applyTooltip(entry, node, this.viewport.dataset.zoom || "near");
  }

  drawCrew(entry, node) {
    const isArchitect = node.kind === "session";
    const crew = isArchitect ? (this.crewByNode.get(node.id) ?? []) : [];
    const visible = isArchitect && crew.length > 0;
    entry.crew.classList.toggle("hidden", !visible);
    if (!visible) {
      if (entry.lastCrew !== "") {
        entry.lastCrew = "";
        entry.crew.replaceChildren();
      }
      return;
    }
    const shown = crewShown(crew, CREW_MOST, this.selectedId);
    const hidden = Math.max(0, crew.length - shown.length);
    const key = JSON.stringify([
      this.selectedId,
      hidden,
      shown.map((helper) => [helper.id, helper.role, helper.status, helper.statusText, helper.title]),
    ]);
    if (entry.lastCrew === key) return;
    entry.lastCrew = key;
    const focusedId = entry.crew.contains(document.activeElement) ? document.activeElement.dataset.nodeId : null;
    const children = shown.map((helper) => this.crewButton(helper));
    if (hidden > 0) {
      const more = make("span", "card-crew-more", `+${hidden}`);
      more.title = `${hidden} more ${hidden === 1 ? "helper" : "helpers"}`;
      children.push(more);
    }
    entry.crew.replaceChildren(...children);
    entry.crew.setAttribute("aria-label", crew.map((helper) => `${roleLabel(helper.role)} ${helper.statusText}`).join(", "));
    if (focusedId) {
      [...entry.crew.querySelectorAll("button")].find((button) => button.dataset.nodeId === focusedId)?.focus({ preventScroll: true });
    }
  }

  crewButton(helper) {
    const button = make("button", "card-crew-btn");
    button.type = "button";
    button.dataset.nodeId = helper.id;
    const state = helper.statusText ? ` ${helper.statusText}` : "";
    const label = `${roleLabel(helper.role)}${state}: ${helper.title ?? ""}`;
    setAttr(button, "title", label);
    setAttr(button, "aria-label", label);
    setAttr(button, "aria-pressed", String(helper.id === this.selectedId));
    fillCrewBadge(button, helper.role, helper.status, helper.id === this.selectedId);
    button.addEventListener("pointerdown", (event) => event.stopPropagation());
    button.addEventListener("dblclick", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.onSelectCrew(helper.id);
    });
    return button;
  }
}
