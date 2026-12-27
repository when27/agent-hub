import test from "node:test";
import assert from "node:assert/strict";
import { FakeElement, dispatch, useFakePage, walk } from "../../../../dev/new-look/fake-page.js";
import { settingSections, UPDATES_TITLE } from "./settings-model.js";
import { SettingsPage } from "./settings.js";

const elements = useFakePage();

const baseSettings = (parts = {}) => ({
  open: "prompt",
  reopen: "new-chat",
  closeWithHarnesses: true,
  alwaysOnTop: false,
  theme: "system",
  show: "task",
  minimap: true,
  ...parts,
});

const facts = (parts = {}) => ({
  settings: baseSettings(),
  canPin: false,
  version: "0.11.0",
  update: null,
  agentApps: "",
  busy: "",
  ...parts,
});

function setupPage(handlers = {}) {
  const sent = [];
  const calls = [];
  const root = new FakeElement("main");
  root.id = "settings-page";
  elements.set("settings-page", root);
  const page = new SettingsPage({
    onSave: (values) => sent.push(values),
    onCheck: () => calls.push("check"),
    onUpdate: () => calls.push("update"),
    onRestart: () => calls.push("restart"),
    ...handlers,
  });
  return { page, root, sent, calls };
}

const byLabel = (root, label) => walk(root).find((el) => el.getAttribute("aria-label") === label);

function rowByLabel(root, label) {
  const labelEl = walk(root).find((el) => el.classList.contains("setting-label") && el.textContent === label);
  return labelEl ? labelEl.parent?.parent ?? null : null;
}

test("every setting row is there with its hint, control and current value", () => {
  const { page, root } = setupPage();
  const current = facts();
  page.render(current);
  const sections = settingSections(false);
  const heads = walk(root).filter((el) => el.classList.contains("section-head")).map((head) => head.textContent);
  assert.deepEqual(heads, [...sections.map((section) => section.title), UPDATES_TITLE]);
  for (const section of sections) {
    for (const row of section.rows) {
      const rowEl = rowByLabel(root, row.label);
      assert.ok(rowEl, `${row.label}: the row is drawn`);
      const hint = walk(rowEl).find((el) => el.classList.contains("setting-hint"));
      assert.equal(hint.textContent, row.hint);
      if (row.options) {
        const select = byLabel(rowEl, row.label);
        assert.ok(select, `${row.label}: has a list`);
        assert.equal(select.tag, "select");
        assert.equal(select.value, current.settings[row.key]);
        assert.equal(select.getAttribute("aria-describedby"), hint.id);
        const options = walk(select).filter((el) => el.tag === "option").map((option) => [option.value, option.textContent]);
        assert.deepEqual(options, row.options.map(({ value, text }) => [value, text]));
      } else {
        const input = walk(rowEl).find((el) => el.tag === "input");
        assert.ok(input, `${row.label}: has a switch`);
        assert.equal(input.type, "checkbox");
        assert.equal(input.getAttribute("role"), "switch");
        assert.equal(input.classList.contains("on-off"), true);
        assert.equal(input.checked, current.settings[row.key]);
        assert.equal(input.getAttribute("aria-describedby"), hint.id);
        const label = walk(rowEl).find((el) => el.tag === "label");
        assert.equal(label.getAttribute("for"), input.id);
        assert.equal(input.id, `setting-${row.key}`);
      }
    }
  }
  const updateLabels = walk(root).filter((el) => el.classList.contains("setting-label")).map((el) => el.textContent);
  for (const label of ["Agent Hub", "Agent apps", "Restart Harness Hub"]) assert.ok(updateLabels.includes(label));
});

