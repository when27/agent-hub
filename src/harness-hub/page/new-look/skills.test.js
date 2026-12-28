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
import { skillFile, skillGroups } from "../../../../dev/new-look/skill-samples.js";
import { SkillsPage } from "./skills.js";

const elements = useFakePage();
const NOW = 1_700_000_000_000;

const defaultFiles = () => [
  skillFile(),
  skillFile({
    key: "my/release-notes/topics/german.md",
    name: "my-release-notes/german",
    title: "german",
    topic: "german",
    file: "topics/german.md",
    description: "",
  }),
  skillFile({
    key: "hub/testing/SKILL.md",
    group: "hub",
    name: "testing",
    title: "testing",
    description: "Use before testing.",
    bytes: 1280,
    canRemove: false,
  }),
  skillFile({
    key: "plugin:this-computer/tools/SKILL.md",
    group: "plugin:this-computer",
    name: "this-computer-tools",
    title: "tools",
    description: "Use before tools.",
    canRemove: false,
  }),
];

const makeData = (parts = {}) => ({
  groups: skillGroups(),
  files: defaultFiles(),
  uses: {
    since: NOW - 3600_000,
    tools: {},
    skills: {
      testing: { total: 42, chats: 12, helpers: 30, week: 9, month: 18, last: NOW - 60_000 },
      "my-release-notes/german": { total: 2, chats: 2, helpers: 0, week: 1, month: 2, last: NOW - 7 * 3600_000 },
    },
  },
  ...parts,
});

function setupPage({ data = makeData(), texts = {}, descriptions = {}, list, save, remove } = {}) {
  const root = new FakeElement("main");
  root.id = "skills-page";
  elements.set("skills-page", root);
  const calls = { list: 0, read: [], save: [], remove: [] };
  const notes = [];
  let renders = 0;
  const api = {
    list: async () => {
      calls.list += 1;
      return list ? list() : data;
    },
    read: async (key) => {
      calls.read.push(key);
      const entry = data.files.find((file) => file.key === key);
      return {
        text: texts[key] ?? `Text of ${key}`,
        description: descriptions[key] ?? entry?.description ?? "",
        revision: `rev:${key}`,
      };
    },
    save: async (body) => {
      calls.save.push(body);
      if (!save) throw new Error("Unexpected save.");
      return save(body);
    },
    remove: async (body) => {
      calls.remove.push(body);
      if (!remove) throw new Error("Unexpected remove.");
      return remove(body);
    },
  };
  let page;
  const onChange = () => {
    renders += 1;
    page.render();
  };
  page = new SkillsPage({ api, onChange, onNote: (note) => notes.push(note) });
  return { page, root, calls, notes, renders: () => renders, texts, descriptions };
}

async function loadedPage(options = {}) {
  const setup = setupPage(options);
  await setup.page.refresh();
  return setup;
}

const buttonByText = (root, text) => walk(root).find((el) => el.tag === "button" && el.textContent === text);

function fieldsOf(root) {
  const editor = withClass(root, "skill-editor");
  const [name, description] = editor.querySelectorAll("input");
  const text = editor.querySelector("textarea");
  return { editor, name, description, text };
}

test("opening a skill reads its text and shows it", async () => {
  const key = "my/release-notes/SKILL.md";
  const { page, root, calls } = await loadedPage({ texts: { [key]: "# Release notes\n" } });
  const row = allWithClass(root, "library-row").find((el) => el.dataset.key === key);
  dispatch(row, "click");
  await until(() => page.openKey === key && page.draft && !page.draft.isLoading, "the clicked skill");
  page.render(NOW);
  assert.deepEqual(calls.read, [key]);
  assert.equal(page.openKey, key);
  assert.equal(withClass(root, "skill-editor").querySelector("h2").textContent, "release-notes");
  assert.equal(fieldsOf(root).text.value, "# Release notes\n");
});

test("unsaved text is kept and the skill is not read again when another is opened and back", async () => {
  const a = "my/release-notes/SKILL.md";
  const b = "hub/testing/SKILL.md";
  const { page, root, calls } = await loadedPage({ texts: { [a]: "A saved", [b]: "B saved" } });
  await page.open(a);
  const { text } = fieldsOf(root);
  text.value = "A changed";
  dispatch(text, "input");
  assert.equal(page.draft.text, "A changed");
  await page.open(b);
  assert.equal(fieldsOf(root).text.value, "B saved");
  await page.open(a);
  assert.equal(page.draft.text, "A changed");
  assert.equal(fieldsOf(root).text.value, "A changed");
  assert.deepEqual(calls.read, [a, b]);
});

