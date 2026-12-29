// The details beside the canvas: a chat, a helper or an AI program. What it says comes from panel-model.js.
import { nodeMarkdown } from "../inspector.js";
import { getCanvasTrees } from "../model.js";
import { List, makeButton } from "./controls.js";
import { ROLE_ICONS } from "./frame-model.js";
import { panelContent, SEARCH_FROM, STEP_KINDS, stepMatches, stepRows, stepsCount, stepsNote } from "./panel-model.js";
import { nodeProviderInfo, syncProviderIcon } from "./provider-icons.js";
import { byId, fillCrewBadge, make, makeBadge, makeIcon } from "./sidebar.js";

const STICK_PX = 40, MIN_W = 300, MAX_W = 560, DEFAULT_W = 380, KEY_STEP = 20, CALL_PREFIX = "call:";
const KIND_CHOICES = STEP_KINDS.map(([value, text]) => ({ value, text }));
const HEAD_BUTTONS = [
  ["above", "parent", "Open the card above", "Open the card above"],
  ["previous", "caret-left", "Previous card ([)", "Previous card"],
  ["next", "caret-right", "Next card (])", "Next card"],
];

const setText = (el, text) => {
  const value = text === undefined || text === null ? "" : String(text);
  if (el.textContent !== value) el.textContent = value;
};
const setTitle = (el, value) => {
  const title = value ? String(value) : "";
  if (el.title !== title) el.title = title;
};
const firstLine = (text) => String(text ?? "").split("\n")[0];
const stepDrawn = (row) => JSON.stringify([row.kind, row.status, row.word, row.text, row.detail]);

function replaceNode(oldNode, newNode) {
  const hadFocus = document.activeElement === oldNode;
  oldNode.replaceWith(newNode);
  if (hadFocus) newNode.focus();
}

/** Browsers take the keyboard from an element that moves. */
function moveNode(container, node, before) {
  const hadFocus = document.activeElement === node;
  container.insertBefore(node, before);
  if (hadFocus) node.focus({ preventScroll: true });
}

const makeHeading = (text = "") => {
  const h3 = make("h3", "panel-heading");
  const name = make("span", "panel-heading-name", text);
  const count = make("span", "panel-heading-count");
  h3.append(name, count);
  return { h3, name, count };
};

const makeIconButton = (className, icon, title, label = title) => {
  const button = makeButton(`is-icon is-small${className ? ` ${className}` : ""}`, icon);
  button.title = title;
  button.setAttribute("aria-label", label);
  return button;
};

function nodeProviderInfoAt(state, nodeId) {
  for (const tree of getCanvasTrees(state, "all")) {
    const node = tree.nodes.find((entry) => entry.id === nodeId);
    if (node) return nodeProviderInfo(node);
  }
  return null;
}

export class DetailsPanel {
  constructor({ onOpen, onClose, onLocate, onPutBack, onCopy, onChange, isMoved }) {
    Object.assign(this, { onOpen, onClose, onLocate, onPutBack, onCopy, onChange, isMoved });
    this.root = byId("inspector");
    this.nodeId = this.state = this.content = this.timeFact = null;
    this.drawn = {};
    this.stickToBottom = this.pendingNew = false;
    this.stepKind = "all";
    this.stepQuery = "";
    this.thinkingOpen = new Map();
    this.areThoughtsOpen = false; // those that nobody opened or closed by hand
    this.stepEntries = new Map();
    this.linkEntries = new Map();
    this.rows = [];
    this.visibleRows = [];
    this.factEntries = [];
    this.build();
  }