test("choosing in a list and toggling a switch saves the one key with a boolean when it is one", () => {
  const { page, root, sent } = setupPage();
  page.render(facts());
  const theme = byLabel(root, "Theme");
  theme.value = "dark";
  dispatch(theme, "change");
  assert.deepEqual(sent.at(-1), { theme: "dark" });
  assert.deepEqual(Object.keys(sent.at(-1)), ["theme"]);
  const open = byLabel(root, "Open the window");
  open.value = "never";
  dispatch(open, "change");
  assert.deepEqual(sent.at(-1), { open: "never" });

  const minimap = walk(rowByLabel(root, "Small map")).find((el) => el.tag === "input");
  assert.equal(minimap.checked, true);
  minimap.checked = false;
  dispatch(minimap, "change");
  assert.deepEqual(sent.at(-1), { minimap: false });
  assert.equal(typeof sent.at(-1).minimap, "boolean");
  minimap.checked = true;
  dispatch(minimap, "change");
  assert.deepEqual(sent.at(-1), { minimap: true });
  assert.equal(typeof sent.at(-1).minimap, "boolean");
});

test("Always on top only appears when the system can pin the window", () => {
  const { page, root } = setupPage();
  page.render(facts({ canPin: false }));
  assert.equal(rowByLabel(root, "Always on top"), null);
  assert.equal(walk(root).some((el) => el.textContent === "Always on top"), false);
  page.render(facts({ canPin: true, settings: baseSettings({ alwaysOnTop: true }) }));
  const input = walk(rowByLabel(root, "Always on top")).find((el) => el.tag === "input");
  assert.ok(input, "the row appears with canPin");
  assert.equal(input.checked, true);
});

test("the update button appears, its texts change in the same elements, and busy disables every button", () => {
  const { page, root, calls } = setupPage();
  const update = { currentVersion: "0.11.0", available: true, latestVersion: "0.12.0", checkedAt: 1 };
  page.render(facts({ update }));
  const hub = rowByLabel(root, "Agent Hub");
  const updateBtn = walk(hub).find((el) => el.tag === "button" && el.classList.contains("is-main"));
  const checkBtn = walk(hub).find((el) => el.tag === "button" && el.classList.contains("is-plain"));
  const restartBtn = walk(rowByLabel(root, "Restart Harness Hub")).find((el) => el.tag === "button");
  assert.ok(updateBtn && checkBtn && restartBtn);
  assert.equal(updateBtn.textContent, "Update to 0.12.0");
  assert.equal(checkBtn.textContent, "Check for updates");
  assert.equal(restartBtn.textContent, "Restart");
  assert.equal(updateBtn.disabled, false);
  assert.equal(checkBtn.disabled, false);
  assert.equal(restartBtn.disabled, false);
  dispatch(updateBtn, "click");
  dispatch(checkBtn, "click");
  dispatch(restartBtn, "click");
  assert.deepEqual(calls, ["update", "check", "restart"]);

  const words = {
    update: ["Updating…", "Check for updates", "Restart"],
    check: ["Update to 0.12.0", "Checking…", "Restart"],
    restart: ["Update to 0.12.0", "Check for updates", "Restarting…"],
  };
  for (const busy of ["update", "check", "restart"]) {
    page.render(facts({ update, busy }));
    assert.equal(root.contains(updateBtn), true, `${busy}: update button stays`);
    assert.equal(root.contains(checkBtn), true, `${busy}: check button stays`);
    assert.equal(root.contains(restartBtn), true, `${busy}: restart button stays`);
    assert.deepEqual([updateBtn.textContent, checkBtn.textContent, restartBtn.textContent], words[busy]);
    assert.equal(walk(root).filter((el) => el.tag === "button").every((button) => button.disabled), true);
  }

  page.render(facts({ update: { currentVersion: "0.11.0" } }));
  assert.equal(root.contains(updateBtn), false, "no update button without a ready update");
  assert.equal(checkBtn.disabled, false);
  assert.equal(restartBtn.disabled, false);
});

