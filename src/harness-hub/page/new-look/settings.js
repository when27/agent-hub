// The Settings page of the new look. What it says and offers comes from settings-model.js; this file draws it and
// keeps unchanged elements in place, because render() can be called many times a second.
import { List, makeButton } from "./controls.js";
import { settingSections, updateRows, UPDATES_TITLE } from "./settings-model.js";
import { applyUpdateProgress, byId, make, makeIcon, makeUpdateProgress, progressLabel } from "./sidebar.js";

const STATUS_ICONS = Object.freeze({ working: "working", warning: "failed", done: "check" });

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/** The state line of a row: the text sits in a stable span, while colour and icon follow `state`. */
function makeStatus() {
  const status = make("p", "setting-status");
  status.setAttribute("role", "status");
  const text = make("span");
  status.append(text);
  return { status, text, state: null };
}

function setStatus(entry, state, text) {
  if (entry.state !== state) {
    entry.state = state;
    entry.status.dataset.state = state;
    const icon = STATUS_ICONS[state];
    entry.status.replaceChildren(...(icon ? [makeIcon(icon)] : []), entry.text);
  }
  setText(entry.text, text);
}

function setButton(entry, model) {
  setText(entry.word, model.text);
  entry.button.disabled = Boolean(model.isOff);
}

export class SettingsPage {
  constructor({ onSave, onCheck, onUpdate, onRestart }) {
    this.onCheck = onCheck;
    this.onUpdate = onUpdate;
    this.onRestart = onRestart;
    this.onSave = (values) => {
      this.drawn = ""; // show a choice at once, even when it cannot be saved
      onSave?.(values);
    };
    this.root = byId("settings-page");
    this.body = make("div", "page-body settings-body");
    this.root.append(this.body);
    this.entries = new Map();
    this.lists = [];
    this.builtCanPin = null;
    this.drawn = "";
    this.facts = null;
    this.onLeaveList = () => this.render(this.facts);
  }

  render(facts = {}) {
    this.facts = facts;
    if (this.lists.some((list) => list.isInUse)) return; // catch up when the list is left
    const { settings = {}, canPin = false, version = "", update = null, updateProgress = null, agentApps = "", busy = "" } = facts;
    const sections = settingSections(canPin);
    const updates = updateRows({ update, version, agentApps, busy });
    const values = sections.flatMap((section) => section.rows.map((row) => [row.key, settings[row.key] ?? null]));
    const drawing = JSON.stringify([canPin, values, updates, updateProgress]);
    if (drawing === this.drawn) return;
    this.drawn = drawing;
    if (this.builtCanPin !== canPin) this.build(sections, updates, canPin);
    for (const section of sections) for (const row of section.rows) this.showRow(row, settings[row.key]);
    this.showUpdates(updates, updateProgress);
  }

  build(sections, updates, canPin) {
    this.builtCanPin = canPin;
    this.entries = new Map();
    this.lists = [];
    this.body.replaceChildren();
    for (const section of sections) {
      this.addHead(section.title);
      for (const row of section.rows) this.addSettingRow(row);
    }
    this.addHead(UPDATES_TITLE);
    this.addUpdateRows(updates);
  }

  addHead(title) {
    const head = make("div", "section-head");
    head.append(make("h2", "", title));
    this.body.append(head);
  }

  addSettingRow(row) {
    const el = make("div", "setting");
    const text = make("div", "setting-text");
    const hintId = `setting-${row.key}-hint`;
    const hint = make("p", "setting-hint", row.hint);
    hint.id = hintId;
    const control = make("div", "setting-control");
    if (row.options) {
      const label = make("span", "setting-label", row.label);
      const list = new List("", row.label, (value) => this.onSave({ [row.key]: value }), this.onLeaveList);
      list.select.setAttribute("aria-describedby", hintId);
      control.append(list.el);
      this.lists.push(list);
      this.entries.set(row.key, { list });
      text.append(label, hint);
    } else {
      const label = make("label", "setting-label", row.label);
      label.id = `setting-${row.key}-label`;
      const input = make("input", "on-off");
      input.type = "checkbox";
      input.id = `setting-${row.key}`;
      input.setAttribute("role", "switch");
      input.setAttribute("aria-labelledby", label.id);
      input.setAttribute("aria-describedby", hintId);
      label.setAttribute("for", input.id);
      input.addEventListener("change", () => this.onSave({ [row.key]: input.checked }));
      control.append(input);
      this.entries.set(row.key, { input });
      text.append(label, hint);
    }
    el.append(text, control);
    this.body.append(el);
  }

