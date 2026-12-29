// Measures the page of the new look at many sizes: no card under a bar, nothing cut off, every control there once.
// `node dev/demo-page.js --check` runs it. No automatic test does, because tests never open a browser.

const SIZES = [
  [480, 320], [560, 420], [640, 480], [720, 480], [819, 600], [820, 600], [900, 650], [959, 700], [960, 700], [1040, 700],
  [1180, 760], [1300, 830], [1920, 1080], [2560, 1300],
];
/** At this width nobody presses Fit, so that Auto-fit has to do it. */
const LEFT_TO_AUTO_FIT = 1300;

/** Runs in the page. */
async function prepare(sidebar, isOpen, isLeftToAutoFit) {
  const app = document.getElementById("app");
  const inspector = document.getElementById("inspector");
  for (let turn = 0; turn < 3 && app.dataset.sidebar !== sidebar; turn += 1) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }));
  }
  if (!inspector.classList.contains("hidden") !== isOpen) {
    if (isOpen) document.querySelector(".chat-open").click();
    else document.querySelector(".panel-close").click();
  }
  const frames = async (count) => {
    for (let frame = 0; frame < count; frame += 1) await new Promise(requestAnimationFrame);
  };
  await frames(2);
  if (isLeftToAutoFit) await new Promise((done) => setTimeout(done, 600));
  else document.getElementById("fit-btn").click();
  document.getElementById("update-btn").classList.remove("hidden"); // as if there were one
  await frames(3);
}

/** Runs in the page. Returns what is wrong, in words. */
function findProblems() {
  const problems = [];
  const place = (el) => el.getBoundingClientRect();
  // What only screen readers get is 1 px wide.
  const isSeen = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && place(el).width > 1;
  const nameOf = (el) => el.id || el.className || el.tagName;
  const seen = (selector, parent = document) => [...parent.querySelectorAll(selector)].filter(isSeen);

  const covers = seen(".sidebar, .top-bar, #filter-bar, .status-bar, #inspector, #minimap");
  for (const card of seen(".uml-node")) {
    const a = place(card);
    for (const cover of covers) {
      const b = place(cover);
      const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (width > 0.6 && height > 0.6) problems.push(`card ${card.dataset.nodeId} reaches under ${nameOf(cover)}`);
    }
  }
  for (const bar of seen(".top-bar, #filter-bar, .status-bar")) {
    if (bar.scrollWidth > bar.clientWidth) problems.push(`${nameOf(bar)} is too narrow by ${bar.scrollWidth - bar.clientWidth}`);
    const b = place(bar);
    for (const item of seen("button, select, fieldset, input[type=search], h1, .note, #card-count, #status-counts, #match-count", bar)) {
      const a = place(item);
      if (a.right > b.right + 0.5 || a.left < b.left - 0.5 || a.top < b.top - 0.5 || a.bottom > b.bottom + 0.5) {
        problems.push(`${nameOf(item)} sticks out of ${nameOf(bar)}`);
      }
    }
    const parts = [...bar.children].filter(isSeen);
    parts.slice(1).forEach((part, index) => {
      if (place(part).left < place(parts[index]).right - 0.5) problems.push(`${nameOf(part)} overlaps ${nameOf(parts[index])}`);
    });
  }
  for (const button of seen(".panel-close, #update-btn")) {
    const a = place(button);
    if (a.right > innerWidth || a.bottom > innerHeight) problems.push(`${nameOf(button)} is out of the window`);
    for (const row of seen(".page-row")) {
      const b = place(row);
      if (a.top < b.bottom && a.bottom > b.top && a.left < b.right) problems.push(`${nameOf(button)} lies on ${row.textContent.trim()}`);
    }
  }
  const { scrollWidth, scrollHeight } = document.documentElement;
  if (scrollWidth > innerWidth || scrollHeight > innerHeight) problems.push("the window scrolls");
  for (const [name, both] of [["preset", "#preset-switch, #preset-list"], ["show", "#show-switch, #show-list"], ["roles", "#role-filters, #role-list"]]) {
    const count = seen(both).length;
    if (count !== 1) problems.push(`${name} is there ${count} times`);
  }
  return [...new Set(problems)];
}

