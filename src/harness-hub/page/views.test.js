import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { useFakePage } from "../../../dev/new-look/fake-page.js";
import { renderMarkdownToDom } from "./views.js";

useFakePage();

/** Reads back what was put into an element, as nested [tag, ...content]. */
function read(element) {
  const content = [];
  for (const child of element.children) {
    const value = typeof child === "string" ? child : read(child);
    if (typeof value === "string" && typeof content.at(-1) === "string") content.push(content.pop() + value);
    else content.push(value);
  }
  return [element.tag, ...content];
}

describe("changelog Markdown", () => {
  const render = (lines) => read(renderMarkdownToDom(lines.join("\n"), "1.2.0").container).slice(1);

  it("keeps a bullet that is wrapped over several lines in one piece", () => {
    assert.deepEqual(render([
      "- First point that", "  goes on with `code", "  words` here.", "- Second", "1. One", "   more", "2. Two",
    ]), [
      ["ul", ["li", "First point that goes on with ", ["code", "code words"], " here."], ["li", "Second"]],
      ["ol", ["li", "One more"], ["li", "Two"]],
    ]);
  });

  it("ends a bullet at an empty line, a heading or a code block", () => {
    assert.deepEqual(render(["- a", "", "Text on", "two lines", "- b", "## 1.2.0 (today)", "- c", "```", "- raw", "```"]), [
      ["ul", ["li", "a"]],
      ["p", "Text on two lines"],
      ["ul", ["li", "b"]],
      ["h2", "1.2.0 (today)"],
      ["ul", ["li", "c"]],
      ["pre", ["code", "- raw"]],
    ]);
  });
});
