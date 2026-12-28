import test from "node:test";
import assert from "node:assert/strict";
import { skillFile, skillGroups } from "../../../../dev/new-look/skill-samples.js";
import {
  DESCRIPTION_MOST,
  SKILL_TEXT_LIMIT,
  draftProblem,
  readDroppedFile,
  sizeText,
  skillFolders,
  sortDroppedFiles,
} from "./skills-model.js";

const files = () => [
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
    canRemove: false,
  }),
  skillFile({
    key: "hub/testing/more.md",
    group: "hub",
    name: "testing",
    title: "testing",
    file: "more.md",
    description: "Use before testing.",
    canRemove: false,
  }),
];

const uses = () => ({
  since: 1_700_000_000_000,
  tools: {},
  skills: {
    testing: { total: 3, chats: 2, helpers: 1, week: 1, month: 2, last: 1_700_000_000_000 },
  },
});

const data = (parts = {}) => ({ groups: skillGroups(), files: files(), uses: uses(), ...parts });

test("My skills stays empty with a hint only without a search, and empty folders disappear", () => {
  const empty = data({ files: [] });
  const withoutSearch = skillFolders(empty, [], "");
  assert.deepEqual(withoutSearch.map((folder) => [folder.id, folder.title, folder.empty, folder.rows.length]), [
    ["my", "My skills", "Drop Markdown files anywhere on this page, or press New skill.", 0],
  ]);
  assert.deepEqual(skillFolders(empty, [], "anything"), []);
  assert.deepEqual(skillFolders(data(), [], "").map((folder) => folder.id), ["my", "hub"]);
});

test("new drafts stand first in My skills even while searching, and topics are marked", () => {
  const drafts = [
    { key: "new:1", isNew: true, name: "", description: "", text: "", savedText: "", savedDescription: "" },
  ];
  const folders = skillFolders(data(), drafts, "german");
  assert.deepEqual(folders.map((folder) => folder.id), ["my"]);
  assert.deepEqual(folders[0].rows.map((row) => [row.key, row.title, row.isTopic, row.isUnsaved]), [
    ["new:1", "New skill", false, true],
    ["my/release-notes/topics/german.md", "german", true, false],
  ]);
  const unmatched = skillFolders(data(), drafts, "nothing matches");
  assert.deepEqual(unmatched.map((folder) => [folder.id, folder.rows.map((row) => row.key)]), [["my", ["new:1"]]]);
});

test("opened skills are marked when they have changes, and non-topic files show their path", () => {
  const drafts = [
    {
      key: "my/release-notes/SKILL.md",
      isNew: false,
      name: "my-release-notes",
      description: "Use before release-notes.",
      text: "Changed",
      savedText: "Saved",
      savedDescription: "Use before release-notes.",
    },
  ];
  const [mine, hub] = skillFolders(data(), drafts, "");
  assert.deepEqual(mine.rows.map((row) => [row.key, row.title, row.isTopic, row.count, row.isUnsaved]), [
    ["my/release-notes/SKILL.md", "release-notes", false, 0, true],
    ["my/release-notes/topics/german.md", "german", true, 0, false],
  ]);
  assert.deepEqual(hub.rows.map((row) => [row.key, row.title, row.count]), [
    ["hub/testing/SKILL.md", "testing", 3],
    ["hub/testing/more.md", "testing/more.md", 3],
  ]);
});

const draft = (parts = {}) => ({
  key: "new:1",
  isNew: true,
  name: "my-notes",
  description: "Use before notes.",
  text: "Text",
  savedText: "",
  savedDescription: "",
  hasDescription: true,
  ...parts,
});

test("a new draft needs a valid unused name and a topic needs its skill", () => {
  const taken = files();
  assert.equal(draftProblem(draft({ name: "" }), taken), "Give it a name, such as release-notes.");
  for (const name of ["Notes", "-a", "a".repeat(41), "a/b/c", "notes/"]) {
    assert.equal(
      draftProblem(draft({ name }), taken),
      "Use small letters, digits and dashes for the name, at most 40.",
      name,
    );
  }
  assert.equal(draftProblem(draft({ name: "release-notes" }), taken), "You already have a skill with this name.");
  assert.equal(
    draftProblem(draft({ name: "release-notes/german", description: "", hasDescription: false }), taken),
    "You already have a skill with this name.",
  );
  assert.equal(
    draftProblem(draft({ name: "other/french", description: "", hasDescription: false }), taken),
    "Save a skill called other first. This is a topic of it.",
  );
});

test("a skill needs a description of at most 180 characters, counted as characters not bytes, and a topic needs none", () => {
  const taken = files();
  assert.equal(draftProblem(draft({ name: "release-notes/french", description: "", hasDescription: false }), taken), "");
  assert.equal(
    draftProblem(draft({ description: "  " }), taken),
    "Say when agents should use it. They only see this line until they load the skill.",
  );
  assert.equal(draftProblem(draft({ description: "é".repeat(DESCRIPTION_MOST) }), taken), "");
  assert.equal(
    draftProblem(draft({ description: "é".repeat(DESCRIPTION_MOST + 1) }), taken),
    `The line about when to use it has ${DESCRIPTION_MOST + 1} characters. ${DESCRIPTION_MOST} fit.`,
  );
});

