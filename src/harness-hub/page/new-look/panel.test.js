import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FakeElement, dispatch, useFakePage, walk } from "../../../../dev/new-look/fake-page.js";
import { nodeMarkdown } from "../inspector.js";
import { applyMessage, createState, processNodeId } from "../model.js";
import { DetailsPanel } from "./panel.js";

const fixture = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/panel.json", import.meta.url), "utf8"));
const FIXTURE_NOW = fixture.now;
const FIXTURE_MESSAGES = fixture.streams[0].messages;

const elements = useFakePage();
let root;
let calls;

beforeEach(() => {
  root = new FakeElement("aside");
  root.id = "inspector";
  root.className = "panel hidden";
  root.getBoundingClientRect = () => {
    const width = Math.min(parseFloat(root.style.getPropertyValue("--panel-w")) || 380, root.mostWidth ?? Infinity);
    return { left: 0, top: 0, right: width, bottom: 0, width, height: 0 };
  };
  elements.set("inspector", root);
  calls = { opened: [], closed: 0, located: [], putBack: [], copied: [], changed: 0 };
});

function fixtureState() {
  const state = createState();
  for (const message of FIXTURE_MESSAGES) applyMessage(state, message, FIXTURE_NOW);
  return state;
}

function makePanel(overrides = {}) {
  return new DetailsPanel({
    onOpen: (id) => calls.opened.push(id),
    onClose: () => { calls.closed += 1; },
    onLocate: (id) => calls.located.push(id),
    onPutBack: (id) => calls.putBack.push(id),
    onCopy: (text) => calls.copied.push(text),
    onChange: () => { calls.changed += 1; },
    isMoved: () => false,
    ...overrides,
  });
}

const byLabel = (where, label) => walk(where).find((el) => el.getAttribute("aria-label") === label);
const byClass = (where, name) => walk(where).find((el) => el.classList.contains(name));
const allByClass = (where, name) => walk(where).filter((el) => el.classList.contains(name));
const sectionByHeading = (where, name) =>
  walk(where).find((el) => el.tag === "section"
    && walk(el).some((child) => child.classList.contains("panel-heading-name") && child.textContent === name));
const visibleRows = () => allByClass(root, "panel-step").filter((el) => !el.classList.contains("hidden"));

function stateWithSteps(items, { ended = false } = {}) {
  const now = 10_000;
  const state = createState();
  applyMessage(state, { type: "hello", v: 2, settings: {} }, now);
  applyMessage(state, {
    type: "session",
    session: {
      key: "claude:s1", harness: "claude", title: "Claude Code", status: "working",
      startedAt: 1000, updatedAt: 1000, turn: 1, turnAt: 1000, folder: "/repo",
    },
  }, now);
  applyMessage(state, {
    type: "change",
    change: {
      id: "c1",
      reset: true,
      info: {
        caller: "claude", session: "claude:s1", agent: "deepseek", role: "implementor",
        readOnly: false, started: 1000, title: "Work", prompt: "Do work",
      },
      items,
      ...(ended ? { end: { status: "done", at: 2000 } } : {}),
    },
  }, now);
  return state;
}

test("shows the parts of a chat, its facts links and its hidden card actions", () => {
  const state = fixtureState();
  const panel = makePanel({ isMoved: (id) => id === "session:claude:shop" });
  panel.open("session:claude:shop", state);
  assert.equal(root.classList.contains("hidden"), false);
  assert.equal(panel.nodeId, "session:claude:shop");
  assert.equal(byClass(root, "panel-badge").dataset.role, "architect");
  assert.equal(byClass(root, "panel-role").textContent, "Architect");
  assert.equal(byClass(root, "panel-state").dataset.status, "working");
  assert.equal(byClass(root, "panel-state").textContent, "Working");
  assert.equal(byClass(root, "panel-line").textContent, "Opus · high");
  assert.equal(byClass(root, "panel-title-text").textContent, "Add a checkout page");
  assert.equal(byClass(root, "panel-title-text").title, "Add a checkout page");
  assert.equal(allByClass(root, "panel-fact").length, 6);
  assert.equal(sectionByHeading(root, "Last prompt").classList.contains("hidden"), false);
  assert.equal(sectionByHeading(root, "Last prompt").children[1].textContent, "Add a checkout page\nwith saved cards.");
  assert.equal(byLabel(root, "Copy all").classList.contains("hidden"), false);
  assert.equal(byLabel(root, "Put back").classList.contains("hidden"), false);
  assert.equal(byClass(root, "panel-head-actions").classList.contains("hidden"), true);
  assert.equal(byLabel(root, "Show this card in the middle").classList.contains("hidden"), false);
  assert.equal(sectionByHeading(root, "Steps").classList.contains("hidden"), true);
  assert.equal(sectionByHeading(root, "Answer").classList.contains("hidden"), true);
  assert.equal(sectionByHeading(root, "Error").classList.contains("hidden"), true);
  const helpers = sectionByHeading(root, "Helpers");
  assert.equal(helpers.classList.contains("hidden"), false);
  assert.equal(byClass(helpers, "panel-heading-count").textContent, "5");
  assert.equal(allByClass(helpers, "panel-link").length, 5);
  dispatch(byClass(root, "panel-fact-link"), "click");
  assert.deepEqual(calls.opened, ["process:mcp:5204"]);
});

