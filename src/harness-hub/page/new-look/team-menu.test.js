import test from "node:test";
import assert from "node:assert/strict";
import { useFakePage } from "../../../../dev/new-look/fake-page.js";
import { TeamMenu } from "./team-menu.js";

useFakePage();

test("a menu item gets its icon before the words and its key after them", () => {
  const menu = new TeamMenu();
  const open = menu.itemButton({ id: "open", label: "Open details" }, () => {});
  assert.deepEqual(open.children.map((child) => (typeof child === "string" ? "text" : child.tag)), ["i", "text", "span"]);
  assert.equal(open.children[0].className, "icon icon-eye");
  assert.equal(open.children[1], "Open details");
  assert.equal(open.children[2].className, "card-menu-key");
  assert.equal(open.children[2].textContent, "Enter");
  assert.equal(open.getAttribute("aria-keyshortcuts"), "Enter");
  assert.equal(open.getAttribute("role"), "menuitem");

  const pin = menu.itemButton({ id: "pin", label: "Pin here" }, () => {});
  assert.equal(pin.children[0].className, "icon icon-pin");
  assert.equal(pin.children.some((child) => typeof child === "object" && child.className === "card-menu-key"), false);
  assert.equal(pin.getAttribute("aria-keyshortcuts"), null);
});

test("a color row gets the highlight icon before its label", () => {
  const menu = new TeamMenu();
  const row = menu.colorRow({ id: "highlight", label: "Highlight", colors: ["yellow", "blue"], color: "blue" }, () => {});
  assert.equal(row.children[0].tag, "i");
  assert.equal(row.children[0].className, "icon icon-highlight");
  assert.equal(row.children[1].textContent, "Highlight");
  assert.equal(row.children.length, 4);
});
