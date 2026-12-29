// The Presets & Pipeline page of the new look: four teams to choose from, who does what with which model, and how far a
// run of High is. What it says comes from presets-model.js. It changes nothing itself: `onPreset`, `onSave` and the
// others do.
import { ContextMenu } from "../menu.js";
import { isTemplateInUse, pipelineRunKey, ROLE_OVERRIDE_SETTINGS } from "../model.js";
import { normalizeLocks } from "../views.js";
import { List, makeButton } from "./controls.js";
import { CHOOSE_MS, move, turnMs } from "./motion.js";
import {
  buildCustomModelOverride,
  changedCount,
  chooseEffort,
  chooseModel,
  CUSTOM_AGENTS,
  CUSTOM_EFFORTS,
  defaultAgentForRole,
  filterModelGroups,
  inferAgentForModel,
  modelCatalog,
  modelChoice,
  modelsNote,
  pipelineSteps,
  portablePresetJson,
  PRESET_TEXTS,
  presetTeam,
  providerForChoice,
  reviewState,
  runNote,
  tableTitles,
  teamSentence,
  teamTable,
} from "./presets-model.js";
import { makeProviderIcon, providerForModel, syncProviderIcon } from "./provider-icons.js";
import { byId, fillCrewBadge, make, makeBadge, makeIcon } from "./sidebar.js";

const STEP_WORDS = { done: "Done", working: "Working", failed: "Failed", waiting: "Not yet" };
const EDGE_GAP_PX = 8;
let pickerCounter = 0;

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/** A part of the page that screen readers see as a table, laid out in rows that can break in a narrow window. */
function makeCell(role, className, text) {
  const cell = make("div", className, text);
  cell.setAttribute("role", role);
  return cell;
}

/** Who does a job: a list of models, and once one is chosen, its effort and the way back to the default. */
class ModelChoice {
  constructor([key, label], onSave, onLeave) {
    this.key = key;
    this.el = make("div", "model-choice");
    const save = (value) => onSave({ [key]: value });
    this.models = new ModelPicker({
      key,
      label,
      onPick: (value) => save(chooseModel(key, value, this.settings, this.catalog)),
      onCustom: (override) => save(override),
      onLeave,
    });
    this.efforts = new List("is-effort", `${label}: effort`, (value) => save(chooseEffort(key, value, this.settings)), onLeave);
    this.reset = makeButton("is-icon", "reset");
    this.reset.title = "Back to the default";
    this.reset.setAttribute("aria-label", `${label}: back to the default`);
    this.reset.addEventListener("click", () => {
      this.models.button.focus(); // this button goes away
      save(null);
    });
    this.el.append(this.models.el, this.efforts.el, this.reset);
  }

  show(presetId, settings, catalog) {
    this.settings = settings;
    this.catalog = catalog;
    const choice = modelChoice(presetId, this.key, settings, catalog);
    this.models.show(choice, { presetId, settings, catalog });
    const efforts = choice.unknown
      ? [
        { value: "", text: "Default" },
        ...CUSTOM_EFFORTS.map((level) => ({ value: level, text: level })),
        ...(choice.effort && !CUSTOM_EFFORTS.includes(choice.effort)
          ? [{ value: choice.effort, text: choice.effort }]
          : []),
      ]
      : choice.efforts;
    this.efforts.show(efforts, choice.effort);
    this.efforts.el.classList.toggle("hidden", efforts.length === 0);
    this.reset.classList.toggle("hidden", choice.value === "");
  }
}