test("an opened skill starts at the top, and another redraw keeps the place", async () => {
  const a = "my/release-notes/SKILL.md";
  const b = "hub/testing/SKILL.md";
  const { page, root } = await loadedPage({ texts: { [a]: "A saved", [b]: "B saved" } });
  page.render(NOW);
  const side = withClass(root, "library-side");
  side.scrollTop = 46;
  page.render(NOW);
  assert.equal(side.scrollTop, 46, "another redraw keeps the place");
  await page.open(a);
  assert.equal(side.scrollTop, 0, "opening a skill starts at the top");
  side.scrollTop = 30;
  page.render(NOW);
  assert.equal(side.scrollTop, 30, "another redraw keeps the place");
  await page.open(b);
  assert.equal(side.scrollTop, 0, "opening another skill starts at the top");
});

test("typing into a new skill keeps the same field elements", async () => {
  const { page, root } = await loadedPage();
  dispatch(buttonByText(root, "New skill"), "click");
  const before = fieldsOf(root);
  before.name.value = "my-notes";
  dispatch(before.name, "input");
  before.description.value = "Use before notes.";
  dispatch(before.description, "input");
  before.text.value = "Skill text";
  dispatch(before.text, "input");
  page.render(NOW);
  const after = fieldsOf(root);
  assert.equal(after.editor, before.editor);
  assert.equal(after.name, before.name);
  assert.equal(after.description, before.description);
  assert.equal(after.text, before.text);
  assert.deepEqual(
    [after.name.value, after.description.value, after.text.value],
    ["my-notes", "Use before notes.", "Skill text"],
  );
});

test("saving a new skill sends its fields and empty key, then opens it and notes it", async () => {
  const base = makeData();
  const savedKey = "my/my-notes/SKILL.md";
  const savedFile = skillFile({
    key: savedKey,
    name: "my-my-notes",
    title: "my-notes",
    description: "Use before notes.",
    bytes: 10,
  });
  const texts = {};
  const descriptions = {};
  let savedData = null;
  const { page, root, calls, notes } = await loadedPage({
    data: base,
    texts,
    descriptions,
    save: async (body) => {
      savedData = makeData({ files: [...base.files, savedFile] });
      texts[savedKey] = body.text;
      descriptions[savedKey] = body.description;
      return { key: savedKey, skills: savedData };
    },
  });
  page.addDraft({ name: "my-notes", description: "  Use before notes.  ", text: "Saved text" });
  await page.save();
  await until(() => page.openKey === savedKey && page.draft && !page.draft.isLoading, "the saved skill to open");
  page.render(NOW);
  assert.deepEqual(calls.save, [
    { key: "", name: "my-notes", description: "Use before notes.", text: "Saved text", revision: "" },
  ]);
  assert.equal(page.data, savedData);
  assert.deepEqual(calls.read, [savedKey]);
  assert.deepEqual(notes, ["Saved. Your agents get it the next time they load it."]);
  assert.equal(page.draft.isNew, false);
  assert.equal(fieldsOf(root).text.value, "Saved text");
});

test("saving an existing skill sends its key and revision and no name, then opens the saved text", async () => {
  const key = "my/release-notes/SKILL.md";
  const texts = { [key]: "Old text" };
  const descriptions = { [key]: "Use before release-notes." };
  const base = makeData();
  const savedFile = skillFile({ key, description: "Use carefully." });
  const { page, root, calls, notes } = await loadedPage({
    data: base,
    texts,
    descriptions,
    save: async (body) => {
      texts[key] = body.text;
      descriptions[key] = body.description;
      return {
        key,
        skills: makeData({ files: base.files.map((file) => (file.key === key ? savedFile : file)) }),
      };
    },
  });
  await page.open(key);
  const { description, text } = fieldsOf(root);
  description.value = "  Use carefully.  ";
  dispatch(description, "input");
  text.value = "New text";
  dispatch(text, "input");
  await page.save();
  await until(
    () => page.openKey === key && page.draft && !page.draft.isLoading && page.draft.text === "New text",
    "the saved skill to open",
  );
  page.render(NOW);
  assert.deepEqual(calls.save, [
    { key, name: "", description: "Use carefully.", text: "New text", revision: `rev:${key}` },
  ]);
  assert.deepEqual(calls.read, [key, key]);
  assert.deepEqual(notes, ["Saved. Your agents get it the next time they load it."]);
  assert.equal(fieldsOf(root).description.value, "Use carefully.");
  assert.equal(fieldsOf(root).text.value, "New text");
});

