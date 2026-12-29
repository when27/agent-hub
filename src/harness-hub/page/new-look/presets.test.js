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

function setupPage({ onPreset = () => {}, onSave = () => {}, onRefreshModels = () => {}, onRefreshRuns = () => {}, onCopy = () => {} } = {}) {
  const root = new FakeElement("div");
  root.id = "presets-page";
  const templatesButton = new FakeElement("button");
  templatesButton.id = "templates-btn";
  elements.set("presets-page", root);
  elements.set("templates-btn", templatesButton);
  const page = new PresetsPage({ onPreset, onSave, onRefreshModels, onRefreshRuns, onCopy });
  return { page, root, templatesButton };
}

const byLabel = (root, label) => walk(root).find((el) => el.getAttribute("aria-label") === label);
const withClass = (root, name) => walk(root).find((el) => el.classList.contains(name));
const allWithClass = (root, name) => walk(root).filter((el) => el.classList.contains(name));
const optionByText = (root, text) => walk(root).find((el) => el.tag === "option" && el.textContent === text);
const picker = (body, role) => body.children.find((child) => child.classList?.contains("model-picker-popover"));

function openPicker(root, role = "Implementor") {
  const trigger = byLabel(root, `${role}: model`);
  assert.ok(trigger, `${role}: the model trigger is drawn`);
  dispatch(trigger, "click");
  const popover = picker(document.body);
  assert.ok(popover, "the model picker opens");
  return { trigger, popover };
}

function typeInPicker(popover, value) {
  const search = withClass(popover, "model-picker-search");
  assert.ok(search, "the picker has a search field");
  search.value = value;
  dispatch(search, "input");
  return search;
}

test("render leaves the open model picker alone and shows the new settings after it closes", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const { trigger, popover } = openPicker(root);
  const before = allWithClass(popover, "model-picker-option");
  assert.ok(before.length >= 2);

  const saved = { agent: "claude", model: "not-offered", effort: "max", label: "Saved model" };
  page.render(facts({ presetWorker: saved }));
  assert.equal(document.body.children.includes(popover), true, "the open picker is not rebuilt");
  assert.deepEqual(allWithClass(popover, "model-picker-option"), before, "the same options stay");
  assert.deepEqual(sent, [], "no choice was saved");

  dispatch(trigger, "click"); // closes the picker and lets the page catch up
  assert.equal(document.body.children.includes(popover), false);
  const after = byLabel(root, "Implementor: model");
  assert.ok(after.textContent.includes("Saved model"));
  assert.equal(allWithClass(after, "model-custom-badge").some((badge) => !badge.classList.contains("hidden")), true);
});

test("choosing a model saves exactly that one setting", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const { popover } = openPicker(root);
  const option = allWithClass(popover, "model-picker-option").find((button) => button.textContent.includes("DeepSeek V3"));
  assert.ok(option, "the offered model is in the list");
  dispatch(option, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { presetWorker: { agent: "deepseek", model: "deepseek-v3" } });
  assert.deepEqual(Object.keys(sent[0]), ["presetWorker"]);
  assert.equal(document.body.children.length, 0, "choosing closes the picker");
});

test("the picker searches live, shows provider icons and closes on Escape back to its trigger", () => {
  const sent = [];
  const extraWorker = { agent: "claude", model: "opus", label: "Opus 5.5" };
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({}, { models: models({ workers: [models().workers[0], extraWorker] }) }));
  const { trigger, popover } = openPicker(root);
  const search = withClass(popover, "model-picker-search");
  assert.equal(search.tag, "input");
  assert.equal(search.placeholder, "Search or type a model ID…");
  assert.equal(document.activeElement, search, "the search field is focused on open");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const icons = allWithClass(popover, "provider-icon");
  assert.ok(icons.length >= 3, "the default and model options have provider icons");
  assert.equal(icons.some((icon) => icon.dataset.provider === "deepseek"), true);
  assert.equal(icons.some((icon) => icon.dataset.provider === "claude"), true);
  assert.equal(allWithClass(popover, "model-picker-group-label").some((label) => label.textContent.includes("DeepSeek")), true);

  typeInPicker(popover, "opus");
  const filtered = allWithClass(popover, "model-picker-option");
  assert.equal(filtered.some((button) => button.textContent.includes("Opus 5.5")), true);
  assert.equal(filtered.some((button) => button.textContent.includes("DeepSeek V3")), false);
  assert.equal(allWithClass(popover, "model-picker-custom")[0].classList.contains("hidden"), false);

  typeInPicker(popover, "nothing-matches");
  assert.equal(allWithClass(popover, "model-picker-empty").length, 1);
  assert.equal(allWithClass(popover, "model-picker-use")[0].textContent, "Use custom model: nothing-matches");

  dispatch(search, "keydown", { key: "Escape" });
  assert.equal(document.body.children.includes(popover), false);
  assert.equal(document.activeElement, trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.deepEqual(sent, []);
});

