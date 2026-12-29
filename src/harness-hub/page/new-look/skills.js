// The Skills page: every skill like a file in a folder, an editor for its text, and how often each one was used. New skills
// come from dropped Markdown files or an empty page. Nothing reaches the agents before the user presses Save.
import { makeButton } from "./controls.js";
import { LeaderBoard, Library } from "./library.js";
import { DESCRIPTION_MOST, draftProblem, isTopicName, isUnsaved, readDroppedFile, shortName, skillFacts, skillFolders, skillNames, sortDroppedFiles } from "./skills-model.js";
import { byId, make, makeIcon } from "./sidebar.js";

const SAVED_NOTE = "Saved. Your agents get it the next time they load it.";
const GONE_NOTE = "This skill was removed somewhere else. Your text is still here: save it to add it to My skills.";
const HUB_LEAD = "It comes with Agent Hub. What you change stays when Agent Hub updates.";
const NEW_LEAD = "Saved skills go into My skills, and every agent can load them.";

function makeLabelled(text, control, hint) {
  const label = make("label", "skill-field");
  const words = make("span", "skill-label", text);
  words.append(hint);
  label.append(words, control);
  return label;
}

/** The text of one skill. The fields stay the same elements, so that nothing moves the cursor while somebody types. */
class SkillEditor {
  constructor({ onEdit, onSave, onUndo, onRemove }) {
    this.title = make("h2");
    this.lead = make("p", "section-lead");
    this.remove = makeButton("", "trash", "Remove");
    this.undo = makeButton("", "reset", "Undo changes");
    this.save = makeButton("is-main", "check", "Save");
    const head = make("div", "section-head");
    head.append(this.title, this.remove, this.undo, this.save);

    this.notice = make("p", "notice");
    this.noticeText = make("span");
    this.notice.append(makeIcon("stopped"), this.noticeText);
    this.origin = make("p", "section-lead");

    this.name = make("input");
    Object.assign(this.name, { type: "text", placeholder: "release-notes", autocomplete: "off", spellcheck: false });
    this.nameHint = make("span", "skill-hint");
    this.nameBox = make("div", "field");
    this.nameBox.append(this.name);
    this.nameField = makeLabelled("Name", this.nameBox, this.nameHint);

    this.description = make("input");
    Object.assign(this.description, { type: "text", placeholder: "Use before writing release notes.", autocomplete: "off" });
    this.descriptionHint = make("span", "skill-hint");
    const descriptionBox = make("div", "field");
    descriptionBox.append(this.description);
    this.descriptionField = makeLabelled("When to use it", descriptionBox, this.descriptionHint);

    this.text = make("textarea", "skill-text");
    this.text.spellcheck = false;
    this.text.setAttribute("aria-label", "Text of the skill, in Markdown");
    this.problem = make("p", "skill-problem");
    this.problem.setAttribute("role", "status");

    this.el = make("div", "skill-editor");
    this.el.append(head, this.lead, this.origin, this.notice, this.nameField, this.descriptionField, this.text, this.problem);

    this.name.addEventListener("input", () => onEdit({ name: this.name.value }));
    this.description.addEventListener("input", () => onEdit({ description: this.description.value }));
    this.text.addEventListener("input", () => onEdit({ text: this.text.value }));
    this.save.addEventListener("click", onSave);
    this.undo.addEventListener("click", onUndo);
    this.remove.addEventListener("click", onRemove);
    this.remove.addEventListener("blur", () => onEdit({ isRemoving: false }));
  }

  render({ draft, file, group, problem, facts }) {
    const isLocked = Boolean(group?.locked);
    const isOff = isLocked || draft.isBusy || draft.isLoading;
    this.title.textContent = draft.isNew ? "New skill" : shortName(file.key);
    this.lead.textContent = draft.isNew ? NEW_LEAD : facts;
    this.origin.textContent = file?.group === "hub" ? HUB_LEAD : "";
    this.notice.classList.toggle("hidden", !isLocked);
    this.noticeText.textContent = group?.locked ?? "";
    this.nameField.classList.toggle("hidden", !draft.isNew);
    this.nameHint.textContent = draft.name ? `Agents load it as my-${draft.name}` : "";
    this.descriptionField.classList.toggle("hidden", !draft.hasDescription);
    this.descriptionHint.textContent = `${[...draft.description.trim()].length} of ${DESCRIPTION_MOST} characters`;
    for (const [input, value] of [[this.name, draft.name], [this.description, draft.description], [this.text, draft.text]]) {
      if (input.value !== value) input.value = value; // writing the same text again would move the cursor
      input.readOnly = isOff;
    }
    const changed = isUnsaved(draft);
    this.save.disabled = isOff || !changed || problem !== "";
    this.undo.classList.toggle("hidden", !changed);
    this.undo.querySelector("span").textContent = draft.isNew ? "Throw away" : "Undo changes";
    this.undo.disabled = draft.isBusy;
    this.remove.classList.toggle("hidden", draft.isNew || !file.canRemove);
    this.remove.querySelector("span").textContent = draft.isRemoving ? "Remove for good?" : "Remove";
    this.remove.classList.toggle("is-warning", draft.isRemoving);
    this.remove.disabled = isOff;
    this.problem.textContent = draft.error || (changed ? problem : "");
    this.problem.classList.toggle("is-error", draft.error !== "");
  }
}