/** A model list that opens a searchable popover, offers custom model IDs and shows provider brand icons. */
class ModelPicker {
  constructor({ key, label, onPick, onCustom, onLeave }) {
    Object.assign(this, { key, label, onPick, onCustom, onLeave });
    this.instance = ++pickerCounter;
    this.el = make("div", "list is-model model-picker");
    this.button = make("button", "button model-picker-trigger");
    this.button.type = "button";
    this.button.setAttribute("aria-label", `${label}: model`);
    this.button.setAttribute("aria-haspopup", "listbox");
    this.button.setAttribute("aria-expanded", "false");
    this.iconSlot = make("span", "model-picker-icon");
    this.textEl = make("span", "model-picker-text");
    this.customBadge = make("span", "model-custom-badge", "Custom");
    this.button.append(this.iconSlot, this.textEl, this.customBadge, makeIcon("caret-down"));
    this.el.append(this.button);
    this.isInUse = false;
    this.popover = null;
    this.listeners = null;
    this.options = [];
    this.query = "";
    this.selectedAgent = "";
    this.highlight = -1;
    this.choice = null;
    this.presetId = null;
    this.settings = {};
    this.catalog = null;
    this.button.addEventListener("click", () => {
      if (this.isInUse) this.close({ restoreFocus: true });
      else this.open();
    });
    this.button.addEventListener("keydown", (event) => {
      if (this.isInUse || !["ArrowDown", "Enter", " "].includes(event.key)) return;
      event.preventDefault();
      this.open();
    });
  }

  show(choice, { presetId, settings, catalog }) {
    this.choice = choice;
    this.presetId = presetId;
    this.settings = settings;
    this.catalog = catalog;
    const { text, provider, isCustom } = this.describe(choice);
    setText(this.textEl, text);
    syncProviderIcon(this.iconSlot, provider, 16);
    this.customBadge.classList.toggle("hidden", !isCustom);
    this.el.title = text;
  }

  describe(choice) {
    const saved = this.settings?.[this.key] ?? null;
    if (choice.unknown && choice.value === choice.unknown.value) {
      return {
        text: choice.unknown.text,
        provider: providerForModel(saved ?? { label: choice.unknown.text }),
        isCustom: true,
      };
    }
    if (choice.value) {
      for (const group of choice.groups) {
        const found = group.options.find((option) => option.value === choice.value);
        if (found) return { text: found.text, provider: found.provider, isCustom: false };
      }
    }
    return { text: choice.defaultText, provider: providerForModel({ label: choice.defaultText }), isCustom: false };
  }

  open() {
    if (this.isInUse) return;
    this.isInUse = true;
    this.query = "";
    this.selectedAgent = "";
    this.highlight = -1;
    this.button.setAttribute("aria-expanded", "true");
    const popover = make("div", "model-picker-popover");
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", `${this.label}: models`);
    const search = make("input", "model-picker-search");
    search.type = "search";
    search.placeholder = "Search or type a model ID…";
    search.setAttribute("aria-label", `${this.label}: search models`);
    search.setAttribute("autocomplete", "off");
    search.setAttribute("spellcheck", "false");
    search.addEventListener("input", () => {
      this.query = search.value;
      this.highlight = -1;
      this.renderContents();
    });
    search.addEventListener("keydown", (event) => this.onSearchKeyDown(event));
    const list = make("div", "model-picker-list");
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", `${this.label}: models`);
    const custom = make("div", "model-picker-custom hidden");
    popover.append(search, list, custom);
    Object.assign(this, { popover, search, listEl: list, customEl: custom });
    popover.addEventListener("keydown", (event) => this.onPopoverKeyDown(event));
    document.body.append(popover);
    this.renderContents();
    const place = this.button.getBoundingClientRect();
    const left = Math.max(EDGE_GAP_PX, Math.min(place.left, window.innerWidth - popover.offsetWidth - EDGE_GAP_PX));
    const top = Math.max(EDGE_GAP_PX, Math.min(place.bottom + 4, window.innerHeight - popover.offsetHeight - EDGE_GAP_PX));
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    this.listeners = new AbortController();
    const { signal } = this.listeners;
    const outside = (event) => {
      if (this.popover && !this.popover.contains(event.target) && !this.button.contains(event.target)) this.close();
    };
    document.addEventListener("pointerdown", outside, { capture: true, signal });
    window.addEventListener("blur", () => this.close(), { signal });
    window.addEventListener("resize", () => this.close(), { signal });
    search.focus({ preventScroll: true });
  }