test("the update status uses the state colour and sign, and the status node stays a status role", () => {
  const { page, root } = setupPage();
  const status = () => walk(rowByLabel(root, "Agent Hub")).find((el) => el.classList.contains("setting-status"));
  const sign = (name) => walk(status()).some((el) => el.classList.contains(`icon-${name}`));
  page.render(facts({ busy: "check" }));
  assert.equal(status().getAttribute("role"), "status");
  assert.equal(status().dataset.state, "working");
  assert.equal(status().textContent, "Looking for a new version…");
  assert.equal(sign("working"), true);
  page.render(facts({ busy: "update" }));
  assert.equal(status().dataset.state, "working");
  assert.equal(status().textContent, "Updating Harness Hub…");
  page.render(facts({
    update: { currentVersion: "0.11.0", available: true, latestVersion: "0.12.0", warning: "No disk space." },
  }));
  assert.equal(status().dataset.state, "ready");
  assert.equal(status().textContent, "Version 0.12.0 is ready. No disk space.");
  assert.equal(walk(status()).some((el) => el.classList.contains("icon")), false);
  page.render(facts({ update: { currentVersion: "0.11.0", warning: "No network." } }));
  assert.equal(status().dataset.state, "warning");
  assert.equal(status().textContent, "No network.");
  assert.equal(sign("failed"), true);
  page.render(facts({ update: { currentVersion: "0.11.0", checkedAt: 1 } }));
  assert.equal(status().dataset.state, "done");
  assert.equal(status().textContent, "You have the newest version.");
  assert.equal(sign("check"), true);
  page.render(facts({ update: { currentVersion: "0.11.0", message: "Checked by hand." } }));
  assert.equal(status().dataset.state, "");
  assert.equal(status().textContent, "Checked by hand.");
  assert.equal(walk(status()).some((el) => el.classList.contains("icon")), false);
  const apps = walk(rowByLabel(root, "Agent apps")).find((el) => el.classList.contains("setting-status"));
  assert.equal(apps.getAttribute("role"), "status");
  assert.equal(apps.textContent, "Not checked yet.");
});

test("an unchanged render keeps every node", () => {
  const { page, root } = setupPage();
  const update = { currentVersion: "0.11.0", available: true, latestVersion: "0.12.0", checkedAt: 1 };
  page.render(facts({ update }));
  const before = walk(root);
  const select = byLabel(root, "Theme");
  const options = select.children.slice();
  page.render(facts({ update, settings: baseSettings() }));
  const after = walk(root);
  assert.equal(after.length, before.length);
  assert.equal(after.every((el, index) => el === before[index]), true);
  assert.equal(select.children.every((option, index) => option === options[index]), true);
});

test("an open list is left alone and catches up when it is left", () => {
  for (const opening of ["pointerdown", "keydown"]) {
    const { page, root } = setupPage();
    page.render(facts());
    const select = byLabel(root, "Open the window");
    const before = select.children.slice();
    dispatch(select, opening);
    page.render(facts({ settings: baseSettings({ open: "helpers", minimap: false }) }));
    assert.equal(select.value, "prompt", `${opening}: the open list keeps its value`);
    assert.equal(select.children.length, before.length);
    assert.equal(select.children.every((option, index) => option === before[index]), true);
    assert.equal(walk(root).find((el) => el.id === "setting-minimap").checked, true);
    dispatch(select, "blur");
    assert.equal(select.value, "helpers", `${opening}: the list catches up after the blur`);
    assert.equal(walk(root).find((el) => el.id === "setting-minimap").checked, false);
  }
});

test("a failed save puts a chosen list and switch back to the saved value", () => {
  const { page, root, sent } = setupPage();
  const current = facts();
  page.render(current);

  const theme = byLabel(root, "Theme");
  theme.value = "dark";
  dispatch(theme, "change");
  assert.deepEqual(sent.at(-1), { theme: "dark" });
  page.render(current);
  assert.equal(theme.value, "system");

  const minimap = walk(rowByLabel(root, "Small map")).find((el) => el.tag === "input");
  assert.equal(minimap.checked, true);
  minimap.checked = false;
  dispatch(minimap, "change");
  assert.deepEqual(sent.at(-1), { minimap: false });
  page.render(current);
  assert.equal(minimap.checked, true);
});
