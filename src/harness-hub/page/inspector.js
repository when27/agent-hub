// Right-hand inspector panel for either an architect session or a helper call.
// Strictly uses textContent / DOM nodes; follows live output unless the user scrolled up.
import {
  accessLabel,
  callNodeId,
  callStatus,
  chatTitle,
  effectiveSessionStatus,
  formatCallTitle,
  formatElapsed,
  getSiblingCallIds,
  getSessionHelpers,
  getVisibleTrees,
  harnessLabel,
  hasHiddenLastText,
  processDescription,
  processDisplayName,
  processLinkIds,
  processNodeId,
  processPidLabel,
  processSourceLabel,
  processStatusLabel,
  processesOfNode,
  resolveSessionKey,
  reviewLabel,
  roleLabel,
  roleForCall,
  safeParentId,
  sessionNodeId,
  statusLabel,
} from "./model.js";

const STICK_BOTTOM_PX = 40;
const MIN_INSPECTOR_W = 300;
const MAX_INSPECTOR_W = 720;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function addMetaRow(grid, key, value) {
  if (!value) return undefined;
  grid.appendChild(el("div", "insp-meta-key", key));
  return grid.appendChild(el("div", "insp-meta-val", value));
}

/** Writing the same text again would drop the user's selection. */
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function bindCopyButton(button, getText) {
  const idleLabel = button.textContent;
  let timer = null;
  button.addEventListener("click", async () => {
    if (timer !== null) clearTimeout(timer);
    const text = getText();
    if (!text) {
      button.textContent = "Empty";
    } else {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = "Copied";
      } catch {
        button.textContent = "Failed";
      }
    }
    timer = setTimeout(() => {
      timer = null;
      if (button.isConnected) button.textContent = idleLabel;
    }, 1200);
  });
}

function stepMatchesFilter(item, toolState, filterText, kind) {
  if (kind === "tool" && item.kind !== "tool") return false;
  if (kind === "thinking" && item.kind !== "thinking") return false;
  if (kind === "error") {
    const isError = item.kind === "error" || (item.kind === "tool" && toolState === "failed");
    if (!isError) return false;
  }
  if (!filterText) return true;
  const haystack = `${item.text || ""}\n${item.detail || ""}`.toLowerCase();
  return haystack.includes(filterText);
}

function buildCallMarkdown(call) {
  const lines = [];
  lines.push(`# ${formatCallTitle(call)}`, "");
  lines.push(`- Role: ${roleLabel(roleForCall(call))}`);
  lines.push(`- Status: ${statusLabel(callStatus(call))}`);
  if (call.info.model) lines.push(`- Model: ${call.info.model}`);
  if (call.info.effort) lines.push(`- Effort: ${call.info.effort}`);
  const access = accessLabel(call.info.readOnly);
  if (access) lines.push(`- Access: ${access}`);
  if (call.info.caller) lines.push(`- Asked by: ${harnessLabel(call.info.caller)}`);
  if (call.info.folder) lines.push(`- Folder: ${call.info.folder}`);
  lines.push(`- Elapsed: ${formatElapsed(call.info.started, call.end?.at)}`);
  if (call.info.prompt) lines.push("", "## Prompt", "", call.info.prompt);
  if (call.end?.answer) lines.push("", "## Answer", "", call.end.answer);
  if (call.end?.error) lines.push("", "## Error", "", call.end.error);
  return lines.join("\n");
}

function buildSessionMarkdown(state, session) {
  const helpers = getSessionHelpers(state, session.key);
  const status = effectiveSessionStatus(session, helpers);
  const lines = [
    `# ${chatTitle(session)}`,
    "",
    `- Harness: ${session.title || harnessLabel(session.harness)}`,
    `- Model: ${session.model || "—"}`,
    `- Effort: ${session.effort || "—"}`,
    `- Folder: ${session.folder || "—"}`,
    `- Status: ${statusLabel(status)}`,
    `- Tasks: ${session.turn || 0}`,
  ];
  if (session.prompt) lines.push("", "## Last prompt", "", session.prompt);
  if (helpers.length > 0) {
    lines.push("", "## Helpers", "");
    for (const helper of helpers) {
      lines.push(`- ${formatCallTitle(helper)} (${roleLabel(roleForCall(helper))}, ${statusLabel(callStatus(helper))})`);
    }
  }
  return lines.join("\n");
}