  build() {
    this.edge = make("div", "panel-edge");
    this.edge.setAttribute("role", "separator");
    this.edge.setAttribute("aria-orientation", "vertical");
    this.edge.setAttribute("aria-label", "Width of the details");
    this.edge.setAttribute("aria-valuemin", String(MIN_W));
    this.edge.setAttribute("aria-valuemax", String(MAX_W));
    this.edge.setAttribute("aria-valuenow", String(DEFAULT_W));
    this.edge.tabIndex = 0;

    this.badge = makeBadge("unknown", "panel-badge");
    this.programIcon = make("span", "panel-program-icon");
    this.programIcon.append(makeIcon("window"));
    this.roleText = make("span", "panel-role");
    this.stateEl = make("span", "state panel-state");
    this.stateIconEl = makeIcon("unknown");
    this.stateWordEl = make("span", "panel-state-word");
    this.stateEl.append(this.stateIconEl, this.stateWordEl);
    const headTop = make("div", "panel-head-top");
    headTop.append(this.roleText, this.stateEl);
    this.lineIcon = make("span", "panel-line-icon");
    this.lineTextEl = make("span", "panel-line-text");
    this.lineText = make("div", "panel-line");
    this.lineText.append(this.lineIcon, this.lineTextEl);
    this.headActions = make("div", "panel-head-actions");
    this.navButtons = {};
    for (const [name, icon, title, label] of HEAD_BUTTONS) {
      const button = makeIconButton("panel-nav", icon, title, label);
      button.addEventListener("click", () => this.goNeighbour(name, button));
      this.navButtons[name] = this.headActions.appendChild(button);
    }
    this.closeButton = makeIconButton("panel-close", "close", "Close the details (Esc)", "Close the details");
    this.closeButton.addEventListener("click", () => this.onClose?.());
    this.head = make("div", "panel-head");
    this.head.append(this.badge, this.programIcon, headTop, this.lineText, this.headActions, this.closeButton);

    this.titleText = make("div", "panel-title-text");
    this.copyAllButton = makeIconButton("", "copy", "Copy these details as Markdown", "Copy all");
    this.copyAllButton.addEventListener("click", () => this.onCopy?.(this.state ? nodeMarkdown(this.state, this.nodeId) : ""));
    this.locateButton = makeIconButton("", "locate", "Show this card in the middle");
    this.locateButton.addEventListener("click", () => this.nodeId && this.onLocate?.(this.nodeId));
    this.putBackButton = makeIconButton("", "reset", "Put this card back where it belongs", "Put back");
    this.putBackButton.addEventListener("click", () => this.nodeId && this.onPutBack?.(this.nodeId));
    const titleActions = make("div", "panel-title-actions");
    titleActions.append(this.putBackButton, this.locateButton, this.copyAllButton);
    this.titleBox = make("div", "panel-title");
    this.titleBox.append(this.titleText, titleActions);

    this.scrollEl = make("div", "panel-scroll");
    this.factsEl = make("dl", "panel-facts");
    this.boxes = {
      prompt: this.makeBox("prompt", "Copy the prompt"),
      answer: this.makeBox("answer", "Copy the answer"),
      error: this.makeBox("error", "Copy the error", true),
    };
    this.makeStepsSection();
    this.makeLinksSection();
    this.scrollEl.append(
      this.factsEl,
      this.boxes.prompt.section,
      this.stepsSection,
      this.linksSection,
      this.boxes.answer.section,
      this.boxes.error.section,
    );
    this.jumpButton = make("button", "button is-plain panel-jump hidden", "Jump to the latest");
    this.jumpButton.type = "button";
    this.root.replaceChildren(this.edge, this.head, this.titleBox, this.scrollEl, this.jumpButton);
    this.bindResize();
    this.bindScroll();
  }

  makeBox(key, copyLabel, isError = false) {
    const section = make("section", "panel-section panel-text-section hidden");
    const head = make("div", "panel-section-head");
    const heading = makeHeading();
    const copy = makeButton("is-small", "copy", "Copy");
    copy.setAttribute("aria-label", copyLabel);
    copy.addEventListener("click", () => this.onCopy?.(this.boxText(key)));
    head.append(heading.h3, copy);
    const box = make("div", isError ? "panel-box panel-box-error" : "panel-box");
    section.append(head, box);
    return { section, name: heading.name, copy, box, key };
  }

  boxText(key) {
    if (key === "prompt") return this.content?.text?.text ?? "";
    return this.content?.[key] ?? "";
  }