  showRow(row, value) {
    const entry = this.entries.get(row.key);
    if (row.options) entry.list.show(row.options, value ?? "");
    else entry.input.checked = Boolean(value);
  }

  makeRow(labelText, hintText) {
    const el = make("div", "setting");
    const text = make("div", "setting-text");
    const label = make("span", "setting-label", labelText);
    const hint = make("p", "setting-hint", hintText);
    text.append(label, hint);
    el.append(text);
    return { el, text, label, hint };
  }

  addUpdateRows(updates) {
    const hubRow = this.makeRow(updates.agentHub.label, updates.agentHub.hint);
    const hubStatus = makeStatus();
    hubRow.text.append(hubStatus.status);
    const control = make("div", "setting-control");
    const checkButton = makeButton("is-plain", "refresh", updates.agentHub.check.text);
    checkButton.addEventListener("click", () => this.onCheck?.());
    control.append(checkButton);
    hubRow.el.append(control);
    this.hub = {
      ...hubStatus,
      label: hubRow.label,
      hint: hubRow.hint,
      control,
      check: { button: checkButton, word: checkButton.querySelector("span") },
      update: null,
      progress: null,
    };

    const appsRow = this.makeRow(updates.agentApps.label, updates.agentApps.hint);
    const appsStatus = makeStatus();
    appsRow.text.append(appsStatus.status);
    this.apps = { ...appsStatus, label: appsRow.label, hint: appsRow.hint };

    const restartRow = this.makeRow(updates.restart.label, updates.restart.hint);
    const restartControl = make("div", "setting-control");
    const restartButton = makeButton("is-plain", "refresh", updates.restart.button.text);
    restartButton.addEventListener("click", () => this.onRestart?.());
    restartControl.append(restartButton);
    restartRow.el.append(restartControl);
    this.restart = {
      label: restartRow.label,
      hint: restartRow.hint,
      button: restartButton,
      word: restartButton.querySelector("span"),
    };

    this.body.append(hubRow.el, appsRow.el, restartRow.el);
  }

  showUpdates(updates, updateProgress = null) {
    const { agentHub, agentApps, restart } = updates;
    const liveStatus = updateProgress ? progressLabel(updateProgress) : agentHub.status;
    setText(this.hub.label, agentHub.label);
    setText(this.hub.hint, agentHub.hint);
    setStatus(this.hub, updateProgress ? "working" : agentHub.state, liveStatus);
    setButton(this.hub.check, agentHub.check);
    if (updateProgress) {
      if (this.hub.update && this.hub.control.contains(this.hub.update.button)) {
        this.hub.update.button.remove();
      }
      if (!this.hub.progress) this.hub.progress = makeUpdateProgress();
      if (!this.hub.control.contains(this.hub.progress.el)) {
        this.hub.control.insertBefore(this.hub.progress.el, this.hub.check.button);
      }
      applyUpdateProgress(this.hub.progress, updateProgress);
    } else {
      if (this.hub.progress && this.hub.control.contains(this.hub.progress.el)) {
        this.hub.progress.el.remove();
      }
      if (agentHub.update) {
        if (!this.hub.update) {
          const button = makeButton("is-main", "update", agentHub.update.text);
          button.addEventListener("click", () => this.onUpdate?.());
          this.hub.update = { button, word: button.querySelector("span") };
        }
        if (!this.hub.control.contains(this.hub.update.button)) {
          this.hub.control.insertBefore(this.hub.update.button, this.hub.check.button);
        }
        setButton(this.hub.update, agentHub.update);
      } else if (this.hub.update && this.hub.control.contains(this.hub.update.button)) {
        this.hub.update.button.remove();
      }
    }
    setText(this.apps.label, agentApps.label);
    setText(this.apps.hint, agentApps.hint);
    setStatus(this.apps, "", agentApps.status);
    setText(this.restart.label, restart.label);
    setText(this.restart.hint, restart.hint);
    setButton(this.restart, restart.button);
  }
}