/** The chat of a "session:" node. Calls without a known chat hang below a node that only the tree knows. */
function sessionOf(state, nodeId) {
  const sessionKey = nodeId.slice("session:".length);
  return state.sessions.get(sessionKey) ?? getVisibleTrees(state, "all").find((tree) => tree.key === sessionKey)?.session;
}

/** A chat or helper as Markdown, or "" when it is gone. */
export function nodeMarkdown(state, nodeId) {
  if (nodeId?.startsWith("session:")) {
    const session = sessionOf(state, nodeId);
    return session ? buildSessionMarkdown(state, session) : "";
  }
  const call = nodeId?.startsWith("call:") ? state.calls.get(nodeId.slice("call:".length)) : null;
  return call ? buildCallMarkdown(call) : "";
}

const programsSig = (programs) => programs.map((proc) => [proc.id, processDisplayName(proc), proc.status].join(":")).join("|");

const programLinks = (programs) => programs.map((proc) => ({
  id: processNodeId(proc.id),
  title: processDisplayName(proc),
  detail: `«${roleLabel("process")}» · ${processPidLabel(proc.pid)}`,
  status: processStatusLabel(proc.status),
}));

export class InspectorController {
  constructor({
    panelEl,
    roleEl,
    titleEl,
    scrollEl,
    jumpBtn,
    closeBtn,
    toolbarEl,
    resizeHandleEl,
    onSelectNode,
    onLocateNode,
    onResetNodePos,
    onChange,
  }) {
    this.panelEl = panelEl;
    this.roleEl = roleEl;
    this.titleEl = titleEl;
    this.scrollEl = scrollEl;
    this.jumpBtn = jumpBtn;
    this.closeBtn = closeBtn;
    this.toolbarEl = toolbarEl ?? panelEl.querySelector("#inspector-toolbar");
    this.resizeHandleEl = resizeHandleEl ?? panelEl.querySelector("#inspector-resize-handle");
    this.onSelectNode = onSelectNode;
    this.onLocateNode = onLocateNode;
    this.onChange = onChange;
    this.onResetNodePos = onResetNodePos;

    this.nodeId = null;
    this.state = null;
    this.stickToBottom = true;
    this.thinkingOpen = new Map();
    this.thinkingAllOpen = false;
    this.stepFilterText = "";
    this.stepKindFilter = "all";
    this.lastSig = "";
    this.call = null;
    this.callView = null;
    this.toolbarButtons = new Map();
    this.toolbarTargets = { parentId: null, prevId: null, nextId: null };

    this.scrollEl.addEventListener("scroll", () => {
      const dist = this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
      this.stickToBottom = dist <= STICK_BOTTOM_PX;
      this.updateJumpBtn();
    });

    this.jumpBtn.addEventListener("click", () => {
      this.stickToBottom = true;
      this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
      this.updateJumpBtn();
    });

    this.initToolbar();
    this.initResize();
  }

  initToolbar() {
    if (!this.toolbarEl) return;
    for (const button of this.toolbarEl.querySelectorAll("button[data-inspector-action]")) {
      this.toolbarButtons.set(button.dataset.inspectorAction, button);
    }
    this.toolbarEl.addEventListener("click", (e) => {
      const button = e.target.closest("button[data-inspector-action]");
      if (!button || button.disabled) return;
      this.handleToolbarAction(button.dataset.inspectorAction, button);
    });
  }