test("a refused save keeps the text and shows the reason", async () => {
  const key = "my/release-notes/SKILL.md";
  const { page, root, calls, notes } = await loadedPage({
    texts: { [key]: "Saved text" },
    save: async () => {
      throw new Error("The folder is read-only.");
    },
  });
  await page.open(key);
  const { text } = fieldsOf(root);
  text.value = "Changed text";
  dispatch(text, "input");
  await page.save();
  page.render(NOW);
  assert.equal(calls.save.length, 1);
  assert.equal(page.draft.text, "Changed text");
  assert.equal(fieldsOf(root).text.value, "Changed text");
  assert.equal(withClass(root, "skill-problem").textContent, "The folder is read-only.");
  assert.equal(withClass(root, "skill-problem").classList.contains("is-error"), true);
  assert.deepEqual(notes, []);
});

test("Save is off while there is a problem, and calling save sends nothing", async () => {
  const { page, root, calls } = await loadedPage();
  page.addDraft({ name: "Bad Name", description: "Use before notes.", text: "Text" });
  const save = walk(withClass(root, "skill-editor")).find(
    (el) => el.tag === "button" && el.textContent === "Save",
  );
  assert.equal(save.disabled, true);
  assert.equal(
    withClass(root, "skill-problem").textContent,
    "Use small letters, digits and dashes for the name, at most 40.",
  );
  await page.save();
  assert.deepEqual(calls.save, []);
});

test("Undo changes reads the saved text back", async () => {
  const key = "my/release-notes/SKILL.md";
  const { page, root, calls } = await loadedPage({ texts: { [key]: "Saved text" } });
  await page.open(key);
  const { text } = fieldsOf(root);
  text.value = "Changed text";
  dispatch(text, "input");
  const undo = buttonByText(root, "Undo changes");
  assert.equal(undo.classList.contains("hidden"), false);
  dispatch(undo, "click");
  await until(
    () => page.openKey === key && page.draft && !page.draft.isLoading && page.draft.text === "Saved text",
    "the saved text",
  );
  page.render(NOW);
  assert.equal(fieldsOf(root).text.value, "Saved text");
  assert.equal(page.draft.text, "Saved text");
  assert.equal(buttonByText(root, "Undo changes").classList.contains("hidden"), true);
  assert.deepEqual(calls.read, [key, key]);
});

test("Throw away removes a new skill", async () => {
  const { page, root, calls } = await loadedPage();
  dispatch(buttonByText(root, "New skill"), "click");
  assert.equal(page.draft?.isNew, true);
  assert.equal(allWithClass(root, "library-unsaved").length, 1);
  const throwAway = buttonByText(root, "Throw away");
  assert.ok(throwAway, "a new skill offers Throw away");
  dispatch(throwAway, "click");
  page.render(NOW);
  assert.equal(page.draft, null);
  assert.equal(page.openKey, "");
  assert.equal(allWithClass(root, "library-unsaved").length, 0);
  assert.deepEqual(calls.save, []);
});

test("a new skill with only a name is unsaved, while an empty new skill is nothing to lose", async () => {
  const { page, root } = await loadedPage();
  assert.equal(page.hasUnsaved(), false);
  page.addDraft({ name: "", description: "", text: "" });
  assert.equal(page.hasUnsaved(), false);
  const { name } = fieldsOf(root);
  name.value = "my-notes";
  dispatch(name, "input");
  assert.equal(page.draft.name, "my-notes");
  assert.equal(page.hasUnsaved(), true);
});

