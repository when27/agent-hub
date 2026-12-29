// The Indexes page: every project index on this computer, and the map of the one that is open.
import { makeButton } from "./controls.js";
import { IndexMapView } from "./index-map-view.js";
import {
  closestPieces, hasMap, indexFacts, indexFolders, indexNotice, indexOverview, MAP_HINT, mapLead, noMapText, numberText, pieceFacts,
} from "./indexes-model.js";
import { ListNote, Library, makeBoardRow, redraw } from "./library.js";
import { make, makeIcon } from "./sidebar.js";

class IndexOverview {
  constructor(onOpen) {
    this.el = make("div", "board index-overview");
    const head = make("div", "section-head");
    head.append(make("h2", "", "All indexes"));
    this.lead = make("p", "section-lead");
    this.list = make("ol", "board-list");
    this.list.addEventListener("click", (event) => {
      const key = event.target.closest("button")?.dataset.key;
      if (key !== undefined) onOpen(key);
    });
    this.el.append(head, this.lead, this.list);
    this.drawn = "";
  }

  render(overview) {
    const drawn = JSON.stringify([overview.lead, overview.rows]);
    if (drawn === this.drawn) return;
    this.drawn = drawn;
    this.lead.textContent = overview.lead;
    redraw(this.list, overview.rows.map((row, index) => {
      const item = make("li");
      item.append(makeBoardRow({ ...row, rank: index + 1 }));
      return item;
    }));
  }
}

class IndexDetail {
  constructor({ mapView, onChange, onRetry }) {
    this.mapView = mapView;
    this.el = make("article", "index-view");
    const head = make("div", "section-head");
    this.title = make("h2");
    head.append(this.title);
    this.facts = make("div", "index-facts");
    this.notice = make("p", "notice");
    this.noticeText = make("span");
    this.notice.append(makeIcon("stopped"), this.noticeText);
    this.noMapNote = make("p", "section-note index-no-map");
    this.noMapNote.setAttribute("role", "status");

    this.waiting = make("p", "index-map-waiting");
    this.mapNote = new ListNote(onRetry);
    mapView.el.append(this.waiting, this.mapNote.el);

    this.legend = make("div", "index-legend");
    this.legend.setAttribute("role", "group");
    this.legend.setAttribute("aria-label", "Folders on the map");
    this.legend.addEventListener("click", (event) => {
      const group = event.target.closest("button")?.dataset.key;
      if (group === undefined) return;
      mapView.pressed = mapView.pressed === Number(group) ? null : Number(group);
      onChange();
    });

    this.info = make("div", "index-info");
    this.idle = make("div", "index-info-idle");
    this.mapLead = make("p", "section-lead index-map-lead");
    this.mapLead.id = "index-map-lead";
    const hint = make("p", "index-hint", MAP_HINT);
    hint.id = "index-map-hint";
    this.idle.append(this.mapLead, hint);
    this.chosen = make("div", "index-info-chosen hidden");
    const chosenHead = make("div", "index-chosen-head");
    this.chosenPlace = make("span", "index-chosen-place");
    this.chosenName = make("span", "index-chosen-name");
    this.clearButton = makeButton("is-small", "close", "Clear the choice");
    this.clearButton.addEventListener("click", () => this.choose(-1));
    chosenHead.append(this.chosenPlace, this.chosenName, this.clearButton);
    this.nearList = make("div", "index-near-list");
    this.nearList.addEventListener("click", (event) => {
      const piece = event.target.closest("button")?.dataset.key;
      if (piece !== undefined) this.choose(Number(piece));
    });
    this.chosen.append(chosenHead, make("h3", "", "Closest in meaning"), this.nearList);
    this.info.append(this.idle, this.chosen);

    this.mapArea = make("div", "index-map-area");
    this.mapArea.append(mapView.el, this.legend, this.info);
    this.el.append(head, this.facts, this.notice, this.noMapNote, this.mapArea);
    this.drawnFacts = "";
    this.drawnLegend = "";
    this.drawnNear = "";
  }

  /** For the buttons below the map. The one that was clicked goes away, so the map takes the keyboard. */
  choose(piece) {
    this.mapView.canvas.focus({ preventScroll: true });
    this.mapView.choose(piece);
  }

  render(index, { data: map, isLoading, error }, nowMs) {
    this.title.textContent = index.name;
    const facts = indexFacts(index, nowMs);
    const factsKey = JSON.stringify(facts);
    if (factsKey !== this.drawnFacts) {
      this.drawnFacts = factsKey;
      this.facts.replaceChildren(...facts.map((text) => make("p", "section-lead index-fact", text)));
    }
    const notice = indexNotice(index);
    this.noticeText.textContent = notice;
    this.notice.classList.toggle("hidden", notice === "");
    const noMap = noMapText(index);
    this.noMapNote.textContent = noMap;
    this.noMapNote.classList.toggle("hidden", noMap === "");
    this.mapArea.classList.toggle("hidden", !hasMap(index));

    this.waiting.textContent = `Placing ${numberText(index.pieces)} pieces… A large index takes a few seconds.`;
    this.waiting.classList.toggle("hidden", !isLoading || map !== null);
    this.mapNote.render(error && `Could not read the map: ${error}`, error !== "");
    this.mapView.canvas.setAttribute("aria-label", `Map of ${index.name}`);
    this.mapView.draw();

    this.legend.classList.toggle("hidden", !map);
    this.info.classList.toggle("hidden", !map);
    if (!map) return;
    const { chosen, pressed } = this.mapView;
    this.mapLead.textContent = mapLead(map);
    this.renderLegend(map, pressed);
    this.idle.classList.toggle("hidden", chosen >= 0);
    this.chosen.classList.toggle("hidden", chosen < 0);
    if (chosen >= 0) this.renderChosen(map, chosen);
  }

