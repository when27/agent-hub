// A button and a list that the pages of the new look make in the browser. Their looks are in base.css.
import { make, makeIcon } from "./sidebar.js";

export function makeButton(className, icon, text) {
  const button = make("button", `button ${className}`.trim());
  button.type = "button";
  button.append(makeIcon(icon));
  if (text) button.append(make("span", "", text));
  return button;
}

/** A list. While `isInUse`, it may be open, and new choices would close it. It calls `onLeave` when that is over. */
export class List {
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
