import test from "node:test";
import assert from "node:assert/strict";
import { FakeElement, dispatch, useFakePage, walk } from "../../../../dev/new-look/fake-page.js";
import { ChangelogPage } from "./changelog.js";

const elements = useFakePage();

function setupPage(onRetry = () => {}) {
  const root = new FakeElement("main");
  root.id = "changelog-page";
  elements.set("changelog-page", root);
  const page = new ChangelogPage({ onRetry });
  return { page, root };
}

const MARKDOWN = [
  "# Change log",
  "",
  "Intro before versions.",
  "",
  "## 0.11.0 (2026-12-25)",
  "",
  "This is **bold** and `code`.",
  "",
  "- One",
  "- Two",
  "",
  "### Fixed",
  "",
  "```",
  "line one",
  "line two",
  "```",
  "",
  "## 0.10.0 (2026-12-23)",
  "",
  "Older [guide](https://example.com/guide).",
  "",
  "1. First",
  "2. Second",
  "",
  "## Unreleased",
  "",
  "Future notes.",
].join("\n");

const nav = (root) => walk(root).find((el) => el.tag === "nav" && el.getAttribute("aria-label") === "Versions");
const versionButtons = (root) => walk(nav(root)).filter((el) => el.tag === "button");
const versionButton = (root, label) => versionButtons(root).find((button) =>
  walk(button).some((el) => el.classList.contains("changelog-version-name") && el.textContent === label));
const article = (root) => walk(root).find((el) => el.classList.contains("changelog-article"));
const articleTitle = (root) => walk(article(root)).find((el) => el.tag === "h2");
const articleDate = (root) => walk(article(root)).find((el) => el.classList.contains("changelog-date"));
const picker = (root) => walk(root).find((el) => el.tag === "select" && el.getAttribute("aria-label") === "Version");

test("opens at the installed version and leaves out the h1 and text before the first h2", () => {
  const { page, root } = setupPage();
  page.render({ version: "0.11.0", markdown: MARKDOWN, isLoading: false, error: "" });
  assert.deepEqual(
    versionButtons(root).map((button) => walk(button).find((el) => el.classList.contains("changelog-version-name")).textContent),
    ["0.11.0", "0.10.0", "Unreleased"],
  );
  const installed = versionButton(root, "0.11.0");
  assert.equal(installed.getAttribute("aria-current"), "true");
  assert.equal(installed.tabIndex, 0);
  assert.equal(versionButton(root, "0.10.0").getAttribute("aria-current"), null);
  assert.equal(versionButton(root, "0.10.0").tabIndex, -1);
  assert.equal(walk(installed).find((el) => el.classList.contains("changelog-version-date")).textContent, "2026-12-25");
  assert.equal(
    walk(installed).some((el) => el.classList.contains("changelog-version-installed") && el.textContent === "Installed"),
    true,
  );
  assert.equal(articleTitle(root).textContent, "0.11.0");
  assert.equal(articleDate(root).textContent, "25 December 2026");
  assert.equal(walk(article(root)).some((el) => el.tag === "i" && el.classList.contains("icon-check")), true);
  assert.equal(root.textContent.includes("Change log"), false);
  assert.equal(root.textContent.includes("Intro before versions."), false);
  const tags = walk(article(root)).map((el) => el.tag);
  for (const tag of ["p", "ul", "li", "h3", "pre", "code", "strong", "span"]) {
    assert.ok(tags.includes(tag), `the article has a ${tag}`);
  }
  assert.ok(nav(root));
  assert.ok(picker(root));
  assert.deepEqual(
    walk(picker(root)).filter((el) => el.tag === "option").map((el) => el.textContent),
    ["0.11.0 · Installed", "0.10.0", "Unreleased"],
  );
  assert.equal(walk(picker(root)).find((el) => el.tag === "option").value, "0.11.0");
});