  renderLegend(map, pressed) {
    const drawn = JSON.stringify(map.groups);
    if (drawn !== this.drawnLegend) {
      this.drawnLegend = drawn;
      redraw(this.legend, map.groups.map(({ name, count, group }) => {
        const button = make("button", "index-legend-item");
        button.type = "button";
        button.dataset.key = String(group);
        button.title = name;
        const dot = make("span", "index-dot index-group-colour");
        dot.dataset.group = String(group);
        button.append(dot, make("span", "index-legend-name", name), make("span", "index-legend-count", numberText(count)));
        return button;
      }));
    }
    for (const button of this.legend.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.key) === pressed));
    }
  }

  renderChosen(map, chosen) {
    const facts = pieceFacts(map, chosen);
    this.chosenPlace.textContent = facts.place;
    this.chosenName.textContent = facts.name;
    const items = closestPieces(map, chosen).map((piece) => ({ piece, ...pieceFacts(map, piece) }));
    const drawn = JSON.stringify(items);
    if (drawn === this.drawnNear) return;
    this.drawnNear = drawn;
    redraw(this.nearList, items.map(({ piece, place, name, group }) => {
      const button = make("button", "index-near");
      button.type = "button";
      button.dataset.key = String(piece);
      const dot = make("span", "index-dot index-group-colour");
      dot.dataset.group = String(group);
      button.append(dot, make("span", "index-near-place", place), make("span", "index-near-name", name));
      return button;
    }));
  }
}

const NO_MAP = Object.freeze({ data: null, isLoading: false, error: "" });

export class IndexesPage {
  constructor({ load, loadMap, onChange }) {
    this.load = load;
    this.loadMap = loadMap;
    this.onChange = onChange;
    this.data = null;
    this.error = "";
    this.isLoading = false;
    this.query = "";
    this.openId = null;
    this.map = NO_MAP;
    this.mapView = new IndexMapView({ onChange });
    this.library = new Library({
      rootId: "indexes-page", name: "Indexes", searchText: "Find an index",
      allRow: { title: "All indexes", icon: "indexes" },
      onOpen: (key) => this.open(key),
      onQuery: (query) => {
        this.query = query;
        onChange();
      },
      onRetry: () => void this.refresh(),
    });
    this.overview = new IndexOverview((key) => this.open(key));
    this.detail = new IndexDetail({
      mapView: this.mapView,
      onChange,
      onRetry: () => void this.requestMap(this.openId),
    });
  }

  indexOf(id) {
    return this.data?.indexes.find((index) => index.id === id) ?? null;
  }

  open(id) {
    if (id === this.openId) return;
    this.openId = id;
    this.map = NO_MAP;
    this.mapView.setMap(null);
    void this.requestMap(id);
    this.onChange();
  }

  /** Reads the map of an index. The one on the screen stays until the answer is there. */
  async requestMap(id) {
    const index = this.indexOf(id);
    if (!index || !hasMap(index)) return;
    const asked = { ...this.map, isLoading: true, error: "" };
    this.map = asked;
    this.onChange();
    let answer;
    try {
      answer = { data: await this.loadMap(id), isLoading: false, error: "" };
    } catch (error) {
      answer = { ...asked, isLoading: false, error: error.message };
    }
    if (this.map !== asked) return; // another index is open, or it was asked for again
    this.map = answer;
    if (answer.data !== asked.data) this.mapView.setMap(answer.data);
    this.onChange();
  }

  async refresh() {
    if (this.isLoading) return;
    this.isLoading = true;
    this.error = "";
    this.onChange();
    let list = null;
    try {
      list = await this.load();
    } catch (error) {
      this.error = error.message;
    }
    this.isLoading = false;
    if (list) {
      const { openId } = this; // maybe not the one from before the wait
      const before = this.indexOf(openId);
      this.data = list;
      this.error = "";
      const after = this.indexOf(openId);
      if (openId && !after) this.open("");
      else if (after && (this.map.error !== "" || before?.refreshedAt !== after.refreshedAt || before.sizeBytes !== after.sizeBytes)) {
        void this.requestMap(openId);
      }
    }
    this.onChange();
  }

  render(nowMs = Date.now()) {
    const { data } = this;
    let note = this.isLoading && !data ? "Reading the indexes…" : "";
    if (this.error) note = `Could not list the indexes: ${this.error}`;
    const index = this.openId ? this.indexOf(this.openId) : null;
    const openKey = index ? this.openId : (this.openId === null ? null : "");
    this.library.render(data ? indexFolders(data, this.query) : [], data ? openKey : this.openId, note, this.error !== "");
    if (!data) return;
    const { detail } = this.library;
    if (!index) {
      if (detail.firstChild !== this.overview.el) detail.replaceChildren(this.overview.el);
      this.overview.render(indexOverview(data, nowMs));
      return;
    }
    if (detail.firstChild !== this.detail.el) detail.replaceChildren(this.detail.el);
    this.detail.render(index, this.map, nowMs);
  }
}
