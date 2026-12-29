// The REA page: Reverse Engineer Anything (REA) status, managed updates, client registrations,
// optional analysis providers and read-only file identification, with credit to its original creator.
import { makeButton } from "./controls.js";
import { byId, make, makeIcon } from "./sidebar.js";

const FALLBACK_CREDIT = Object.freeze({
  name: "Reverse Engineer Anything (REA)",
  author: "morluto and contributors",
  copyright: "Copyright (c) 2026 morluto",
  license: "MIT",
  repoUrl: "https://github.com/morluto/rea",
  licenseUrl: "https://github.com/morluto/rea/blob/main/LICENSE",
  npmPackage: "rea-agents",
  npmUrl: "https://www.npmjs.com/package/rea-agents",
});
const REA_CLIENTS = Object.freeze(["dsh", "codex", "claude_code"]);
const CLIENT_NAMES = Object.freeze({
  dsh: "DeepSeek Harness (dsh)",
  codex: "Codex (codex)",
  claude_code: "Claude Code (claude_code)",
});
const DEFAULT_VERSION = "7.2.0";

/** What the server said about a REA action: its message, error, skipped state or review reason. */
export function reaActionFeedback(answer, action = "") {
  const textValue = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");
  const message = textValue(answer?.message);
  const error = textValue(answer?.error);
  const review = answer?.pendingReview && typeof answer.pendingReview === "object" ? answer.pendingReview : null;
  const reason = textValue(review?.reason);
  const detail = textValue(review?.detail);
  const failed = answer?.ok === false;
  let text = failed ? (error || message || "The REA action failed.") : (message || error);
  if (reason && !text.toLowerCase().includes(reason.toLowerCase())) {
    const suffix = detail || `Review needed: ${reason}.`;
    text = text ? `${text} ${suffix}` : suffix;
  }
  if (!text && answer?.skipped === true) {
    const skipped = textValue(answer.reason);
    text = skipped ? `REA skipped this action (${skipped}).` : "REA skipped this action.";
  }
  if (!text) {
    const fallbacks = {
      check: "REA update check finished.",
      install: "REA install finished.",
      update: "REA update finished.",
      rollback: "REA rollback finished.",
      remove: "REA removed.",
      settings: "REA settings saved.",
    };
    text = failed ? "The REA action failed." : (fallbacks[action] || "The REA action finished.");
  }
  return { text, isError: failed };
}

function setText(el, text) {
  const value = text === undefined || text === null ? "" : String(text);
  if (el.textContent !== value) el.textContent = value;
}

function creditLine(credit) {
  const author = credit?.author || FALLBACK_CREDIT.author;
  const copyright = credit?.copyright || FALLBACK_CREDIT.copyright;
  const license = credit?.license || FALLBACK_CREDIT.license;
  return `Original creator: ${author} · ${copyright} · ${license} License`;
}

function itemText(item) {
  if (item === null || item === undefined) return "";
  if (typeof item === "string") return item;
  if (typeof item === "number" || typeof item === "boolean") return String(item);
  try { return JSON.stringify(item); } catch { return String(item); }
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString();
}

function versionsText(result) {
  const versions = result?.providerVersions && typeof result.providerVersions === "object"
    ? Object.entries(result.providerVersions)
    : [];
  if (!versions.some(([name]) => name === "rea") && result?.reaVersion) versions.unshift(["rea", result.reaVersion]);
  return versions.map(([name, version]) => `${name} ${version}`).join(" · ") || "Unknown";
}

function clientRows(data) {
  const registrations = Array.isArray(data?.registrations) ? data.registrations : [];
  return REA_CLIENTS.map((id) => {
    const found = registrations.filter((entry) => entry?.client === id);
    const managed = found.filter((entry) => entry.skipped !== true);
    const skipped = found.some((entry) => entry.skipped === true);
    const name = CLIENT_NAMES[id] ?? id;
    if (managed.length > 0) {
      const profiles = [...new Set(managed.map((entry) => entry.profile).filter(Boolean))];
      return { id, name, state: "ok", status: "Managed by Hub", detail: profiles.length ? `Profile: ${profiles.join(", ")}` : "" };
    }
    if (skipped) return { id, name, state: "warn", status: "User-managed", detail: "Left alone by Harness Hub" };
    return { id, name, state: "off", status: "Not registered", detail: "" };
  });
}