test("shows a running helper with its steps and navigation", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("call:form", state);
  assert.equal(byClass(root, "panel-badge").dataset.role, "implementor");
  assert.equal(byClass(root, "panel-role").textContent, "Implementor");
  assert.equal(byClass(root, "panel-state").dataset.status, "working");
  assert.equal(byClass(root, "panel-line").textContent, "DeepSeek · high · can edit");
  assert.equal(byClass(root, "panel-title-text").textContent, "Build the form");
  assert.equal(sectionByHeading(root, "Prompt").classList.contains("hidden"), false);
  assert.equal(sectionByHeading(root, "Prompt").children[1].textContent, "Build it.");
  const stepsSection = sectionByHeading(root, "Steps");
  assert.equal(stepsSection.classList.contains("hidden"), false);
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "3");
  const rows = allByClass(root, "panel-step");
  assert.equal(rows.length, 3);
  const failedTool = rows[0];
  assert.equal(failedTool.classList.contains("panel-step-tool"), true);
  assert.equal(byClass(failedTool, "panel-step-mark").dataset.status, "failed");
  assert.equal(byClass(failedTool, "panel-step-tool-text").textContent, "npm test");
  assert.equal(byClass(failedTool, "panel-step-tool-text").title, "npm test");
  assert.equal(byClass(failedTool, "panel-step-word").textContent, "Failed");
  assert.equal(byClass(failedTool, "panel-step-detail").textContent, "Exit code 1");
  const modelError = rows[1];
  assert.equal(modelError.classList.contains("panel-step-error"), true);
  assert.equal(byClass(modelError, "panel-step-message").textContent, "No answer from the model");
  assert.equal(byClass(modelError, "panel-step-detail").textContent, "HTTP 500");
  const workingTool = rows[2];
  assert.equal(workingTool.classList.contains("panel-step-working"), true);
  assert.equal(byClass(workingTool, "panel-step-mark").dataset.status, "working");
  assert.equal(byClass(workingTool, "panel-step-tool-text").textContent, "Tool");
  assert.equal(byClass(workingTool, "panel-step-word").textContent, "Now");
  assert.equal(byClass(root, "panel-step-kind").classList.contains("hidden"), false);
  assert.equal(byClass(root, "panel-step-search").classList.contains("hidden"), true);
  assert.equal(byClass(root, "panel-step-thinking-toggle").classList.contains("hidden"), true);
  assert.equal(byClass(root, "panel-head-actions").classList.contains("hidden"), false);
  for (const label of ["Open the card above", "Previous card", "Next card"]) {
    const button = byLabel(root, label);
    assert.equal(button.disabled, false, label);
  }
  assert.equal(byLabel(root, "Show this card in the middle").classList.contains("hidden"), false);
  dispatch(byLabel(root, "Show this card in the middle"), "click");
  assert.deepEqual(calls.located, ["call:form"]);
});

test("shows errors and puts the answer before the error when both exist", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("call:panel-a", state);
  const errorSection = sectionByHeading(root, "Error");
  assert.equal(errorSection.classList.contains("hidden"), false);
  const errorBox = byClass(errorSection, "panel-box");
  assert.equal(errorBox.textContent, "Two tests failed\nand more");
  assert.equal(errorBox.classList.contains("panel-box-error"), true);
  assert.equal(sectionByHeading(root, "Answer").classList.contains("hidden"), true);
  assert.equal(byClass(root, "panel-steps-note").textContent, "It reported no steps.");
  assert.equal(byClass(root, "panel-steps-note").classList.contains("hidden"), false);

  panel.open("call:panel-b", state);
  assert.equal(sectionByHeading(root, "Answer").classList.contains("hidden"), false);
  assert.equal(sectionByHeading(root, "Error").classList.contains("hidden"), false);
  const order = walk(panel.scrollEl)
    .filter((el) => el.classList.contains("panel-heading-name") && (el.textContent === "Answer" || el.textContent === "Error"))
    .map((el) => el.textContent);
  assert.deepEqual(order, ["Answer", "Error"]);
});

