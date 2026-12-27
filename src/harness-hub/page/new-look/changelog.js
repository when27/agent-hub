// The Changelog page of the new look: the versions on the left, one of them on the right. The Markdown is parsed once
// per version and text; the rest of the drawing only updates the parts that changed.
import { renderMarkdownToDom } from "../views.js";
import { List, makeButton } from "./controls.js";
import { byId, make, makeIcon } from "./sidebar.js";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "2026-12-25" as "25 December 2026"; anything else is shown as it is. */
function formatDate(value) {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) ?? [];
  const name = MONTHS[month - 1];
  return name && day >= 1 && day <= 31 ? `${Number(day)} ${name} ${year}` : value;
}

function plainText(node, skipBadge = false) {
  let text = "";
  for (const child of node.childNodes ?? node.children) {
    if (typeof child === "string") text += child;
    else if (child.nodeType === 3) text += child.textContent;
    else if (!skipBadge || !child.classList?.contains("version-badge")) text += plainText(child, skipBadge);
  }
  return text;
}

/** One part per h2; the h1 and anything before the first h2 are left out. */
function parseVersions(markdown, installedVersion) {
  const { container, versions } = renderMarkdownToDom(markdown, installedVersion);
  const parts = [];
  let current = null;
  let index = 0;
  for (const node of container.children) {
    if (typeof node === "string") continue;
    if (node.tagName === "H2") {
      const title = plainText(node, true).trim();
      const match = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(title);
      const info = versions[index] ?? { installed: false };
      index += 1;
      current = {
        label: (match ? match[1] : title).trim() || info.label,
        date: match ? match[2].trim() : "",
        installed: Boolean(info.installed),
        content: [],
      };
      parts.push(current);
    } else if (current) {
      current.content.push(node);
    }
  }
  return parts;
}

export class ChangelogPage {
  constructor({ onRetry }) {
    this.onRetry = onRetry;
    this.root = byId("changelog-page");
    this.body = make("div", "page-body changelog-body");
    this.root.append(this.body);
    this.parsedKey = "";
    this.parts = [];
    this.chosen = null;
    this.drawnMode = "";
    this.drawnArticle = "";
    this.buttons = [];
    this.list = new List("changelog-picker", "Version", (value) => this.choose(value), () => this.syncSelection());
    this.layout = make("div", "changelog-layout");
    this.nav = make("nav", "changelog-versions");
    this.nav.setAttribute("aria-label", "Versions");
    this.navList = make("ul", "changelog-version-list");
    this.nav.append(this.navList);
    this.nav.addEventListener("keydown", (event) => this.onKey(event));
    this.article = make("article", "changelog-article");
    this.layout.append(this.nav, this.list.el, this.article);
  }

  render({ version = "", markdown = "", isLoading = false, error = "" } = {}) {
    const installed = typeof version === "string" ? version : "";
    const source = typeof markdown === "string" ? markdown : "";
    if (!source && isLoading) return this.showState("loading", "");
    if (!source && error) return this.showState("error", String(error));
    const parsedKey = `${installed}\u0000${source}`;
    if (parsedKey !== this.parsedKey) {
      this.parsedKey = parsedKey;
      this.parts = parseVersions(source, installed);
      this.buildVersions();
      this.drawnArticle = "";
    }
    if (this.parts.length === 0) return this.showState("empty", "");
    if (!this.parts.some((part) => part.label === this.chosen)) {
      this.chosen = (this.parts.find((part) => part.installed) ?? this.parts[0]).label;
    }
    this.showReady();
    this.syncSelection();
    this.showArticle();
  }

  showState(mode, error) {
    const key = `${mode}\u0000${error}`;
    if (this.drawnMode === key) return;
    this.drawnMode = key;
    let content;
    if (mode === "loading") {
      content = make("p", "changelog-note", "Loading the changelog…");
      content.setAttribute("role", "status");
    } else if (mode === "error") {
      content = make("div", "changelog-error");
      const note = make("p", "changelog-error-text", `Could not load the changelog: ${error}`);
      const retry = makeButton("is-plain", "refresh", "Try again");
      retry.addEventListener("click", () => this.onRetry?.());
      content.append(note, retry);
    } else {
      content = make("p", "changelog-note", "The changelog is empty.");
    }
    this.body.replaceChildren(content);
  }

  showReady() {
    if (this.drawnMode === "ready") return;
    this.drawnMode = "ready";
    this.body.replaceChildren(this.layout);
  }

  buildVersions() {
    this.buttons = this.parts.map((part) => {
      const button = make("button", "changelog-version");
      button.type = "button";
      button.append(make("span", "changelog-version-name", part.label));
      if (part.date) button.append(make("span", "changelog-version-date", part.date));
      if (part.installed) button.append(make("span", "changelog-version-installed", "Installed"));
      button.addEventListener("click", () => this.choose(part.label));
      const item = make("li");
      item.append(button);
      return { part, button, item };
    });
    this.navList.replaceChildren(...this.buttons.map(({ item }) => item));
  }

  syncSelection() {
    for (const { button, part } of this.buttons) {
      const isChosen = part.label === this.chosen;
      if (isChosen) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
      button.tabIndex = isChosen ? 0 : -1;
    }
    if (this.list.isInUse) return;
    this.list.show(this.parts.map((part) => ({
      value: part.label,
      text: part.installed ? `${part.label} · Installed` : part.label,
    })), this.chosen);
  }

  showArticle() {
    const key = `${this.parsedKey}\u0000${this.chosen}`;
    if (this.drawnArticle === key) return;
    this.drawnArticle = key;
    const part = this.parts.find((one) => one.label === this.chosen);
    const head = make("header", "changelog-head");
    head.append(make("h2", "changelog-title", part.label));
    const date = formatDate(part.date);
    if (date) head.append(make("span", "changelog-date", date));
    if (part.installed) {
      const installed = make("span", "changelog-installed");
      installed.append(makeIcon("check"), make("span", "", "Installed"));
      head.append(installed);
    }
    this.article.replaceChildren(head, ...part.content);
  }

  choose(label, { focus = false } = {}) {
    if (label === this.chosen || !this.parts.some((part) => part.label === label)) return;
    this.chosen = label;
    this.syncSelection();
    this.showArticle();
    this.root.scrollTop = 0;
    if (focus) this.buttons.find(({ part }) => part.label === label)?.button.focus();
  }

  onKey(event) {
    const steps = { ArrowDown: 1, ArrowUp: -1, Home: "first", End: "last" };
    if (!(event.key in steps) || this.buttons.length === 0) return;
    event.preventDefault();
    const count = this.buttons.length;
    const at = Math.max(0, this.buttons.findIndex(({ part }) => part.label === this.chosen));
    const step = steps[event.key];
    const next = step === "first" ? 0 : step === "last" ? count - 1 : (at + step + count) % count;
    const { part } = this.buttons[next];
    this.choose(part.label, { focus: true });
  }
}
