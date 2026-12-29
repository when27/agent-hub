import test from "node:test";
import assert from "node:assert/strict";
import { FakeElement, dispatch, useFakePage, walk } from "../../../../dev/new-look/fake-page.js";
import { ReaPage, reaActionFeedback } from "./rea.js";

const elements = useFakePage();

function setupPage(overrides = {}) {
  const root = new FakeElement("main");
  root.id = "rea-page";
  elements.set("rea-page", root);
  const calls = { refreshed: 0, actions: [], identified: [], copied: [] };
  const page = new ReaPage({
    onRefresh: () => { calls.refreshed += 1; },
    onAction: (payload) => calls.actions.push(payload),
    onIdentify: (filePath) => calls.identified.push(filePath),
    onCopy: (text) => calls.copied.push(text),
    ...overrides,
  });
  return { page, root, calls };
}

const credit = {
  name: "Reverse Engineer Anything (REA)",
  author: "morluto and contributors",
  copyright: "Copyright (c) 2026 morluto",
  license: "MIT",
  repoUrl: "https://github.com/morluto/rea",
  licenseUrl: "https://github.com/morluto/rea/blob/main/LICENSE",
  npmPackage: "rea-agents",
  npmUrl: "https://www.npmjs.com/package/rea-agents",
};

const status = (parts = {}) => ({
  credit,
  enabled: true,
  managedBy: "hub",
  activeVersion: "7.2.0",
  previousVersion: "7.1.0",
  pinnedVersion: null,
  autoUpdate: true,
  node: { ok: true, version: "24.22.1", required: "24.22.1", message: "Node.js 24.22.1 is compatible with REA." },
  installedVersions: ["7.1.0", "7.2.0"],
  registrations: [{ client: "dsh", profile: "default", file: "C:/Users/demo/.dsh/cordis.patch.yml", created: false, skipped: false }],
  providers: [{ id: "ghidra", available: true }],
  capabilities: { tools: ["identify_file"] },
  lastCheckAt: 1,
  pendingActivation: null,
  pendingReview: null,
  rejectedVersions: [],
  lastError: null,
  licensePresent: true,
  recentIdentify: [],
  ...parts,
});

const facts = (data = status(), parts = {}) => ({
  data,
  isLoading: false,
  error: "",
  busy: "",
  actionNote: "",
  actionError: "",
  identify: null,
  identifyBusy: false,
  identifyError: "",
  ...parts,
});

const byText = (root, tag, text) => walk(root).find((el) => el.tag === tag && el.textContent === text);
const byLabel = (root, label) => walk(root).find((el) => el.getAttribute("aria-label") === label);
const buttonByText = (root, text) => walk(root).find((el) => el.tag === "button" && el.textContent === text);
const factValue = (root, label) => {
  const row = walk(root).find((el) => el.classList.contains("rea-fact")
    && walk(el).some((child) => child.classList.contains("rea-fact-label") && child.textContent === label));
  return walk(row).find((child) => child.classList.contains("rea-fact-value"));
};

test("shows the original creator credit prominently with copyable GitHub and npm references", () => {
  const { page, root, calls } = setupPage();
  page.render(facts());
  assert.equal(byText(root, "h2", "Reverse Engineer Anything (REA)") !== undefined, true);
  const line = walk(root).find((el) => el.classList.contains("rea-credit-line"));
  assert.equal(line.textContent, "Original creator: morluto and contributors · Copyright (c) 2026 morluto · MIT License");
  const repo = byText(root, "a", "https://github.com/morluto/rea");
  assert.ok(repo);
  assert.equal(repo.href, "https://github.com/morluto/rea");
  assert.equal(walk(root).some((el) => el.classList.contains("rea-credit-package") && el.textContent === "rea-agents"), true);
  assert.equal(walk(root).some((el) => el.classList.contains("icon-rea")), true);

  dispatch(byLabel(root, "Copy GitHub URL"), "click");
  dispatch(byLabel(root, "Copy npm package"), "click");
  assert.deepEqual(calls.copied, ["https://github.com/morluto/rea", "rea-agents"]);
});