test("shows a program with its window icon and without card actions", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open(processNodeId("mcp:5204"), state);
  assert.equal(byClass(root, "panel-badge").classList.contains("hidden"), true);
  const programIcon = byClass(root, "panel-program-icon");
  assert.equal(programIcon.classList.contains("hidden"), false);
  assert.equal(byClass(programIcon, "icon-window") !== undefined, true);
  assert.equal(byClass(root, "panel-role").textContent, "AI program");
  assert.equal(byClass(root, "panel-head-actions").classList.contains("hidden"), true);
  assert.equal(byClass(root, "panel-line").textContent, "MCP native");
  assert.equal(byClass(root, "panel-title-text").textContent, "Claude Code");
  assert.equal(allByClass(root, "panel-fact").length, 1);
  assert.equal(byClass(root, "panel-fact-label").textContent, "Process ID");
  assert.equal(byClass(root, "panel-fact-value").textContent, "5204");
  const what = sectionByHeading(root, "What it does");
  assert.equal(what.classList.contains("hidden"), false);
  assert.equal(byClass(what, "panel-box").textContent, "Working through MCP");
  assert.equal(byLabel(root, "Copy the prompt").classList.contains("hidden"), true);
  assert.equal(byLabel(root, "Copy all").classList.contains("hidden"), true);
  assert.equal(byLabel(root, "Show this card in the middle").classList.contains("hidden"), true);
  assert.equal(sectionByHeading(root, "Steps").classList.contains("hidden"), true);
  const links = sectionByHeading(root, "Runs these cards");
  assert.equal(links.classList.contains("hidden"), false);
  assert.equal(byClass(links, "panel-heading-count").textContent, "3");
  assert.equal(allByClass(links, "panel-link").length, 3);
});

test("Above, Previous and Next open the right cards and move focus sensibly", () => {
  const state = fixtureState();
  let panel;
  panel = makePanel({
    onOpen: (id) => {
      calls.opened.push(id);
      panel.open(id, state);
    },
  });
  panel.open("call:form", state);
  dispatch(byLabel(root, "Previous card"), "click");
  assert.equal(calls.opened.at(-1), "call:reader");
  assert.equal(panel.nodeId, "call:reader");
  assert.equal(byLabel(root, "Previous card").disabled, true);
  assert.equal(byLabel(root, "Next card").disabled, false);
  assert.equal(globalThis.document.activeElement, byLabel(root, "Close the details"));

  dispatch(byLabel(root, "Next card"), "click");
  assert.equal(calls.opened.at(-1), "call:form");
  assert.equal(panel.nodeId, "call:form");
  assert.equal(byLabel(root, "Next card").disabled, false);
  assert.equal(globalThis.document.activeElement, byLabel(root, "Next card"));

  dispatch(byLabel(root, "Open the card above"), "click");
  assert.equal(calls.opened.at(-1), "session:claude:shop");
  assert.equal(panel.nodeId, "session:claude:shop");
  assert.equal(byClass(root, "panel-head-actions").classList.contains("hidden"), true);
  assert.equal(globalThis.document.activeElement, byLabel(root, "Close the details"));

  panel.open("call:reader", state);
  const before = calls.opened.length;
  dispatch(byLabel(root, "Previous card"), "click");
  assert.equal(calls.opened.length, before);

  panel.open("call:reader", state);
  assert.equal(panel.stepSibling(1), undefined);
  assert.equal(calls.opened.at(-1), "call:form");
  panel.open("call:form", state);
  panel.stepSibling(-1);
  assert.equal(calls.opened.at(-1), "call:reader");
  const afterSibling = calls.opened.length;
  panel.stepSibling(0);
  panel.stepSibling(2);
  assert.equal(calls.opened.length, afterSibling);

  panel.open("session:claude:shop", state);
  const afterChat = calls.opened.length;
  panel.stepSibling(1);
  assert.equal(calls.opened.length, afterChat);
});

test("filter and search change the visible steps and their count", () => {
  const state = stateWithSteps([
    { key: "1", kind: "tool", text: "run tests", state: "done", detail: "ok" },
    { key: "2", kind: "tool", text: "fix lint", state: "failed", detail: "bad" },
    { key: "3", kind: "thinking", text: "First thought\nmore" },
    { key: "4", kind: "thinking", text: "Second thought" },
    { key: "5", kind: "text", text: "I did it" },
    { key: "6", kind: "error", text: "Boom", detail: "trace" },
  ]);
  const panel = makePanel();
  panel.open("call:c1", state);
  const stepsSection = sectionByHeading(root, "Steps");
  assert.equal(sectionByHeading(root, "Steps").classList.contains("hidden"), false);
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "6");
  assert.equal(byClass(root, "panel-step-search").classList.contains("hidden"), false);
  assert.equal(byClass(root, "panel-step-thinking-toggle").classList.contains("hidden"), false);
  const select = walk(byClass(root, "panel-step-kind")).find((el) => el.tag === "select");
  assert.equal(select.getAttribute("aria-label"), "Which steps to show");

  select.value = "error";
  dispatch(select, "change");
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "2 of 6");
  assert.equal(visibleRows().length, 2);
  assert.deepEqual(
    visibleRows().map((row) => byClass(row, "panel-step-tool-text")?.textContent
      ?? byClass(row, "panel-step-message").textContent),
    ["fix lint", "Boom"],
  );
  assert.equal(byClass(root, "panel-step-error").classList.contains("hidden"), false);
  assert.equal(byClass(root, "panel-step-working"), undefined);
  assert.equal(visibleRows()[0].classList.contains("panel-step-joined-above"), false);
  assert.equal(visibleRows()[0].classList.contains("panel-step-joined-below"), true);
  assert.equal(visibleRows()[1].classList.contains("panel-step-joined-above"), true);
  assert.equal(visibleRows()[1].classList.contains("panel-step-joined-below"), false);
  calls.copied = [];
  dispatch(byLabel(root, "Copy the steps"), "click");
  assert.deepEqual(calls.copied, ["fix lint\nbad\nBoom\ntrace"]);

  select.value = "tool";
  dispatch(select, "change");
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "2 of 6");
  assert.equal(visibleRows().map((row) => byClass(row, "panel-step-tool-text")?.textContent).join(","), "run tests,fix lint");

  select.value = "all";
  dispatch(select, "change");
  const search = walk(byClass(root, "panel-step-search")).find((el) => el.tag === "input");
  assert.equal(search.getAttribute("aria-label"), "Find a step");
  assert.equal(search.placeholder, "Find a step");
  search.value = "lint";
  dispatch(search, "input");
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "1 of 6");
  assert.equal(visibleRows().length, 1);
  assert.equal(byClass(visibleRows()[0], "panel-step-tool-text").textContent, "fix lint");

  search.value = "nothing";
  dispatch(search, "input");
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "0 of 6");
  assert.equal(byClass(root, "panel-steps-note").textContent, "No step matches.");
  assert.equal(byClass(root, "panel-steps-note").classList.contains("hidden"), false);

  dispatch(byLabel(root, "Clear the search"), "click");
  assert.equal(search.value, "");
  assert.equal(byClass(stepsSection, "panel-heading-count").textContent, "6");
  assert.equal(globalThis.document.activeElement, search);
});

