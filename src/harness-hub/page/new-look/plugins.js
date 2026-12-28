// The Plugins page: Agent Hub's own plugins, then those of each connected app. It only shows them.
import { makeButton } from "./controls.js";
import { ListNote } from "./library.js";
import { pluginSections, pluginsNote } from "./plugins-model.js";
import { byId, make, makeIcon } from "./sidebar.js";

function makeState({ word, status }) {
  const el = make("span", "state");
  if (status) {
    el.dataset.status = status;
    el.append(makeIcon(status));
  }
  el.append(make("span", "", word));
  return el;
}

function makePlugin({ title, version, description, details, note, state }) {
  const el = make("li", "plugin");
  const name = make("span", "plugin-name");
  name.append(make("span", "plugin-title", title));
  if (version) name.append(make("span", "plugin-version", version));
  el.append(name, makeState(state));
  if (description) {
    const text = make("p", "plugin-text", description);
    text.title = description; // the page shows two lines of it
    el.append(text);
  }
  if (note) {
    const line = make("p", "plugin-note", note);
    line.dataset.status = state.status;
    el.append(line);
  }
  if (details) el.append(make("p", "plugin-details", details));
  return el;
}

export class PluginsPage {
  constructor({ onRefresh }) {
    this.drawn = "";
    this.refresh = makeButton("", "refresh", "Refresh");
    this.refresh.title = "Ask your apps again which plugins they have";
    this.refresh.addEventListener("click", onRefresh);
    this.note = new ListNote(onRefresh);
    this.sections = make("div");
    const body = make("div", "page-body plugins-body");
    body.append(this.sections, this.note.el);
    byId("plugins-page").append(body);
  }

  render(facts) {
    this.refresh.disabled = facts.isLoading;
    this.note.render(pluginsNote(facts), Boolean(facts.error));
    const sections = facts.data ? pluginSections(facts.data, facts.openHarnesses) : [];
    const drawn = JSON.stringify(sections);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    const hasKeyboard = document.activeElement === this.refresh;
    this.sections.replaceChildren(...sections.map((section, index) => this.makeSection(section, index === 0)));
    if (hasKeyboard) this.refresh.focus();
  }

  makeSection({ id, title, count, lead, offline, error, empty, rows }, isFirst) {
    const el = make("section", "plugin-section");
    el.classList.toggle("is-offline", Boolean(offline));
    const name = make("h2", "", title);
    name.id = `plugins-of-${id}`;
    el.setAttribute("aria-labelledby", name.id);
    const head = make("div", "section-head");
    head.append(name, make("span", "plugin-count", count));
    if (isFirst) head.append(this.refresh);
    el.append(head, make("p", "section-lead", lead));
    if (offline) {
      const line = make("p", "notice plugin-offline");
      line.append(makeIcon("offline"), make("span", "", offline));
      el.append(line);
    }
    if (error) el.append(make("p", "section-note is-error", error));
    if (empty) el.append(make("p", "section-note", empty));
    if (rows.length > 0) {
      const list = make("ul", "plugin-list");
      list.append(...rows.map(makePlugin));
      el.append(list);
    }
    return el;
  }
}