test("shows status facts, toggles install, update, rollback and remove controls, and wires actions", () => {
  const { page, root, calls } = setupPage();
  page.render(facts());
  assert.equal(factValue(root, "Status").textContent, "Installed v7.2.0");
  assert.equal(factValue(root, "Managed by").textContent, "Harness Hub");
  assert.equal(factValue(root, "Previous version").textContent, "v7.1.0");
  assert.equal(factValue(root, "Node runtime").textContent, "Node.js 24.22.1 is compatible with REA.");
  assert.equal(factValue(root, "Node runtime").classList.contains("is-ok"), true);
  assert.equal(factValue(root, "Auto-update").textContent, "Daily");
  const install = buttonByText(root, "Install");
  const update = buttonByText(root, "Update");
  const rollback = buttonByText(root, "Rollback");
  assert.equal(install.classList.contains("hidden"), true);
  assert.equal(update.classList.contains("hidden"), false);
  assert.equal(rollback.classList.contains("hidden"), false);
  assert.equal(byLabel(root, "REA version").value, "7.2.0");

  dispatch(update, "click");
  dispatch(buttonByText(root, "Check updates"), "click");
  dispatch(rollback, "click");
  assert.deepEqual(calls.actions, [{ action: "update" }, { action: "check" }, { action: "rollback" }]);

  const remove = buttonByText(root, "Remove");
  dispatch(remove, "click");
  assert.equal(remove.textContent, "Remove for good?");
  assert.equal(calls.actions.length, 3, "the first remove click only arms the confirmation");
  dispatch(remove, "click");
  assert.deepEqual(calls.actions.at(-1), { action: "remove" });
  assert.equal(remove.textContent, "Remove");

  page.render(facts(status({ activeVersion: null, enabled: false, managedBy: "none", previousVersion: null, registrations: [] })));
  assert.equal(factValue(root, "Status").textContent, "Not installed");
  assert.equal(factValue(root, "Managed by").textContent, "None");
  assert.equal(factValue(root, "Previous version").textContent, "None");
  assert.equal(buttonByText(root, "Install").classList.contains("hidden"), false);
  assert.equal(buttonByText(root, "Update").classList.contains("hidden"), true);
  assert.equal(buttonByText(root, "Rollback").classList.contains("hidden"), true);
  assert.equal(buttonByText(root, "Remove").classList.contains("hidden"), true);
  assert.equal(byText(root, "span", "REA is not installed yet. Install it above to identify files. Identification only reads the file and never changes it.") !== undefined, true);
  assert.equal(buttonByText(root, "Identify file").disabled, true);
  dispatch(buttonByText(root, "Refresh"), "click");
  assert.equal(calls.refreshed, 1);
});

test("install and save settings send the version, pin and auto-update choices", () => {
  const { page, root, calls } = setupPage();
  page.render(facts(status({ activeVersion: null, enabled: false, managedBy: "none", previousVersion: null })));
  const version = byLabel(root, "REA version");
  assert.equal(version.value, "7.2.0");
  version.value = "7.3.0";
  dispatch(version, "input");
  const pin = byLabel(root, "Pin version");
  const auto = byLabel(root, "Daily auto-update");
  pin.checked = true;
  auto.checked = false;
  dispatch(buttonByText(root, "Install"), "click");
  assert.deepEqual(calls.actions[0], { action: "install", version: "7.3.0", pin: true, autoUpdate: false });

  dispatch(buttonByText(root, "Save settings"), "click");
  assert.deepEqual(calls.actions[1], { action: "settings", version: "7.3.0", pin: true, autoUpdate: false });
  assert.equal(calls.actions.length, 2);
});