test("the search appears from SEARCH_FROM steps on", () => {
  const fiveTools = Array.from({ length: 5 }, (_, index) => ({
    key: String(index + 1), kind: "tool", text: `step ${index + 1}`, state: "done",
  }));
  const sixTools = [...fiveTools, { key: "6", kind: "tool", text: "step 6", state: "done" }];
  const panel = makePanel();
  panel.open("call:c1", stateWithSteps(fiveTools));
  assert.equal(byClass(root, "panel-step-search").classList.contains("hidden"), true);
  assert.equal(byClass(root, "panel-step-controls").classList.contains("hidden"), true);
  panel.open("call:c1", stateWithSteps(sixTools));
  assert.equal(byClass(root, "panel-step-search").classList.contains("hidden"), false);
  assert.equal(byClass(root, "panel-step-controls").classList.contains("hidden"), false);
});

test("one button opens every thought and also those that come later", () => {
  const thought = (key) => ({ key, kind: "thinking", text: `Thought ${key}` });
  const state = stateWithSteps([thought("1"), thought("2")]);
  const panel = makePanel();
  panel.open("call:c1", state);
  const button = byClass(root, "panel-step-thinking-toggle");
  const thoughts = () => walk(root).filter((el) => el.classList?.contains("panel-step-thinking"));
  const open = () => thoughts().map((row) => row.getAttribute("aria-expanded") === "true");
  assert.deepEqual([button.textContent, open()], ["Show thinking", [false, false]]);
  dispatch(button, "click");
  assert.deepEqual([button.textContent, open()], ["Hide thinking", [true, true]]);

  applyMessage(state, { type: "change", change: { id: "c1", items: [thought("3")] } }, 11_000);
  panel.render(state);
  assert.deepEqual([button.textContent, open()], ["Hide thinking", [true, true, true]]);

  dispatch(thoughts()[1], "click");
  assert.deepEqual([button.textContent, open()], ["Show thinking", [true, false, true]]);
  dispatch(button, "click");
  assert.deepEqual([button.textContent, open()], ["Hide thinking", [true, true, true]]);
  dispatch(button, "click");
  assert.deepEqual([button.textContent, open()], ["Show thinking", [false, false, false]]);
});