test("keyboard navigation highlights options and Enter chooses the highlighted one", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const { popover } = openPicker(root);
  const search = withClass(popover, "model-picker-search");
  dispatch(search, "keydown", { key: "ArrowDown" });
  dispatch(search, "keydown", { key: "ArrowDown" });
  const highlighted = allWithClass(popover, "model-picker-option").filter((button) => button.classList.contains("is-highlighted"));
  assert.equal(highlighted.length, 1);
  assert.ok(highlighted[0].textContent.includes("DeepSeek V3"));
  dispatch(search, "keydown", { key: "Enter" });
  assert.deepEqual(sent[0], { presetWorker: { agent: "deepseek", model: "deepseek-v3" } });
});

test("typing a custom model infers the agent, lets an agent chip override it and saves", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const { popover } = openPicker(root);
  const search = typeInPicker(popover, "claude-opus-4-6");
  const custom = withClass(popover, "model-picker-custom");
  assert.equal(custom.classList.contains("hidden"), false);
  const use = withClass(popover, "model-picker-use");
  assert.equal(use.textContent, "Use custom model: claude-opus-4-6");
  assert.equal(allWithClass(use, "provider-icon")[0].dataset.provider, "claude");
  const claudeChip = allWithClass(custom, "model-picker-agent").find((chip) => chip.textContent.includes("Claude"));
  assert.equal(claudeChip.getAttribute("aria-pressed"), "true", "the Claude agent is inferred");
  const codexChip = allWithClass(custom, "model-picker-agent").find((chip) => chip.textContent.includes("Codex"));
  dispatch(codexChip, "click");
  assert.equal(document.activeElement, search, "focus returns to the search after picking an agent");
  const current = allWithClass(popover, "model-picker-agent").find((chip) => chip.textContent.includes("Codex"));
  assert.equal(current.getAttribute("aria-pressed"), "true");
  const currentUse = withClass(popover, "model-picker-use");
  assert.equal(allWithClass(currentUse, "provider-icon")[0].dataset.provider, "claude", "the model name still wins over the wrapper agent");
  dispatch(currentUse, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { presetWorker: { agent: "codex", model: "claude-opus-4-6" } });
  assert.equal(document.body.children.length, 0);

  page.render(facts({ presetWorker: { agent: "codex", model: "claude-opus-4-6" } }));
  const effort = byLabel(root, "Implementor: effort");
  assert.ok(effort, "custom models get an effort list");
  assert.equal(effort.parentElement.classList.contains("hidden"), false);
  assert.deepEqual(
    walk(effort).filter((el) => el.tag === "option").map((el) => el.textContent),
    ["Default", "low", "medium", "high", "xhigh", "max"],
  );
  effort.value = "high";
  dispatch(effort, "change");
  assert.deepEqual(sent.at(-1), { presetWorker: { agent: "codex", model: "claude-opus-4-6", effort: "high" } });
});

test("an invalid custom model shows an inline error and cannot be applied", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const { popover } = openPicker(root);
  typeInPicker(popover, "claude opus");
  const error = withClass(popover, "model-picker-error");
  assert.equal(error.classList.contains("hidden"), false);
  assert.match(error.textContent, /cannot contain spaces/);
  const use = withClass(popover, "model-picker-use");
  assert.equal(use.disabled, true);
  dispatch(use, "click");
  assert.deepEqual(sent, []);
});

test("a saved custom model keeps every effort and can change from high to medium", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({ presetWorker: { agent: "codex", model: "claude-opus-4-6", effort: "high" } }));
  const effort = byLabel(root, "Implementor: effort");
  assert.ok(effort, "custom models get an effort list");
  assert.equal(effort.parentElement.classList.contains("hidden"), false);
  assert.deepEqual(
    walk(effort).filter((el) => el.tag === "option").map((el) => el.textContent),
    ["Default", "low", "medium", "high", "xhigh", "max"],
  );
  effort.value = "medium";
  dispatch(effort, "change");
  assert.deepEqual(sent.at(-1), { presetWorker: { agent: "codex", model: "claude-opus-4-6", effort: "medium" } });

  page.render(facts({ presetWorker: { agent: "codex", model: "claude-opus-4-6", effort: "turbo" } }));
  assert.deepEqual(
    walk(byLabel(root, "Implementor: effort")).filter((el) => el.tag === "option").map((el) => el.textContent),
    ["Default", "low", "medium", "high", "xhigh", "max", "turbo"],
  );
});

