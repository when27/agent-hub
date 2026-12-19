// Right-hand inspector panel for either an architect session or a helper call.
// Strictly uses textContent / DOM nodes; follows live output unless the user scrolled up.
import {
  accessLabel,
  callNodeId,
  callStatus,
  effectiveSessionStatus,
  formatCallTitle,
  formatElapsed,
  getSessionHelpers,
  getVisibleTrees,
  harnessLabel,
  hasHiddenLastText,
  roleForCall,
  statusLabel,
} from "./model.js";

const STICK_BOTTOM_PX = 40;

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

export class InspectorController {
  constructor({ panelEl, roleEl, titleEl, scrollEl, jumpBtn, closeBtn, onSelectNode }) {
    this.panelEl = panelEl;
    this.roleEl = roleEl;
    this.titleEl = titleEl;
    this.scrollEl = scrollEl;
    this.jumpBtn = jumpBtn;
    this.closeBtn = closeBtn;
    this.onSelectNode = onSelectNode;

    this.nodeId = null;
    this.stickToBottom = true;
    this.thinkingOpen = new Map();
    this.lastSig = "";
    this.call = null;
    this.callView = null;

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
  }

  close() {
    this.nodeId = null;
    this.lastSig = "";
    this.callView = null;
    this.panelEl.classList.add("hidden");
  }

  render(state) {
    if (!this.nodeId) return;
    if (this.nodeId.startsWith("session:")) {
      const sessionKey = this.nodeId.slice("session:".length);
      // Calls without a known chat hang below a node that only the tree knows.
      const session = state.sessions.get(sessionKey)
        ?? getVisibleTrees(state, "all").find((tree) => tree.key === sessionKey)?.session;
      if (!session) {
        this.close();
        return;
      }
      this.renderSession(state, session);
    } else if (this.nodeId.startsWith("call:")) {
      const callId = this.nodeId.slice("call:".length);
      const call = state.calls.get(callId);
      if (!call) {
        this.close();
        return;
      }
      this.renderCall(call);
    }
  }

  renderSession(state, session) {
    const helpers = getSessionHelpers(state, session.key);
    const status = effectiveSessionStatus(session, helpers);
    const sig = [
      "s",
      session.key,
      status,
      session.model || "",
      session.effort || "",
      session.folder || "",
      session.turn,
      session.prompt || "",
      // Not their live output: rebuilding the list several times a second would swallow clicks.
      ...helpers.map((h) => [h.id, formatCallTitle(h), roleForCall(h), h.info.model, callStatus(h)].join(":")),
    ].join("|");
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.callView = null;

    this.roleEl.dataset.role = "architect";
    this.roleEl.textContent = "«architect»";
    this.titleEl.textContent = "The Architect";

    this.scrollEl.textContent = "";
    const grid = el("div", "insp-meta-grid");
    addMetaRow(grid, "Harness", session.title || harnessLabel(session.harness));
    addMetaRow(grid, "Model", session.model || "—");
    addMetaRow(grid, "Effort", session.effort || "—");
    addMetaRow(grid, "Folder", session.folder || "—");
    addMetaRow(grid, "Status", statusLabel(status));
    addMetaRow(grid, "Tasks", String(session.turn || 0));
    this.scrollEl.appendChild(grid);

    if (session.prompt) {
      const sec = el("section", "insp-section");
      sec.appendChild(el("div", "insp-section-label", "Last prompt"));
      sec.appendChild(el("div", "insp-box", session.prompt));
      this.scrollEl.appendChild(sec);
    }

    const listSec = el("section", "insp-section");
    listSec.appendChild(el("div", "insp-section-label", `Helpers (${helpers.length})`));
    if (helpers.length === 0) {
      listSec.appendChild(el("div", "insp-box", "No helper calls yet."));
    } else {
      const list = el("div", "helper-link-list");
      for (const h of helpers) {
        const btn = el("button", "helper-link");
        btn.type = "button";
        const main = el("div", "helper-link-main");
        main.appendChild(el("div", "helper-link-title", formatCallTitle(h)));
        main.appendChild(el("div", "helper-link-role", `«${roleForCall(h)}»${h.info.model ? " · " + h.info.model : ""}`));
        const st = el("div", "helper-link-status", statusLabel(callStatus(h)));
        btn.appendChild(main);
        btn.appendChild(st);
        btn.addEventListener("click", () => {
          if (this.onSelectNode) this.onSelectNode(callNodeId(h.id));
        });
        list.appendChild(btn);
      }
      listSec.appendChild(list);
    }
    this.scrollEl.appendChild(listSec);
    this.updateJumpBtn();
  }