function providerRows(data) {
  const providers = Array.isArray(data?.providers) ? data.providers : [];
  return providers
    .filter((provider) => provider && typeof provider === "object")
    .map((provider) => ({
      id: String(provider.id ?? provider.name ?? "provider"),
      available: provider.available !== false,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((provider) => ({
      id: provider.id,
      state: provider.available ? "ok" : "warn",
      status: provider.available ? "Available" : "Optional · not installed",
    }));
}

/** The REA page of the new look. `onRefresh()`, `onAction(payload)`, `onIdentify(filePath)` and `onCopy(text)` do the work. */
export class ReaPage {
  constructor({ onRefresh, onAction, onIdentify, onCopy } = {}) {
    Object.assign(this, { onRefresh, onAction, onIdentify, onCopy });
    this.root = byId("rea-page");
    this.facts = {};
    this.drawnClients = "";
    this.drawnProviders = "";
    this.drawnIdentify = "";
    this.drawnHistory = "";
    this.formKey = "";
    this.versionEdited = false;
    this.removeArmed = false;
    this.creditData = FALLBACK_CREDIT;
    this.body = make("div", "page-body rea-body");
    this.root.append(this.body);
    this.buildCredit();
    this.buildStatus();
    this.buildProviders();
    this.buildIdentify();
  }

  buildCredit() {
    this.credit = make("section", "rea-credit");
    const icon = make("span", "rea-credit-icon");
    icon.append(makeIcon("rea"));
    const text = make("div", "rea-credit-text");
    this.creditTitle = make("h2", "rea-credit-title", FALLBACK_CREDIT.name);
    this.creditLine = make("p", "rea-credit-line", creditLine(FALLBACK_CREDIT));
    const links = make("div", "rea-credit-links");
    const github = make("span", "rea-credit-item");
    github.append(make("span", "rea-credit-label", "GitHub"));
    this.repoLink = make("a", "rea-credit-link", FALLBACK_CREDIT.repoUrl);
    this.repoLink.href = FALLBACK_CREDIT.repoUrl;
    this.repoLink.target = "_blank";
    this.repoLink.rel = "noreferrer";
    const copyRepo = makeButton("is-small", "copy", "Copy");
    copyRepo.setAttribute("aria-label", "Copy GitHub URL");
    copyRepo.title = "Copy GitHub URL";
    copyRepo.addEventListener("click", () => this.onCopy?.(this.creditData.repoUrl || FALLBACK_CREDIT.repoUrl));
    github.append(this.repoLink, copyRepo);
    const npm = make("span", "rea-credit-item");
    npm.append(make("span", "rea-credit-label", "npm"));
    this.npmName = make("code", "rea-credit-package", FALLBACK_CREDIT.npmPackage);
    const copyNpm = makeButton("is-small", "copy", "Copy");
    copyNpm.setAttribute("aria-label", "Copy npm package");
    copyNpm.title = "Copy npm package";
    copyNpm.addEventListener("click", () => this.onCopy?.(this.creditData.npmPackage || FALLBACK_CREDIT.npmPackage));
    npm.append(this.npmName, copyNpm);
    links.append(github, npm);
    text.append(this.creditTitle, this.creditLine, links);
    this.credit.append(icon, text);
    this.body.append(this.credit);
  }

  makeFact(label) {
    const row = make("div", "rea-fact");
    const value = make("dd", "rea-fact-value");
    row.append(make("dt", "rea-fact-label", label), value);
    return { row, value };
  }

  setFact(entry, text, state = "") {
    entry.value.className = `rea-fact-value${state ? ` is-${state}` : ""}`;
    setText(entry.value, text);
  }

  buildStatus() {
    this.statusSection = make("section", "rea-section rea-status");
    const head = make("div", "section-head");
    const title = make("h2", "", "Status & managed updates");
    this.refreshBtn = makeButton("", "refresh", "Refresh");
    this.refreshBtn.title = "Read the REA status again";
    this.refreshBtn.addEventListener("click", () => this.onRefresh?.());
    head.append(title, this.refreshBtn);
    this.statusNote = make("p", "section-note");
    this.statusNote.setAttribute("role", "status");
    const facts = make("dl", "rea-facts");
    this.statusFacts = {
      status: this.makeFact("Status"),
      managed: this.makeFact("Managed by"),
      previous: this.makeFact("Previous version"),
      node: this.makeFact("Node runtime"),
      autoUpdate: this.makeFact("Auto-update"),
    };
    facts.append(...Object.values(this.statusFacts).map((entry) => entry.row));
    this.pendingNotice = make("p", "notice rea-notice hidden");
    this.pendingText = make("span");
    this.pendingNotice.append(makeIcon("stopped"), this.pendingText);
    this.errorNotice = make("p", "notice rea-notice is-error hidden");
    this.errorText = make("span");
    this.errorNotice.append(makeIcon("failed"), this.errorText);
    this.actionNote = make("p", "section-note rea-action-note hidden");
    this.actionNote.setAttribute("role", "status");
    this.actionError = make("p", "section-note is-error rea-action-note hidden");
    this.actionError.setAttribute("role", "status");

    const controls = make("div", "rea-controls");
    const versionField = make("label", "rea-field");
    versionField.append(make("span", "rea-field-label", "Version"));
    const versionBox = make("span", "field rea-version-field");
    this.versionInput = make("input");
    this.versionInput.type = "text";
    this.versionInput.placeholder = DEFAULT_VERSION;
    this.versionInput.autocomplete = "off";
    this.versionInput.spellcheck = false;
    this.versionInput.setAttribute("aria-label", "REA version");
    this.versionInput.addEventListener("input", () => { this.versionEdited = true; });
    versionBox.append(this.versionInput);
    versionField.append(versionBox);
    controls.append(versionField);

    const pinLabel = make("label", "rea-check");
    this.pinInput = make("input", "on-off");
    this.pinInput.type = "checkbox";
    this.pinInput.setAttribute("aria-label", "Pin version");
    pinLabel.append(this.pinInput, make("span", "", "Pin version"));
    const autoLabel = make("label", "rea-check");
    this.autoInput = make("input", "on-off");
    this.autoInput.type = "checkbox";
    this.autoInput.setAttribute("aria-label", "Daily auto-update");
    autoLabel.append(this.autoInput, make("span", "", "Daily auto-update"));
    controls.append(pinLabel, autoLabel);

    this.installBtn = makeButton("is-main", "plus", "Install");
    this.installBtn.title = "Install this exact REA version";
    this.installBtn.addEventListener("click", () => this.onAction?.({
      action: "install",
      version: this.versionInput.value.trim(),
      pin: this.pinInput.checked,
      autoUpdate: this.autoInput.checked,
    }));
    this.updateBtn = makeButton("is-main", "update", "Update");
    this.updateBtn.title = "Install the newest stable REA version";
    this.updateBtn.addEventListener("click", () => this.onAction?.({ action: "update" }));
    this.checkBtn = makeButton("", "refresh", "Check updates");
    this.checkBtn.title = "Ask npm for the newest stable REA release";
    this.checkBtn.addEventListener("click", () => this.onAction?.({ action: "check" }));
    this.rollbackBtn = makeButton("", "reset", "Rollback");
    this.rollbackBtn.title = "Switch back to the previous REA version";
    this.rollbackBtn.addEventListener("click", () => this.onAction?.({ action: "rollback" }));
    this.removeBtn = makeButton("", "trash", "Remove");
    this.removeBtn.title = "Remove REA and the registrations Harness Hub made";
    this.removeBtn.addEventListener("blur", () => {
      if (!this.removeArmed) return;
      this.removeArmed = false;
      this.updateRemoveButton();
    });
    this.removeBtn.addEventListener("click", () => {
      if (!this.removeArmed) {
        this.removeArmed = true;
        this.updateRemoveButton();
        return;
      }
      this.removeArmed = false;
      this.updateRemoveButton();
      this.onAction?.({ action: "remove" });
    });
    this.saveBtn = makeButton("is-plain", "check", "Save settings");
    this.saveBtn.title = "Save the version, pin and auto-update choices";
    this.saveBtn.addEventListener("click", () => this.onAction?.({
      action: "settings",
      version: this.versionInput.value.trim(),
      pin: this.pinInput.checked,
      autoUpdate: this.autoInput.checked,
    }));
    const buttons = make("div", "rea-actions");
    buttons.append(this.installBtn, this.updateBtn, this.checkBtn, this.rollbackBtn, this.removeBtn, this.saveBtn);
    controls.append(buttons);
    this.statusSection.append(
      head, this.statusNote, facts, this.pendingNotice, this.errorNotice, this.actionNote, this.actionError, controls,
    );
    this.body.append(this.statusSection);
  }

  updateRemoveButton() {
    const word = this.removeBtn.querySelector("span") ?? this.removeBtn;
    word.textContent = this.removeArmed ? "Remove for good?" : "Remove";
    this.removeBtn.classList.toggle("is-warning", this.removeArmed);
  }

  buildProviders() {
    this.providersSection = make("section", "rea-section rea-registrations");
    const head = make("div", "section-head");
    head.append(make("h2", "", "Registrations & analysis providers"));
    this.clientsHeading = make("h3", "rea-subhead", "Client registrations");
    this.clientsLead = make("p", "section-lead",
      "Harness Hub can register REA with DeepSeek Harness, Codex and Claude Code. Existing user-managed servers stay untouched.");
    this.clientsList = make("ul", "rea-client-list");
    this.providersHeading = make("h3", "rea-subhead", "Analysis providers");
    this.providersLead = make("p", "section-lead",
      "Missing optional providers only disable the tasks that need them. Other REA capabilities keep working.");
    this.providersList = make("ul", "rea-provider-list");
    this.providersEmpty = make("p", "section-note", "No analysis providers were reported yet.");
    this.providersSection.append(
      head, this.clientsHeading, this.clientsLead, this.clientsList,
      this.providersHeading, this.providersLead, this.providersList, this.providersEmpty,
    );
    this.body.append(this.providersSection);
  }

  buildIdentify() {
    this.identifySection = make("section", "rea-section rea-identify");
    const head = make("div", "section-head");
    head.append(make("h2", "", "Identify a file (read-only)"));
    this.identifyLead = make("p", "section-lead",
      "REA reads the file, hashes it and reports what it is. It never changes the file.");
    const form = make("div", "rea-identify-form");
    const pathField = make("label", "rea-field rea-path-field");
    pathField.append(make("span", "rea-field-label", "File path"));
    const pathBox = make("span", "field");
    this.pathInput = make("input");
    this.pathInput.type = "text";
    this.pathInput.placeholder = "C:/work/sample.bin";
    this.pathInput.autocomplete = "off";
    this.pathInput.spellcheck = false;
    this.pathInput.setAttribute("aria-label", "File path to identify");
    this.pathInput.addEventListener("input", () => this.updateIdentifyControls());
    this.pathInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      this.submitIdentify();
    });
    pathBox.append(this.pathInput);
    pathField.append(pathBox);
    this.identifyBtn = makeButton("is-main", "search", "Identify file");
    this.identifyBtn.addEventListener("click", () => this.submitIdentify());
    form.append(pathField, this.identifyBtn);
    this.identifyNote = make("p", "notice rea-identify-note hidden");
    this.identifyNoteText = make("span");
    this.identifyNote.append(makeIcon("stopped"), this.identifyNoteText);
    this.identifyError = make("p", "section-note is-error rea-identify-error hidden");
    this.identifyError.setAttribute("role", "status");
    this.identifyResult = make("div", "rea-result hidden");
    this.historyBlock = make("div", "rea-history-block hidden");
    this.historyHeading = make("h3", "rea-subhead", "Recent identifications");
    this.historyList = make("ul", "rea-history");
    this.historyBlock.append(this.historyHeading, this.historyList);
    this.identifySection.append(
      head, this.identifyLead, form, this.identifyNote, this.identifyError, this.identifyResult, this.historyBlock,
    );
    this.body.append(this.identifySection);
  }

  submitIdentify() {
    if (this.identifyBtn.disabled) return;
    const filePath = this.pathInput.value.trim();
    if (!filePath) return;
    this.onIdentify?.(filePath);
  }

  updateIdentifyControls() {
    const installed = Boolean(this.facts?.data?.activeVersion);
    const busy = Boolean(this.facts?.identifyBusy);
    this.identifyNote.classList.toggle("hidden", installed);
    if (!installed) {
      setText(
        this.identifyNoteText,
        "REA is not installed yet. Install it above to identify files. Identification only reads the file and never changes it.",
      );
    }
    this.identifyBtn.disabled = !installed || busy || !this.pathInput.value.trim();
    this.pathInput.disabled = busy;
  }

  renderCredit(credit) {
    const data = credit && typeof credit === "object" ? credit : FALLBACK_CREDIT;
    this.creditData = data;
    setText(this.creditLine, creditLine(data));
    const repoUrl = data.repoUrl || FALLBACK_CREDIT.repoUrl;
    if (this.repoLink.href !== repoUrl) this.repoLink.href = repoUrl;
    setText(this.repoLink, repoUrl);
    setText(this.npmName, data.npmPackage || FALLBACK_CREDIT.npmPackage);
  }

  renderStatus(facts) {
    const data = facts.data ?? null;
    const installed = Boolean(data?.activeVersion);
    this.setFact(this.statusFacts.status, installed ? `Installed v${data.activeVersion}` : "Not installed", installed ? "ok" : "off");
    const managedBy = data?.managedBy === "hub" ? "Harness Hub" : data?.managedBy === "user" ? "User" : "None";
    this.setFact(
      this.statusFacts.managed,
      managedBy,
      data?.managedBy === "hub" ? "ok" : data?.managedBy === "user" ? "warn" : "off",
    );
    this.setFact(this.statusFacts.previous, data?.previousVersion ? `v${data.previousVersion}` : "None");
    const node = data?.node && typeof data.node === "object" ? data.node : null;
    this.setFact(
      this.statusFacts.node,
      node ? (node.message || (node.version ? `Node.js ${node.version}` : "Unknown")) : "Unknown",
      node ? (node.ok === false ? "warn" : "ok") : "",
    );
    const autoText = data?.pinnedVersion ? "Pinned" : data?.autoUpdate === false ? "Off" : "Daily";
    this.setFact(this.statusFacts.autoUpdate, autoText, data?.pinnedVersion ? "" : data?.autoUpdate === false ? "off" : "ok");

    const statusText = facts.error
      ? `Could not read REA status: ${facts.error}`
      : facts.isLoading && !data ? "Reading REA status…" : "";
    setText(this.statusNote, statusText);
    this.statusNote.classList.toggle("is-error", Boolean(facts.error));

    const review = data?.pendingReview;
    this.pendingNotice.classList.toggle("hidden", !review);
    if (review) {
      const detail = typeof review.detail === "string" && review.detail
        ? review.detail
        : review.version ? `REA ${review.version} needs review before it can be installed.` : "A REA update needs review.";
      setText(this.pendingText, detail);
    }
    this.errorNotice.classList.toggle("hidden", !data?.lastError);
    if (data?.lastError) setText(this.errorText, data.lastError);
    this.actionNote.classList.toggle("hidden", !facts.actionNote);
    setText(this.actionNote, facts.actionNote || "");
    this.actionError.classList.toggle("hidden", !facts.actionError);
    setText(this.actionError, facts.actionError || "");

    const formKey = JSON.stringify([data?.activeVersion ?? null, data?.pinnedVersion ?? null, data?.autoUpdate ?? null]);
    if (formKey !== this.formKey) {
      this.formKey = formKey;
      this.versionEdited = false;
      this.versionInput.value = data?.pinnedVersion || data?.activeVersion || DEFAULT_VERSION;
      this.pinInput.checked = Boolean(data?.pinnedVersion);
      this.autoInput.checked = data ? data.autoUpdate !== false : true;
    }
    if (!this.versionEdited && !this.versionInput.value) {
      this.versionInput.value = data?.pinnedVersion || data?.activeVersion || DEFAULT_VERSION;
    }

    const busy = Boolean(facts.busy || facts.isLoading);
    this.refreshBtn.disabled = Boolean(facts.isLoading);
    this.versionInput.disabled = busy;
    this.pinInput.disabled = busy;
    this.autoInput.disabled = busy;
    this.installBtn.classList.toggle("hidden", installed);
    this.updateBtn.classList.toggle("hidden", !installed);
    this.installBtn.disabled = busy;
    this.updateBtn.disabled = busy;
    this.checkBtn.disabled = busy || !installed;
    this.rollbackBtn.classList.toggle("hidden", !data?.previousVersion);
    this.rollbackBtn.disabled = busy;
    const canRemove = installed || (data?.managedBy && data.managedBy !== "none")
      || (Array.isArray(data?.registrations) && data.registrations.length > 0);
    this.removeBtn.classList.toggle("hidden", !canRemove);
    this.removeBtn.disabled = busy;
    this.saveBtn.disabled = busy;
    if (facts.busy) {
      this.removeArmed = false;
      this.updateRemoveButton();
    }
  }

  renderProviders(data) {
    const clients = clientRows(data);
    const clientsKey = JSON.stringify(clients);
    if (clientsKey !== this.drawnClients) {
      this.drawnClients = clientsKey;
      this.clientsList.replaceChildren(...clients.map((entry) => {
        const row = make("li", "rea-client");
        row.dataset.client = entry.id;
        row.dataset.state = entry.state;
        const main = make("span", "rea-client-main");
        main.append(make("span", "rea-client-name", entry.name), make("span", `rea-status is-${entry.state}`, entry.status));
        row.append(main);
        if (entry.detail) row.append(make("span", "rea-client-detail", entry.detail));
        return row;
      }));
    }
    const providers = providerRows(data);
    const providersKey = JSON.stringify(providers);
    if (providersKey !== this.drawnProviders) {
      this.drawnProviders = providersKey;
      this.providersList.replaceChildren(...providers.map((entry) => {
        const row = make("li", "rea-provider");
        row.dataset.provider = entry.id;
        row.dataset.state = entry.state;
        row.append(make("span", "rea-provider-name", entry.id), make("span", `rea-status is-${entry.state}`, entry.status));
        return row;
      }));
      this.providersEmpty.classList.toggle("hidden", providers.length > 0);
    }
  }

  makeResultGroup(title, items, className) {
    const group = make("section", `rea-result-group ${className}`.trim());
    group.append(make("h3", "rea-result-heading", title));
    if (!Array.isArray(items) || items.length === 0) {
      group.append(make("p", "rea-result-none", "None reported."));
      return group;
    }
    const list = make("ul", "rea-result-list");
    for (const item of items) list.append(make("li", "", itemText(item)));
    group.append(list);
    return group;
  }

  renderIdentifyResult(result) {
    const key = JSON.stringify(result);
    if (key === this.drawnIdentify) return;
    this.drawnIdentify = key;
    this.identifyResult.replaceChildren();
    if (!result) {
      this.identifyResult.classList.add("hidden");
      return;
    }
    this.identifyResult.classList.remove("hidden");
    const head = make("div", "rea-result-head");
    head.append(make("strong", "rea-result-type", result.fileType || "unknown"));
    if (result.cached === true) head.append(make("span", "rea-badge", "Cached"));
    if (result.filePath) head.append(make("span", "rea-result-file", result.filePath));
    const copyJson = makeButton("is-small", "copy", "Copy JSON");
    copyJson.title = "Copy this identification result as JSON";
    copyJson.addEventListener("click", () => this.onCopy?.(JSON.stringify(result, null, 2)));
    head.append(copyJson);
    this.identifyResult.append(head);

    const facts = make("dl", "rea-result-facts");
    const addFact = (label, content) => {
      const row = make("div", "rea-fact");
      const value = make("dd", "rea-fact-value");
      if (typeof content === "string") setText(value, content);
      else if (content) value.append(content);
      row.append(make("dt", "rea-fact-label", label), value);
      facts.append(row);
    };
    addFact("File type", result.fileType || "unknown");
    const hashRow = make("span", "rea-hash-row");
    hashRow.append(make("code", "rea-hash", result.inputHash || "Not available"));
    const copyHash = makeButton("is-small is-icon", "copy");
    copyHash.setAttribute("aria-label", "Copy SHA-256 hash");
    copyHash.title = "Copy SHA-256 hash";
    copyHash.addEventListener("click", () => this.onCopy?.(result.inputHash || ""));
    hashRow.append(copyHash);
    addFact("SHA-256", hashRow);
    addFact("REA & provider versions", versionsText(result));
    this.identifyResult.append(facts);
    this.identifyResult.append(
      this.makeResultGroup("Observations", result.observations, "rea-observations"),
      this.makeResultGroup("Evidence references", result.evidence, "rea-evidence"),
      this.makeResultGroup("Warnings", result.warnings, "rea-warnings"),
      this.makeResultGroup("Unresolved questions", result.unresolvedQuestions, "rea-questions"),
    );
  }

  renderHistory(history) {
    const entries = Array.isArray(history) ? history : [];
    const key = JSON.stringify(entries);
    if (key === this.drawnHistory) return;
    this.drawnHistory = key;
    this.historyBlock.classList.toggle("hidden", entries.length === 0);
    if (entries.length === 0) {
      this.historyList.replaceChildren();
      return;
    }
    this.historyList.replaceChildren(...entries.map((entry) => {
      const row = make("li", "rea-history-item");
      row.dataset.state = entry.ok === false ? "warn" : "ok";
      const name = make("span", "rea-history-name", entry.fileName || "Unknown file");
      const detail = entry.ok === false
        ? entry.error || "Identification failed."
        : [
          entry.fileType || "unknown",
          entry.cached === true ? "cached" : "fresh",
          Number.isFinite(entry.observationCount) ? `${entry.observationCount} observations` : "",
          Number.isFinite(entry.warningCount) && entry.warningCount > 0 ? `${entry.warningCount} warnings` : "",
        ].filter(Boolean).join(" · ");
      const time = make("span", "rea-history-time", formatTime(entry.at));
      row.append(name, make("span", "rea-history-detail", detail), time);
      return row;
    }));
  }

  render(facts = {}) {
    this.facts = facts;
    const data = facts.data ?? null;
    this.renderCredit(data?.credit);
    this.renderStatus(facts);
    this.renderProviders(data);
    this.updateIdentifyControls();
    this.identifyError.classList.toggle("hidden", !facts.identifyError);
    setText(this.identifyError, facts.identifyError || "");
    this.renderIdentifyResult(facts.identify);
    this.renderHistory(data?.recentIdentify);
  }
}