  async handleToolbarAction(action, button) {
    if (action === "parent" && this.toolbarTargets.parentId) {
      if (this.onSelectNode) this.onSelectNode(this.toolbarTargets.parentId);
      return;
    }
    if (action === "prev" && this.toolbarTargets.prevId) {
      if (this.onSelectNode) this.onSelectNode(this.toolbarTargets.prevId);
      return;
    }
    if (action === "next" && this.toolbarTargets.nextId) {
      if (this.onSelectNode) this.onSelectNode(this.toolbarTargets.nextId);
      return;
    }
    if (action === "locate" && this.nodeId && this.onLocateNode) {
      this.onLocateNode(this.nodeId);
      return;
    }
    if (action === "reset-pos" && this.nodeId && this.onResetNodePos) {
      this.onResetNodePos(this.nodeId);
      return;
    }
    if (action === "copy-md") await this.copyMarkdown(button);
  }

  initResize() {
    if (!this.resizeHandleEl) return;
    this.resizeHandleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const handle = e.currentTarget;
      const startX = e.clientX;
      const startWidth = this.panelEl.getBoundingClientRect().width || 380;
      this.panelEl.classList.add("is-resizing");
      const onMove = (moveEvent) => {
        const width = Math.round(Math.min(
          MAX_INSPECTOR_W,
          Math.max(MIN_INSPECTOR_W, startWidth - (moveEvent.clientX - startX))
        ));
        this.panelEl.style.setProperty("--inspector-w", `${width}px`);
      };
      const onEnd = () => {
        this.panelEl.classList.remove("is-resizing");
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onEnd);
        handle.removeEventListener("pointercancel", onEnd);
        handle.removeEventListener("lostpointercapture", onEnd);
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onEnd);
      handle.addEventListener("pointercancel", onEnd);
      handle.addEventListener("lostpointercapture", onEnd);
      try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });
    this.resizeHandleEl.addEventListener("dblclick", () => {
      this.panelEl.style.removeProperty("--inspector-w");
    });
  }

  async copyMarkdown(button) {
    const markdown = this.state ? nodeMarkdown(this.state, this.nodeId) : "";
    if (!markdown) {
      button.textContent = "Empty";
      setTimeout(() => { if (button.isConnected) button.textContent = "Copy MD"; }, 1200);
      return;
    }
    try {
      await navigator.clipboard.writeText(markdown);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Failed";
    }
    setTimeout(() => { if (button.isConnected) button.textContent = "Copy MD"; }, 1200);
  }

  updateToolbar() {
    if (this.toolbarButtons.size === 0) return;
    const state = this.state;
    const nodeId = this.nodeId;
    let parentId = null;
    let prevId = null;
    let nextId = null;

    if (state && nodeId?.startsWith("call:")) {
      const call = state.calls.get(nodeId.slice("call:".length));
      if (call) {
        const parentCallId = safeParentId(state.calls, call);
        if (parentCallId) {
          parentId = callNodeId(parentCallId);
        } else {
          const sessionKey = call.info.session || resolveSessionKey(state, call);
          if (sessionKey) parentId = sessionNodeId(sessionKey);
        }
        const siblings = getSiblingCallIds(state, call.id);
        const index = siblings.indexOf(call.id);
        if (index > 0) prevId = callNodeId(siblings[index - 1]);
        if (index >= 0 && index < siblings.length - 1) nextId = callNodeId(siblings[index + 1]);
      }
    }
    this.toolbarTargets = { parentId, prevId, nextId };

    const setButton = (action, enabled, title) => {
      const button = this.toolbarButtons.get(action);
      if (!button) return;
      button.disabled = !enabled;
      if (title) button.title = title;
    };
    setButton("parent", Boolean(parentId), parentId ? "Open parent node" : "No parent node");
    setButton("prev", Boolean(prevId), prevId ? "Previous sibling ([)" : "No previous sibling");
    setButton("next", Boolean(nextId), nextId ? "Next sibling (])" : "No next sibling");
    const hasNode = Boolean(nodeId);
    const hasCard = hasNode && !nodeId.startsWith("process:"); // a program is only in the sidebar or on the cards it runs
    setButton("locate", hasCard, "Center on node");
    setButton("reset-pos", hasCard, "Reset node position");
    setButton("copy-md", hasCard, "Copy Markdown summary");
  }

  stepSibling(delta) {
    if (!this.state || !this.nodeId?.startsWith("call:")) return false;
    const callId = this.nodeId.slice("call:".length);
    const siblings = getSiblingCallIds(this.state, callId);
    const index = siblings.indexOf(callId);
    if (index < 0) return false;
    const targetId = siblings[index + delta];
    if (!targetId) return false;
    if (this.onSelectNode) this.onSelectNode(callNodeId(targetId));
    return true;
  }

  updateJumpBtn() {
    const overflow = this.scrollEl.scrollHeight - this.scrollEl.clientHeight > STICK_BOTTOM_PX;
    this.jumpBtn.classList.toggle("hidden", this.stickToBottom || !overflow);
  }

  open(nodeId, state) {
    const switched = this.nodeId !== nodeId;
    this.nodeId = nodeId;
    if (switched) {
      this.stickToBottom = true;
      this.lastSig = "";
      this.callView = null;
    }
    this.panelEl.classList.remove("hidden");
    this.render(state);
    this.onChange?.();
  }

  close() {
    this.nodeId = null;
    this.lastSig = "";
    this.callView = null;
    this.call = null;
    this.panelEl.classList.add("hidden");
    this.updateToolbar();
    this.onChange?.();
  }

  render(state) {
    if (!this.nodeId) return;
    this.state = state;
    if (this.nodeId.startsWith("session:")) {
      const session = sessionOf(state, this.nodeId);
      if (!session) {
        this.close();
        return;
      }
      this.renderSession(state, session);
      this.updateToolbar();
    } else if (this.nodeId.startsWith("call:")) {
      const callId = this.nodeId.slice("call:".length);
      const call = state.calls.get(callId);
      if (!call) {
        this.close();
        return;
      }
      this.renderCall(state, call);
      this.updateToolbar();
    } else if (this.nodeId.startsWith("process:")) {
      const processId = this.nodeId.slice("process:".length);
      const records = Array.isArray(state.processes) ? state.processes : [];
      const proc = records.find((entry) => entry && entry.id === processId);
      if (!proc) {
        this.close();
        return;
      }
      this.renderProcess(state, proc);
      this.updateToolbar();
    } else {
      this.updateToolbar();
    }
  }

  renderSession(state, session) {
    const helpers = getSessionHelpers(state, session.key);
    const status = effectiveSessionStatus(session, helpers);
    const programs = processesOfNode(state, sessionNodeId(session.key));
    const sig = [
      "s",
      session.key,
      status,
      session.model || "",
      session.effort || "",
      session.folder || "",
      session.turn,
      session.prompt || "",
      reviewLabel(session.review),
      programsSig(programs),
      // Not their live output: rebuilding the list several times a second would swallow clicks.
      ...helpers.map((h) => [h.id, formatCallTitle(h), roleForCall(h), h.info.model, callStatus(h)].join(":")),
    ].join("|");
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.callView = null;
    this.call = null;

    this.roleEl.dataset.role = "architect";
    this.roleEl.textContent = `«${roleLabel("architect")}»`;
    this.titleEl.textContent = chatTitle(session);

    this.scrollEl.textContent = "";
    const grid = el("div", "insp-meta-grid");
    addMetaRow(grid, "Harness", session.title || harnessLabel(session.harness));
    addMetaRow(grid, "Model", session.model || "—");
    addMetaRow(grid, "Effort", session.effort || "—");
    addMetaRow(grid, "Folder", session.folder || "—");
    addMetaRow(grid, "Status", statusLabel(status));
    addMetaRow(grid, "Tasks", String(session.turn || 0));
    if (reviewLabel(session.review)) addMetaRow(grid, "Review", reviewLabel(session.review));
    this.scrollEl.appendChild(grid);

    if (session.prompt) {
      const sec = el("section", "insp-section");
      sec.appendChild(el("div", "insp-section-label", "Last prompt"));
      sec.appendChild(el("div", "insp-box", session.prompt));
      this.scrollEl.appendChild(sec);
    }

    if (programs.length > 0) {
      this.scrollEl.appendChild(this.linksSection(status === "closed" ? "Ran in this app" : "Runs in this program", programLinks(programs)));
    }
    this.scrollEl.appendChild(this.linksSection(`Helpers (${helpers.length})`, helpers.map((h) => ({
      id: callNodeId(h.id),
      title: formatCallTitle(h),
      detail: `«${roleLabel(roleForCall(h))}»${h.info.model ? " · " + h.info.model : ""}`,
      status: statusLabel(callStatus(h)),
    })), "No helper calls yet."));
    this.updateJumpBtn();
  }

  /** A section with one button per card; a click opens that card. */
  linksSection(label, links, emptyText = "") {
    const section = el("section", "insp-section");
    section.appendChild(el("div", "insp-section-label", label));
    if (links.length === 0) {
      section.appendChild(el("div", "insp-box", emptyText));
    } else {
      const list = el("div", "helper-link-list");
      for (const link of links) {
        const btn = el("button", "helper-link");
        btn.type = "button";
        const main = el("div", "helper-link-main");
        main.appendChild(el("div", "helper-link-title", link.title));
        main.appendChild(el("div", "helper-link-role", link.detail));
        btn.appendChild(main);
        btn.appendChild(el("div", "helper-link-status", link.status));
        btn.addEventListener("click", () => {
          if (this.onSelectNode) this.onSelectNode(link.id);
        });
        list.appendChild(btn);
      }
      section.appendChild(list);
    }
    return section;
  }

  /** The chats and helpers a process runs, as links to their cards. */
  processLinks(state, proc) {
    const nodes = new Map(getVisibleTrees(state, "all").flatMap((tree) => tree.nodes).map((node) => [node.id, node]));
    return processLinkIds(proc).filter((id) => nodes.has(id)).map((id) => {
      const node = nodes.get(id);
      return {
        id,
        title: node.title,
        detail: [`«${roleLabel(node.role)}»`, node.kind === "session" ? node.folder : node.model].filter(Boolean).join(" · "),
        status: node.statusText,
      };
    });
  }

  /** An AI program: no prompt, steps, or call controls. */
  renderProcess(state, proc) {
    const links = this.processLinks(state, proc);
    const sig = [
      "p",
      proc.id,
      proc.harness || "",
      proc.name || "",
      proc.pid ?? "",
      proc.source || "",
      proc.status || "",
      proc.description || "",
      proc.lastSeenAt ?? "",
      ...links.map((link) => [link.id, link.title, link.detail, link.status].join(":")),
    ].join("|");
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.callView = null;
    this.call = null;
    this.stickToBottom = true;

    this.roleEl.dataset.role = "process";
    this.roleEl.textContent = `«${roleLabel("process")}»`;
    this.titleEl.textContent = processDisplayName(proc);
    this.scrollEl.textContent = "";

    const grid = el("div", "insp-meta-grid");
    addMetaRow(grid, "Provenance", processSourceLabel(proc.source));
    addMetaRow(grid, "PID", processPidLabel(proc.pid));
    addMetaRow(grid, "Status", processStatusLabel(proc.status));
    if (Number.isFinite(proc.lastSeenAt) && proc.lastSeenAt > 0) {
      let seen;
      try {
        seen = new Date(proc.lastSeenAt).toLocaleString();
      } catch {
        seen = String(proc.lastSeenAt);
      }
      addMetaRow(grid, "Last seen", seen);
    }
    this.scrollEl.appendChild(grid);

    const descriptionSec = el("section", "insp-section");
    descriptionSec.appendChild(el("div", "insp-section-label", "Description"));
    const description = processDescription(proc);
    const box = el("div", "insp-box", description);
    box.title = description;
    descriptionSec.appendChild(box);
    this.scrollEl.appendChild(descriptionSec);
    if (links.length > 0) this.scrollEl.appendChild(this.linksSection("Runs these cards", links));
    this.updateJumpBtn();
  }

  /** The fixed parts of a call's panel. Later changes only touch what changed, so selections and clicks survive. */
  buildCallView(call) {
    this.scrollEl.textContent = "";
    this.stepFilterText = "";
    this.stepKindFilter = "all";
    this.thinkingAllOpen = false;
    const grid = el("div", "insp-meta-grid");
    const meta = {};
    for (const label of ["Role", "Status", "Model", "Effort", "Access", "Asked by", "Folder", "Elapsed"]) {
      meta[label] = addMetaRow(grid, label, "—");
    }
    const programs = el("div");
    const prompt = el("section", "insp-section hidden");
    const promptHead = prompt.appendChild(el("div", "insp-section-head"));
    promptHead.appendChild(el("div", "insp-section-label", "Prompt"));
    const promptCopyBtn = promptHead.appendChild(el("button", "copy-btn", "Copy"));
    promptCopyBtn.type = "button";
    bindCopyButton(promptCopyBtn, () => this.call?.info?.prompt || "");
    const promptBox = prompt.appendChild(el("div", "insp-box"));
    const steps = el("section", "insp-section");
    const stepsLabel = steps.appendChild(el("div", "insp-section-label"));
    const filterBar = el("div", "step-filter-bar");
    const filterInput = document.createElement("input");
    filterInput.type = "search";
    filterInput.className = "step-filter-input";
    filterInput.placeholder = "Filter steps…";
    filterInput.setAttribute("aria-label", "Filter steps");
    filterInput.value = this.stepFilterText;
    filterInput.addEventListener("input", () => {
      this.stepFilterText = filterInput.value;
      this.applyStepFilter();
    });
    const kindPills = el("div", "step-kind-pills");
    kindPills.setAttribute("role", "group");
    kindPills.setAttribute("aria-label", "Filter step kind");
    const kindButtons = new Map();
    for (const [kind, label] of [["all", "All"], ["tool", "Tools"], ["thinking", "Thinking"], ["error", "Errors"]]) {
      const pill = el("button", "step-kind-btn" + (this.stepKindFilter === kind ? " is-active" : ""), label);
      pill.type = "button";
      pill.dataset.stepKind = kind;
      pill.setAttribute("aria-pressed", this.stepKindFilter === kind ? "true" : "false");
      pill.addEventListener("click", () => {
        this.stepKindFilter = kind;
        for (const [otherKind, otherButton] of kindButtons) {
          const active = otherKind === kind;
          otherButton.classList.toggle("is-active", active);
          otherButton.setAttribute("aria-pressed", active ? "true" : "false");
        }
        this.applyStepFilter();
      });
      kindButtons.set(kind, pill);
      kindPills.appendChild(pill);
    }
    const thinkingToggle = el("button", "step-thinking-toggle", "Expand thinking");
    thinkingToggle.type = "button";
    thinkingToggle.addEventListener("click", () => this.toggleAllThinking());
    filterBar.append(filterInput, kindPills, thinkingToggle);
    steps.appendChild(filterBar);
    const stepsEmpty = steps.appendChild(el("div", "insp-box"));
    const stepsList = steps.appendChild(el("div", "insp-steps"));
    const result = el("section", "insp-section hidden");
    this.scrollEl.append(grid, programs, prompt, steps, result);
    this.callView = {
      id: call.id,
      meta,
      programs,
      programsSig: "",
      prompt,
      promptBox,
      promptCopyBtn,
      stepsLabel,
      filterBar,
      filterInput,
      kindButtons,
      thinkingToggle,
      stepsEmpty,
      stepsList,
      result,
      stepEls: new Map(),
      endRev: -1,
    };
  }

  /** The program of a helper comes and goes without a change to its call. */
  renderCallPrograms(state, call) {
    const programs = processesOfNode(state, callNodeId(call.id));
    const sig = programsSig(programs);
    if (sig === this.callView.programsSig) return;
    this.callView.programsSig = sig;
    this.callView.programs.textContent = "";
    if (programs.length > 0) this.callView.programs.appendChild(this.linksSection("Runs in this program", programLinks(programs)));
  }

  renderCall(state, call) {
    const isNew = this.callView?.id !== call.id;
    if (isNew) this.buildCallView(call);
    this.renderCallPrograms(state, call);
    if (!isNew && this.call === call && this.lastSig === String(call.rev)) return; // after a reconnect it is another object
    this.lastSig = String(call.rev);
    const view = this.callView;
    const status = callStatus(call);
    const role = roleForCall(call);

    this.roleEl.dataset.role = role;
    setText(this.roleEl, `«${roleLabel(role)}»`);
    setText(this.titleEl, formatCallTitle(call));
    setText(view.meta.Role, roleLabel(role));
    setText(view.meta.Status, statusLabel(status));
    setText(view.meta.Model, call.info.model || "—");
    setText(view.meta.Effort, call.info.effort || "—");
    setText(view.meta.Access, accessLabel(call.info.readOnly) || "—");
    setText(view.meta["Asked by"], call.info.caller ? harnessLabel(call.info.caller) : "—");
    setText(view.meta.Folder, call.info.folder || "—");
    this.call = call;
    this.tick();

    view.prompt.classList.toggle("hidden", !call.info.prompt);
    setText(view.promptBox, call.info.prompt || "");
    this.renderSteps(call);
    if (view.endRev !== call.endRev) {
      view.endRev = call.endRev;
      this.renderResult(call, status);
    }

    if (this.stickToBottom) this.scrollEl.scrollTop = this.scrollEl.scrollHeight;
    this.updateJumpBtn();
  }

  /** Keeps the elapsed time of an open, running call current. */
  tick() {
    if (!this.callView || !this.call) return;
    setText(this.callView.meta.Elapsed, formatElapsed(this.call.info.started, this.call.end?.at));
  }

  renderSteps(call) {
    const view = this.callView;
    const items = hasHiddenLastText(call) ? call.items.slice(0, -1) : call.items;

    const current = new Set(items.map((item) => item.key));
    for (const [key, step] of view.stepEls) {
      if (current.has(key)) continue;
      step.node.remove();
      view.stepEls.delete(key);
    }
    items.forEach((item, index) => {
      // A finished call has no running step, even when its last message never said so.
      const toolState = item.state === "running" && call.end ? "done" : (item.state || "done");
      const drawn = [item.kind, item.kind === "tool" ? toolState : "", item.text, item.detail].join("\n");
      const step = view.stepEls.get(item.key);
      if (step?.drawn === drawn) {
        step.item = item;
        step.toolState = toolState;
        return;
      }
      if (step?.body && step.kind === item.kind) {
        setText(step.body, item.text);
        step.drawn = drawn;
        step.item = item;
        step.toolState = toolState;
        return;
      }
      const made = { ...this.buildStep(call, item, toolState), kind: item.kind, drawn, item, toolState };
      if (step) step.node.replaceWith(made.node);
      else view.stepsList.insertBefore(made.node, view.stepsList.children[index] ?? null);
      view.stepEls.set(item.key, made);
    });
    this.applyStepFilter(call);
    this.updateThinkingToggle();
  }

  isThinkingOpen(key) {
    if (this.thinkingOpen.has(key)) return Boolean(this.thinkingOpen.get(key));
    return this.thinkingAllOpen;
  }

  updateThinkingToggle() {
    const toggle = this.callView?.thinkingToggle;
    if (!toggle) return;
    const call = this.call;
    const thinkingItems = call ? call.items.filter((item) => item.kind === "thinking") : [];
    const allOpen = thinkingItems.length > 0
      && thinkingItems.every((item) => this.isThinkingOpen(`${call.id}:${item.key}`));
    toggle.disabled = thinkingItems.length === 0;
    setText(toggle, allOpen ? "Collapse thinking" : "Expand thinking");
    toggle.title = allOpen ? "Collapse all thinking steps" : "Expand all thinking steps";
    toggle.setAttribute("aria-pressed", allOpen ? "true" : "false");
  }

  toggleAllThinking() {
    const call = this.call;
    if (!call) return;
    const thinkingItems = call.items.filter((item) => item.kind === "thinking");
    if (thinkingItems.length === 0) return;
    const allOpen = thinkingItems.every((item) => this.isThinkingOpen(`${call.id}:${item.key}`));
    const next = !allOpen;
    this.thinkingAllOpen = next;
    for (const item of call.items) {
      if (item.kind === "thinking") this.thinkingOpen.set(`${call.id}:${item.key}`, next);
    }
    if (this.callView) {
      for (const step of this.callView.stepEls.values()) {
        if (step.showThinking) step.showThinking();
      }
    }
    this.updateThinkingToggle();
  }

  applyStepFilter(call = this.call) {
    const view = this.callView;
    if (!view) return;
    const items = call ? (hasHiddenLastText(call) ? call.items.slice(0, -1) : call.items) : [];
    const filterText = this.stepFilterText.trim().toLowerCase();
    const kind = this.stepKindFilter;
    const active = filterText !== "" || kind !== "all";
    let visible = 0;
    for (const step of view.stepEls.values()) {
      const matches = !active || (step.item ? stepMatchesFilter(step.item, step.toolState, filterText, kind) : true);
      step.node.classList.toggle("hidden", active && !matches);
      if (matches) visible += 1;
    }
    const total = items.length;
    if (total === 0) {
      view.stepsEmpty.classList.remove("hidden");
      setText(view.stepsEmpty, call?.end ? "No steps recorded." : "Waiting for steps…");
    } else if (visible === 0) {
      view.stepsEmpty.classList.remove("hidden");
      setText(view.stepsEmpty, "No steps match the filter.");
    } else {
      view.stepsEmpty.classList.add("hidden");
    }
    setText(view.stepsLabel, active ? `Steps (${visible} of ${total})` : `Steps (${total})`);
  }

  /** One step. `body` is set for kinds whose text grows in place. */
  buildStep(call, item, toolState) {
    if (item.kind === "thinking") {
      const key = `${call.id}:${item.key}`;
      const node = el("div", "step-thinking");
      const button = node.appendChild(el("button", "step-fold-btn"));
      const body = node.appendChild(el("div", "step-thinking-body", item.text));
      button.type = "button";
      const show = () => {
        const isOpen = this.isThinkingOpen(key);
        button.setAttribute("aria-expanded", String(isOpen));
        button.textContent = isOpen ? "▾ Thinking" : "▸ Thinking";
        body.classList.toggle("hidden", !isOpen);
      };
      button.addEventListener("click", () => {
        this.thinkingOpen.set(key, !this.isThinkingOpen(key));
        show();
        this.updateThinkingToggle();
      });
      show();
      return { node, body, showThinking: show };
    }
    if (item.kind === "tool") {
      const node = el("div", toolState === "failed" ? "step-tool is-failed" : "step-tool");
      const line = node.appendChild(el("div", "step-tool-line"));
      line.appendChild(el("span", "", item.text || "(tool)"));
      line.appendChild(el("span", "step-tool-state", toolState));
      if (item.detail) node.appendChild(el("div", "step-tool-detail", item.detail));
      return { node };
    }
    if (item.kind === "error") {
      return { node: el("div", "step-error", item.detail ? `${item.text}\n${item.detail}` : item.text) };
    }
    const node = el("div", "step-text", item.text);
    return { node, body: node };
  }

  renderResult(call, status) {
    const { result } = this.callView;
    result.textContent = "";
    const failed = Boolean(call.end) && (Boolean(call.end.error) || call.end.status !== "done");
    result.classList.toggle("hidden", !call.end?.answer && !failed);
    if (call.end?.answer) {
      const head = result.appendChild(el("div", "insp-section-head"));
      head.appendChild(el("div", "insp-section-label", "Answer"));
      const copyBtn = head.appendChild(el("button", "copy-btn", "Copy"));
      copyBtn.type = "button";
      const { answer } = call.end;
      bindCopyButton(copyBtn, () => call.end?.answer ?? answer);
      result.appendChild(el("div", "insp-box is-answer", answer));
    } else if (failed) {
      result.appendChild(el("div", "insp-section-label", statusLabel(status)));
      result.appendChild(el("div", "insp-box is-error", call.end.error || `Call ${statusLabel(status)}.`));
    }
  }
}
