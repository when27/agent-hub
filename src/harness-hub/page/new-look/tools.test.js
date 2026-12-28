import test from "node:test";
import assert from "node:assert/strict";
import {
  FakeElement,
  allWithClass,
  dispatch,
  until,
  useFakePage,
  walk,
  withClass,
} from "../../../../dev/new-look/fake-page.js";
import { ToolsPage } from "./tools.js";

const elements = useFakePage();
const NOW = 1_700_000_000_000;

const tool = (parts = {}) => ({
  name: "find_files",
  title: "find files",
  description: "Find files by name.",
  params: [
    { name: "query", description: "What to look for.", isRequired: true },
    { name: "limit", description: "Most results.", isRequired: false },
  ],
  ...parts,
});

const makeData = (parts = {}) => ({
  groups: [
    {
      id: "search",
      title: "Search and read",
      tools: [
        tool(),
        tool({
          name: "text_search",
          title: "text search",
          description: "Exact text.",
          params: [{ name: "query", description: "What to look for.", isRequired: true }],
        }),
      ],
    },
    {
      id: "helpers",
      title: "Helpers and panels",
      tools: [
        tool({
          name: "ask_codex",
          title: "ask codex",
          description: "Ask Codex.",
          params: [{ name: "query", description: "What to look for.", isRequired: true }],
        }),
      ],
    },
  ],
  uses: {
    since: NOW - 3600_000,
    skills: {},
    tools: {
      find_files: { total: 12, chats: 10, helpers: 2, week: 3, month: 6, last: NOW - 60_000 },
    },
  },
  ...parts,
});

function setupPage({ data = makeData(), load } = {}) {
  const root = new FakeElement("main");
  root.id = "tools-page";
  elements.set("tools-page", root);
  let loads = 0;
  let renders = 0;
  let page;
  const onChange = () => {
    renders += 1;
    page.render();
  };
  page = new ToolsPage({
    load: async () => {
      loads += 1;
      return load ? load() : data;
    },
    onChange,
  });
  return { page, root, loads: () => loads, renders: () => renders };
}

async function loadedPage(options = {}) {
  const setup = setupPage(options);
  await setup.page.refresh();
  return setup;
}

test("an open tool shows its name, uses, text and parameters with needed marked", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const row = allWithClass(root, "library-row").find((el) => el.dataset.key === "find_files");
  dispatch(row, "click");
  page.render(NOW);
  const article = withClass(root, "tool");
  assert.equal(article.querySelector("h2").textContent, "find files");
  assert.equal(
    withClass(article, "section-lead").textContent,
    "find_files · Used 12 times (10 by chats, 2 by helpers), last 1 minute ago",
  );
  assert.equal(withClass(article, "tool-text").textContent, "Find files by name.");
  assert.equal(article.querySelector("h3").textContent, "What an agent can pass");
  const terms = article.querySelectorAll("dt");
  assert.deepEqual(terms.map((term) => term.textContent), ["queryneeded", "limit"]);
  assert.deepEqual(terms.map((term) => term.querySelector(".tool-needed")?.textContent ?? null), ["needed", null]);
  assert.deepEqual(article.querySelectorAll("dd").map((dd) => dd.textContent), [
    "What to look for.",
    "Most results.",
  ]);
});

test("search narrows the tools to those matching every word", async () => {
  const { page, root, renders } = await loadedPage();
  page.render(NOW);
  const search = walk(root).find(
    (el) => el.tag === "input" && el.getAttribute("aria-label") === "Find a tool",
  );
  assert.ok(search);
  const before = renders();
  search.value = "CODEX ask";
  dispatch(search, "input");
  assert.equal(page.query, "CODEX ask");
  assert.ok(renders() > before);
  page.render(NOW);
  const rows = allWithClass(root, "library-row")
    .filter((el) => el.dataset.key !== "")
    .map((el) => el.dataset.key);
  assert.deepEqual(rows, ["ask_codex"]);
});

test("the board shows the lead, the counts and unused tools", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  assert.equal(
    withClass(root, "section-lead").textContent,
    "How often your agents used each tool. Counting began 1 hour ago.",
  );
  const rows = allWithClass(root, "board-row");
  assert.deepEqual(rows.map((row) => row.dataset.key), ["find_files"]);
  assert.equal(withClass(rows[0], "board-count").textContent, "6");
  assert.equal(withClass(rows[0], "board-details").textContent, "last 1 minute ago");
  assert.equal(withClass(rows[0], "board-bar").style.width, "100%");
  assert.equal(withClass(root, "board-unused").textContent, "Not used in this time: text_search, ask_codex");
});

test("choosing another time span redraws the board with that span's counts", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const total = walk(root).find((el) => el.tag === "input" && el.type === "radio" && el.value === "total");
  assert.ok(total);
  total.checked = true;
  dispatch(total, "change");
  page.render(NOW);
  const row = withClass(root, "board-row");
  assert.equal(withClass(row, "board-count").textContent, "12");
  assert.equal(
    withClass(row, "board-details").textContent,
    "10 by chats, 2 by helpers · last 1 minute ago",
  );
});

test("a click on a board row opens that tool", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const row = allWithClass(root, "board-row").find((el) => el.dataset.key === "find_files");
  dispatch(row, "click");
  assert.equal(page.openName, "find_files");
  assert.equal(withClass(root, "tool").querySelector("h2").textContent, "find files");
});