test("choosing another version changes the article and aria-current, scrolls to the top and moves no focus", () => {
  const { page, root } = setupPage();
  page.render({ version: "0.11.0", markdown: MARKDOWN });
  const first = versionButton(root, "0.11.0");
  const second = versionButton(root, "0.10.0");
  root.scrollTop = 140;
  document.activeElement = first;
  dispatch(second, "click");
  assert.equal(second.getAttribute("aria-current"), "true");
  assert.equal(first.getAttribute("aria-current"), null);
  assert.equal(articleTitle(root).textContent, "0.10.0");
  assert.equal(articleDate(root).textContent, "23 December 2026");
  assert.equal(walk(article(root)).some((el) => el.classList.contains("changelog-installed")), false);
  assert.equal(walk(article(root)).some((el) => el.tag === "ol"), true);
  const linkText = "guide (https://example.com/guide)";
  assert.equal(walk(article(root)).some((el) => el.classList.contains("md-link-text") && el.textContent === linkText), true);
  assert.equal(root.scrollTop, 0);
  assert.equal(document.activeElement, first);
  assert.equal(second.tabIndex, 0);
  assert.equal(first.tabIndex, -1);
});

test("choosing from the list changes the version and keeps Installed in its text", () => {
  const { page, root } = setupPage();
  page.render({ version: "0.11.0", markdown: MARKDOWN });
  const select = picker(root);
  assert.equal(select.value, "0.11.0");
  root.scrollTop = 90;
  select.value = "Unreleased";
  dispatch(select, "change");
  assert.equal(articleTitle(root).textContent, "Unreleased");
  assert.equal(articleDate(root), undefined);
  assert.equal(walk(article(root)).some((el) => el.textContent === "Future notes."), true);
  assert.equal(versionButton(root, "Unreleased").getAttribute("aria-current"), "true");
  assert.equal(versionButton(root, "0.11.0").getAttribute("aria-current"), null);
  assert.equal(root.scrollTop, 0);
});

test("arrow keys, Home and End move between versions with a roving tabindex", () => {
  const { page, root } = setupPage();
  page.render({ version: "0.11.0", markdown: MARKDOWN });
  const first = versionButton(root, "0.11.0");
  document.activeElement = first;
  const down = dispatch(first, "keydown", { key: "ArrowDown" });
  assert.equal(down.defaultPrevented, true);
  assert.equal(articleTitle(root).textContent, "0.10.0");
  assert.equal(document.activeElement, versionButton(root, "0.10.0"));
  assert.equal(versionButton(root, "0.10.0").tabIndex, 0);
  assert.equal(versionButton(root, "0.11.0").tabIndex, -1);
  dispatch(versionButton(root, "0.10.0"), "keydown", { key: "End" });
  assert.equal(articleTitle(root).textContent, "Unreleased");
  assert.equal(document.activeElement, versionButton(root, "Unreleased"));
  assert.equal(versionButton(root, "Unreleased").tabIndex, 0);
  dispatch(versionButton(root, "Unreleased"), "keydown", { key: "ArrowUp" });
  assert.equal(articleTitle(root).textContent, "0.10.0");
  dispatch(versionButton(root, "0.10.0"), "keydown", { key: "Home" });
  assert.equal(articleTitle(root).textContent, "0.11.0");
  assert.equal(document.activeElement, versionButton(root, "0.11.0"));
  dispatch(versionButton(root, "0.11.0"), "keydown", { key: "ArrowUp" });
  assert.equal(articleTitle(root).textContent, "Unreleased");
  const tab = dispatch(versionButton(root, "Unreleased"), "keydown", { key: "Tab" });
  assert.equal(tab.defaultPrevented, false);
});