test("opening another card resets the filter, search, thinking folds and scroll", () => {
  const now = 10_000;
  const state = createState();
  applyMessage(state, { type: "hello", v: 2, settings: {} }, now);
  applyMessage(state, {
    type: "session",
    session: {
      key: "claude:s1", harness: "claude", title: "Claude Code", status: "working",
      startedAt: 1000, updatedAt: 1000, turn: 1, turnAt: 1000, folder: "/repo",
    },
  }, now);
  const items = [
    { key: "1", kind: "thinking", text: "First thought" },
    { key: "2", kind: "tool", text: "run tests", state: "done", detail: "ok" },
    { key: "3", kind: "tool", text: "fix lint", state: "done", detail: "ok" },
    { key: "4", kind: "tool", text: "build", state: "done", detail: "ok" },
    { key: "5", kind: "tool", text: "pack", state: "done", detail: "ok" },
    { key: "6", kind: "tool", text: "ship", state: "done", detail: "ok" },
  ];
  const info = { caller: "claude", session: "claude:s1", agent: "deepseek", role: "implementor", readOnly: false, started: 1000 };
  const first = { id: "c1", reset: true, info: { ...info, title: "First", prompt: "One" }, items };
  applyMessage(state, { type: "change", change: first }, now);
  applyMessage(state, {
    type: "change",
    change: {
      id: "c2", reset: true, info: { ...info, title: "Second", prompt: "Two" },
      items: [{ key: "1", kind: "thinking", text: "Other" }], end: { status: "done", at: 2000 },
    },
  }, now);
  const panel = makePanel();
  panel.scrollEl.scrollHeight = 1000;
  panel.scrollEl.clientHeight = 200;
  panel.open("call:c1", state);
  assert.equal(panel.scrollEl.scrollTop, 1000);
  dispatch(byClass(root, "panel-step-thinking"), "click");
  assert.equal(byClass(root, "panel-step-thinking").getAttribute("aria-expanded"), "true");
  const select = walk(byClass(root, "panel-step-kind")).find((el) => el.tag === "select");
  const search = walk(byClass(root, "panel-step-search")).find((el) => el.tag === "input");
  select.value = "tool";
  dispatch(select, "change");
  search.value = "lint";
  dispatch(search, "input");
  panel.scrollEl.scrollTop = 300;
  dispatch(panel.scrollEl, "scroll");
  panel.render(state);
  assert.equal(select.value, "tool");
  assert.equal(search.value, "lint");
  assert.equal(byClass(sectionByHeading(root, "Steps"), "panel-heading-count").textContent, "1 of 6");
  assert.equal(panel.scrollEl.scrollTop, 300);

  panel.open("call:c2", state);
  assert.equal(select.value, "all");
  assert.equal(search.value, "");
  assert.equal(panel.scrollEl.scrollTop, 0);
  assert.equal(panel.stickToBottom, false);
  assert.equal(byClass(root, "panel-step-thinking").getAttribute("aria-expanded"), "false");
  panel.open("call:c1", state);
  assert.equal(select.value, "all");
  assert.equal(search.value, "");
  assert.equal(byClass(root, "panel-step-thinking").getAttribute("aria-expanded"), "false");
  assert.equal(panel.scrollEl.scrollTop, 1000);
});

test("thinking steps open one by one and all at once", () => {
  const state = stateWithSteps([
    { key: "1", kind: "thinking", text: "First thought\nmore" },
    { key: "2", kind: "thinking", text: "Second thought" },
  ]);
  const panel = makePanel();
  panel.open("call:c1", state);
  let rows = allByClass(root, "panel-step-thinking");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].getAttribute("aria-expanded"), "false");
  assert.equal(byClass(rows[0], "panel-step-thought").classList.contains("hidden"), true);
  assert.equal(byClass(rows[0], "panel-step-thinking-preview").textContent, "First thought");
  assert.equal(byClass(rows[0], "panel-step-thinking-preview").classList.contains("hidden"), false);
  assert.equal(byClass(rows[0], "icon-caret-right") !== undefined, true);
  dispatch(rows[0], "click");
  assert.equal(rows[0].getAttribute("aria-expanded"), "true");
  assert.equal(byClass(rows[0], "panel-step-thinking-preview").classList.contains("hidden"), true);
  assert.equal(byClass(rows[0], "panel-step-thought").classList.contains("hidden"), false);
  assert.equal(byClass(rows[0], "panel-step-thought").textContent, "First thought\nmore");
  assert.equal(byClass(rows[0], "icon-caret-down") !== undefined, true);
  assert.equal(rows[1].getAttribute("aria-expanded"), "false");
  assert.equal(byClass(root, "panel-step-thinking-toggle").textContent, "Show thinking");

  dispatch(byClass(root, "panel-step-thinking-toggle"), "click");
  rows = allByClass(root, "panel-step-thinking");
  assert.equal(rows.every((row) => row.getAttribute("aria-expanded") === "true"), true);
  assert.equal(byClass(root, "panel-step-thinking-toggle").textContent, "Hide thinking");
  dispatch(byClass(root, "panel-step-thinking-toggle"), "click");
  rows = allByClass(root, "panel-step-thinking");
  assert.equal(rows.every((row) => row.getAttribute("aria-expanded") === "false"), true);
  assert.equal(rows.every((row) => byClass(row, "panel-step-thinking-preview").classList.contains("hidden") === false), true);
  assert.equal(rows.every((row) => byClass(row, "panel-step-thought").classList.contains("hidden") === true), true);
  assert.equal(byClass(root, "panel-step-thinking-toggle").textContent, "Show thinking");
});