  close({ restoreFocus = false } = {}) {
    if (!this.isInUse) return;
    this.listeners?.abort();
    this.listeners = null;
    this.popover?.remove();
    Object.assign(this, { popover: null, search: null, listEl: null, customEl: null, options: [], highlight: -1 });
    this.isInUse = false;
    this.button.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.button.focus({ preventScroll: true });
    this.onLeave?.();
  }

  choose(value) {
    this.close({ restoreFocus: true });
    this.onPick?.(value);
  }

  makeOption({ value, text, provider, isSelected, isCustom = false }) {
    const button = make("button", "model-picker-option");
    button.type = "button";
    button.setAttribute("id", `model-option-${this.instance}-${this.options.length}`);
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(isSelected));
    if (isCustom) button.classList.add("is-custom");
    button.append(makeProviderIcon(provider, { size: 15 }), make("span", "model-picker-option-text", text));
    if (isCustom) button.append(make("span", "model-custom-badge", "Custom"));
    button.addEventListener("click", () => this.choose(value));
    this.options.push({ value, button });
    return button;
  }

  renderContents() {
    if (!this.popover || !this.choice) return;
    const choice = this.choice;
    const query = this.query.trim().toLowerCase();
    const nodes = [];
    this.options = [];
    const add = (option) => nodes.push(this.makeOption(option));
    add({
      value: "",
      text: choice.defaultText,
      provider: providerForModel({ label: choice.defaultText }),
      isSelected: choice.value === "",
    });
    if (choice.unknown) {
      const text = `${choice.unknown.text} ${choice.unknown.value}`.toLowerCase();
      if (!query || text.includes(query)) {
        add({
          value: choice.unknown.value,
          text: choice.unknown.text,
          provider: providerForChoice(this.presetId, this.key, this.settings, this.catalog),
          isSelected: choice.value === choice.unknown.value,
          isCustom: true,
        });
      }
    }
    if (choice.hint) nodes.push(make("p", "model-picker-hint", choice.hint));
    const groups = filterModelGroups(choice.groups, this.query);
    for (const group of groups) {
      const label = make("div", "model-picker-group-label", group.label);
      label.setAttribute("role", "presentation");
      nodes.push(label);
      for (const option of group.options) {
        add({
          value: option.value,
          text: option.text,
          provider: option.provider,
          isSelected: option.value === choice.value,
        });
      }
    }
    if (this.query.trim() && groups.length === 0 && !choice.hint) {
      nodes.push(make("p", "model-picker-empty", "No saved model matches. Use the custom model below."));
    }
    this.listEl.replaceChildren(...nodes);
    this.updateActiveDescendant();
    this.renderCustom();
  }

  renderCustom() {
    if (!this.customEl) return;
    const query = this.query.trim();
    if (!query) {
      this.customEl.classList.add("hidden");
      this.customEl.replaceChildren();
      this.customResult = null;
      return;
    }
    this.customEl.classList.remove("hidden");
    const fallback = defaultAgentForRole(this.presetId, this.key, this.settings);
    const preview = buildCustomModelOverride(query, this.selectedAgent, fallback, this.choice?.effort ?? "");
    const agent = preview.ok ? preview.override.agent : (this.selectedAgent || inferAgentForModel(query, fallback));
    this.customResult = preview;
    const agents = make("div", "model-picker-agents");
    agents.setAttribute("role", "group");
    agents.setAttribute("aria-label", "Agent for the custom model");
    for (const chip of CUSTOM_AGENTS) {
      const button = make("button", "model-picker-agent");
      button.type = "button";
      button.setAttribute("aria-pressed", String(agent === chip.id));
      button.append(makeProviderIcon(chip.id, { size: 13 }), make("span", "", chip.label));
      button.addEventListener("click", () => {
        this.selectedAgent = chip.id;
        this.renderCustom();
        this.search?.focus({ preventScroll: true });
      });
      agents.append(button);
    }
    const use = make("button", "button is-main model-picker-use");
    use.type = "button";
    use.append(makeProviderIcon({ agent, model: query }, { size: 15 }), make("span", "", `Use custom model: ${query}`));
    use.disabled = !preview.ok;
    use.addEventListener("click", () => this.applyCustom());
    const error = make("p", "model-picker-error");
    error.setAttribute("role", "status");
    error.textContent = preview.ok ? "" : preview.error;
    error.classList.toggle("hidden", preview.ok);
    this.customEl.replaceChildren(agents, use, error);
  }

  applyCustom() {
    const query = this.query.trim();
    if (!query) return;
    const fallback = defaultAgentForRole(this.presetId, this.key, this.settings);
    const result = buildCustomModelOverride(query, this.selectedAgent, fallback, this.choice?.effort ?? "");
    if (!result.ok) {
      this.renderCustom();
      return;
    }
    this.close({ restoreFocus: true });
    this.onCustom?.(result.override);
  }

  onPopoverKeyDown(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    this.close({ restoreFocus: true });
  }

  onSearchKeyDown(event) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      this.moveHighlight(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const highlighted = this.options[this.highlight];
      if (highlighted) this.choose(highlighted.value);
      else if (this.query.trim()) this.applyCustom();
      else if (this.options.length > 0) this.choose(this.options[0].value);
    } else if (event.key !== "Escape") {
      event.stopPropagation();
    }
  }

  moveHighlight(delta) {
    if (this.options.length === 0) {
      this.updateActiveDescendant();
      return;
    }
    const count = this.options.length;
    const next = this.highlight < 0
      ? (delta > 0 ? 0 : count - 1)
      : (this.highlight + delta + count) % count;
    this.highlight = next;
    for (let index = 0; index < count; index += 1) {
      this.options[index].button.classList.toggle("is-highlighted", index === next);
    }
    this.updateActiveDescendant();
    this.options[next].button.scrollIntoView?.({ block: "nearest" });
  }

  updateActiveDescendant() {
    if (!this.search) return;
    const active = this.highlight >= 0 ? this.options[this.highlight]?.button.id : "";
    if (active) this.search.setAttribute("aria-activedescendant", active);
    else this.search.removeAttribute("aria-activedescendant");
  }
}