test("the text must not be empty and must fit in 256 KiB of bytes", () => {
  const taken = files();
  assert.equal(draftProblem(draft({ text: " \n\t" }), taken), "Write the text of the skill.");
  assert.equal(draftProblem(draft({ text: "x".repeat(SKILL_TEXT_LIMIT) }), taken), "");
  assert.equal(
    draftProblem(draft({ text: "x".repeat(SKILL_TEXT_LIMIT + 1) }), taken).includes(`${sizeText(SKILL_TEXT_LIMIT)} fit.`),
    true,
  );
  const overBytesNotCharacters = "é".repeat(SKILL_TEXT_LIMIT / 2 + 1);
  assert.ok(draftProblem(draft({ text: overBytesNotCharacters }), taken).length > 0);
  const overByOneKb = "é".repeat((SKILL_TEXT_LIMIT + 1024) / 2);
  assert.equal(draftProblem(draft({ text: overByOneKb }), taken), "The text is too long. 256 KB fit.");
});

test("a dropped file takes its name from the file or from the header between the dashed lines", () => {
  assert.deepEqual(readDroppedFile("notes.md", "# Notes\n\nText\n"), {
    name: "notes",
    description: "",
    text: "# Notes\n\nText\n",
  });
  assert.deepEqual(
    readDroppedFile("SKILL.md", "---\nname: Release Notes\ndescription: \"Use before: notes\"\n---\n\n# Notes\n"),
    { name: "release-notes", description: "Use before: notes", text: "# Notes\n" },
  );
  assert.deepEqual(
    readDroppedFile("a.md", "---\nname: 'x'\ndescription: \"a'b\n---\nBody"),
    { name: "x", description: "\"a'b", text: "Body\n" },
  );
});

test("a long header value runs over its next lines and is squeezed onto one line", () => {
  assert.deepEqual(
    readDroppedFile("a.md", "---\nname: x\ndescription: >-\n  Use before\n  releases.\n---\nText"),
    { name: "x", description: "Use before releases.", text: "Text\n" },
  );
  assert.equal(
    readDroppedFile("b.md", "---\ndescription: Use   before   notes\n---\nText").description,
    "Use before notes",
  );
});

test("without an ending dashed line the header stays in the text and the file name is used", () => {
  assert.deepEqual(readDroppedFile("b.md", "---\nname: b\nno end"), {
    name: "b",
    description: "",
    text: "---\nname: b\nno end\n",
  });
});

test("BOM and Windows line endings are stripped, and SKILL.md or README.md without a name stay empty", () => {
  assert.deepEqual(readDroppedFile("readme.MD", "\uFEFFText\r\nMore\rEnd"), {
    name: "",
    description: "",
    text: "Text\nMore\nEnd\n",
  });
  assert.deepEqual(readDroppedFile("SKILL.md", "---\r\ndescription: Use it.\r\n---\r\nBody\r\n"), {
    name: "",
    description: "Use it.",
    text: "Body\n",
  });
  assert.deepEqual(readDroppedFile("README.md", "Just text"), {
    name: "",
    description: "",
    text: "Just text\n",
  });
});

test("long names are cut to 40 characters and a dash at the cut is dropped", () => {
  assert.equal(readDroppedFile(`${"a".repeat(39)}-b.md`, "x").name, "a".repeat(39));
  assert.equal(readDroppedFile("Ärger & Mühe v2.0.md", "x").name, "rger-m-he-v2-0");
});

test("dropped files keep only Markdown up to the limit and say what was left out", () => {
  const md = (name, size = 5) => ({ name, size });
  assert.deepEqual(sortDroppedFiles([]), { good: [], note: "" });
  const all = [md("a.md"), md("b.MARKDOWN", SKILL_TEXT_LIMIT), md("c.txt", 0)];
  assert.deepEqual(sortDroppedFiles(all), { good: all, note: "" });
  const oneLarge = sortDroppedFiles([md("big.md", SKILL_TEXT_LIMIT + 1)]);
  assert.deepEqual(oneLarge, { good: [], note: "big.md is too large for a skill. 256 KB fit." });
  const oneOther = sortDroppedFiles([md("photo.png")]);
  assert.deepEqual(oneOther, { good: [], note: "photo.png is not a Markdown file." });
  const mixed = sortDroppedFiles([md("a.md"), md("big.md", SKILL_TEXT_LIMIT + 1), md("photo.png"), md("b.md")]);
  assert.deepEqual(mixed.good.map((file) => file.name), ["a.md", "b.md"]);
  assert.equal(mixed.note, "2 files were left out: only Markdown files up to 256 KB can be skills.");
});

test("size text uses bytes below 1 KB and rounds larger sizes to tenths of a KB", () => {
  const cases = [
    [0, "0 bytes"],
    [1, "1 byte"],
    [1023, "1023 bytes"],
    [1024, "1 KB"],
    [1075, "1 KB"],
    [1076, "1.1 KB"],
    [1280, "1.3 KB"],
    [1536, "1.5 KB"],
    [262144, "256 KB"],
  ];
  for (const [bytes, expected] of cases) assert.equal(sizeText(bytes), expected, `${bytes} bytes`);
});
