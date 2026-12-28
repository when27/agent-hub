// What the Skills and the Tools page share: the list with a search beside the details, and the leader board.
import { makeButton } from "./controls.js";
import { SPANS, boardLead, leaderBoard } from "./library-model.js";
import { byId, make, makeIcon } from "./sidebar.js";

/** Replaces what `el` holds, and gives the keyboard back to the button with the same `data-key`. */
function redraw(el, children) {
  const focusedKey = el.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
  el.replaceChildren(...children);
  if (focusedKey === undefined) return;
  [...el.querySelectorAll("button")].find((button) => button.dataset.key === focusedKey)?.focus({ preventScroll: true });
}

function makeRow({ key, title, isTopic, count, isUnsaved }, icon, isOpen) {
  const button = make("button", "library-row");
  button.type = "button";
  button.dataset.key = key;
  button.classList.toggle("is-topic", isTopic);
  button.title = title;
  if (isOpen) button.setAttribute("aria-current", "true");
  button.append(makeIcon(icon), make("span", "library-name", title));
  if (isUnsaved) button.append(make("span", "library-unsaved", "Not saved"));
  if (count > 0) {
    const number = make("span", "library-count", String(count));
    number.title = `Used ${count} ${count === 1 ? "time" : "times"}`;
    button.append(number);
  }
  return button;
}

/** Why there is no list, or not the newest one. After an error it has a button that asks again. */
export class ListNote {
  constructor(onRetry) {
    this.text = make("p", "section-note");
    this.text.setAttribute("role", "status");
    this.retry = makeButton("is-plain", "refresh", "Try again");
    this.retry.addEventListener("click", onRetry);
    this.el = make("div", "list-note");
    this.el.append(this.text, this.retry);
  }

  render(text, isError) {
    this.text.textContent = text;
    this.text.classList.toggle("is-error", isError);
    this.retry.classList.toggle("hidden", !isError);
    this.el.classList.toggle("is-empty", text === "");
  }
}

/** The two halves of the page. `onOpen(key)` gets "" for the leader board and null to go back to the list in a narrow window. */
export class Library {
  constructor({ rootId, name, searchText, icon, top = [], onOpen, onQuery, onRetry }) {
    this.icon = icon;
    this.drawn = "";
    this.search = make("input");
    Object.assign(this.search, { type: "search", placeholder: searchText, autocomplete: "off", spellcheck: false });
    this.search.setAttribute("aria-label", searchText);
    this.search.addEventListener("input", () => onQuery(this.search.value));
    const field = make("div", "field");
    field.append(makeIcon("search"), this.search);
    const topRow = make("div", "library-top");
    topRow.append(field, ...top);

    this.rows = make("div", "library-rows");
    this.rows.addEventListener("click", (event) => {
      const key = event.target.closest("button")?.dataset.key;
      if (key !== undefined) onOpen(key);
    });
    const list = make("nav", "library-list");
    list.setAttribute("aria-label", name);
    list.append(topRow, this.rows);

    this.back = makeButton("library-back", "caret-left", `All ${name.toLowerCase()}`);
    this.back.addEventListener("click", () => onOpen(null));
    this.detail = make("div", "library-detail");
    this.note = new ListNote(onRetry);
    const side = make("section", "library-side");
    side.append(this.back, this.detail);

    this.el = make("div", "library");
    this.el.append(this.note.el, list, side);
    byId(rootId).append(this.el);
  }

  /** `openKey` is null while a narrow window shows the list alone. A wide one shows the board then. */
  render(folders, openKey, note, isError) {
    this.el.classList.toggle("is-list", openKey === null);
    this.note.render(note, isError);
    const drawn = JSON.stringify([folders, openKey]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    const board = makeRow({ key: "", title: "Leader board", isTopic: false, count: 0, isUnsaved: false }, "trophy", !openKey);
    redraw(this.rows, [board, ...folders.map((folder) => this.makeFolder(folder, openKey))]);
  }

  makeFolder({ id, title, empty, rows }, openKey) {
    const el = make("section", "library-folder");
    const head = make("h2");
    head.id = `${this.el.parentElement.id}-${id}`;
    head.append(makeIcon("folder"), make("span", "library-name", title));
    el.setAttribute("aria-labelledby", head.id);
    el.append(head);
    if (empty) el.append(make("p", "library-empty", empty));
    const list = make("ul");
    for (const row of rows) {
      const item = make("li");
      item.append(makeRow(row, this.icon, row.key === openKey));
      list.append(item);
    }
    el.append(list);
    return el;
  }
}

/** Who was used how often. A click on a row opens it. */
export class LeaderBoard {
  constructor({ what, onOpen, onRefresh, onChange }) {
    this.what = what;
    this.span = "month";
    this.drawn = "";
    this.el = make("div", "board");
    const head = make("div", "section-head");
    const refresh = makeButton("is-icon", "refresh");
    refresh.title = "Read the numbers again";
    refresh.setAttribute("aria-label", refresh.title);
    refresh.addEventListener("click", onRefresh);
    const spans = make("fieldset", "switch");
    spans.append(make("legend", "", "Which time to count"));
    for (const { value, text } of SPANS) {
      const label = make("label");
      const input = make("input");
      Object.assign(input, { type: "radio", name: `${what}-span`, value, checked: value === this.span });
      input.addEventListener("change", () => {
        this.span = value;
        onChange();
      });
      const word = make("span", "", text);
      word.dataset.text = text;
      label.append(input, word);
      spans.append(label);
    }
    head.append(make("h2", "", "Leader board"), refresh, spans);
    this.lead = make("p", "section-lead");
    this.list = make("ol", "board-list");
    this.list.addEventListener("click", (event) => {
      const name = event.target.closest("button")?.dataset.key;
      if (name !== undefined) onOpen(name);
    });
    this.unused = make("p", "board-unused");
    this.el.append(head, this.lead, this.list, this.unused);
  }

  render({ since, uses, names, nowMs }) {
    const { rows, unused } = leaderBoard(uses, names, this.span, nowMs);
    const lead = boardLead(this.what, since, nowMs);
    const drawn = JSON.stringify([rows, unused, lead]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.lead.textContent = lead;
    redraw(this.list, rows.map((row) => this.makeRow(row)));
    this.unused.textContent = unused.length > 0 ? `Not used in this time: ${unused.join(", ")}` : "";
  }

  makeRow({ rank, name, count, share, details, isGone }) {
    const button = make("button", "board-row");
    button.type = "button";
    button.dataset.key = name;
    button.disabled = isGone;
    const track = make("span", "board-track");
    const bar = make("span", "board-bar");
    bar.style.width = `${Math.max(1, share * 100)}%`;
    track.append(bar);
    button.append(
      make("span", "board-rank", String(rank)),
      make("span", "board-name", name),
      track,
      make("span", "board-count", String(count)),
      make("span", "board-details", isGone ? `removed · ${details}` : details),
    );
    const item = make("li");
    item.append(button);
    return item;
  }
}