  /** The fixed parts of a call's panel. Later changes only touch what changed, so selections and clicks survive. */
  buildCallView(call) {
    this.scrollEl.textContent = "";
    const grid = el("div", "insp-meta-grid");
    const meta = {};
    for (const label of ["Role", "Status", "Model", "Effort", "Access", "Asked by", "Folder", "Elapsed"]) {
      meta[label] = addMetaRow(grid, label, "—");
    }
    const prompt = el("section", "insp-section hidden");
    prompt.appendChild(el("div", "insp-section-label", "Prompt"));
    const promptBox = prompt.appendChild(el("div", "insp-box"));
    const steps = el("section", "insp-section");
    const stepsLabel = steps.appendChild(el("div", "insp-section-label"));
    const stepsEmpty = steps.appendChild(el("div", "insp-box"));
    const stepsList = steps.appendChild(el("div", "insp-steps"));
    const result = el("section", "insp-section hidden");
    this.scrollEl.append(grid, prompt, steps, result);
    this.callView = {
      id: call.id, meta, prompt, promptBox, stepsLabel, stepsEmpty, stepsList, result, stepEls: new Map(), endRev: -1,
    };
  }

  renderCall(call) {
    if (this.callView?.id !== call.id) this.buildCallView(call);
    else if (this.call === call && this.lastSig === String(call.rev)) return; // after a reconnect it is another object
    this.lastSig = String(call.rev);
    const view = this.callView;
    const status = callStatus(call);
    const role = roleForCall(call);

    this.roleEl.dataset.role = role;
    setText(this.roleEl, `«${role}»`);
    setText(this.titleEl, formatCallTitle(call));
    setText(view.meta.Role, role);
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
    setText(view.stepsLabel, `Steps (${call.items.length})`);
    view.stepsEmpty.classList.toggle("hidden", items.length > 0);
    setText(view.stepsEmpty, call.end ? "No steps recorded." : "Waiting for steps…");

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
      if (step?.drawn === drawn) return;
      if (step?.body && step.kind === item.kind) {
        setText(step.body, item.text);
        step.drawn = drawn;
        return;
      }
      const made = { ...this.buildStep(call, item, toolState), kind: item.kind, drawn };
      if (step) step.node.replaceWith(made.node);
      else view.stepsList.insertBefore(made.node, view.stepsList.children[index] ?? null);
      view.stepEls.set(item.key, made);
    });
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
        const isOpen = Boolean(this.thinkingOpen.get(key));
        button.setAttribute("aria-expanded", String(isOpen));
        button.textContent = isOpen ? "▾ Thinking" : "▸ Thinking";
        body.classList.toggle("hidden", !isOpen);
      };
      button.addEventListener("click", () => {
        this.thinkingOpen.set(key, !this.thinkingOpen.get(key));
        show();
      });
      show();
      return { node, body };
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
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(answer);
          copyBtn.textContent = "Copied";
        } catch {
          copyBtn.textContent = "Failed";
        }
        setTimeout(() => { copyBtn.textContent = "Copy"; }, 1200);
      });
      result.appendChild(el("div", "insp-box is-answer", answer));
    } else if (failed) {
      result.appendChild(el("div", "insp-section-label", statusLabel(status)));
      result.appendChild(el("div", "insp-box is-error", call.end.error || `Call ${statusLabel(status)}.`));
    }
  }
}