test("Remove asks a second time and forgets it on blur before sending", async () => {
  const key = "my/release-notes/SKILL.md";
  const base = makeData();
  const afterRemove = makeData({ files: base.files.filter((file) => file.key !== key) });
  const { page, root, calls, notes } = await loadedPage({
    data: base,
    texts: { [key]: "Text" },
    remove: async () => ({ skills: afterRemove }),
  });
  await page.open(key);
  const removeButton = () =>
    walk(withClass(root, "skill-editor")).find((el) => el.tag === "button" && el.textContent.startsWith("Remove"));
  dispatch(removeButton(), "click");
  assert.equal(calls.remove.length, 0);
  assert.equal(removeButton().textContent, "Remove for good?");
  assert.equal(removeButton().classList.contains("is-warning"), true);
  dispatch(removeButton(), "blur");
  assert.equal(removeButton().textContent, "Remove");
  assert.equal(removeButton().classList.contains("is-warning"), false);
  assert.equal(calls.remove.length, 0);
  dispatch(removeButton(), "click");
  assert.equal(calls.remove.length, 0);
  assert.equal(removeButton().textContent, "Remove for good?");
  await page.remove();
  await until(() => page.openKey === "", "the removal to finish");
  assert.deepEqual(calls.remove, [{ key, revision: `rev:${key}` }]);
  assert.equal(page.draft, null);
  assert.deepEqual(notes, ["my-release-notes is removed."]);
});

test("dropped Markdown files become unsaved new skills, the first opens and nothing is saved", async () => {
  const { page, root, calls } = await loadedPage();
  const files = [
    { name: "notes.md", size: 8, text: async () => "# Notes\n" },
    { name: "guide.markdown", size: 9, text: async () => "# Guide\n" },
  ];
  const drop = dispatch(root, "drop", { dataTransfer: { types: ["Files"], files } });
  assert.equal(drop.defaultPrevented, true);
  await until(() => page.drafts.size === 2 && page.openKey === "new:1", "both dropped files");
  page.render(NOW);
  assert.deepEqual(
    [...page.drafts.values()].map((draft) => [draft.key, draft.name, draft.isNew, draft.savedText]),
    [
      ["new:1", "notes", true, ""],
      ["new:2", "guide", true, ""],
    ],
  );
  assert.equal(page.openKey, "new:1");
  assert.equal(page.draft.name, "notes");
  assert.equal(fieldsOf(root).text.value, "# Notes\n");
  assert.equal(allWithClass(root, "library-unsaved").length, 2);
  assert.deepEqual(calls.save, []);
  assert.deepEqual(calls.read, []);
});

test("a file that cannot be read is named, and the other files still arrive", async () => {
  const { page, calls, notes } = await loadedPage();
  await page.takeFiles([
    {
      name: "broken.md",
      size: 5,
      text: async () => {
        throw new Error("EACCES");
      },
    },
    { name: "good.md", size: 7, text: async () => "# Good\n" },
  ]);
  page.render(NOW);
  assert.deepEqual([...page.drafts.values()].map((draft) => draft.name), ["good"]);
  assert.equal(page.draft.name, "good");
  assert.deepEqual(notes, ["broken.md could not be read."]);
  assert.deepEqual(calls.save, []);
});

test("a drag that carries no files is left alone", async () => {
  const { page, root, renders, calls } = await loadedPage();
  page.render(NOW);
  const before = renders();
  const over = dispatch(root, "dragover", { dataTransfer: { types: ["text/plain"] } });
  const drop = dispatch(root, "drop", { dataTransfer: { types: ["text/plain"] } });
  const empty = dispatch(root, "drop");
  assert.equal(over.defaultPrevented, false);
  assert.equal(drop.defaultPrevented, false);
  assert.equal(empty.defaultPrevented, false);
  assert.equal(root.classList.contains("is-dropping"), false);
  assert.equal(page.drafts.size, 0);
  assert.equal(renders(), before);
  assert.deepEqual(calls.save, []);
});

test("a locked folder's notice keeps the fields read-only", async () => {
  const key = "plugin:this-computer/tools/SKILL.md";
  const { page, root } = await loadedPage({ texts: { [key]: "# Tools\n" } });
  await page.open(key);
  page.render(NOW);
  const notice = withClass(root, "notice");
  assert.equal(notice.classList.contains("hidden"), false);
  assert.equal(notice.textContent, "It is off.");
  const { editor, name, description, text } = fieldsOf(root);
  assert.deepEqual([name.readOnly, description.readOnly, text.readOnly], [true, true, true]);
  assert.equal(
    walk(editor).find((el) => el.tag === "button" && el.textContent === "Save").disabled,
    true,
  );
});