class TemplateMenu extends ContextMenu {
  itemButton(item, choose) {
    const button = super.itemButton(item, choose);
    button.prepend(makeIcon(item.isInUse ? "check" : "users"));
    button.setAttribute("role", "menuitemradio");
    button.setAttribute("aria-checked", String(item.isInUse));
    return button;
  }
}

/** The button in the top bar with the ready-made teams. */
class Templates {
  constructor(button, onSave) {
    this.button = button;
    this.onSave = onSave;
    this.menu = new TemplateMenu();
    let wasOpen = false;
    // Before the menu's own listener on the document, which closes it for every press outside of it.
    window.addEventListener("pointerdown", (event) => { wasOpen = this.menu.el !== null && button.contains(event.target); }, { capture: true });
    button.addEventListener("click", (event) => {
      const isByKeyboard = event.detail === 0;
      if (isByKeyboard || !wasOpen) this.open(isByKeyboard);
    });
  }

  render(templates, settings) {
    this.templates = templates;
    this.settings = settings;
    this.button.classList.toggle("hidden", templates.length === 0);
  }

  open(byKeyboard) {
    const place = this.button.getBoundingClientRect();
    const items = this.templates.map((template) => ({
      template, label: template.title, hint: template.summary, isInUse: isTemplateInUse(template, this.settings),
    }));
    this.menu.open([items], {
      x: place.right,
      y: place.bottom + 4,
      label: "Templates",
      byKeyboard,
      returnFocus: () => this.button,
      onChoose: ({ template }) => this.onSave(template.settings),
    }).classList.add("is-wide");
  }
}

/** When the last badge of a chosen team starts to come in. */
const LAST_BADGE_MS = 100;