test("the back button returns to the list with openKey null", async () => {
  const { page, root } = await loadedPage();
  page.open("find_files");
  assert.equal(withClass(root, "library").classList.contains("is-list"), false);
  const back = withClass(root, "library-back");
  assert.equal(back.textContent, "All tools");
  dispatch(back, "click");
  assert.equal(page.openName, null);
  assert.equal(withClass(root, "library").classList.contains("is-list"), true);
  assert.ok(withClass(root, "board"));
  assert.equal(withClass(root, "tool"), null);
});

test("a failed load shows its error", async () => {
  const { page, root } = setupPage({
    load: async () => {
      throw new Error("The hub did not answer.");
    },
  });
  await page.refresh();
  page.render(NOW);
  const note = withClass(root, "section-note");
  assert.equal(note.textContent, "Could not list the tools: The hub did not answer.");
  assert.equal(note.classList.contains("is-error"), true);
  assert.equal(page.data, null);
});

test("the keyboard stays on a row when the list is drawn again", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const row = () => allWithClass(root, "library-row").find((el) => el.dataset.key === "find_files");
  const first = row();
  first.focus();
  assert.equal(document.activeElement, first);
  page.open("find_files");
  const again = row();
  assert.notEqual(again, first, "the list was drawn again");
  assert.equal(document.activeElement, again);
  assert.equal(document.activeElement.dataset.key, "find_files");
});

test("tool text from the hub stays plain text", async () => {
  const payload = '<img src=x onerror=alert(1)>';
  const data = makeData({
    groups: [
      {
        id: "search",
        title: "Search and read",
        tools: [
          tool({
            name: "evil_tool",
            title: "evil tool",
            description: payload,
            params: [{ name: "query", description: payload, isRequired: true }],
          }),
        ],
      },
    ],
  });
  const { page, root } = await loadedPage({ data });
  page.open("evil_tool");
  page.render(NOW);
  const article = withClass(root, "tool");
  assert.equal(withClass(root, "tool-text").textContent, payload);
  assert.equal(article.querySelector("dd").textContent, payload);
  assert.equal(walk(root).filter((el) => el.tag === "img").length, 0);
});

test("after a failed load a Try again button asks again, and it is hidden without an error", async () => {
  const data = makeData();
  let fail = true;
  const { page, root, loads } = setupPage({
    data,
    load: async () => {
      if (fail) throw new Error("The hub did not answer.");
      return data;
    },
  });
  await page.refresh();
  page.render(NOW);
  const retry = () => walk(root).find((el) => el.tag === "button" && el.textContent === "Try again");
  assert.ok(retry());
  assert.equal(retry().classList.contains("hidden"), false);
  assert.equal(loads(), 1);
  fail = false;
  dispatch(retry(), "click");
  await until(() => page.data === data && !page.isLoading, "the second load");
  page.render(NOW);
  assert.equal(loads(), 2);
  assert.equal(page.error, "");
  assert.equal(retry().classList.contains("hidden"), true);
});

const rowKeys = (root) => allWithClass(root, "library-row").map((el) => el.dataset.key);
const headOf = (root, id) => allWithClass(root, "library-head").find((el) => el.dataset.fold === id);

test("a click on a folder's title hides its tools and another click brings them back", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  assert.equal(headOf(root, "search").getAttribute("aria-expanded"), "true");
  dispatch(headOf(root, "search"), "click");
  assert.deepEqual(rowKeys(root), ["", "ask_codex"]);
  assert.equal(headOf(root, "search").getAttribute("aria-expanded"), "false");
  page.render(NOW); // the next redraw keeps it
  assert.deepEqual(rowKeys(root), ["", "ask_codex"]);
  dispatch(headOf(root, "search"), "click");
  assert.deepEqual(rowKeys(root), ["", "find_files", "text_search", "ask_codex"]);
});

test("a search shows what is folded away, and nothing can be folded meanwhile", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  dispatch(headOf(root, "search"), "click");
  const search = walk(root).find((el) => el.tag === "input" && el.getAttribute("aria-label") === "Find a tool");
  search.value = "find";
  dispatch(search, "input");
  assert.deepEqual(rowKeys(root), ["", "find_files"]);
  assert.equal(headOf(root, "search").disabled, true);
  search.value = "";
  dispatch(search, "input");
  assert.deepEqual(rowKeys(root), ["", "ask_codex"]);
  assert.equal(headOf(root, "search").disabled, false);
});

test("a tool that is open already is brought into sight when a search finds it and it is clicked", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const clickTool = () => dispatch(walk(root).find((el) => el.tag === "button" && el.dataset.key === "find_files"), "click");
  clickTool();
  dispatch(headOf(root, "search"), "click");
  assert.deepEqual(rowKeys(root), ["", "ask_codex"]);
  const search = walk(root).find((el) => el.tag === "input" && el.getAttribute("aria-label") === "Find a tool");
  for (const [text, isClicked] of [["find", true], ["", false]]) {
    search.value = text;
    dispatch(search, "input");
    if (isClicked) clickTool();
  }
  assert.deepEqual(rowKeys(root), ["", "find_files", "text_search", "ask_codex"]);
});

test("the leader board unfolds the folder of the tool it opens, which can be folded again", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  dispatch(headOf(root, "search"), "click");
  dispatch(allWithClass(root, "board-row").find((el) => el.dataset.key === "find_files"), "click");
  assert.deepEqual(rowKeys(root), ["", "find_files", "text_search", "ask_codex"]);
  dispatch(headOf(root, "search"), "click");
  page.render(NOW);
  assert.deepEqual(rowKeys(root), ["", "ask_codex"]);
});