test("a failed list shows its error", async () => {
  const { page, root } = setupPage({
    list: async () => {
      throw new Error("The hub is not running.");
    },
  });
  await page.refresh();
  page.render(NOW);
  const note = withClass(root, "section-note");
  assert.equal(note.textContent, "Could not list the skills: The hub is not running.");
  assert.equal(note.classList.contains("is-error"), true);
  assert.equal(page.data, null);
});

test("the leader board opens a skill on click, and a removed skill cannot be clicked", async () => {
  const uses = {
    since: NOW - 24 * 3600_000,
    tools: {},
    skills: {
      testing: { total: 4, chats: 2, helpers: 2, week: 2, month: 4, last: NOW - 60_000 },
      "gone-skill": { total: 2, chats: 2, helpers: 0, week: 1, month: 1, last: NOW - 2 * 86400_000 },
    },
  };
  const { page, root, calls } = await loadedPage({
    data: makeData({ uses }),
    texts: { "hub/testing/SKILL.md": "Testing text" },
  });
  page.render(NOW);
  let rows = allWithClass(root, "board-row");
  assert.deepEqual(
    rows.map((row) => [row.dataset.key, row.disabled, row.textContent.includes("removed")]),
    [
      ["testing", false, false],
      ["gone-skill", true, true],
    ],
  );
  dispatch(rows.find((row) => row.dataset.key === "gone-skill"), "click");
  assert.deepEqual(calls.read, []);
  assert.equal(page.draft, null);
  rows = allWithClass(root, "board-row");
  dispatch(rows.find((row) => row.dataset.key === "testing"), "click");
  await until(
    () => page.openKey === "hub/testing/SKILL.md" && page.draft && !page.draft.isLoading,
    "the skill from the board",
  );
  page.render(NOW);
  assert.deepEqual(calls.read, ["hub/testing/SKILL.md"]);
  assert.equal(fieldsOf(root).text.value, "Testing text");
});

test("skill text from the server stays plain text", async () => {
  const payload = '<img src=x onerror=alert(1)>';
  const key = "my/release-notes/SKILL.md";
  const data = makeData({
    files: [skillFile({ title: payload, description: payload }), ...defaultFiles().slice(1)],
  });
  const { page, root } = await loadedPage({ data, texts: { [key]: payload } });
  await page.open(key);
  page.render(NOW);
  const names = allWithClass(root, "library-name").map((el) => el.textContent);
  assert.ok(names.includes(payload), "the skill title is shown as text");
  const { description, text } = fieldsOf(root);
  assert.equal(description.value, payload);
  assert.equal(text.value, payload);
  assert.equal(walk(root).filter((el) => el.tag === "img").length, 0);
});

const GONE_NOTE = "This skill was removed somewhere else. Your text is still here: save it to add it to My skills.";

async function staleListAfter(mutation) {
  const key = "my/release-notes/SKILL.md";
  const base = makeData();
  const newer = mutation === "save"
    ? makeData({ files: base.files.map((file) => (file.key === key ? skillFile({ description: "Saved." }) : file)) })
    : makeData({ files: base.files.filter((file) => file.key !== key) });
  let answer = null;
  let listCalls = 0;
  const setup = setupPage({
    data: base,
    list: () => {
      listCalls += 1;
      if (listCalls === 1) return base;
      return new Promise((resolve, reject) => { answer = { resolve, reject }; });
    },
    save: async () => ({ key, skills: newer }),
    remove: async () => ({ skills: newer }),
  });
  await setup.page.refresh();
  await setup.page.open(key);
  setup.page.edit(mutation === "save" ? { text: "Changed text" } : { isRemoving: true });
  const refreshing = setup.page.refresh();
  await until(() => answer !== null, "the late list request");
  if (mutation === "save") await setup.page.save();
  else await setup.page.remove();
  return { ...setup, answer, refreshing, newer, stale: makeData() };
}