test("an unchanged render keeps DOM nodes and changing a step keeps the prompt nodes", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("call:reader", state);
  const prompt = sectionByHeading(root, "Prompt");
  const promptBox = byClass(prompt, "panel-box");
  const promptCopy = byLabel(root, "Copy the prompt");
  const answerBox = byClass(sectionByHeading(root, "Answer"), "panel-box");
  const thinkingRow = byClass(root, "panel-step-thinking");
  const toolRow = allByClass(root, "panel-step-tool")[0];
  const title = byClass(root, "panel-title-text");
  panel.scrollEl.scrollTop = 50;
  panel.scrollEl.scrollHeight = 500;
  panel.scrollEl.clientHeight = 100;

  panel.render(state);
  assert.equal(sectionByHeading(root, "Prompt"), prompt);
  assert.equal(byClass(prompt, "panel-box"), promptBox);
  assert.equal(byLabel(root, "Copy the prompt"), promptCopy);
  assert.equal(byClass(sectionByHeading(root, "Answer"), "panel-box"), answerBox);
  assert.equal(byClass(root, "panel-step-thinking"), thinkingRow);
  assert.equal(allByClass(root, "panel-step-tool")[0], toolRow);
  assert.equal(byClass(root, "panel-title-text"), title);
  assert.equal(panel.scrollEl.scrollTop, 50);

  applyMessage(state, {
    type: "change",
    change: { id: "reader", items: [{ key: "1", text: "search payments", detail: "5 files" }] },
  }, FIXTURE_NOW);
  panel.render(state);
  assert.equal(sectionByHeading(root, "Prompt"), prompt);
  assert.equal(byClass(prompt, "panel-box"), promptBox);
  assert.equal(byLabel(root, "Copy the prompt"), promptCopy);
  assert.equal(byClass(sectionByHeading(root, "Answer"), "panel-box"), answerBox);
  assert.equal(byClass(root, "panel-step-thinking"), thinkingRow);
  assert.equal(allByClass(root, "panel-step-tool")[0], toolRow);
  assert.equal(byClass(toolRow, "panel-step-tool-text").textContent, "search payments");
  assert.equal(byClass(toolRow, "panel-step-detail").textContent, "5 files");
  assert.equal(panel.scrollEl.scrollTop, 50);
});

test("closes when the card is gone and the close button only calls onClose", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("call:reader", state);
  const changedBefore = calls.changed;
  dispatch(byLabel(root, "Close the details"), "click");
  assert.equal(calls.closed, 1);
  assert.equal(panel.nodeId, "call:reader");
  assert.equal(root.classList.contains("hidden"), false);

  panel.close();
  assert.equal(calls.closed, 1);
  assert.equal(panel.nodeId, null);
  assert.equal(root.classList.contains("hidden"), true);
  assert.equal(calls.changed > changedBefore, true);

  panel.open("call:reader", state);
  const changedBeforeDrop = calls.changed;
  applyMessage(state, { type: "drop", ids: ["reader"] }, FIXTURE_NOW);
  panel.render(state);
  assert.equal(panel.nodeId, null);
  assert.equal(root.classList.contains("hidden"), true);
  assert.equal(calls.changed > changedBeforeDrop, true);
});

test("copy buttons copy the prompt, steps, answer, error and the card markdown", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("call:reader", state);
  dispatch(byLabel(root, "Copy the prompt"), "click");
  assert.equal(calls.copied.at(-1), "Where are payments?");
  dispatch(byLabel(root, "Copy the steps"), "click");
  assert.equal(calls.copied.at(-1), "search payment\n3 files\nIt must be in Orders.");
  dispatch(byLabel(root, "Copy the answer"), "click");
  assert.equal(calls.copied.at(-1), "In src/orders.");
  dispatch(byLabel(root, "Copy all"), "click");
  assert.equal(calls.copied.at(-1), nodeMarkdown(state, "call:reader"));

  panel.open("call:panel-a", state);
  dispatch(byLabel(root, "Copy the error"), "click");
  assert.equal(calls.copied.at(-1), "Two tests failed\nand more");

  panel.open(processNodeId("mcp:5204"), state);
  assert.equal(byLabel(root, "Copy the prompt").classList.contains("hidden"), true);
});

test("Put back is shown only for a moved card and calls onPutBack", () => {
  const state = fixtureState();
  let moved = false;
  let panelId = null;
  const panel = makePanel({ isMoved: (id) => { panelId = id; return moved; } });
  panel.open("call:reader", state);
  assert.equal(panelId, "call:reader");
  assert.equal(byLabel(root, "Put back").classList.contains("hidden"), true);
  moved = true;
  panel.render(state);
  assert.equal(byLabel(root, "Put back").classList.contains("hidden"), false);
  dispatch(byLabel(root, "Put back"), "click");
  assert.deepEqual(calls.putBack, ["call:reader"]);
  moved = false;
  panel.render(state);
  assert.equal(byLabel(root, "Put back").classList.contains("hidden"), true);
});