  makeStepsSection() {
    this.stepsSection = make("section", "panel-section panel-steps-section hidden");
    const heading = makeHeading("Steps");
    this.stepsCountEl = heading.count;
    this.stepsCopy = makeButton("is-small", "copy", "Copy");
    this.stepsCopy.setAttribute("aria-label", "Copy the steps");
    this.stepsCopy.addEventListener("click", () => this.onCopy?.(this.stepsCopyText()));
    this.thinkingToggle = make("button", "button is-small panel-step-thinking-toggle", "Show thinking");
    this.thinkingToggle.type = "button";
    this.thinkingToggle.addEventListener("click", () => this.toggleAllThinking());
    const head = make("div", "panel-section-head");
    head.append(heading.h3, this.thinkingToggle, this.stepsCopy);

    this.stepKindList = new List("panel-step-kind", "Which steps to show", (value) => {
      this.stepKind = value;
      this.updateSteps();
    }, () => {});
    this.stepKindList.show(KIND_CHOICES, "all");
    this.stepSearchEl = make("div", "field panel-step-search");
    this.stepSearchInput = make("input");
    this.stepSearchInput.type = "search";
    this.stepSearchInput.placeholder = "Find a step";
    this.stepSearchInput.setAttribute("aria-label", "Find a step");
    this.stepSearchInput.setAttribute("autocomplete", "off");
    this.stepSearchInput.setAttribute("spellcheck", "false");
    this.stepSearchInput.addEventListener("input", () => {
      this.stepQuery = this.stepSearchInput.value;
      this.updateSteps();
    });
    const clear = makeIconButton("", "close", "Clear the search");
    clear.addEventListener("click", () => {
      this.stepSearchInput.focus();
      this.endSearch();
    });
    this.stepSearchEl.append(makeIcon("search"), this.stepSearchInput, clear);
    this.stepControls = make("div", "panel-step-controls");
    this.stepControls.append(this.stepKindList.el, this.stepSearchEl);
    this.stepsList = make("div", "panel-steps");
    this.stepsNoteEl = make("p", "panel-note panel-steps-note hidden");
    this.stepsSection.append(head, this.stepControls, this.stepsList, this.stepsNoteEl);
  }

  /** Clears the search that the keyboard is in. Returns whether there was something to clear. */
  endSearch() {
    if (document.activeElement !== this.stepSearchInput || this.stepQuery === "") return false;
    this.stepQuery = this.stepSearchInput.value = "";
    this.updateSteps();
    return true;
  }

  makeLinksSection() {
    this.linksSection = make("section", "panel-section panel-links-section hidden");
    const heading = makeHeading();
    this.linksHeadingName = heading.name;
    this.linksHeadingCount = heading.count;
    const head = make("div", "panel-section-head");
    head.append(heading.h3);
    this.linksEmptyEl = make("p", "panel-note panel-empty");
    this.linksListEl = make("div", "panel-links hidden");
    this.linksSection.append(head, this.linksListEl, this.linksEmptyEl);
  }