test("a list asked for before a save does not replace the saved list or show its late error", async () => {
  for (const outcome of ["list", "error"]) {
    const { page, root, answer, refreshing, newer, stale, notes } = await staleListAfter("save");
    if (outcome === "list") answer.resolve(stale);
    else answer.reject(new Error("The hub is not running."));
    await refreshing;
    page.render(NOW);
    assert.equal(page.data, newer, outcome);
    assert.equal(page.error, "", outcome);
    assert.equal(withClass(root, "section-note").textContent, "", outcome);
    assert.deepEqual(notes, ["Saved. Your agents get it the next time they load it."], outcome);
  }
});

test("a list asked for before a remove does not replace the list or show its late error", async () => {
  for (const outcome of ["list", "error"]) {
    const { page, root, answer, refreshing, newer, stale, notes } = await staleListAfter("remove");
    if (outcome === "list") answer.resolve(stale);
    else answer.reject(new Error("The hub is not running."));
    await refreshing;
    page.render(NOW);
    assert.equal(page.data, newer, outcome);
    assert.equal(page.error, "", outcome);
    assert.equal(withClass(root, "section-note").textContent, "", outcome);
    assert.deepEqual(notes, ["my-release-notes is removed."], outcome);
  }
});

test("a changed text whose file is gone becomes a new unsaved skill with its name and note", async () => {
  const pluginKey = "plugin:unity-tools/shader-notes/SKILL.md";
  const cases = [
    {
      label: "plugin skill",
      key: pluginKey,
      name: "shader-notes",
      makeData: () => makeData({
        groups: [...skillGroups(), {
          id: "plugin:unity-tools", title: "Unity tools", description: "", canAdd: false, locked: "",
        }],
        files: [
          ...defaultFiles(),
          skillFile({
            key: pluginKey,
            group: "plugin:unity-tools",
            name: "unity-tools-shader-notes",
            title: "shader-notes",
            description: "Shader notes.",
            canRemove: false,
          }),
        ],
      }),
      description: "Edited shader notes.",
    },
    {
      label: "topic",
      key: "my/release-notes/topics/german.md",
      name: "release-notes/german",
      makeData: () => makeData(),
      description: "",
    },
  ];
  for (const testCase of cases) {
    const data = testCase.makeData();
    const { page, root } = await loadedPage({
      data,
      texts: { [testCase.key]: "Original text." },
    });
    await page.open(testCase.key);
    page.edit({ description: testCase.description, text: "Changed text." });
    page.takeList(makeData({ files: data.files.filter((file) => file.key !== testCase.key) }));
    page.render(NOW);
    assert.equal(page.openKey, "new:1", testCase.label);
    assert.equal(page.draft.isNew, true, testCase.label);
    assert.equal(page.draft.name, testCase.name, testCase.label);
    assert.equal(page.draft.description, testCase.description, testCase.label);
    assert.equal(page.draft.text, "Changed text.", testCase.label);
    assert.equal(page.draft.error, GONE_NOTE, testCase.label);
    assert.equal(page.drafts.has(testCase.key), false, testCase.label);
    assert.equal(withClass(root, "skill-problem").textContent, GONE_NOTE, testCase.label);
  }
});

test("a changed text that is not open becomes a new unsaved skill without taking over the open one", async () => {
  const goneKey = "my/release-notes/topics/german.md";
  const openKey = "my/release-notes/SKILL.md";
  const base = makeData();
  const { page, calls } = await loadedPage({
    data: base,
    texts: { [goneKey]: "German text", [openKey]: "Main text" },
  });
  await page.open(goneKey);
  page.edit({ text: "Changed German" });
  await page.open(openKey);
  page.takeList(makeData({ files: base.files.filter((file) => file.key !== goneKey) }));
  page.render(NOW);
  assert.equal(page.openKey, openKey);
  assert.equal(page.draft.key, openKey);
  assert.equal(page.draft.text, "Main text");
  const converted = [...page.drafts.values()].find((draft) => draft.isNew);
  assert.equal(converted.name, "release-notes/german");
  assert.equal(converted.text, "Changed German");
  assert.equal(converted.error, GONE_NOTE);
  assert.deepEqual(calls.save, []);
});