test("the edge changes the width by keyboard, drag and double-click", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("call:reader", state);
  const edge = byClass(root, "panel-edge");
  assert.equal(edge.getAttribute("role"), "separator");
  assert.equal(edge.getAttribute("aria-orientation"), "vertical");
  assert.equal(edge.getAttribute("aria-label"), "Width of the details");
  assert.equal(edge.tabIndex, 0);

  dispatch(edge, "keydown", { key: "ArrowRight" });
  assert.equal(root.style.getPropertyValue("--panel-w"), "360px");
  for (let index = 0; index < 5; index += 1) dispatch(edge, "keydown", { key: "ArrowRight" });
  assert.equal(root.style.getPropertyValue("--panel-w"), "300px");
  dispatch(edge, "keydown", { key: "ArrowLeft" });
  assert.equal(root.style.getPropertyValue("--panel-w"), "320px");
  assert.equal(edge.getAttribute("aria-valuenow"), "320");
  dispatch(edge, "dblclick");
  assert.equal(root.style.getPropertyValue("--panel-w"), "380px");

  dispatch(edge, "pointerdown", { button: 0, clientX: 500, pointerId: 1 });
  assert.equal(root.classList.contains("panel-resizing"), true);
  dispatch(edge, "pointermove", { clientX: 420 });
  assert.equal(root.style.getPropertyValue("--panel-w"), "460px");
  dispatch(edge, "pointerup", { clientX: 420 });
  assert.equal(root.classList.contains("panel-resizing"), false);
  dispatch(edge, "pointermove", { clientX: 100 });
  assert.equal(root.style.getPropertyValue("--panel-w"), "460px");

  // A small window shows less than that. The next step starts from what is seen.
  root.mostWidth = 420;
  dispatch(edge, "keydown", { key: "ArrowRight" });
  assert.equal(root.style.getPropertyValue("--panel-w"), "400px");
});

test("Escape first clears the search that you type in", () => {
  const panel = makePanel();
  panel.open("call:c1", stateWithSteps(["1", "2", "3", "4", "5", "6"].map((key) => ({ key, kind: "text", text: `Step ${key}` }))));
  const search = walk(byClass(root, "panel-step-search")).find((el) => el.tag === "input");
  const shown = () => allByClass(root, "panel-step").filter((row) => !row.classList.contains("hidden")).length;
  search.focus();
  assert.equal(panel.endSearch(), false);
  search.value = "step 2";
  dispatch(search, "input");
  assert.equal(shown(), 1);
  assert.equal(panel.endSearch(), true);
  assert.deepEqual([search.value, shown(), panel.endSearch()], ["", 6, false]);

  search.value = "step 2";
  dispatch(search, "input");
  globalThis.document.activeElement = null;
  assert.equal(panel.endSearch(), false, "the keyboard is somewhere else");
  assert.equal(shown(), 1);
});

test("the list of kinds stays while it leaves something out, and nothing can be copied then", () => {
  const state = stateWithSteps([
    { key: "1", kind: "tool", text: "run tests", state: "done" },
    { key: "2", kind: "text", text: "All green" },
  ]);
  const panel = makePanel();
  panel.open("call:c1", state);
  const copy = byLabel(root, "Copy the steps");
  assert.equal(copy.classList.contains("hidden"), false);
  const select = walk(byClass(root, "panel-step-kind")).find((el) => el.tag === "select");
  select.value = "error";
  dispatch(select, "change");
  assert.equal(copy.classList.contains("hidden"), true);

  // Its last text becomes the answer, so only one kind is left.
  applyMessage(state, { type: "change", change: { id: "c1", end: { status: "done", at: 9000, answer: "All green" } } }, 10_000);
  panel.render(state);
  assert.equal(byClass(root, "panel-step-kind").classList.contains("hidden"), false);
  select.value = "all";
  dispatch(select, "change");
  assert.equal(copy.classList.contains("hidden"), false);
});

test("a running helper sticks to the end until scrolled up, and jump returns", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.scrollEl.scrollHeight = 1000;
  panel.scrollEl.clientHeight = 200;
  panel.open("call:form", state);
  assert.equal(panel.scrollEl.scrollTop, 1000);
  assert.equal(panel.jumpButton.classList.contains("hidden"), true);

  panel.scrollEl.scrollTop = 300;
  dispatch(panel.scrollEl, "scroll");
  assert.equal(panel.stickToBottom, false);
  assert.equal(panel.jumpButton.classList.contains("hidden"), false);
  panel.render(state);
  assert.equal(panel.scrollEl.scrollTop, 300);

  dispatch(panel.jumpButton, "click");
  assert.equal(panel.scrollEl.scrollTop, 1000);
  assert.equal(panel.jumpButton.classList.contains("hidden"), true);
  assert.equal(panel.stickToBottom, true);

  panel.render(state);
  assert.equal(panel.scrollEl.scrollTop, 1000);
});

test("a chat and a program have nothing newest to jump to", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.scrollEl.scrollHeight = 1000;
  panel.scrollEl.clientHeight = 200;
  for (const id of ["session:claude:shop", processNodeId("mcp:5204")]) {
    panel.open(id, state);
    assert.equal(panel.scrollEl.scrollTop, 0, id);
    assert.equal(panel.jumpButton.classList.contains("hidden"), true, id);
  }
});