test("shows pending review, warnings, errors and action feedback", () => {
  const { page, root } = setupPage();
  page.render(facts(status({
    managedBy: "user",
    pinnedVersion: "7.2.0",
    autoUpdate: false,
    node: { ok: false, version: "24.18.0", message: "REA requires Node.js 24.22.1 or newer." },
    pendingReview: { version: "8.0.0", reason: "major", detail: "REA 8.0.0 is a new major version." },
    lastError: "The last update failed.",
  }), { actionNote: "Saved.", actionError: "That did not work." }));
  assert.equal(factValue(root, "Auto-update").textContent, "Pinned");
  assert.equal(factValue(root, "Node runtime").classList.contains("is-warn"), true);
  assert.equal(walk(root).some((el) => el.classList.contains("rea-notice") && el.textContent.includes("REA 8.0.0 is a new major version.")), true);
  assert.equal(walk(root).some((el) => el.classList.contains("rea-notice") && el.textContent.includes("The last update failed.")), true);
  assert.equal(walk(root).some((el) => el.classList.contains("rea-action-note") && el.textContent === "Saved."), true);
  assert.equal(walk(root).some((el) => el.classList.contains("rea-action-note") && el.textContent === "That did not work."), true);
  assert.equal(buttonByText(root, "Remove").classList.contains("hidden"), false);
});

test("lists client registrations and optional analysis providers", () => {
  const { page, root } = setupPage();
  page.render(facts(status({
    registrations: [
      { client: "dsh", profile: "default", file: "C:/dsh/cordis.patch.yml", skipped: false },
      { client: "claude_code", profile: "user", file: "C:/Users/demo/.claude.json", skipped: true },
    ],
    providers: [{ id: "ghidra", available: true }, { id: "radare2", available: false }],
  })));
  const clients = walk(root).filter((el) => el.classList.contains("rea-client"));
  assert.deepEqual(clients.map((el) => el.dataset.client), ["dsh", "codex", "claude_code"]);
  assert.equal(clients[0].textContent.includes("Managed by Hub"), true);
  assert.equal(clients[1].textContent.includes("Not registered"), true);
  assert.equal(clients[2].textContent.includes("User-managed"), true);
  const providers = walk(root).filter((el) => el.classList.contains("rea-provider"));
  assert.deepEqual(providers.map((el) => el.dataset.provider), ["ghidra", "radare2"]);
  assert.equal(providers[0].textContent.includes("Available"), true);
  assert.equal(providers[1].textContent.includes("Optional · not installed"), true);
  assert.equal(walk(root).some((el) => el.classList.contains("section-lead") && el.textContent.includes("Missing optional providers only disable")), true);
});