test("keyboard arrows set aria-activedescendant and Enter on a focused option or chip keeps its own action", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts());
  const { popover } = openPicker(root);
  const search = withClass(popover, "model-picker-search");
  const options = allWithClass(popover, "model-picker-option");
  assert.ok(options.length >= 2);
  assert.equal(new Set(options.map((option) => option.id)).size, options.length, "each option has a unique id");
  assert.equal(options.every((option) => option.id.startsWith("model-option-")), true);
  assert.equal(search.getAttribute("aria-activedescendant"), null);

  dispatch(search, "keydown", { key: "ArrowDown" });
  const first = allWithClass(popover, "model-picker-option").find((button) => button.classList.contains("is-highlighted"));
  assert.ok(first);
  assert.equal(search.getAttribute("aria-activedescendant"), first.id);
  dispatch(search, "keydown", { key: "ArrowDown" });
  const second = allWithClass(popover, "model-picker-option").find((button) => button.classList.contains("is-highlighted"));
  assert.notEqual(second.id, first.id);
  assert.equal(search.getAttribute("aria-activedescendant"), second.id);
  dispatch(search, "keydown", { key: "ArrowUp" });
  assert.equal(search.getAttribute("aria-activedescendant"), first.id);

  const other = allWithClass(popover, "model-picker-option")
    .find((button) => !button.classList.contains("is-highlighted") && button.textContent.includes("DeepSeek V3"));
  assert.ok(other);
  dispatch(other, "keydown", { key: "Enter" });
  assert.deepEqual(sent, [], "the popover does not choose for a focused option button");
  dispatch(other, "click");
  assert.deepEqual(sent, [{ presetWorker: { agent: "deepseek", model: "deepseek-v3" } }]);

  const { popover: nextPopover } = openPicker(root);
  const nextSearch = typeInPicker(nextPopover, "claude-opus-4-6");
  const chip = allWithClass(nextPopover, "model-picker-agent").find((button) => button.textContent.includes("Claude"));
  assert.ok(chip);
  dispatch(chip, "keydown", { key: "Enter" });
  assert.equal(sent.length, 1, "Enter on an agent chip does not apply the custom model");
  dispatch(nextSearch, "keydown", { key: "Enter" });
  assert.equal(sent.length, 2, "Enter in the search applies the custom model");
});

test("the reset button saves null for its setting and returns focus to the picker trigger", () => {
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
  assert.equal(document.activeElement, byLabel(root, "Implementor: model"));
});

test("Reset all saves null for all twelve role settings", () => {
  const sent = [];
  const { page, root } = setupPage({ onSave: (values) => sent.push(values) });
  page.render(facts({}, { models: models({ loading: true }) }));
  const resetAll = walk(root).find((el) => el.tag === "button" && el.textContent === "Reset all");
  assert.ok(resetAll, "the Reset all button is drawn");
  dispatch(resetAll, "click");
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), [...ROLE_OVERRIDE_SETTINGS].sort());
  assert.equal(ROLE_OVERRIDE_SETTINGS.every((key) => sent[0][key] === null), true);
  assert.ok(document.activeElement?.classList.contains("model-picker-trigger"));
});

test("Copy preset copies the portable JSON without null roles or local labels", () => {
  const copied = [];
  const { page, root } = setupPage({ onCopy: (text) => copied.push(text) });
  page.render(facts({
    presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high", label: "Local label" },
    presetReader: null,
  }));
  const copy = walk(root).find((el) => el.tag === "button" && el.textContent === "Copy preset");
  assert.ok(copy, "the Copy preset button is drawn");
  assert.ok(allWithClass(copy, "icon-copy").length === 1);
  dispatch(copy, "click");
  assert.equal(copied.length, 1);
  assert.equal(copied[0].includes("Local label"), false);
  assert.deepEqual(JSON.parse(copied[0]), {
    version: 1,
    preset: "low",
    roles: { presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high" } },
  });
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