/** Runs in the page: opens Presets & Pipeline with every model picker on it, two of them with an effort. */
async function openPresets() {
  const until = async (isTrue) => {
    for (let frame = 0; frame < 300 && !isTrue(); frame += 1) await new Promise(requestAnimationFrame);
  };
  const frames = async (count) => {
    for (let frame = 0; frame < count; frame += 1) await new Promise(requestAnimationFrame);
  };
  document.querySelector('.page-row[data-page="presets"]').click();
  const trigger = (role) => document.querySelector(`#presets-page [aria-label="${role}: model"]`);
  await until(() => document.querySelectorAll("#presets-page .model-picker-trigger").length === 12);
  // Wait for the model catalog: open the picker, check its search and provider icons, then close it again.
  let loaded = false;
  for (let attempt = 0; attempt < 300 && !loaded; attempt += 1) {
    trigger("Implementor").click();
    await frames(2);
    const popover = document.querySelector(".model-picker-popover");
    if (popover) {
      const options = popover.querySelectorAll(".model-picker-option");
      if (options.length > 3) {
        if (!popover.querySelector(".model-picker-search") || !popover.querySelector(".provider-icon")) {
          throw new Error("the model picker is missing its search or provider icons");
        }
        loaded = true;
      }
      const search = popover.querySelector(".model-picker-search");
      if (search) search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await until(() => !document.querySelector(".model-picker-popover"));
    }
    await frames(2);
  }
  if (!loaded) throw new Error("the model picker did not load its options");
  const high = [...document.querySelectorAll(".team-card")].at(-1);
  high.click();
  await until(() => high.getAttribute("aria-pressed") === "true");
  document.querySelector(".team-others").open = true;
  for (const role of ["Implementor", "Reviewer 1"]) {
    trigger(role).click();
    await until(() => document.querySelectorAll(".model-picker-option").length > 3);
    const options = [...document.querySelectorAll(".model-picker-option")];
    options[Math.min(4, options.length - 1)].click();
    await until(() => !document.querySelector(".model-picker-popover"));
  }
  await until(() => document.querySelectorAll(".model-choice > .button:not(.hidden)").length === 2);
  // A badge that pops in is too large for a moment.
  await Promise.allSettled(document.getElementById("presets-page").getAnimations({ subtree: true }).map((movement) => movement.finished));
}

/** Runs in the page: opens a page, the details of a helper, or a text or tool in a library, and waits until they are there. */
async function openPart(name) {
  const until = async (isThere) => {
    for (let frame = 0; frame < 300 && !isThere(); frame += 1) await new Promise(requestAnimationFrame);
    if (!isThere()) throw new Error(`${name} did not open`);
  };
  const { page = name, press, wanted } = {
    details: { page: "canvas", press: ".crew-strip button", wanted: ".panel-title-text" },
    plugins: { wanted: ".plugin-offline" },
    skills: { wanted: "#skills-page .board-row" },
    "a skill": { page: "skills", press: '#skills-page [data-key="my/release-notes/SKILL.md"]', wanted: ".skill-text" },
    "a locked skill": { page: "skills", press: '#skills-page [data-key^="plugin:writing-style/"]', wanted: ".skill-editor .notice" },
    "a new skill": { page: "skills", press: "#skills-page .library-top button", wanted: ".skill-editor input" },
    tools: { wanted: "#tools-page .board-row" },
    "a tool": { page: "tools", press: '#tools-page .library-row[data-key="hybrid_search"]', wanted: ".tool-params" },
    indexes: { wanted: "#indexes-page .board-row" },
    "an index": { page: "indexes", press: "#indexes-page .board-row", wanted: "#indexes-page .index-legend-item" },
    changelog: { wanted: ".changelog-article h2" },
    settings: { wanted: ".setting" },
    rea: { wanted: ".rea-credit" },
  }[name];
  document.querySelector(`.page-row[data-page="${page}"]`).click();
  if (press) {
    await until(() => document.querySelector(press)); // a hidden sidebar or list still takes the click
    document.querySelector(press).click();
  }
  await until(() => document.querySelector(wanted)?.checkVisibility());
}