export class PresetsPage {
  /** `onPreset(id)`, `onSave(settings)`, `onCopy(text)`; `onRefreshModels()` and `onRefreshRuns()` return when they are done. */
  constructor({ onPreset, onSave, onRefreshModels, onRefreshRuns, onCopy }) {
    this.root = byId("presets-page");
    this.onCopy = onCopy;
    this.drawn = "";
    this.isInView = false;
    this.onSave = (values) => {
      this.drawn = ""; // the list shows the choice already, also when it can't be saved
      onSave(values);
    };
    this.onLeaveList = () => this.render(this.facts); // for what had to wait while it was in use
    this.choices = [];
    this.runKey = "";
    this.templates = new Templates(byId("templates-btn"), onSave);

    this.cards = PRESET_TEXTS.map((preset) => this.makeCard(preset, onPreset));
    const cards = make("div", "team-cards");
    cards.setAttribute("role", "group");
    cards.setAttribute("aria-label", "Preset");
    cards.append(...this.cards.map((card) => card.el));

    const body = make("div", "page-body presets-body");
    body.append(cards, ...this.makeTable(onRefreshModels), ...this.makePipeline(onRefreshRuns));
    this.root.append(body);
  }

  makeCard({ id, name, text }, onPreset) {
    const el = make("button", "team-card");
    el.type = "button";
    el.addEventListener("click", () => onPreset(id));
    const inUse = make("span", "team-in-use");
    inUse.append(makeIcon("done"), make("span", "", "In use"));
    const head = make("span", "team-head");
    head.append(make("span", "team-name", name), inUse);
    const team = presetTeam(id);
    const badges = make("span", "team-badges");
    badges.setAttribute("aria-hidden", "true");
    for (const row of team) {
      const { badge, count } = row;
      const member = make("span", "team-member");
      member.dataset.role = badge;
      member.title = teamSentence([row]);
      member.append(makeBadge(badge, ""));
      if (count > 1) {
        member.classList.add("is-several");
        member.append(make("span", "", `×${count}`));
      }
      badges.append(member);
    }
    el.append(head, make("span", "team-text", text), badges, make("span", "sr-only", `Team: ${teamSentence(team)}`));
    return { id, el, inUse };
  }

  makeTable(onRefreshModels) {
    this.title = make("h2");
    this.resetAll = makeButton("", "reset", "Reset all");
    this.resetAll.title = "Give every role its default model again";
    this.resetAll.addEventListener("click", () => {
      const next = this.refreshModels.disabled ? this.choices[0].models.button : this.refreshModels;
      next.focus(); // this button goes away
      this.onSave(Object.fromEntries(ROLE_OVERRIDE_SETTINGS.map((key) => [key, null])));
    });
    this.copyPreset = makeButton("", "copy", "Copy preset");
    this.copyPreset.title = "Copy this preset as portable JSON for another Harness Hub";
    this.copyPreset.addEventListener("click", () => this.onCopy?.(portablePresetJson(this.facts?.settings ?? {})));
    this.refreshModels = makeButton("", "refresh", "Refresh models");
    this.refreshModels.title = "Ask your agents again which models they have";
    this.refreshModels.addEventListener("click", onRefreshModels);
    const head = make("div", "section-head");
    head.append(this.title, this.copyPreset, this.resetAll, this.refreshModels);

    this.lead = make("p", "section-lead");
    this.modelsNote = make("p", "section-note");
    this.modelsNote.setAttribute("role", "status");
    this.table = makeCell("table", "team-table");
    this.othersTitle = make("span");
    this.othersCount = make("span", "others-count");
    const summary = make("summary");
    summary.append(makeIcon("caret-right"), this.othersTitle, this.othersCount);
    this.othersTable = makeCell("table", "team-table");
    this.others = make("details", "team-others");
    this.others.append(summary, this.othersTable);
    return [head, this.lead, this.modelsNote, this.table, this.others];
  }