test("a thought opened at the end stays where it is when more arrives", () => {
  const state = stateWithSteps([{ key: "1", kind: "thinking", text: "First thought\nmore" }]);
  const panel = makePanel();
  panel.scrollEl.scrollHeight = 1000;
  panel.scrollEl.clientHeight = 200;
  panel.open("call:c1", state);
  panel.scrollEl.scrollTop = 800; // a browser stops there
  panel.scrollEl.scrollHeight = 1300; // the thought is longer than what is left
  dispatch(byClass(root, "panel-step-thinking"), "click");
  assert.equal(panel.jumpButton.classList.contains("hidden"), false);
  panel.render(state);
  assert.equal(panel.scrollEl.scrollTop, 800);
});

test("a step that becomes another kind keeps its place", () => {
  const state = stateWithSteps([
    { key: "1", kind: "thinking", text: "First thought" },
    { key: "2", kind: "tool", text: "run tests", state: "done" },
  ]);
  const panel = makePanel();
  panel.open("call:c1", state);
  applyMessage(state, { type: "change", change: { id: "c1", items: [{ key: "1", kind: "text", text: "Said aloud" }] } }, 10_000);
  panel.render(state);
  const rows = allByClass(root, "panel-step");
  assert.deepEqual(rows.map((row) => row.classList.contains("panel-step-text")), [true, false]);
});

test("tick changes only the running time value", () => {
  const realNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  try {
    const state = createState();
    applyMessage(state, { type: "hello", v: 2, settings: {} }, now);
    applyMessage(state, {
      type: "session",
      session: {
        key: "claude:t", harness: "claude", title: "Claude Code", status: "working",
        startedAt: 1000, updatedAt: 1000, turn: 1, turnAt: 1000, folder: "/repo",
      },
    }, now);
    applyMessage(state, {
      type: "change",
      change: {
        id: "run",
        reset: true,
        info: {
          caller: "claude", session: "claude:t", agent: "deepseek", role: "implementor",
          readOnly: false, started: 1000, title: "Work", prompt: "Hi",
        },
      },
    }, now);
    const panel = makePanel();
    panel.open("call:run", state);
    const timeFact = allByClass(root, "panel-fact").find((el) => byClass(el, "panel-fact-label")?.textContent === "Running for");
    assert.ok(timeFact, "the running time fact is shown");
    const value = byClass(timeFact, "panel-fact-value");
    assert.equal(value.textContent, "9s");
    const promptBox = byClass(sectionByHeading(root, "Prompt"), "panel-box");
    now = 11_000;
    panel.tick();
    assert.equal(value.textContent, "10s");
    assert.equal(byClass(timeFact, "panel-fact-value"), value);
    assert.equal(byClass(sectionByHeading(root, "Prompt"), "panel-box"), promptBox);
    panel.tick();
    assert.equal(value.textContent, "10s");
    assert.equal(byClass(timeFact, "panel-fact-value"), value);
  } finally {
    Date.now = realNow;
  }
});

test("a focused link keeps the keyboard when helpers reorder and when the time fact changes", () => {
  const state = fixtureState();
  const panel = makePanel();
  panel.open("session:claude:shop", state);
  const link = (title) => allByClass(root, "panel-link").find((el) => el.title === title);
  const order = () => allByClass(root, "panel-link").map((el) => el.title);

  const formLink = link("Build the form");
  assert.equal(order()[0], "Build the form");
  formLink.focus();
  assert.equal(globalThis.document.activeElement, formLink);
  applyMessage(state, {
    type: "change",
    change: { id: "form", end: { status: "done", at: FIXTURE_NOW } },
  }, FIXTURE_NOW);
  panel.render(state);
  const doneFormLink = link("Build the form");
  assert.notEqual(doneFormLink, formLink, "the link was moved");
  assert.notEqual(order()[0], "Build the form", "the order did not change");
  assert.equal(globalThis.document.activeElement, doneFormLink);

  const firstLink = link("First opinion");
  firstLink.focus();
  assert.equal(globalThis.document.activeElement, firstLink);
  applyMessage(state, {
    type: "change",
    change: {
      id: "panel-a",
      reset: true,
      items: [{ key: "1", kind: "tool", text: "work", state: "running" }],
    },
  }, FIXTURE_NOW);
  panel.render(state);
  const startedLink = link("First opinion");
  assert.equal(order()[0], "First opinion", "the started helper is not first");
  assert.equal(globalThis.document.activeElement, startedLink);

  const programState = fixtureState();
  panel.open("call:form", programState);
  const programLink = byClass(root, "panel-fact-link");
  assert.ok(programLink);
  programLink.focus();
  assert.equal(globalThis.document.activeElement, programLink);
  applyMessage(programState, {
    type: "change",
    change: { id: "form", end: { status: "done", at: FIXTURE_NOW } },
  }, FIXTURE_NOW);
  panel.render(programState);
  assert.equal(
    allByClass(root, "panel-fact-label").some((el) => el.textContent === "Took"),
    true,
    "Running for did not become Took",
  );
  const focusedProgramLink = byClass(root, "panel-fact-link");
  assert.ok(focusedProgramLink);
  assert.equal(root.contains(focusedProgramLink), true);
  assert.equal(globalThis.document.activeElement, focusedProgramLink);
  assert.equal(focusedProgramLink.textContent, "DeepSeek Harness · 7001");
});