test("identify is read-only, sends the file path and renders the result with copy actions", () => {
  const result = {
    ok: true,
    cached: true,
    inputHash: "a".repeat(64),
    filePath: "C:/work/sample.bin",
    reaVersion: "7.2.0",
    providerVersions: { rea: "7.2.0", ghidra: "11.2.1" },
    fileType: "PE32+ executable (x86-64)",
    observations: ["MZ header at offset 0"],
    evidence: [{ source: "bytes 0-4", note: "MZ" }],
    warnings: ["Stripped symbols"],
    unresolvedQuestions: ["Which compiler built it?"],
    credit,
  };
  const { page, root, calls } = setupPage();
  page.render(facts(status(), { identify: result }));
  const path = byLabel(root, "File path to identify");
  path.value = "C:/work/sample.bin";
  dispatch(path, "input");
  const identify = buttonByText(root, "Identify file");
  assert.equal(identify.disabled, false);
  dispatch(identify, "click");
  assert.deepEqual(calls.identified, ["C:/work/sample.bin"]);

  const shown = walk(root).find((el) => el.classList.contains("rea-result"));
  assert.equal(shown.classList.contains("hidden"), false);
  assert.equal(walk(shown).some((el) => el.textContent === "PE32+ executable (x86-64)"), true);
  assert.equal(walk(shown).some((el) => el.classList.contains("rea-hash") && el.textContent === "a".repeat(64)), true);
  assert.equal(walk(shown).some((el) => el.textContent.includes("rea 7.2.0 · ghidra 11.2.1")), true);
  assert.equal(walk(shown).some((el) => el.classList.contains("rea-badge") && el.textContent === "Cached"), true);
  for (const text of ["MZ header at offset 0", "bytes 0-4", "Stripped symbols", "Which compiler built it?"]) {
    assert.equal(walk(shown).some((el) => el.textContent.includes(text)), true, text);
  }
  assert.equal(walk(shown).some((el) => el.textContent === "Observations"), true);
  assert.equal(walk(shown).some((el) => el.textContent === "Evidence references"), true);
  assert.equal(walk(shown).some((el) => el.textContent === "Warnings"), true);
  assert.equal(walk(shown).some((el) => el.textContent === "Unresolved questions"), true);

  dispatch(byLabel(root, "Copy SHA-256 hash"), "click");
  assert.equal(calls.copied.at(-1), "a".repeat(64));
  dispatch(buttonByText(root, "Copy JSON"), "click");
  assert.deepEqual(JSON.parse(calls.copied.at(-1)), result);

  page.render(facts(status({
    recentIdentify: [
      { at: 1000, ok: true, fileName: "sample.bin", fileType: "PE32+ executable", cached: true, observationCount: 1, warningCount: 0 },
      { at: 2000, ok: false, fileName: "missing.bin", error: "The file does not exist or cannot be read." },
    ],
  })));
  assert.equal(walk(root).some((el) => el.classList.contains("rea-history-name") && el.textContent === "sample.bin"), true);
  assert.equal(walk(root).some((el) => el.classList.contains("rea-history-detail") && el.textContent.includes("The file does not exist")), true);
});

test("identify errors and missing REA are explained cleanly", () => {
  const { page, root } = setupPage();
  page.render(facts(status({ activeVersion: null, enabled: false }), { identifyError: "The file does not exist or cannot be read." }));
  const error = walk(root).find((el) => el.classList.contains("rea-identify-error"));
  assert.equal(error.classList.contains("hidden"), false);
  assert.equal(error.textContent, "The file does not exist or cannot be read.");
  const note = walk(root).find((el) => el.classList.contains("rea-identify-note"));
  assert.equal(note.classList.contains("hidden"), false);
  assert.match(note.textContent, /REA is not installed yet/);
});

test("action feedback shows the server message, error, skipped state and review reason", () => {
  assert.deepEqual(reaActionFeedback({ ok: true, message: "REA 7.2.0 is up to date." }, "check"), {
    text: "REA 7.2.0 is up to date.", isError: false,
  });
  assert.deepEqual(reaActionFeedback({ ok: true }, "remove"), {
    text: "REA removed.", isError: false,
  });
  assert.deepEqual(reaActionFeedback({ ok: true, skipped: true, reason: "pinned" }, "update"), {
    text: "REA skipped this action (pinned).", isError: false,
  });
  assert.deepEqual(reaActionFeedback({ ok: true, message: "REA 8.0.0 is available.", pendingReview: { reason: "major" } }, "check"), {
    text: "REA 8.0.0 is available. Review needed: major.", isError: false,
  });
  assert.deepEqual(reaActionFeedback({ ok: true, message: "REA 8.0.0 needs review (major).", pendingReview: { reason: "major" } }, "check"), {
    text: "REA 8.0.0 needs review (major).", isError: false,
  });
  assert.deepEqual(reaActionFeedback({ ok: false, error: "Could not install REA." }, "install"), {
    text: "Could not install REA.", isError: true,
  });
  assert.deepEqual(reaActionFeedback({ ok: false, message: "Install stopped." }, "install"), {
    text: "Install stopped.", isError: true,
  });
  assert.deepEqual(reaActionFeedback({ ok: false }, "update"), {
    text: "The REA action failed.", isError: true,
  });
  assert.deepEqual(reaActionFeedback({ ok: true }, "check"), {
    text: "REA update check finished.", isError: false,
  });
});