export class SkillsPage {
  constructor({ api, onChange, onNote }) {
    Object.assign(this, { api, onChange, onNote });
    this.data = null;
    this.error = "";
    this.isLoading = false;
    this.query = "";
    this.openKey = null;
    this.drafts = new Map();
    this.newCount = 0;
    const add = makeButton("is-plain", "plus", "New skill");
    add.addEventListener("click", () => this.addDraft({ name: "", description: "", text: "" }));
    this.library = new Library({
      rootId: "skills-page", name: "Skills", searchText: "Find a skill", top: [add],
      onOpen: (key) => void this.open(key),
      onQuery: (query) => {
        this.query = query;
        onChange();
      },
      onRetry: () => void this.refresh(),
    });
    this.board = new LeaderBoard({
      what: "skill", onRefresh: () => void this.refresh(), onChange,
      onOpen: (name) => void this.open(this.data.files.find((file) => file.name === name)?.key ?? ""),
    });
    this.editor = new SkillEditor({
      onEdit: (parts) => this.edit(parts),
      onSave: () => void this.save(),
      onUndo: () => this.undo(),
      onRemove: () => void this.remove(),
    });
    this.watchDrops(byId("skills-page"));
  }

  get draft() {
    return this.drafts.get(this.openKey) ?? null;
  }

  /** Whether closing the window would lose text. A new skill that is still empty is nothing to lose. */
  hasUnsaved() {
    return [...this.drafts.values()].some((draft) => isUnsaved(draft) && !(draft.isNew && `${draft.name}${draft.text}${draft.description}`.trim() === ""));
  }

  watchDrops(root) {
    const hint = make("div", "drop-hint");
    hint.append(makeIcon("file"), make("span", "", "Drop Markdown files here to add them to My skills"));
    root.append(hint);
    const carriesFiles = (event) => event.dataTransfer?.types.includes("Files");
    root.addEventListener("dragover", (event) => {
      if (!carriesFiles(event)) return; // text that is dragged inside the editor
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      root.classList.add("is-dropping");
    });
    root.addEventListener("dragleave", (event) => {
      if (!root.contains(event.relatedTarget)) root.classList.remove("is-dropping");
    });
    root.addEventListener("drop", (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      root.classList.remove("is-dropping");
      void this.takeFiles([...event.dataTransfer.files]);
    });
  }

  /** Each file becomes a new skill that isn't saved yet. The first one opens. */
  async takeFiles(files) {
    const { good, note } = sortDroppedFiles(files);
    const added = [];
    let unread = "";
    for (const file of good) {
      try {
        added.push(this.addDraft(readDroppedFile(file.name, await file.text())));
      } catch {
        unread = `${file.name} could not be read.`;
      }
    }
    if (added.length > 1) this.openKey = added[0];
    if (note || unread) this.onNote(note || unread);
    else if (added.length > 1) this.onNote(`${added.length} new skills. Read each one, then save it.`);
    this.onChange();
  }

  addDraft({ name, description, text }) {
    this.newCount += 1;
    const key = `new:${this.newCount}`;
    this.drafts.set(key, {
      key, isNew: true, name, description, text, savedText: "", savedDescription: "", revision: "",
      hasDescription: !isTopicName(name), error: "", isBusy: false, isLoading: false, isRemoving: false,
    });
    this.openKey = key;
    this.onChange();
    return key;
  }

  async refresh() {
    if (this.isLoading) return;
    Object.assign(this, { isLoading: true, error: "" });
    this.onChange();
    const { data } = this;
    let list = null;
    let problem = "";
    try {
      list = await this.api.list();
    } catch (error) {
      problem = error.message;
    }
    this.isLoading = false;
    if (this.data === data) { // otherwise a change has brought a newer list meanwhile
      this.error = problem;
      if (list) this.takeList(list);
    }
    this.onChange();
  }

  /** Reloads the list and the file that is open, unless the open file has unsaved edits. */
  async reload() {
    await this.refresh();
    const { openKey } = this;
    if (!openKey || openKey.startsWith("new:")) return;
    const draft = this.drafts.get(openKey);
    if (draft && (draft.isBusy || draft.isLoading || isUnsaved(draft))) return;
    this.drafts.delete(openKey);
    await this.open(openKey);
  }