  makePipeline(onRefreshRuns) {
    this.runs = new List("", "Which run to show", (key) => {
      this.runKey = key;
      this.renderPipeline(this.facts.pipeline, this.facts.settings);
    }, this.onLeaveList);
    const refresh = makeButton("", "refresh", "Refresh");
    refresh.title = "Look for the latest runs";
    refresh.addEventListener("click", onRefreshRuns);
    const head = make("div", "section-head");
    head.append(make("h2", "", "Pipeline"), this.runs.el, refresh);
    this.run = make("div", "run");
    return [head, this.run];
  }

  render(facts) {
    this.facts = facts;
    const lists = [this.runs, ...this.choices.flatMap(({ models, efforts }) => [models, efforts])];
    if (lists.some((list) => list.isInUse)) return;
    const { settings, models, pipeline, templates } = facts;
    const chosen = ["preset", ...ROLE_OVERRIDE_SETTINGS].map((key) => settings[key] ?? null);
    const drawn = JSON.stringify([chosen, models.loading, models.error, models.generatedAt, pipeline.runs, templates]);
    const wasInView = this.isInView;
    this.isInView = true;
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.templates.render(templates, settings);
    this.renderTeam(settings, models, wasInView);
    this.renderPipeline(pipeline, settings);
  }

  /** The page is hidden again. What changes until it opens must not move then. */
  leave() {
    for (const choice of this.choices) choice.models.close();
    this.isInView = false;
  }

  /** The outline moves over from the last choice, and the badges of the new one line up. */
  showChoice(last, chosen) {
    const [from, to] = [last, chosen].map((card) => card.el.getBoundingClientRect());
    const start = `translate(${from.left - to.left}px, ${from.top - to.top}px)`;
    move(chosen.el, [{ transform: start }, { transform: "none" }], { lengthMs: CHOOSE_MS, pseudoElement: "::after" });
    const badges = chosen.el.querySelectorAll(".team-member");
    badges.forEach((badge, index) => {
      const frames = [{ transform: "translateX(-10px)", opacity: 0 }, { transform: "none", opacity: 1 }];
      move(badge, frames, { startMs: turnMs(index, badges.length, LAST_BADGE_MS), lengthMs: CHOOSE_MS - LAST_BADGE_MS });
    });
  }

  renderTeam(settings, models, wasInView) {
    const presetId = settings.preset ?? null;
    for (const { id, el, inUse } of this.cards) {
      el.setAttribute("aria-pressed", String(id === presetId));
      inUse.classList.toggle("hidden", id !== presetId);
    }
    if (presetId !== this.presetId) {
      if (wasInView) this.showChoice(...[this.presetId, presetId].map((id) => this.cards.find((card) => card.id === id)));
      this.presetId = presetId;
      this.fillTables(presetId);
    }
    this.resetAll.classList.toggle("hidden", changedCount(settings, ROLE_OVERRIDE_SETTINGS) === 0);
    this.refreshModels.disabled = models.loading;
    this.modelsNote.textContent = modelsNote(models);
    this.modelsNote.classList.toggle("is-error", Boolean(models.error));
    const changed = changedCount(settings, this.otherKeys);
    this.othersCount.textContent = changed > 0 ? `${changed} changed` : "";
    const catalog = modelCatalog(models);
    for (const choice of this.choices) choice.show(presetId, settings, catalog);
  }

  fillTables(presetId) {
    const { rows, others } = teamTable(presetId);
    const titles = tableTitles(presetId);
    this.title.textContent = titles.title;
    this.lead.textContent = presetId
      ? "A model you choose counts for every preset. The auditor's is also the final judge's in High."
      : "Without a preset there's no fixed team. The models below wait until you choose one.";
    this.table.setAttribute("aria-label", titles.title);
    this.table.classList.toggle("hidden", rows.length === 0);
    this.othersTitle.textContent = titles.others;
    this.othersTable.setAttribute("aria-label", titles.others);
    this.others.open = presetId === null;
    this.otherKeys = others.flatMap((row) => row.models.map(([key]) => key));
    this.choices = [];
    this.fillTable(this.table, rows, ["Role", "Job", "How many", "Model"]);
    this.fillTable(this.othersTable, others, ["Role", "Job", "Model"]);
  }

