// The right-click menu of the new look: today's ContextMenu (../menu.js) with an icon before the words of each entry and
// the key that does the same at its end.
import { ContextMenu } from "../menu.js";
import { menuSigns } from "./frame-model.js";
import { make, makeIcon } from "./sidebar.js";

export class TeamMenu extends ContextMenu {
  itemButton(item, choose) {
    const button = super.itemButton(item, choose);
    const { icon, key } = menuSigns(item);
    button.prepend(makeIcon(icon));
    if (key) {
      const keyEl = make("span", "card-menu-key", key);
      keyEl.setAttribute("aria-hidden", "true"); // aria-keyshortcuts says it
      button.setAttribute("aria-keyshortcuts", key);
      button.append(keyEl);
    }
    return button;
  }

  colorRow(item, choose) {
    const row = super.colorRow(item, choose);
    row.prepend(makeIcon(menuSigns(item).icon));
    return row;
  }
}