  /** Takes in a new list. A text with changes whose file is gone becomes a new skill, so nothing typed is lost. */
  takeList(list) {
    Object.assign(this, { data: list, error: "" });
    const keys = new Set(list.files.map(({ key }) => key));
    for (const draft of [...this.drafts.values()]) {
      if (draft.isNew || draft.isBusy || !isUnsaved(draft) || keys.has(draft.key)) continue;
      const { openKey } = this;
      const key = this.addDraft({ name: shortName(draft.key), description: draft.description, text: draft.text });
      this.drafts.get(key).error = GONE_NOTE;
      this.drafts.delete(draft.key);
      if (openKey !== draft.key) this.openKey = openKey;
    }
  }

  /** Opens a text and reads it again, unless it has changes that aren't saved. */
  async open(key) {
    this.openKey = key;
    this.onChange();
    const kept = this.drafts.get(key);
    if (!key || (kept && (kept.isBusy || kept.isLoading || isUnsaved(kept)))) return;
    const file = this.data?.files.find((entry) => entry.key === key);
    if (!file) return;
    const draft = {
      key, isNew: false, name: file.name, description: file.description, text: "", savedText: "", savedDescription: file.description, revision: "",
      hasDescription: file.topic === "" && file.file === "SKILL.md" && !file.isCore, error: "", isBusy: false, isRemoving: false, ...kept, isLoading: true,
    };
    this.drafts.set(key, draft);
    this.onChange();
    try {
      const { text, description, revision } = await this.api.read(key);
      Object.assign(draft, { text, description, revision, savedText: text, savedDescription: description, error: "" });
    } catch (error) {
      draft.error = error.message;
    }
    draft.isLoading = false;
    this.onChange();
  }

  edit(parts) {
    const { draft } = this;
    if (!draft) return;
    Object.assign(draft, parts);
    if (draft.isNew && parts.name !== undefined) draft.hasDescription = !isTopicName(draft.name);
    if (parts.isRemoving === undefined) draft.error = "";
    this.onChange();
  }

  undo() {
    const { draft } = this;
    if (!draft) return;
    if (draft.isNew) {
      this.drafts.delete(draft.key);
      this.openKey = "";
      this.onChange();
      return;
    }
    this.drafts.delete(draft.key);
    void this.open(draft.key);
  }

  /** Sends one change. `done` runs with the answer while the new list is already there. */
  async send(draft, request, done) {
    Object.assign(draft, { isBusy: true, error: "", isRemoving: false });
    this.onChange();
    try {
      const answer = await request();
      this.drafts.delete(draft.key);
      this.takeList(answer.skills);
      done(answer);
    } catch (error) {
      draft.error = error.message;
    }
    draft.isBusy = false;
    this.onChange();
  }

  /** The file of a draft, if it has one yet, and the folder that it is in or will be in. */
  placeOf(draft) {
    const file = this.data.files.find(({ key }) => key === draft.key);
    return { file, group: this.data.groups.find(({ id }) => id === (file?.group ?? "my")) };
  }

  async save() {
    const { draft, data } = this;
    if (!data || !draft || draft.isBusy || draft.isLoading || !isUnsaved(draft) || draftProblem(draft, data.files)) return;
    if (this.placeOf(draft).group?.locked) return;
    const { isNew, key, name, revision, text } = draft;
    const body = { key: isNew ? "" : key, name: isNew ? name : "", description: draft.description.trim(), text, revision };
    await this.send(draft, () => this.api.save(body), (answer) => {
      this.onNote(SAVED_NOTE);
      if (this.openKey === key) void this.open(answer.key);
    });
  }

  async remove() {
    const { draft } = this;
    if (!draft || draft.isNew || draft.isBusy) return;
    if (!draft.isRemoving) {
      this.edit({ isRemoving: true });
      return;
    }
    await this.send(draft, () => this.api.remove({ key: draft.key, revision: draft.revision }), () => {
      if (this.openKey === draft.key) this.openKey = "";
      this.onNote(`${draft.name} is removed.`);
    });
  }

  render(nowMs = Date.now()) {
    const { data, draft } = this;
    let note = this.isLoading && !data ? "Reading your skills…" : "";
    if (this.error) note = `Could not list the skills: ${this.error}`;
    this.library.render(data ? skillFolders(data, [...this.drafts.values()], this.query) : [], this.openKey, note, this.error !== "");
    if (!data) return;
    const { detail } = this.library;
    const { file, group } = draft ? this.placeOf(draft) : {};
    if (draft && (draft.isNew || file)) {
      this.editor.render({ draft, file, group, problem: draftProblem(draft, data.files), facts: file ? skillFacts(file, data.uses, nowMs) : "" });
      if (detail.firstChild !== this.editor.el) detail.replaceChildren(this.editor.el);
      return;
    }
    this.board.render({ since: data.uses.since, uses: data.uses.skills, names: skillNames(data), nowMs });
    if (detail.firstChild !== this.board.el) detail.replaceChildren(this.board.el);
  }
}
