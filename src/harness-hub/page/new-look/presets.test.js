import test from "node:test";
import assert from "node:assert/strict";
import { FakeElement, dispatch, useFakePage, walk } from "../../../../dev/new-look/fake-page.js";
import { ROLE_OVERRIDE_SETTINGS } from "../model.js";
import { CHOOSE_MS } from "./motion.js";
import { PresetsPage } from "./presets.js";

const elements = useFakePage();

const models = (parts = {}) => ({
  loading: false,
  error: null,
  workers: [{ agent: "deepseek", model: "deepseek-v3", label: "DeepSeek V3", efforts: ["high", "low"] }],
  auditors: [{ agent: "claude", model: "opus", label: "Opus 5.5", efforts: ["low"] }],
  agents: [],
  generatedAt: 1,
  ...parts,
});

const facts = (settings = {}, parts = {}) => ({
  settings: { preset: "low", ...settings },
  models: models(),
  pipeline: { runs: [], activeRunId: null },
  templates: [],
  ...parts,
});

function setupPage({ onPreset = () => {}, onSave = () => {}, onRefreshModels = () => {}, onRefreshRuns = () => {} } = {}) {
  const root = new FakeElement("div");
  root.id = "presets-page";
  const templatesButton = new FakeElement("button");
  templatesButton.id = "templates-btn";
  elements.set("presets-page", root);
  elements.set("templates-btn", templatesButton);
  const page = new PresetsPage({ onPreset, onSave, onRefreshModels, onRefreshRuns });
  return { page, root, templatesButton };
}

const byLabel = (root, label) => walk(root).find((el) => el.getAttribute("aria-label") === label);
const optionByText = (root, text) => walk(root).find((el) => el.tag === "option" && el.textContent === text);

test("render leaves the lists alone while one is open and shows the new settings after blur", () => {
  for (const opening of ["pointerdown", "keydown"]) {
    const sent = [];
    const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
    page.render(facts());
    const select = byLabel(root, "Implementor: model");
    assert.ok(select, `${opening}: the model list is drawn`);
    const before = select.children.slice();
    const valueBefore = select.value;
    dispatch(select, opening);

    const saved = { agent: "claude", model: "not-offered", effort: "max", label: "Saved model" };
    page.render(facts({ presetWorker: saved }));
    assert.equal(select.children.length, before.length, `${opening}: the open list is not rebuilt`);
    assert.equal(select.children.every((child, index) => child === before[index]), true, `${opening}: the same options stay`);
    assert.equal(select.value, valueBefore, `${opening}: the selection stays`);
    assert.deepEqual(sent, [], `${opening}: no choice was saved`);

    dispatch(select, "blur");
    const unknown = optionByText(select, "Saved model");
    assert.ok(unknown, `${opening}: the saved model is shown after the blur`);
    assert.equal(select.value, unknown.value);
    assert.notEqual(select.value, valueBefore);
    assert.equal(select.children.length, before.length + 1);
  }
});

test("choosing a model saves exactly that one setting", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const select = byLabel(root, "Implementor: model");
  const option = optionByText(select, "DeepSeek V3");
  assert.ok(option, "the offered model is in the list");
  select.value = option.value;
  dispatch(select, "change");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { presetWorker: { agent: "deepseek", model: "deepseek-v3" } });
  assert.deepEqual(Object.keys(sent[0]), ["presetWorker"]);
});

test("the reset button saves null for its setting", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({ presetWorker: { agent: "claude", model: "opus", effort: "high" } }));
  const reset = byLabel(root, "Implementor: back to the default");
  assert.ok(reset, "the reset button is drawn");
  assert.equal(reset.classList.contains("hidden"), false);
  dispatch(reset, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { presetWorker: null });
  assert.deepEqual(Object.keys(sent[0]), ["presetWorker"]);
});

test("Reset all saves null for all twelve role settings", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const resetAll = walk(root).find((el) => el.tag === "button" && el.textContent === "Reset all");
  assert.ok(resetAll, "the Reset all button is drawn");
  dispatch(resetAll, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), [...ROLE_OVERRIDE_SETTINGS].sort());
  assert.equal(ROLE_OVERRIDE_SETTINGS.every((key) => sent[0][key] === null), true);
});

test("choosing a template saves its settings", () => {
  const sent = [];
  const templateSettings = { preset: "medium", presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high" } };
  const { page, templatesButton } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({}, {
    templates: [{ title: "Team A", summary: "A ready-made team", settings: templateSettings }],
  }));
  assert.equal(templatesButton.classList.contains("hidden"), false);
  dispatch(templatesButton, "click");
  const item = walk(document.body).find((el) => el.tag === "button" && el.textContent.includes("Team A"));
  assert.ok(item, "the template menu is open");
  dispatch(item, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], templateSettings);
  assert.equal(document.body.children.length, 0, "choosing closes the menu");
});

test("no templates hides the template button", () => {
  const { page, templatesButton } = setupPage();
  page.render(facts());
  assert.equal(templatesButton.classList.contains("hidden"), true);
  page.render(facts({}, { templates: [{ title: "Team A", summary: "", settings: { preset: "low" } }] }));
  assert.equal(templatesButton.classList.contains("hidden"), false);
});

const moving = (root) => walk(root).filter((element) => element.moves.length > 0);

test("choosing a preset moves the outline over and lines up the badges of its team", () => {
  const { page, root } = setupPage();
  page.render(facts());
  const [, low, medium] = root.querySelectorAll(".team-card");
  low.getBoundingClientRect = () => ({ left: 100, top: 40 });
  medium.getBoundingClientRect = () => ({ left: 300, top: 70 });
  assert.equal(moving(root).length, 0, "the first drawing");

  page.render(facts({ preset: "medium" }));
  const badges = medium.querySelectorAll(".team-member"); // each with the number beside it
  assert.equal(badges.length, 5);
  assert.deepEqual(moving(root), [medium, ...badges]);
  const [outline] = medium.moves;
  assert.deepEqual(outline.frames, [{ transform: "translate(-200px, -30px)" }, { transform: "none" }]);
  assert.equal(outline.options.pseudoElement, "::after");
  assert.equal(outline.options.duration, CHOOSE_MS);
  assert.deepEqual(badges.map((badge) => badge.moves[0].options.delay), [0, 25, 50, 75, 100]);
  assert.deepEqual([...new Set(badges.map((badge) => badge.moves[0].options.duration))], [100]);
});

test("the number of a role stands in the outline of its badge, and one of a role has none", () => {
  const { root } = setupPage();
  const [, , medium, high] = root.querySelectorAll(".team-card");
  const several = (card) => card.querySelectorAll(".is-several").map((el) => [el.dataset.role, el.textContent, el.title]);
  assert.deepEqual(several(medium), [["implementor", "×6", "up to 6 Implementors"]]);
  assert.deepEqual(several(high), [["implementor", "×6", "up to 6 Implementors"], ["auditor", "×4", "4 Reviewers"]]);
  assert.equal(high.querySelectorAll(".team-member").length, 7);
});

test("only a preset that changes in front of the user moves", () => {
  const { page, root } = setupPage();
  page.render(facts());
  page.render(facts({}, { models: models({ generatedAt: 2 }) }));
  page.leave();
  page.render(facts({ preset: "high" }));
  assert.equal(root.querySelectorAll(".team-card")[3].getAttribute("aria-pressed"), "true");
  page.leave();
  page.render(facts({ preset: "high" }));
  assert.equal(moving(root).length, 0);

  page.render(facts({ preset: "medium" }));
  assert.notEqual(moving(root).length, 0);
});