test("an unchanged text whose file is gone does not become a new skill", async () => {
  const key = "my/release-notes/topics/german.md";
  const base = makeData();
  const { page } = await loadedPage({ data: base, texts: { [key]: "German text" } });
  await page.open(key);
  page.takeList(makeData({ files: base.files.filter((file) => file.key !== key) }));
  page.render(NOW);
  assert.equal([...page.drafts.values()].filter((draft) => draft.isNew).length, 0);
  assert.equal(page.drafts.size, 1);
  assert.equal(page.openKey, key);
});

test("save sends nothing when the folder of the text is locked", async () => {
  const key = "plugin:this-computer/tools/SKILL.md";
  const { page, calls } = await loadedPage({ texts: { [key]: "# Tools\n" } });
  await page.open(key);
  page.edit({ text: "# Changed\n" });
  await page.save();
  assert.equal(page.draft.text, "# Changed\n");
  assert.equal(page.draft.error, "");
  assert.deepEqual(calls.save, []);
});

test("an unreadable dropped file is still named in the note when two other files arrive", async () => {
  const { page, notes, calls } = await loadedPage();
  await page.takeFiles([
    {
      name: "broken.md",
      size: 5,
      text: async () => {
        throw new Error("EACCES");
      },
    },
    { name: "one.md", size: 5, text: async () => "# One\n" },
    { name: "two.md", size: 5, text: async () => "# Two\n" },
  ]);
  page.render(NOW);
  assert.deepEqual([...page.drafts.values()].map((draft) => draft.name), ["one", "two"]);
  assert.equal(page.openKey, "new:1");
  assert.deepEqual(notes, ["broken.md could not be read."]);
  assert.deepEqual(calls.save, []);
});

test("after a failed list a Try again button asks again, and it is hidden without an error", async () => {
  const data = makeData();
  let fail = true;
  let listCalls = 0;
  const { page, root } = setupPage({
    data,
    list: async () => {
      listCalls += 1;
      if (fail) throw new Error("The hub is not running.");
      return data;
    },
  });
  await page.refresh();
  page.render(NOW);
  const retry = buttonByText(root, "Try again");
  assert.ok(retry);
  assert.equal(retry.classList.contains("hidden"), false);
  assert.equal(listCalls, 1);
  fail = false;
  dispatch(retry, "click");
  await until(() => page.data === data && !page.isLoading, "the second list");
  page.render(NOW);
  assert.equal(listCalls, 2);
  assert.equal(page.error, "");
  assert.equal(buttonByText(root, "Try again").classList.contains("hidden"), true);
});

test("a skill hides its topics, and a click on its name still opens it", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const topic = "my/release-notes/topics/german.md";
  const hasTopic = () => allWithClass(root, "library-row").some((el) => el.dataset.key === topic);
  const arrow = () => allWithClass(root, "library-fold").find((el) => el.dataset.fold === "my/release-notes/SKILL.md");
  assert.ok(hasTopic());
  dispatch(arrow(), "click");
  assert.equal(hasTopic(), false);
  assert.equal(arrow().getAttribute("aria-expanded"), "false");
  assert.equal(page.openKey, null, "the arrow opens nothing");
  await page.open(topic);
  assert.ok(hasTopic(), "an opened topic shows");
});

test("a new skill unfolds the folder it goes into", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  dispatch(allWithClass(root, "library-head").find((el) => el.dataset.fold === "my"), "click");
  page.addDraft({ name: "", description: "", text: "" });
  assert.ok(allWithClass(root, "library-row").some((el) => el.dataset.key === page.openKey));
});

test("a topic that a search found still shows after the search", async () => {
  const { page, root } = await loadedPage();
  page.render(NOW);
  const topic = "my/release-notes/topics/german.md";
  const rowOf = (key) => allWithClass(root, "library-row").find((el) => el.dataset.key === key);
  dispatch(allWithClass(root, "library-fold").find((el) => el.dataset.fold === "my/release-notes/SKILL.md"), "click");
  const search = walk(root).find((el) => el.tag === "input" && el.getAttribute("aria-label") === "Find a skill");
  search.value = "german";
  dispatch(search, "input");
  assert.equal(rowOf("my/release-notes/SKILL.md"), undefined, "the search leaves out the skill above it");
  dispatch(rowOf(topic), "click");
  await until(() => page.openKey === topic && !page.draft?.isLoading, "the clicked topic");
  search.value = "";
  dispatch(search, "input");
  assert.ok(rowOf(topic));
});
