// "Other AI programs" in the sidebar: the programs that run no chat or helper on the canvas.
import { programMenu } from "./menu.js";
import { otherPrograms, otherProgramsMessage } from "./model.js";

export class OtherProgramsList {
  /** `menu` is the page's ContextMenu. "Open details" and a click call `onOpen(id)`, the rest of the menu `onMenuChoice(item)`. */
  constructor({ countEl, noteEl, listEl, menu, onOpen, onMenuChoice }) {
    this.countEl = countEl;
    this.noteEl = noteEl;
    this.listEl = listEl;
    this.menu = menu;
    this.onOpen = onOpen;
    this.onMenuChoice = onMenuChoice;
    this.drawn = "";
    this.openMenu = null; // {el, id} of the last menu that this list opened
  }

  render(state, activeId) {
    const rows = otherPrograms(state);
    const note = otherProgramsMessage(state.processesState, rows.length);
    const drawing = JSON.stringify([rows, note]);
    if (drawing !== this.drawn) { // new buttons would lose a click
      this.drawn = drawing;
      this.countEl.textContent = String(rows.length);
      this.countEl.title = `${rows.length} other AI ${rows.length === 1 ? "program" : "programs"}`;
      this.countEl.classList.toggle("hidden", rows.length === 0);
      this.noteEl.textContent = note;
      this.noteEl.classList.toggle("hidden", !note);
      this.listEl.classList.toggle("hidden", rows.length === 0);
      const focusedId = document.activeElement?.dataset?.programId;
      this.listEl.replaceChildren(...rows.map((program) => this.row(program)));
      if (focusedId) this.button(focusedId)?.focus({ preventScroll: true });
      const isMenuOpen = this.openMenu && this.menu.el === this.openMenu.el;
      if (isMenuOpen && !this.button(this.openMenu.id)) this.menu.close();
    }
    this.markActive(activeId);
  }

  /** Marks the program that the Inspector shows. */
  markActive(activeId) {
    for (const button of this.buttons()) {
      const isActive = button.dataset.programId === activeId;
      button.classList.toggle("is-active", isActive);
      button.setAttribute("aria-current", String(isActive));
    }
  }

  buttons() {
    return [...this.listEl.querySelectorAll("button")];
  }

  button(id) {
    return this.buttons().find((button) => button.dataset.programId === id);
  }

  row(program) {
    const item = document.createElement("li");
    const button = item.appendChild(document.createElement("button"));
    button.type = "button";
    button.className = "program-row";
    button.dataset.programId = program.id;
    button.title = program.hint;
    const add = (className, text) => {
      const part = button.appendChild(document.createElement("span"));
      part.className = className;
      part.textContent = text;
    };
    add(`program-dot is-${program.source}`, "");
    add("program-name", program.name);
    if (program.pid) add("program-pid", String(program.pid));
    if (program.note) add("program-note", program.note);
    const besideButton = () => {
      const rect = button.getBoundingClientRect();
      return { x: rect.left + 24, y: rect.bottom };
    };
    button.addEventListener("click", () => this.onOpen(program.id));
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const isByKey = event.button !== 2 && !event.ctrlKey;
      this.showMenu(program, isByKey ? besideButton() : { x: event.clientX, y: event.clientY }, isByKey);
    });
    button.addEventListener("keydown", (event) => { // not every browser turns it into a contextmenu event
      if (event.key !== "F10" || !event.shiftKey) return;
      event.preventDefault();
      this.showMenu(program, besideButton(), true);
    });
    return item;
  }

  showMenu(program, position, byKeyboard) {
    const el = this.menu.open(programMenu(program), {
      ...position,
      label: `${program.name} menu`,
      returnFocus: () => this.button(program.id), // the row may have been drawn again since
      onChoose: (item) => (item.id === "open" ? this.onOpen(program.id) : this.onMenuChoice(item)),
      byKeyboard,
    });
    this.openMenu = { el, id: program.id };
  }
}
