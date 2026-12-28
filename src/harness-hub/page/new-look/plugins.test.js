import test from "node:test";
import assert from "node:assert/strict";
import { FakeElement, dispatch, useFakePage, walk } from "../../../../dev/new-look/fake-page.js";
import { pluginSections, pluginsNote } from "./plugins-model.js";
import { PluginsPage } from "./plugins.js";

const elements = useFakePage();

const plugin = (parts = {}) => ({
  id: "charts", title: "Charts", description: "Draws charts.", version: "2.1.0", state: "on", parts: ["1 skill"], source: "a-market", problem: "", ...parts,
});
const data = (parts = {}) => ({
  hub: [plugin({ id: "tools", title: "Tools", version: "", source: "" })],
  apps: [{ id: "codex", title: "OpenAI Codex", error: "", plugins: [plugin(), plugin({ id: "maps", title: "Maps", state: "off" })] }],
  ...parts,
});

function setupPage() {
  const calls = [];
  const root = new FakeElement("main");
  root.id = "plugins-page";
  elements.set("plugins-page", root);
  const page = new PluginsPage({ onRefresh: () => calls.push("refresh") });
  const render = (facts = {}) => page.render({ data: data(), isLoading: false, error: "", openHarnesses: ["codex"], ...facts });
  const find = (className) => [...walk(root)].filter((el) => el.classList?.contains(className));
  return { page, root, calls, render, find };
}

test("Agent Hub comes first, then each app with how many of its plugins are on", () => {
  const sections = pluginSections(data(), ["codex"]);
  assert.deepEqual(sections.map(({ title, count }) => [title, count]), [["Agent Hub", "1 of 1 on"], ["OpenAI Codex", "1 of 2 on"]]);
  assert.deepEqual(sections[1].rows.map(({ title, state, details }) => [title, state.word, details]), [
    ["Charts", "On", "1 skill · a-market"],
    ["Maps", "Off", "1 skill · a-market"],
  ]);
});

test("only an app that is known to be closed is called offline, and never the hub", () => {
  const offline = (open) => pluginSections(data(), open).map((section) => section.offline);
  assert.deepEqual(offline(["codex"]), ["", ""]);
  assert.deepEqual(offline(null), ["", ""]);
  assert.deepEqual(offline(["claude"]), ["", "Offline. OpenAI Codex isn't open, so its plugins wait until you open it."]);
});

test("a changed or broken plugin says what is wrong and doesn't count as on", () => {
  const hub = [plugin({ id: "notes", state: "changed" }), plugin({ state: "broken", problem: "plugin.json is missing." })];
  const [section] = pluginSections(data({ hub }), null);
  assert.equal(section.count, "0 of 2 on");
  assert.deepEqual(section.rows.map(({ note }) => note), [
    "Its files changed, so it is off. Read it, then run \"agent-hub plugins enable notes\".",
    "plugin.json is missing.",
  ]);
});

test("an app that did not answer shows its error and isn't called empty", () => {
  const silent = { id: "claude", title: "Claude Code", error: "Claude Code did not list its plugins in time.", plugins: [] };
  const empty = { id: "deepseek", title: "DeepSeek Harness", error: "", plugins: [] };
  const sections = pluginSections(data({ apps: [silent, empty] }), null);
  assert.deepEqual(sections.slice(1).map((section) => [section.error, section.empty, section.count]), [
    [silent.error, "", ""],
    ["", "DeepSeek Harness has no plugins.", ""],
  ]);
});

test("the note says what the page waits for, what went wrong or what to do", () => {
  assert.equal(pluginsNote({ data: null, isLoading: true, error: "" }), "Asking your agent apps for their plugins…");
  assert.equal(pluginsNote({ data: data(), isLoading: true, error: "" }), "");
  assert.equal(pluginsNote({ data: data(), isLoading: false, error: "No answer." }), "Could not list the plugins: No answer.");
  assert.match(pluginsNote({ data: data({ apps: [] }), isLoading: false, error: "" }), /Manage Agent Hub/);
});

test("the page shows the words of each plugin, and the state with its symbol", () => {
  const { render, find } = setupPage();
  render();
  assert.deepEqual(find("plugin-title").map((el) => el.textContent), ["Tools", "Charts", "Maps"]);
  assert.deepEqual(find("plugin-version").map((el) => el.textContent), ["2.1.0", "2.1.0"]);
  assert.deepEqual(find("state").map((el) => [el.textContent, el.dataset.status]), [["On", "done"], ["On", "done"], ["Off", "idle"]]);
  assert.equal(find("plugin-offline").length, 0);
});

test("an app that closes is marked at once, without asking for the plugins again", () => {
  const { calls, render, find } = setupPage();
  render();
  render({ openHarnesses: [] });
  assert.equal(find("plugin-offline").length, 1);
  assert.deepEqual(find("plugin-section").map((el) => el.classList.contains("is-offline")), [false, true]);
  assert.deepEqual(calls, []);
});

test("Refresh asks again, rests while the hub answers, and the old list stays", () => {
  const { page, calls, render, find } = setupPage();
  render();
  dispatch(page.refresh, "click");
  assert.deepEqual(calls, ["refresh"]);
  render({ isLoading: true });
  assert.equal(page.refresh.disabled, true);
  assert.equal(find("plugin").length, 3);
  render({ error: "No answer." });
  assert.equal(page.refresh.disabled, false);
  assert.equal(page.note.text.textContent, "Could not list the plugins: No answer.");
  assert.equal(find("plugin").length, 3);
});

test("the same facts do not build the page again", () => {
  const { render, find } = setupPage();
  render();
  const [first] = find("plugin");
  render();
  assert.equal(find("plugin")[0], first);
});
