// The Presets & Pipeline page of the new look: four teams to choose from, who does what with which model, and how far a
// run of High is. What it says comes from presets-model.js. It changes nothing itself: `onPreset`, `onSave` and the
// others do.
import { ContextMenu } from "../menu.js";
import { isTemplateInUse, pipelineRunKey, ROLE_OVERRIDE_SETTINGS } from "../model.js";
import { normalizeLocks } from "../views.js";
import {
  changedCount,
  chooseEffort,
  chooseModel,
  modelCatalog,
  modelChoice,
  modelsNote,
  pipelineSteps,
  PRESET_TEXTS,
  presetTeam,
  reviewState,
  runNote,
  tableTitles,
  teamSentence,
  teamTable,
} from "./presets-model.js";
import { byId, fillCrewBadge, make, makeBadge, makeIcon } from "./sidebar.js";

const STEP_WORDS = { done: "Done", working: "Working", failed: "Failed", waiting: "Not yet" };

function makeButton(className, icon, text) {
  const button = make("button", `button ${className}`.trim());
  button.type = "button";
  button.append(makeIcon(icon));
  if (text) button.append(make("span", "", text));
  return button;
}

/** A part of the page that screen readers see as a table, laid out in rows that can break in a narrow window. */
function makeCell(role, className, text) {
  const cell = make("div", className, text);
  cell.setAttribute("role", role);
  return cell;
}

/** A list. While `isInUse`, it may be open, and new choices would close it. It calls `onLeave` when that is over. */
class List {
  constructor(className, label, onChoose, onLeave) {
    this.el = make("div", `list ${className}`);
    this.select = make("select");
    this.select.setAttribute("aria-label", label);
    this.isInUse = false;
    for (const type of ["pointerdown", "keydown"]) this.select.addEventListener(type, () => { this.isInUse = true; });
    this.select.addEventListener("change", () => {
      this.isInUse = false;
      onChoose(this.select.value);
    });
    this.select.addEventListener("blur", () => {
      this.isInUse = false;
      onLeave();
    });
    this.el.append(this.select);
    this.drawn = "";
  }

  /** Each entry is a choice { value, text, isOff } or a group { label, options }. */
  show(entries, value) {
    const text = JSON.stringify(entries);
    if (text !== this.drawn) {
      this.drawn = text;
      this.select.replaceChildren(...entries.map((entry) => this.makeEntry(entry)));
    }
    this.select.value = value;
    this.el.title = this.select.selectedOptions[0]?.textContent ?? "";
  }

  makeEntry({ value, text, isOff = false, label, options }) {
    if (options) {
      const group = make("optgroup");
      group.label = label;
      group.append(...options.map((option) => this.makeEntry(option)));
      return group;
    }
    const option = make("option", "", text);
    option.value = value;
    option.disabled = isOff;
    return option;
  }
}

/** Who does a job: a list of models, and once one is chosen, its effort and the way back to the default. */
class ModelChoice {
  constructor([key, label], onSave, onLeave) {
    this.key = key;
    this.el = make("div", "model-choice");
    const save = (value) => onSave({ [key]: value });
    this.models = new List("is-model", `${label}: model`, (value) => save(chooseModel(key, value, this.settings, this.catalog)), onLeave);
    this.efforts = new List("is-effort", `${label}: effort`, (value) => save(chooseEffort(key, value, this.settings)), onLeave);
    this.reset = makeButton("is-icon", "reset");
    this.reset.title = "Back to the default";
    this.reset.setAttribute("aria-label", `${label}: back to the default`);
    this.reset.addEventListener("click", () => {
      this.models.select.focus(); // this button goes away
      save(null);
    });
    this.el.append(this.models.el, this.efforts.el, this.reset);
  }

  show(presetId, settings, catalog) {
    this.settings = settings;
    this.catalog = catalog;
    const choice = modelChoice(presetId, this.key, settings, catalog);
    this.models.show([
      { value: "", text: choice.defaultText },
      ...(choice.unknown ? [choice.unknown] : []),
      ...(choice.hint ? [{ value: "-", text: choice.hint, isOff: true }] : []),
      ...choice.groups,
    ], choice.value);
    this.efforts.show(choice.efforts, choice.effort);
    this.efforts.el.classList.toggle("hidden", choice.efforts.length === 0);
    this.reset.classList.toggle("hidden", choice.value === "");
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

export class PresetsPage {
  /** `onPreset(id)`, `onSave(settings)`; `onRefreshModels()` and `onRefreshRuns()` return when they are done. */
  constructor({ onPreset, onSave, onRefreshModels, onRefreshRuns }) {
    this.root = byId("presets-page");
    this.drawn = "";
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

    const body = make("div", "presets-body");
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
    for (const { badge, name: role, count } of team) {
      const member = make("span", "team-member");
      member.title = role;
      member.append(makeBadge(badge, ""));
      if (count > 1) member.append(make("span", "", `×${count}`));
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
      const next = this.refreshModels.disabled ? this.choices[0].models.select : this.refreshModels;
      next.focus(); // this button goes away
      this.onSave(Object.fromEntries(ROLE_OVERRIDE_SETTINGS.map((key) => [key, null])));
    });
    this.refreshModels = makeButton("", "refresh", "Refresh models");
    this.refreshModels.title = "Ask your agents again which models they have";
    this.refreshModels.addEventListener("click", onRefreshModels);
    const head = make("div", "section-head");
    head.append(this.title, this.resetAll, this.refreshModels);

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
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.templates.render(templates, settings);
    this.renderTeam(settings, models);
    this.renderPipeline(pipeline, settings);
  }

  renderTeam(settings, models) {
    const presetId = settings.preset ?? null;
    for (const { id, el, inUse } of this.cards) {
      el.setAttribute("aria-pressed", String(id === presetId));
      inUse.classList.toggle("hidden", id !== presetId);
    }
    if (presetId !== this.presetId) {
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