  fillTable(table, rows, labels) {
    const head = makeCell("row", "team-row is-head");
    head.append(...labels.map((label) => makeCell("columnheader", "", label)));
    table.replaceChildren(head, ...rows.map((row) => this.makeRow(row)));
  }

  makeRow({ badge, name, job, count, models }) {
    const choices = models.map((model) => new ModelChoice(model, this.onSave, this.onLeaveList));
    this.choices.push(...choices);
    const role = makeCell("rowheader", "team-role");
    role.append(makeBadge(badge, ""), make("span", "", name));
    const list = makeCell("cell", "team-models");
    list.append(...choices.map((choice) => choice.el));
    const row = makeCell("row", "team-row");
    row.append(role, makeCell("cell", "team-job", job));
    if (count) row.append(makeCell("cell", "team-count", count));
    row.append(list);
    return row;
  }

  renderPipeline(pipeline, settings) {
    const { runs } = pipeline;
    const run = runs.find((one) => pipelineRunKey(one) === this.runKey) ?? runs[0];
    this.runs.el.classList.toggle("hidden", runs.length < 2);
    if (!run) {
      this.run.replaceChildren(make("p", "section-lead", "No run yet. High works in steps, and you can follow them here."));
      return;
    }
    this.runs.show(runs.map((one) => ({ value: pipelineRunKey(one), text: [one.id, one.folder].filter(Boolean).join(" · ") })), pipelineRunKey(run));
    const name = runs.length < 2 ? [run.id, run.folder] : []; // the list has it
    const line = make("p", "section-lead", [...name, runNote(run)].filter(Boolean).join(" · "));
    const parts = make("div", "run-parts");
    parts.append(this.makeReviews(run, settings), this.makeLocks(run));
    this.run.replaceChildren(line, this.makeSteps(run), parts);
  }

  makeSteps(run) {
    const list = make("ol", "run-steps");
    for (const { name, badge, state } of pipelineSteps(run)) {
      const step = make("li");
      step.dataset.state = state;
      const sign = make("span");
      sign.setAttribute("aria-hidden", "true");
      if (state === "waiting") sign.append(makeBadge(badge, ""));
      else fillCrewBadge(sign, badge, state, false, "");
      const word = make("span", "state", STEP_WORDS[state]);
      word.dataset.status = state === "waiting" ? "idle" : state;
      step.append(sign, make("span", "run-step-name", name), word);
      list.append(step);
    }
    return list;
  }

  makeReviews(run, settings) {
    const { summary, reviewers, verdict } = reviewState(run, settings);
    const part = make("section");
    part.append(make("h3", "", "Reviews"), make("p", "section-lead", summary));
    const list = make("ul", "run-list");
    for (const { name, text } of reviewers) {
      const row = make("li");
      row.append(make("span", "run-list-name", name), make("span", "", text));
      list.append(row);
    }
    if (verdict) {
      const row = make("li");
      row.append(make("span", "run-list-name", "Final Judge"), make("span", "", verdict));
      list.append(row);
    }
    part.append(list);
    return part;
  }

  makeLocks(run) {
    const part = make("section");
    part.append(make("h3", "", "Locked folders"));
    const locks = normalizeLocks(run.locks);
    if (locks.length === 0) {
      part.append(make("p", "section-lead", "No folder is locked."));
      return part;
    }
    part.append(make("p", "section-lead", "Only the worker with the lock may change what's in them."));
    const list = make("ul", "run-list");
    for (const { worker, paths, ttl } of locks) {
      const row = make("li");
      const time = make("span", "lock-ttl", ttl.text);
      time.classList.toggle("is-expired", ttl.expired);
      if (Number.isFinite(ttl.expiresAt)) time.dataset.expiresAt = String(Math.round(ttl.expiresAt)); // see tickLockCountdowns
      row.append(make("span", "run-list-name", worker), make("span", "", paths.join(", ") || "Unknown folder"), time);
      list.append(row);
    }
    part.append(list);
    return part;
  }
}
