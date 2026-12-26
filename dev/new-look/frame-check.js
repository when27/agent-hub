// Measures the page of the new look at many sizes: no card under a bar, nothing cut off, every control there once.
// `node dev/demo-page.js --new-look --check` runs it. No automatic test does, because tests never open a browser.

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
    else document.getElementById("inspector-close-btn").click();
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
  for (const button of seen("#inspector-close-btn, #update-btn")) {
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

/** Returns how many sizes and states were measured, and every problem with its size and state. */
export async function checkFrame({ send, run }) {
  const problems = [];
  let checked = 0;
  for (const [width, height] of SIZES) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    for (const sidebar of ["expanded", "icons", "hidden"]) {
      for (const isOpen of [false, true]) {
        await run(`(${prepare})("${sidebar}", ${isOpen}, ${width === LEFT_TO_AUTO_FIT})`);
        checked += 1;
        const state = `${width}x${height}, sidebar ${sidebar}, details ${isOpen ? "open" : "closed"}`;
        for (const problem of await run(`(${findProblems})()`)) problems.push(`${state}: ${problem}`);
      }
    }
  }
  return { checked, problems };
}