/** Runs in the page. Returns what lies outside of its parent, or on the next thing, in `root`, in words. */
function findOverlaps(root) {
  const problems = [];
  const page = document.querySelector(root);
  const isSeen = (el) => el.checkVisibility() && !el.matches(".sr-only, .sr-only *");
  const nameOf = (el) => el.getAttribute("aria-label") || el.textContent.trim().slice(0, 30) || el.className;
  if (page.scrollWidth > page.clientWidth) problems.push(`it is too narrow by ${page.scrollWidth - page.clientWidth}`);
  // A crew badge has its state on its corner, a step and the leader board reach into the margin, one button floats, a field
  // has its icon and a switch its radio buttons inside, the map of an index has its buttons on it, and running text wraps.
  const mayStickOut = "option, optgroup, svg *, .crew *, .panel-step, .panel-edge, .panel-jump, .panel-section-head > .button, .field > .icon, .switch *, .board-list, .index-map-tools, pre *, li *, p *";
  const parts = [...page.querySelectorAll("*")].filter((el) => isSeen(el) && !el.matches(mayStickOut));
  for (const part of parts) {
    const a = part.getBoundingClientRect();
    const b = part.parentElement.getBoundingClientRect();
    if (a.right > b.right + 0.5 || a.left < b.left - 0.5) problems.push(`${nameOf(part)} sticks out of ${nameOf(part.parentElement)}`);
    const next = part.nextElementSibling;
    if (!next || !isSeen(next) || next.matches(mayStickOut)) continue;
    const c = next.getBoundingClientRect();
    const width = Math.min(a.right, c.right) - Math.max(a.left, c.left);
    const height = Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top);
    if (width > 0.6 && height > 0.6) problems.push(`${nameOf(part)} overlaps ${nameOf(next)}`);
  }
  return [...new Set(problems)];
}

/** Runs in the page. Returns what else is wrong with Presets & Pipeline, in words. */
function findPresetProblems() {
  const problems = [];
  const isSeen = (el) => el.checkVisibility();
  const nameOf = (el) => el.getAttribute("aria-label");
  const lists = [...document.querySelectorAll("#presets-page .model-picker-trigger")].filter(isSeen);
  if (lists.length !== 12) problems.push(`there are ${lists.length} model pickers, not 12`);
  for (const list of lists) {
    if (list.clientWidth < 150) problems.push(`${nameOf(list)} is only ${list.clientWidth} wide`);
    if (!list.querySelector(".provider-icon")) problems.push(`${nameOf(list)} has no provider icon`);
  }
  const bar = document.querySelector(".top-bar");
  if (bar.scrollWidth > bar.clientWidth) problems.push("the top bar is too narrow");
  if (!isSeen(document.getElementById("templates-btn"))) problems.push("the templates are missing");
  if (["preset-switch", "preset-list"].some((id) => isSeen(document.getElementById(id)))) problems.push("the preset is there twice");
  return [...new Set(problems)];
}

/** Returns how many sizes and states were measured, and every problem with its size and state. */
export async function checkFrame({ send, run }) {
  const problems = [];
  let checked = 0;
  const atEachSize = async (measure) => {
    for (const [width, height] of SIZES) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      for (const sidebar of ["expanded", "icons", "hidden"]) await measure(sidebar, width, `${width}x${height}, sidebar ${sidebar}`);
    }
  };
  const note = async (state, script) => {
    for (const problem of await run(script)) problems.push(`${state}: ${problem}`);
  };
  await atEachSize(async (sidebar, width, state) => {
    for (const isOpen of [false, true]) {
      await run(`(${prepare})("${sidebar}", ${isOpen}, ${width === LEFT_TO_AUTO_FIT})`);
      checked += 1;
      await note(`${state}, details ${isOpen ? "open" : "closed"}`, `(${findProblems})()`);
    }
  });
  const parts = { details: "#inspector", settings: "#settings-page", changelog: "#changelog-page", plugins: "#plugins-page", presets: "#presets-page",
    skills: "#skills-page", "a skill": "#skills-page", "a locked skill": "#skills-page", "a new skill": "#skills-page",
    tools: "#tools-page", "a tool": "#tools-page", indexes: "#indexes-page", "an index": "#indexes-page", rea: "#rea-page" };
  for (const [part, root] of Object.entries(parts)) {
    await run(part === "presets" ? `(${openPresets})()` : `(${openPart})("${part}")`);
    await atEachSize(async (sidebar, _width, state) => {
      await run(`(${prepare})("${sidebar}", ${part === "details"}, false)`);
      checked += 1;
      await note(`${part}, ${state}`, `(${findOverlaps})("${root}")`);
      if (part === "presets") await note(`${part}, ${state}`, `(${findPresetProblems})()`);
    });
  }
  return { checked, problems };
}