  bindResize() {
    this.edge.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault?.();
      const startX = event.clientX, startWidth = this.measureWidth();
      this.root.classList.add("panel-resizing");
      const onMove = (move) => this.setPanelWidth(startWidth - (move.clientX - startX));
      const onEnd = () => {
        this.root.classList.remove("panel-resizing");
        const listeners = [
          ["pointermove", onMove], ["pointerup", onEnd], ["pointercancel", onEnd], ["lostpointercapture", onEnd],
        ];
        for (const [type, fn] of listeners) {
          this.edge.removeEventListener(type, fn);
        }
      };
      for (const type of ["pointermove", "pointerup", "pointercancel", "lostpointercapture"]) {
        this.edge.addEventListener(type, type === "pointermove" ? onMove : onEnd);
      }
      try {
        this.edge.setPointerCapture?.(event.pointerId);
      } catch {
        // A browser without an active pointer may refuse; the drag still follows the pointer events.
      }
    });
    this.edge.addEventListener("dblclick", () => this.setPanelWidth(DEFAULT_W));
    this.edge.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault?.();
      this.setPanelWidth(this.measureWidth() + (event.key === "ArrowLeft" ? KEY_STEP : -KEY_STEP));
    });
  }

  /** How wide it is, which in a small window can be less than was asked for. */
  measureWidth() {
    const measured = this.root.getBoundingClientRect().width;
    return measured > 0 ? Math.round(measured) : DEFAULT_W;
  }

  setPanelWidth(wanted) {
    const width = Math.round(Math.min(MAX_W, Math.max(MIN_W, wanted)));
    this.root.style.setProperty("--panel-w", `${width}px`);
    this.edge.setAttribute("aria-valuenow", String(width));
  }

  bindScroll() {
    this.scrollEl.addEventListener("scroll", () => {
      this.stickToBottom = this.belowPx() <= STICK_PX;
      this.updateJump();
    });
    this.jumpButton.addEventListener("click", () => {
      this.stickToBottom = true;
      this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
      this.updateJump();
    });
  }

  belowPx() { return this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight; }
  /** Only a helper has something newest at its end. */
  updateJump() { this.jumpButton.classList.toggle("hidden", this.content?.kind !== "helper" || this.belowPx() <= STICK_PX); }

  resetCard() {
    this.pendingNew = true;
    this.stickToBottom = false;
    this.stepKind = "all";
    this.stepQuery = "";
    this.thinkingOpen.clear();
    this.areThoughtsOpen = false;
    this.stepSearchInput.value = "";
    this.stepKindList.show(KIND_CHOICES, "all");
    this.clearStepEntries();
    this.clearLinkEntries();
    this.timeFact = null;
    this.jumpButton.classList.add("hidden");
    this.drawn = {};
  }

  open(nodeId, state) {
    if (this.nodeId !== nodeId) this.resetCard();
    this.nodeId = nodeId;
    this.root.classList.remove("hidden");
    this.render(state);
    if (this.nodeId === nodeId) this.onChange?.();
  }

  close() {
    this.nodeId = this.state = this.content = null;
    this.pendingNew = false;
    this.root.classList.add("hidden");
    this.jumpButton.classList.add("hidden");
    this.onChange?.();
  }

  render(state) {
    if (!this.nodeId) return;
    this.state = state;
    const content = panelContent(state, this.nodeId);
    if (!content) {
      this.close();
      return;
    }
    this.content = content;
    const isNew = this.pendingNew;
    this.pendingNew = false;
    if (isNew) {
      this.stickToBottom = content.kind === "helper" && content.status === "working";
      this.scrollEl.scrollTop = 0;
    }
    this.renderHead(content);
    this.renderTitle(content);
    this.renderFacts(content);
    this.renderBox("prompt", content.text?.title ?? "", content.text?.text ?? "", content.kind === "program");
    this.renderSteps(content, state);
    this.renderLinks(content);
    this.renderBox("answer", "Answer", content.answer || "", false);
    this.renderBox("error", "Error", content.error || "", false);
    if (this.stickToBottom) this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
    this.updateJump();
  }

  renderHead(content) {
    const isProgram = content.kind === "program", nav = content.neighbours ?? {};
    const providerInfo = isProgram ? null : nodeProviderInfoAt(this.state, this.nodeId);
    const providerKey = syncProviderIcon(this.lineIcon, providerInfo, 14);
    const key = JSON.stringify([content.kind, content.role, content.roleLabel, content.line, content.status, content.word,
      nav.above ?? null, nav.previous ?? null, nav.next ?? null, providerKey]);
    if (key === this.drawn.head) return;
    this.drawn.head = key;
    this.badge.classList.toggle("hidden", isProgram);
    this.programIcon.classList.toggle("hidden", !isProgram);
    this.headActions.classList.toggle("hidden", content.kind !== "helper");
    if (!isProgram && this.badge.dataset.role !== (content.role ?? "unknown")) {
      this.badge.dataset.role = content.role ?? "unknown";
      this.badge.replaceChildren(makeIcon(ROLE_ICONS[content.role] ?? "unknown"));
    }
    setText(this.roleText, content.roleLabel);
    const status = content.status || "unknown";
    if (this.stateEl.dataset.status !== status) {
      this.stateEl.dataset.status = status;
      this.stateIconEl.className = `icon icon-${status}`;
    }
    setText(this.stateWordEl, content.word);
    setText(this.lineTextEl, content.line);
    setTitle(this.lineText, content.line);
    for (const [name] of HEAD_BUTTONS) this.navButtons[name].disabled = !nav[name];
  }

  renderTitle(content) {
    const moved = Boolean(this.isMoved?.(this.nodeId)), isProgram = content.kind === "program";
    const key = JSON.stringify([content.title, isProgram, moved]);
    if (key === this.drawn.title) return;
    this.drawn.title = key;
    setText(this.titleText, content.title);
    setTitle(this.titleText, content.title);
    for (const button of [this.copyAllButton, this.locateButton]) button.classList.toggle("hidden", isProgram);
    this.putBackButton.classList.toggle("hidden", !moved);
  }

  renderFacts(content) {
    const facts = content.facts ?? [], structure = JSON.stringify(facts.map((fact) => [fact.label, fact.opens ?? null]));
    if (structure !== this.drawn.facts) {
      this.drawn.facts = structure;
      const focused = this.factEntries.find((entry) => entry.valueEl === document.activeElement)?.opens;
      this.factEntries = facts.map((fact) => {
        const node = make("div", "panel-fact");
        let valueEl;
        if (fact.opens) {
          valueEl = make("button", "panel-fact-link");
          valueEl.type = "button";
          valueEl.addEventListener("click", () => this.onOpen?.(fact.opens));
          const dd = make("dd", "panel-fact-value");
          dd.append(valueEl);
          node.append(make("dt", "panel-fact-label", fact.label), dd);
        } else {
          valueEl = make("dd", "panel-fact-value");
          node.append(make("dt", "panel-fact-label", fact.label), valueEl);
        }
        return { node, valueEl, label: fact.label, opens: fact.opens };
      });
      this.factsEl.replaceChildren(...this.factEntries.map((entry) => entry.node));
      if (focused) this.factEntries.find((entry) => entry.opens === focused)?.valueEl.focus({ preventScroll: true });
      this.factsEl.classList.toggle("hidden", facts.length === 0);
      this.timeFact = this.factEntries.find((entry) => entry.label === "Running for" || entry.label === "Took") ?? null;
    }
    facts.forEach((fact, index) => {
      const entry = this.factEntries[index];
      setText(entry.valueEl, fact.value);
      setTitle(entry.valueEl, fact.hint || fact.value);
      entry.label = fact.label;
    });
  }

  renderBox(key, title, text, isProgram) {
    const drawn = JSON.stringify([title, text, isProgram]);
    if (drawn === this.drawn[key]) return;
    this.drawn[key] = drawn;
    const box = this.boxes[key];
    box.section.classList.toggle("hidden", !text);
    setText(box.name, title);
    box.copy.classList.toggle("hidden", Boolean(isProgram));
    setText(box.box, text);
  }

  renderSteps(content, state) {
    const call = content.kind === "helper" ? state.calls.get(this.nodeId.slice(CALL_PREFIX.length)) : null;
    if (!call) {
      this.call = null;
      this.clearStepEntries();
      this.stepsSection.classList.add("hidden");
      return;
    }
    this.call = call;
    this.rows = stepRows(call);
    this.syncRows(this.stepsList, this.stepEntries, this.rows, (row) => row.key, stepDrawn,
      (row, drawn) => this.makeStepEntry(row, drawn), (entry, row, drawn) => this.changeStepEntry(entry, row, drawn));
    this.stepsSection.classList.remove("hidden");
    this.updateSteps();
  }

  changeStepEntry(entry, row, drawn) {
    if (entry.kind !== row.kind) {
      const next = this.makeStepEntry(row, drawn);
      replaceNode(entry.node, next.node);
      this.stepEntries.set(row.key, next);
      return next;
    }
    this.writeStepEntry(entry, row);
    entry.drawn = drawn;
    return entry;
  }

  syncRows(container, map, items, keyOf, drawnOf, create, update) {
    const wanted = new Set(items.map(keyOf));
    for (const [key, entry] of [...map]) {
      if (!wanted.has(key)) {
        entry.node.remove();
        map.delete(key);
      }
    }
    items.forEach((item, index) => {
      const key = keyOf(item), drawn = drawnOf(item);
      let entry = map.get(key);
      if (!entry) {
        entry = create(item, drawn);
        map.set(key, entry);
      } else if (entry.drawn !== drawn) {
        entry = update(entry, item, drawn) ?? map.get(key);
      }
      const at = container.children[index] ?? null;
      if (at !== entry.node) moveNode(container, entry.node, at);
    });
    while (container.children.length > items.length) container.children[container.children.length - 1].remove();
  }

  clearStepEntries() {
    for (const entry of this.stepEntries.values()) entry.node.remove();
    this.stepEntries.clear();
    this.rows = this.visibleRows = [];
  }

  makeStepEntry(row, drawn) {
    const node = make(row.kind === "thinking" ? "button" : "div", `panel-step panel-step-${row.kind}`);
    const mark = make("span", "panel-step-mark");
    const body = make("div", "panel-step-body");
    node.append(mark, body);
    const entry = { key: row.key, kind: row.kind, node, mark, drawn };
    if (row.kind === "thinking") {
      node.type = "button";
      node.addEventListener("click", () => this.toggleThinking(row.key));
      const line = make("span", "panel-step-line");
      entry.name = make("span", "panel-step-thinking-name", "Thinking");
      entry.preview = make("span", "panel-step-thinking-preview");
      line.append(entry.name, entry.preview);
      entry.thought = make("span", "panel-step-thought");
      body.append(line, entry.thought);
      entry.caret = makeIcon("caret-right");
      entry.caretName = "caret-right";
      mark.append(entry.caret);
    } else if (row.kind === "tool") {
      mark.classList.add("state");
      entry.icon = makeIcon(row.status);
      mark.append(entry.icon);
      const line = make("div", "panel-step-line");
      entry.text = make("span", "panel-step-tool-text");
      entry.word = make("span", "panel-step-word");
      line.append(entry.text, entry.word);
      entry.detail = make("div", "panel-step-detail");
      body.append(line, entry.detail);
    } else if (row.kind === "error") {
      mark.classList.add("state");
      mark.dataset.status = "failed";
      mark.append(makeIcon("failed"));
      entry.message = make("div", "panel-step-message");
      entry.detail = make("div", "panel-step-detail");
      body.append(entry.message, entry.detail);
    } else {
      mark.append(make("span", "panel-step-dot"));
      entry.message = make("div", "panel-step-message");
      body.append(entry.message);
    }
    this.writeStepEntry(entry, row);
    return entry;
  }

  writeStepEntry(entry, row) {
    if (entry.kind === "tool") {
      if (entry.status !== row.status) {
        entry.status = row.status;
        entry.mark.dataset.status = row.status;
        entry.icon.className = `icon icon-${row.status}`;
        entry.node.classList.toggle("panel-step-working", row.status === "working");
      }
      setText(entry.text, row.text);
      setTitle(entry.text, row.text);
      setText(entry.word, row.word);
      this.writeDetail(entry.detail, row.detail);
    } else if (entry.kind === "error") {
      setText(entry.message, row.text);
      this.writeDetail(entry.detail, row.detail);
    } else if (entry.kind === "text") {
      setText(entry.message, row.text);
    } else {
      setText(entry.preview, firstLine(row.text));
      setText(entry.thought, row.text);
      this.applyThinking(entry);
    }
  }

  writeDetail(el, detail) {
    setText(el, detail);
    el.classList.toggle("hidden", !detail);
  }

  updateSteps() {
    if (!this.call) return;
    const rows = this.rows, shown = [];
    for (const row of rows) {
      const entry = this.stepEntries.get(row.key);
      if (!entry) continue;
      const on = stepMatches(row, this.stepQuery, this.stepKind);
      entry.node.classList.toggle("hidden", !on);
      if (on) shown.push({ row, entry });
      else entry.node.classList.remove("panel-step-joined-above", "panel-step-joined-below");
    }
    shown.forEach(({ entry }, index) => {
      entry.node.classList.toggle("panel-step-joined-above", index > 0);
      entry.node.classList.toggle("panel-step-joined-below", index < shown.length - 1);
    });
    this.visibleRows = shown.map(({ row }) => row);
    setText(this.stepsCountEl, stepsCount(this.visibleRows.length, rows.length));
    const note = stepsNote(this.visibleRows.length, rows.length, Boolean(this.call.end));
    setText(this.stepsNoteEl, note);
    this.stepsNoteEl.classList.toggle("hidden", !note);
    const kinds = new Set(rows.map((row) => row.kind));
    const hasFilter = kinds.size > 1 || rows.length >= SEARCH_FROM;
    const showList = hasFilter || this.stepQuery !== "" || this.stepKind !== "all";
    const hasThinking = rows.some((row) => row.kind === "thinking");
    this.stepControls.classList.toggle("hidden", !showList);
    this.stepKindList.el.classList.toggle("hidden", !showList);
    this.stepSearchEl.classList.toggle("hidden", !(rows.length >= SEARCH_FROM || this.stepQuery !== ""));
    this.stepsCopy.classList.toggle("hidden", shown.length === 0);
    this.thinkingToggle.classList.toggle("hidden", !hasThinking);
    const thinking = rows.filter((row) => row.kind === "thinking");
    if (thinking.length > 0) {
      const allOpen = thinking.every((row) => this.isThinkingOpen(row.key));
      setText(this.thinkingToggle, allOpen ? "Hide thinking" : "Show thinking");
    }
  }

  stepsCopyText() {
    return this.visibleRows.map((row) => [row.text, row.detail].filter(Boolean).join("\n")).join("\n");
  }

  isThinkingOpen(key) { return this.thinkingOpen.get(key) ?? this.areThoughtsOpen; }

  showThinking() {
    for (const entry of this.stepEntries.values()) {
      if (entry.kind === "thinking") this.applyThinking(entry);
    }
    this.stickToBottom = this.belowPx() <= STICK_PX; // an opened thought must not scroll away
    this.updateSteps();
    this.updateJump();
  }

  applyThinking(entry) {
    const open = this.isThinkingOpen(entry.key);
    entry.node.setAttribute("aria-expanded", String(open));
    entry.preview.classList.toggle("hidden", open);
    entry.thought.classList.toggle("hidden", !open);
    const icon = open ? "caret-down" : "caret-right";
    if (entry.caretName !== icon) {
      entry.caretName = icon;
      entry.caret.className = `icon icon-${icon}`;
    }
  }

  toggleThinking(key) {
    this.thinkingOpen.set(key, !this.isThinkingOpen(key));
    this.showThinking();
  }

  toggleAllThinking() {
    const thoughts = this.rows.filter((row) => row.kind === "thinking");
    this.areThoughtsOpen = !thoughts.every((row) => this.isThinkingOpen(row.key));
    this.thinkingOpen.clear();
    this.showThinking();
  }

  renderLinks(content) {
    const links = content.links;
    if (!links) {
      this.drawn.links = "absent";
      this.linksSection.classList.add("hidden");
      this.clearLinkEntries();
      return;
    }
    const key = JSON.stringify(links);
    if (key === this.drawn.links) return;
    this.drawn.links = key;
    this.linksSection.classList.remove("hidden");
    setText(this.linksHeadingName, links.title);
    setText(this.linksHeadingCount, String(links.rows.length));
    this.syncRows(this.linksListEl, this.linkEntries, links.rows, (row) => row.id, (row) => JSON.stringify(row),
      (row, drawn) => this.makeLinkEntry(row, drawn), (entry, row, drawn) => {
        const next = this.makeLinkEntry(row, drawn);
        replaceNode(entry.node, next.node);
        this.linkEntries.set(row.id, next);
        return next;
      });
    setText(this.linksEmptyEl, links.empty || "");
    this.linksEmptyEl.classList.toggle("hidden", links.rows.length > 0 || !links.empty);
    this.linksListEl.classList.toggle("hidden", links.rows.length === 0);
  }

  makeLinkEntry(row, drawn) {
    const node = make("button", "panel-link");
    node.type = "button";
    node.title = row.title;
    const main = make("span", "panel-link-main");
    main.append(make("span", "panel-link-title", row.title), make("span", "panel-link-detail", row.detail));
    const crew = fillCrewBadge(make("span"), row.role, row.status, false, "is-small");
    node.append(crew, main, make("span", "panel-link-word", row.word));
    node.addEventListener("click", () => this.onOpen?.(row.id));
    return { id: row.id, node, drawn };
  }

  clearLinkEntries() {
    for (const entry of this.linkEntries.values()) entry.node.remove();
    this.linkEntries.clear();
    this.linksListEl.replaceChildren();
    this.linksListEl.classList.add("hidden");
  }

  goNeighbour(name, button) {
    const target = this.content?.neighbours?.[name];
    if (!target || button.disabled) return;
    this.onOpen?.(target);
    const isUsable = !button.disabled && !this.headActions.classList.contains("hidden");
    (isUsable ? button : this.closeButton).focus();
  }

  tick() {
    if (!this.nodeId || !this.state || this.timeFact?.label !== "Running for") return;
    const content = panelContent(this.state, this.nodeId);
    const time = content?.facts.find((fact) => fact.label === this.timeFact.label);
    if (time) {
      setText(this.timeFact.valueEl, time.value);
      setTitle(this.timeFact.valueEl, time.hint || time.value);
    }
  }

  stepSibling(delta) {
    const neighbours = this.content?.neighbours;
    const target = delta === -1 ? neighbours?.previous : delta === 1 ? neighbours?.next : null;
    if (target) this.onOpen?.(target);
  }
}