test("the chosen version stays when the same markdown is loaded again or the page is shown again", () => {
  const { page, root } = setupPage();
  const args = { version: "0.11.0", markdown: MARKDOWN, isLoading: false, error: "" };
  page.render(args);
  dispatch(versionButton(root, "0.10.0"), "click");
  assert.equal(articleTitle(root).textContent, "0.10.0");
  const buttons = versionButtons(root);
  page.render(args);
  assert.equal(articleTitle(root).textContent, "0.10.0");
  assert.equal(versionButtons(root).length, buttons.length);
  assert.equal(versionButtons(root).every((button, index) => button === buttons[index]), true);
  page.render({ version: "0.11.0", markdown: "", isLoading: false, error: "offline" });
  assert.equal(root.textContent.includes("Could not load the changelog: offline"), true);
  page.render(args);
  assert.equal(articleTitle(root).textContent, "0.10.0");
  assert.equal(versionButton(root, "0.10.0").getAttribute("aria-current"), "true");
  root.classList.add("hidden");
  page.render(args);
  root.classList.remove("hidden");
  assert.equal(articleTitle(root).textContent, "0.10.0");
});

test("loading, error with Try again, and an empty changelog say what happened", () => {
  let retries = 0;
  const { page, root } = setupPage(() => { retries += 1; });
  page.render({ version: "0.11.0", markdown: "", isLoading: true, error: "" });
  const loading = walk(root).find((el) => el.getAttribute("role") === "status");
  assert.ok(loading);
  assert.equal(loading.textContent, "Loading the changelog…");
  assert.equal(loading.classList.contains("changelog-note"), true);

  page.render({ version: "0.11.0", markdown: "", isLoading: false, error: "HTTP 500" });
  const errorText = "Could not load the changelog: HTTP 500";
  assert.equal(walk(root).some((el) => el.classList.contains("changelog-error-text") && el.textContent === errorText), true);
  const retry = walk(root).find((el) => el.tag === "button");
  assert.ok(retry);
  assert.equal(retry.classList.contains("is-plain"), true);
  assert.equal(retry.textContent, "Try again");
  dispatch(retry, "click");
  assert.equal(retries, 1);

  page.render({ version: "0.11.0", markdown: "", isLoading: false, error: "" });
  assert.equal(root.textContent, "The changelog is empty.");
  page.render({ version: "0.11.0", markdown: "# Change log\n\nNothing to see yet.", isLoading: false, error: "" });
  assert.equal(root.textContent, "The changelog is empty.");
});

test("opens at the first version when the installed one is not in the list", () => {
  const { page, root } = setupPage();
  page.render({ version: "9.9.9", markdown: MARKDOWN });
  assert.equal(versionButton(root, "0.11.0").getAttribute("aria-current"), "true");
  assert.equal(articleTitle(root).textContent, "0.11.0");
  assert.equal(walk(root).some((el) => el.classList.contains("changelog-installed")), false);
  assert.equal(walk(root).some((el) => el.classList.contains("changelog-version-installed")), false);
});

test("dates are written out, and invalid dates stay as they are", () => {
  const markdown = [
    "# Change log",
    "",
    "## 1.0.0 (2024-02-09)",
    "",
    "A day.",
    "",
    "## 1.0.1 (2026-02-32)",
    "",
    "No such day.",
    "",
    "## 1.0.2 (today)",
    "",
    "A word.",
  ].join("\n");
  const { page, root } = setupPage();
  page.render({ version: "", markdown });
  assert.equal(articleDate(root).textContent, "9 February 2024");
  dispatch(versionButton(root, "1.0.1"), "click");
  assert.equal(articleDate(root).textContent, "2026-02-32");
  dispatch(versionButton(root, "1.0.2"), "click");
  assert.equal(articleDate(root).textContent, "today");
});

test("hostile markdown stays text and never becomes elements", () => {
  const markdown = [
    "## 0.2.0 (2026-01-02)",
    "",
    "<script>alert(1)</script>",
    "",
    "A line with <img src=x onerror=alert(1)> and `<b>code</b>`.",
  ].join("\n");
  const { page, root } = setupPage();
  page.render({ version: "", markdown });
  assert.equal(walk(root).some((el) => ["script", "img", "b"].includes(el.tag)), false);
  const text = article(root).textContent;
  assert.equal(text.includes("<script>alert(1)</script>"), true);
  assert.equal(text.includes("<img src=x onerror=alert(1)>"), true);
  assert.equal(text.includes("<b>code</b>"), true);
});
