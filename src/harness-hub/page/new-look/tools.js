// The Tools page: what the hub's tools do and how often each was used.
import { usedText } from "./library-model.js";
import { LeaderBoard, Library } from "./library.js";
import { make } from "./sidebar.js";
import { findTool, toolFolders, toolNames } from "./tools-model.js";

function makeTool({ name, title, description, params }, uses, nowMs) {
  const el = make("article", "tool");
  const head = make("div", "section-head");
  head.append(make("h2", "", title));
  el.append(head, make("p", "section-lead", [name, usedText(uses[name], nowMs)].join(" · ")), make("p", "tool-text", description));
  if (params.length === 0) return el;
  el.append(make("h3", "", "What an agent can pass"));
  const list = make("dl", "tool-params");
  for (const param of params) {
    const term = make("dt", "", param.name);
    if (param.isRequired) term.append(make("span", "tool-needed", "needed"));
    list.append(term, make("dd", "", param.description));
  }
  el.append(list);
  return el;
}

export class ToolsPage {
  constructor({ load, onChange }) {
    this.load = load;
    this.onChange = onChange;
    this.data = null;
    this.error = "";
    this.isLoading = false;
    this.query = "";
    this.openName = null;
    this.drawn = "";
    this.library = new Library({
      rootId: "tools-page", name: "Tools", searchText: "Find a tool", icon: "tools",
      onOpen: (name) => this.open(name),
      onQuery: (query) => {
        this.query = query;
        onChange();
      },
      onRetry: () => void this.refresh(),
    });
    this.board = new LeaderBoard({ what: "tool", onOpen: (name) => this.open(name), onRefresh: () => void this.refresh(), onChange });
  }

  open(name) {
    this.openName = name;
    this.onChange();
  }

  async refresh() {
    if (this.isLoading) return;
    Object.assign(this, { isLoading: true, error: "" });
    this.onChange();
    try {
      this.data = await this.load();
    } catch (error) {
      this.error = error.message;
    }
    this.isLoading = false;
    this.onChange();
  }

  render(nowMs = Date.now()) {
    const { data } = this;
    let note = this.isLoading && !data ? "Reading the list of tools…" : "";
    if (this.error) note = `Could not list the tools: ${this.error}`;
    this.library.render(data ? toolFolders(data, this.query) : [], this.openName, note, this.error !== "");
    const { detail } = this.library;
    if (!data) return;
    const tool = this.openName ? findTool(data, this.openName) : null;
    if (!tool) {
      this.drawn = "";
      this.board.render({ since: data.uses.since, uses: data.uses.tools, names: toolNames(data), nowMs });
      if (detail.firstChild !== this.board.el) detail.replaceChildren(this.board.el);
      return;
    }
    const drawn = JSON.stringify([tool, usedText(data.uses.tools[tool.name], nowMs)]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    detail.replaceChildren(makeTool(tool, data.uses.tools, nowMs));
  }
}
