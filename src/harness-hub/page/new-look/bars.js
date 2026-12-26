// The top bar, filter bar and status bar of the new look. They show what they are given and report what was chosen.
import { countText, filterChoices } from "./frame-model.js";
import { byId, make, makeBadge, makeIcon } from "./sidebar.js";

/** A choice that is a switch where it fits and a list where it doesn't. frame.css shows one of the two. */
class Choice {
  constructor(switchEl, listEl, onChoose) {
    this.inputs = [...switchEl.querySelectorAll("input")];
    this.select = listEl.querySelector("select");
    switchEl.addEventListener("change", (event) => onChoose(event.target.value));
    this.select.addEventListener("change", () => onChoose(this.select.value));
  }

  show(value) {
    for (const input of this.inputs) input.checked = input.value === value;
    this.select.value = value;
  }
}

export class TopBar {
  constructor({ onPreset, onShow }) {
    this.preset = new Choice(byId("preset-switch"), byId("preset-list"), onPreset);
    this.shown = new Choice(byId("show-switch"), byId("show-list"), onShow);
  }

  render({ preset, show }) {
    this.preset.show(preset ?? "");
    this.shown.show(show);
  }
}

/** Calls `onChange()` after a change of `query` or `chosen`, and `onOpenFirst()` for Enter in the search. */
export class FilterBar {
  constructor({ onChange, onOpenFirst }) {
    this.query = "";
    this.chosen = "all";
    this.offered = "";
    this.bar = byId("filter-bar");
    this.search = byId("card-search");
    this.roles = byId("role-filters");
    this.select = byId("role-list").querySelector("select");
    this.count = byId("match-count");
    const choose = (id) => {
      this.chosen = id;
      onChange();
    };
    this.search.addEventListener("input", () => {
      this.query = this.search.value;
      onChange();
    });
    this.search.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      onOpenFirst();
    });
    byId("search-clear").addEventListener("click", () => {
      this.clear();
      onChange();
    });
    this.roles.addEventListener("change", (event) => choose(event.target.value));
    this.select.addEventListener("change", () => choose(this.select.value));
    this.select.addEventListener("blur", onChange); // for what had to wait while it was in use
    new ResizeObserver(() => this.measure()).observe(this.bar);
    document.fonts.ready.then(() => this.measure());
  }

  get isActive() {
    return this.query.trim() !== "" || this.chosen !== "all";
  }

  clear() {
    this.query = "";
    this.search.value = "";
    this.search.focus();
  }

  render(nodes, matchCount) {
    const choices = filterChoices(nodes, this.chosen);
    const offered = choices.map((choice) => choice.id).join();
    // New elements would lose the keyboard and a click, and a list that is open would close.
    if (offered !== this.offered && !this.isListInUse) {
      this.offered = offered;
      const hadFocus = this.roles.contains(document.activeElement);
      this.roles.replaceChildren(make("legend", "", "Which cards to show"), ...choices.map(filterButton));
      this.select.replaceChildren(...choices.map((choice) => new Option("", choice.id)));
      if (hadFocus) this.roles.querySelector(`input[value="${this.chosen}"]`)?.focus();
    }
    for (const { id, label, count } of choices) this.writeCount(id, `${label} ${count}`);
    for (const input of this.roles.querySelectorAll("input")) input.checked = input.value === this.chosen;
    if (this.select.value !== this.chosen) this.select.value = this.chosen;
    this.count.textContent = this.isActive ? `${matchCount} of ${countText(nodes.length)}` : "";
    this.measure();
  }

  get isListInUse() {
    return document.activeElement === this.select;
  }

  writeCount(id, text) {
    const button = this.roles.querySelector(`input[value="${id}"] ~ [data-text]`);
    if (!button || button.dataset.text === text) return;
    button.dataset.text = text;
    button.textContent = text;
    this.select.querySelector(`option[value="${id}"]`).textContent = text;
  }

  /** The roles become a list when they don't fit beside the search. Hidden ones can still be measured. */
  measure() {
    if (this.isListInUse) return;
    const { paddingLeft, paddingRight, columnGap } = getComputedStyle(this.bar);
    const others = [this.search.parentElement, this.count].map((el) => el.offsetWidth).filter((width) => width > 0);
    const taken = others.reduce((sum, width) => sum + width + parseFloat(columnGap), 0);
    const room = this.bar.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight) - taken;
    this.bar.classList.toggle("is-tight", this.roles.scrollWidth > room);
  }
}

function filterButton({ id }) {
  const el = make("label", id === "failed" ? "is-failed" : "");
  const input = el.appendChild(make("input"));
  input.type = "radio";
  input.name = "filter";
  input.value = id;
  if (id === "panel") el.append(makeIcon("users"));
  else if (id === "failed") el.append(makeIcon("failed"));
  else if (id !== "all") el.append(makeBadge(id));
  el.append(make("span"));
  el.lastChild.dataset.text = "";
  return el;
}

export class StatusBar {
  constructor() {
    this.cards = byId("card-count");
    this.counts = byId("status-counts");
    this.follow = byId("follow-btn");
    this.drawn = "";
  }

  /** `stats` comes from `collectCanvasStats`. */
  render(stats) {
    const drawing = JSON.stringify(stats);
    if (drawing === this.drawn) return;
    this.drawn = drawing;
    this.cards.textContent = countText(stats.total);
    const states = [["working", stats.running, "working"], ["done", stats.done, "done"], ["failed", stats.failed, "failed"]];
    this.counts.replaceChildren(...states.filter(([, count]) => count > 0).map(([status, count, word]) => {
      const el = make("span", "state");
      el.dataset.status = status;
      el.title = `${count} ${word}`;
      el.append(makeIcon(status), String(count), make("span", "word", word));
      return el;
    }));
  }

  showFollowing(isFollowing) {
    const text = isFollowing ? "Auto-fit on" : "Auto-fit off";
    this.follow.querySelector(".word").textContent = text;
    this.follow.setAttribute("aria-pressed", String(isFollowing));
    this.follow.setAttribute("aria-label", "Auto-fit");
    this.follow.title = `${text}: ${isFollowing ? "the cards stay fitted to the window" : "the view stays where you put it"}`;
  }
}
