// Writes the expected results the Rust port must match, by running the page's own JavaScript.
// Run `node rust/fixtures/generate.mjs` after changing layout.js, model.js, cards.js, menu.js, or a new-look/*-model.js in src/harness-hub/page.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRandom } from "../../dev/generated-input.js";
import * as layout from "../../src/harness-hub/page/layout.js";
import * as cards from "../../src/harness-hub/page/cards.js";
import * as menu from "../../src/harness-hub/page/menu.js";
import * as model from "../../src/harness-hub/page/model.js";
import * as frame from "../../src/harness-hub/page/new-look/frame-model.js";
import * as panel from "../../src/harness-hub/page/new-look/panel-model.js";
import * as pluginsPage from "../../src/harness-hub/page/new-look/plugins-model.js";
import * as library from "../../src/harness-hub/page/new-look/library-model.js";
import * as skillsPage from "../../src/harness-hub/page/new-look/skills-model.js";
import * as indexesPage from "../../src/harness-hub/page/new-look/indexes-model.js";
import * as toolsPage from "../../src/harness-hub/page/new-look/tools-model.js";
import * as teams from "../../src/harness-hub/page/new-look/presets-model.js";
import * as settingsPage from "../../src/harness-hub/page/new-look/settings-model.js";
import * as providerIcons from "../../src/harness-hub/page/new-look/provider-icons.js";

export const FIXED_NOW = 1_700_000_000_000; // the Rust functions take the time as an argument
const here = dirname(fileURLToPath(import.meta.url));

/** The shared seeded generator as the float in [0, 1) that the fixtures below draw. Its 32-bit word is `int(2 ** 32)`. */
function seededRandom(seed) {
  const random = createRandom(seed);
  return () => random.int(2 ** 32) / 2 ** 32;
}

const entries = (map) => [...map.entries()].map(([id, value]) => ({ id, value }));

function randomTrees(random, index) {
  const trees = [];
  const treeCount = 1 + Math.floor(random() * 3);
  for (let t = 0; t < treeCount; t += 1) {
    const size = 1 + Math.floor(random() * (index % 4 === 0 ? 24 : 9));
    const nodes = [];
    for (let n = 0; n < size; n += 1) {
      const parentId = n === 0 ? null : `t${t}n${Math.floor(random() * (random() < 0.6 ? Math.min(n, 2) : n))}`;
      nodes.push({ id: `t${t}n${n}`, parentId, running: random() < 0.5 });
    }
    if (index % 7 === 3 && size > 2) nodes[0].parentId = `t${t}n1`; // a cycle through the root
    if (index % 5 === 2 && size > 2) nodes[size - 1].parentId = "missing"; // a second root
    trees.push({ key: `t${t}`, rootId: `t${t}n0`, nodes });
  }
  return trees;
}

export function layoutFixture() {
  const random = seededRandom(20261219);
  const layouts = [];
  for (let index = 0; index < 60; index += 1) {
    const trees = randomTrees(random, index);
    const ids = trees.flatMap((tree) => tree.nodes.map((node) => node.id));
    const placed = new Map();
    const sizes = new Map();
    const anchors = new Map();
    for (const id of ids) {
      if (index % 3 === 1 && random() < 0.25) {
        placed.set(id, { x: Math.round(random() * 2400 - 600) / 2, y: Math.round(random() * 1600 - 400) / 2 });
      }
      if (index % 4 === 2 && random() < 0.5) sizes.set(id, { w: 248, h: 120 + Math.floor(random() * 80) });
    }
    const randomView = () => ({ w: 300 + Math.floor(random() * 2600), h: 250 + Math.floor(random() * 1300) });
    const view = index % 5 === 0 ? undefined : randomView();
    if (index % 2 === 1) {
      // The picture before this one: other sizes of the window, and without the newest chat.
      const before = layout.computeLayout(trees.slice(0, Math.max(1, trees.length - 1)), placed, sizes, null, {
        view: view && (index % 4 === 1 ? randomView() : { w: view.w * 1.1, h: view.h }),
      });
      for (const [id, anchor] of before.anchors) anchors.set(id, anchor);
      if (index % 6 === 5) anchors.delete(trees[0].rootId); // a new chat before the others
      if (index % 10 === 9) for (const anchor of anchors.values()) if (anchor.shelf !== undefined) anchor.shelf = Math.floor(random() * 3);
    }
    const out = layout.computeLayout(trees, placed, sizes, anchors, { view });
    layouts.push({
      trees, placed: entries(placed), sizes: entries(sizes), anchors: entries(anchors), view: view ?? null,
      expected: { positions: entries(out.positions), edges: out.edges, bounds: out.bounds, anchors: entries(out.anchors) },
    });
  }

  const guides = [];
  for (let index = 0; index < 80; index += 1) {
    const near = () => Math.round((random() * 320 - 160) * 2) / 2;
    const others = Array.from({ length: Math.floor(random() * 5) }, (_, n) => ({
      id: `n${n}`, value: { x: near(), y: near(), w: 60 + 20 * Math.floor(random() * 4), h: 40 + 20 * Math.floor(random() * 4) },
    }));
    const rect = { x: near(), y: near(), w: 100, h: 60 };
    if (others.length && index % 2 === 0) rect.x = others[0].value.x + Math.round((random() * 12 - 6) * 2) / 2;
    const options = { threshold: [2, 6, 7, 14][index % 4], snap: index % 3 !== 0 };
    const positions = new Map(others.map(({ id, value }) => [id, value]));
    positions.set("moving", { ...rect });
    guides.push({ rect, positions: entries(positions), options, expected: layout.computeAlignmentGuides("moving", rect, positions, options) });
  }

  const views = [];
  for (let index = 0; index < 40; index += 1) {
    const transform = { x: random() * 800 - 400, y: random() * 600 - 300, scale: layout.clampScale(random() * 2.4) };
    const rect = { x: random() * 2000 - 500, y: random() * 1500 - 400, w: 248, h: 148 };
    const bounds = { x: rect.x, y: rect.y, w: index % 10 === 0 ? 0 : random() * 4000, h: random() * 3000 };
    const viewW = 300 + Math.floor(random() * 1200);
    const viewH = 200 + Math.floor(random() * 900);
    const nextScale = random() * 3;
    const point = { x: random() * viewW, y: random() * viewH };
    views.push({
      transform, rect, bounds, viewW, viewH, nextScale, point,
      fit: layout.computeFitTransform(bounds, viewW, viewH),
      fitMin: layout.computeFitTransform(bounds, viewW, viewH, { padding: 48, maxScale: 1.0, minScale: layout.FIT_MIN_SCALE }),
      reveal: layout.revealTransform(transform, rect, viewW, viewH),
      zoom: layout.zoomAtPoint(transform, nextScale, point.x, point.y),
    });
  }

  const rows = [0, 1, 5, 6, 7, 8, 12, 13, 30, 37, 49, 80, 121].flatMap((count) => [1, 2, 3, 5, 9].map((wanted) => ({
    count, wanted, expected: layout.splitRows(Array.from({ length: count }, (_, i) => i), wanted).map((row) => row.length),
  })));

  return { layouts, guides, views, rows };
}

const withoutRefs = ({ session, call, ...node }) => node;

function snapshot(state) {
  const trees = (show) => model.getVisibleTrees(state, show)
    .map((tree) => ({ key: tree.key, rootId: tree.rootId, nodes: tree.nodes.map(withoutRefs) }));
  return {
    settings: state.settings,
    update: state.update,
    openHarnesses: state.openHarnesses,
    processes: state.processes,
    processesState: state.processesState,
    closed: state.closed,
    running: model.countRunningHelpers(state),
    trees: { task: trees("task"), active: trees("active"), all: trees("all") },
    canvas: model.getCanvasTrees(state, "all").map((tree) => ({
      key: tree.key,
      nodes: tree.nodes.map(({ id, title, doing, ownFolder, runsIn }) => ({ id, title, doing, ownFolder, runsIn })),
    })),
    otherPrograms: model.otherPrograms(state),
    otherProgramsMessage: model.otherProgramsMessage(state.processesState, model.otherPrograms(state).length),
    chats: model.listChats(state),
    stats: model.collectCanvasStats(model.getVisibleTrees(state, "all")),
    items: [...state.calls.values()].map((call) => ({
      id: call.id, end: call.end,
      items: call.items.map(({ key, kind, text, state: itemState, detail }) => ({ key, kind, text, state: itemState ?? null, detail })),
    })),
  };
}

const hello = (settings = {}) => ({ type: "hello", v: 2, version: "0.6.0", platform: "win32", canPin: true, settings });
const session = (key, extra = {}) => ({
  type: "session",
  session: {
    key, harness: key.split(":")[0], title: "", model: "opus", effort: "high", folder: "C:\\work\\repo\\agent-hub",
    status: "idle", turn: 2, turnAt: 5000, prompt: "Do it", startedAt: 1000, updatedAt: 9000, ...extra,
  },
});
const change = (id, rest) => ({ type: "change", change: { id, ...rest } });
const info = (extra = {}) => ({ caller: "claude", agent: "deepseek", title: "Job", folder: "/a/b/c", readOnly: false, started: 6000, session: "claude:s1", ...extra });

/** Mixes of open, closed and forgotten chats, running and finished helpers, and programs that may run any of them. */
function randomPrograms(count) {
  const random = seededRandom(20261223);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const some = (list) => list.filter(() => random() < 0.35);
  return Object.fromEntries(Array.from({ length: count }, (_, round) => {
    const chats = ["claude:a", "claude:b", "codex:c", "codex:d"];
    const helpers = ["h1", "h2", "h3"];
    const known = chats.filter(() => random() < 0.8);
    const programs = Array.from({ length: Math.floor(random() * 6) }, (__, index) => ({
      id: `p${index}`, pid: random() < 0.2 ? null : 100 - index, harness: pick(["claude", "codex", "cursor", "unknown"]), name: pick(["", "Cursor", "Ollama"]),
      source: pick(["mcp", "mcp", "foreign", "unknown"]), status: pick(["working", "idle", "unknown"]), description: "", chats: some([...chats, "gone:1"]), calls: some([...helpers, "gone"]),
    }));
    return [`programs ${round}`, [
      hello(),
      ...known.map((key, index) => session(key, { startedAt: index, status: pick(["working", "idle", "closed", "closed"]), prompt: pick(["Fix it", null]) })),
      ...helpers.filter(() => random() < 0.8).map((id) => change(id, {
        info: info({ session: pick([...chats, undefined]), folder: pick(["/a/b/c", "C:/work/repo/agent-hub", ""]) }),
        ...(random() < 0.5 ? { end: { status: "done", at: 7000 } } : {}),
      })),
      { type: "processes", state: pick(["ready", "ready", "ready", "loading"]), processes: programs },
    ]];
  }));
}

/** Streams of messages. The snapshot after the last one must match. */
const STREAMS = {
  empty: [hello()],
  junk: [null, "text", { type: "future" }, { type: "change", change: {} }, { type: "session", session: { title: "no key" } }, { type: "drop" }, { type: "harnesses", open: 4 }, { type: "processes", state: "broken", processes: [] }, { type: "processes", state: "ready", processes: "nope" }],
  settings: [
    hello({ theme: "dark", show: "active", minimap: false, bogus: 1, open: "invalid", preset: "high" }),
    { type: "settings", settings: { presetWorker: { agent: "deepseek", alibaba: true, effort: "max" }, presetReader: { agent: "BAD" }, alwaysOnTop: true } },
    { type: "harnesses", open: ["claude", 42, "", "codex"] },
  ],
  nested: [
    hello(), session("claude:s1", { status: "working" }), session("codex:s2", { startedAt: 500, turn: 1, title: "Codex chat" }),
    change("grandchild", { info: info({ parent: "child", session: undefined, role: "auditor", readOnly: true }) }),
    change("child", { info: info({ parent: "top", role: "planner" }), doing: "Reading files" }),
    change("top", { info: info({ title: "", role: "boss" }), items: [{ key: "a", kind: "text", text: "Hello " }, { key: "b", kind: "tool", text: "read", state: "running" }] }),
    change("top", { items: [{ key: "a", text: "world ✓", append: true }, { key: "b", state: "failed", detail: "ENOENT" }, { key: "c", text: "no kind" }] }),
    change("old", { info: info({ started: 2000 }), end: { status: "done", at: 3000, answer: "ok" } }),
    change("bad", { info: info({ started: 7000, panel: "p1" }), end: { status: "failed", at: 8000, error: "first line\nsecond" } }),
    change("slow", { info: info({ started: 7000, panel: "p1", model: "m", effort: "max" }), end: { status: "timeout", at: 8000 } }),
    change("odd", { info: info({ started: 7000 }), end: { status: "nonsense" } }),
  ],
  cycle: [
    hello(), session("claude:s1"),
    change("a", { info: info({ parent: "b" }) }), change("b", { info: info({ parent: "a" }) }), change("self", { info: info({ parent: "self" }) }),
  ],
  orphans: [hello(), change("x", { info: info({ session: undefined, caller: "codex" }) }), change("y", { info: info({ session: "gone:9", caller: "antigravity", started: 100 }) })],
  reset: [
    hello(), session("claude:s1"), change("a", { info: info(), items: [{ key: "k", kind: "text", text: "old" }], end: { status: "done", at: 7000 } }),
    change("a", { reset: true, info: info({ title: "Again" }) }),
  ],
  reconnect: [hello(), session("claude:s1"), change("a", { info: info() }), hello({ show: "all" }), session("claude:s9", { status: "closed" })],
  removal: [
    hello(), session("claude:s1"), session("codex:s2"), change("a", { info: info() }), change("b", { info: info({ session: "codex:s2" }) }),
    { type: "drop", ids: ["a", 5, "missing"] }, { type: "session-gone", key: "codex:s2" },
    { type: "update", update: { available: true, currentVersion: "0.6.0", latestVersion: "0.7.0", packaged: 1, checkedAt: 5 } }, { type: "close" },
  ],
  review: [
    hello(), session("claude:s1", { review: { audit: "done", debloat: "skipped" } }), session("codex:s2", { review: { audit: "missing" } }),
    session("deepseek:s3", { review: { debloat: "done", audit: "later", tests: "done" } }),
    session("antigravity:s4", { review: { audit: "toString", constructor: "done" } }), session("claude:s5", { review: ["done"] }),
    session("claude:s6", { review: "done" }), session("claude:s7", { review: null }),
  ],
  manyItems: [hello(), session("claude:s1"), change("a", { info: info(), items: Array.from({ length: 405 }, (_, i) => ({ key: `k${i}`, kind: "thinking", text: String(i) })) })],
  links: [
    hello(), session("claude:s1", { status: "working" }), session("codex:s2", { startedAt: 500 }), session("claude:s3", { startedAt: 2000, status: "closed" }),
    session("claude:s4", { startedAt: 3000, status: "closed" }), change("a", { info: info({ title: "Look it up" }) }),
    {
      type: "processes", state: "ready",
      processes: [
        { id: "p1", pid: 1, harness: "claude", source: "mcp", chats: ["claude:s1", "claude:s1", "", 7, "bad\nkey", "x".repeat(201), "gone:1"] },
        { id: "p2", pid: 2, harness: "deepseek", source: "mcp", calls: ["a"], chats: "claude:s1" },
        { id: "p3", pid: 3, harness: "claude", source: "mcp", chats: ["claude:s3", "claude:s4"] },
        { id: "p4", pid: null, harness: "codex", source: "mcp", chats: ["codex:s2"] },
        { id: "p5", pid: 5, harness: "codex", source: "foreign", chats: Array.from({ length: 40 }, (_, i) => `codex:${i}`), calls: {} },
      ],
    },
  ],
  linksOfApps: [
    hello(), session("claude:s1"), session("claude:s2", { startedAt: 2000 }), session("claude:s3", { startedAt: 3000, status: "closed" }),
    {
      type: "processes", state: "ready",
      processes: [
        { id: "p1", pid: 1, harness: "claude", source: "mcp", chats: ["claude:s3"] },
        { id: "p2", pid: 2, harness: "claude", source: "mcp", chats: ["claude:s2", "claude:s1", "claude:s3"] },
      ],
    },
  ],
  ...randomPrograms(16),
  processes: [
    hello(),
    {
      type: "processes", state: "loading",
      processes: [{
        id: "session:claude:s1", pid: null, harness: "claude", name: "Claude Code", source: "mcp", status: "idle",
        description: "Idle · connected to Hub", lastSeenAt: 1700000000000,
      }],
    },
    {
      type: "processes", state: "ready",
      processes: [
        {
          id: "mcp:4200", pid: 4200, harness: "claude", name: "Claude Code", source: "mcp", status: "working",
          description: "Building the canvas UI", lastSeenAt: 1700000000000,
        },
        { id: "foreign:5100", pid: 5100, harness: "codex", name: "codex", source: "foreign", status: "idle", description: "Running externally · activity unavailable" },
        { id: "foreign:5101", pid: 5101, harness: "codex", name: "codex", source: "foreign", status: "unknown", description: "  second   instance\nwith whitespace  " },
      ],
    },
    {
      type: "processes", state: "ready",
      processes: [
        null, "claude", [], { id: "", pid: 1, harness: "claude" }, { id: "bad-pid:missing", harness: "claude" },
        { id: "session-only", pid: null, harness: "deepseek", name: "DeepSeek Harness", source: "mcp", status: "idle", description: "Idle · connected to Hub" },
        { id: "odd-source", pid: 77, harness: "custom-app", source: "hacked", status: "sleeping", description: "" },
        { id: "dup", pid: 1, harness: "claude", source: "mcp", status: "working", description: "old" },
        { id: "dup", pid: 1, harness: "claude", source: "mcp", status: "idle", description: "new" },
      ],
    },
    { type: "processes", state: "empty", processes: [] },
    {
      type: "processes", state: "ready",
      processes: [{ id: "a", pid: 1, harness: "claude", source: "mcp", status: "working", description: "x" }],
    },
    { type: "processes", state: "unavailable", processes: [] },
    { type: "processes", state: "ready", processes: [{ id: "bad", pid: -1 }] },
    hello({ show: "all" }),
    {
      type: "processes", state: "ready",
      processes: [{ id: "mcp:2", pid: 2, harness: "codex", name: "codex", source: "foreign", status: "idle", description: "External" }],
    },
  ],
};

const OVERRIDES = [
  null, "x", [], {}, { agent: "codex" }, { agent: "Codex" }, { agent: "codex", extra: 1 }, { agent: "codex", model: "gpt-6.3-astra", effort: "high" },
  { agent: "codex", model: "has space" }, { agent: "codex", model: "" }, { agent: "codex", model: "m".repeat(120) }, { agent: "codex", model: "m".repeat(121) },
  { agent: "codex", effort: "very high" }, { agent: "deepseek", alibaba: true, effort: "max" }, { agent: "deepseek", alibaba: true, model: "x" },
  { agent: "deepseek", alibaba: "yes" }, { agent: "deepseek", provider: "ali", model: "qwen" }, { agent: "deepseek", provider: "ali" },
  { agent: "deepseek", provider: "ali", model: "qwen", profile: "desktop" }, { agent: "deepseek", profile: "desktop" }, { agent: "deepseek", provider: "ali", model: "qwen", profile: "other" },
  { agent: "glm", label: "  GLM  ", effort: "high" }, { agent: "glm", label: "   " }, { agent: "glm", label: "bad\u0007" }, { agent: "glm", label: "Alibaba route", alibaba: true },
];

export function modelFixture() {
  const realNow = Date.now;
  Date.now = () => FIXED_NOW;
  try {
    const streams = Object.entries(STREAMS).map(([name, messages]) => {
      const state = model.createState();
      const results = messages.map((message) => {
        const { changed, kind } = model.applyMessage(state, message, FIXED_NOW);
        return { changed, kind };
      });
      return { name, messages, results, expected: snapshot(state) };
    });
    const overrides = OVERRIDES.map((input) => {
      const output = model.normalizeRoleOverride(input);
      return { input, valid: output !== undefined, output: output ?? null, label: model.formatRoleOverrideLabel(input) };
    });
    const presetIds = ["low", "medium", "high", "none"];
    const labels = presetIds.flatMap((preset) => model.ROLE_OVERRIDE_SETTINGS.map((key) => ({ preset, key, expected: model.presetDefaultRoleLabel(preset, key) })));
    const roleSets = [
      {}, { presetWorker: { agent: "deepseek", alibaba: true, effort: "max" }, presetAuditor: { agent: "codex", model: "gpt-6.3-astra" } },
      { presetBillboardOpus: { agent: "codex", model: "gpt-6.3-astra", effort: "high" }, presetCompiler: { agent: "glm", label: "GLM" }, presetReader: { agent: "BAD" } },
    ];
    const slots = roleSets.map((settings) => ({ settings, expected: model.resolveBillboardSlotLabels(settings) }));
    const stageIds = ["plan", "implement", "compile", "billboard", "reconcile", "verify_push", "ready_to_push", "escalated", "Implement ", "unknown", null];
    const stages = stageIds.flatMap((stage) => ["running", "failed", "completed", null].map((status) => ({ stage, status, expected: model.resolvePipelineStages(stage, status) })));
    const runKeys = [{ id: "run_01" }, { id: "run_01", folder: "C:/x" }, { id: "run_01", key: "k" }, { folder: "C:/x" }, null]
      .map((run) => ({ run, expected: model.pipelineRunKey(run) }));
    const elapsed = [[0, null], [1000, 1000], [1000, 60_999], [1000, 61_000], [1000, 3_661_000], [1000, 90_061_000], [FIXED_NOW - 5000, null], [5000, 1000]]
      .map(([start, end]) => ({ start, end, expected: model.formatElapsed(start, end, FIXED_NOW) }));
    const chatTitles = [
      null, "", "  \n\t ", "Fix the login", "  \r\n Fix\tthe   login \nand more", "One\u2028two", "One\u2029two", "a".repeat(80), "a".repeat(81), `${"a".repeat(78)} bc`,
      "🙂".repeat(80), "🙂".repeat(81), "x ".repeat(300), `x${" ".repeat(500)}y`, "\u0007bell \u009b[31mred", "\u0000", "\u0000\nnext line", "\ufeffmark\ufeffinside", "\u0085next\u0085line",
      "\u00a0wide\u3000space\u00a0", "e\u0301".repeat(60), "«work» → done…",
    ].flatMap((prompt) => [["C:\\work\\web-shop", "claude"], ["", "codex"], ["", "other"]].map(([folder, harness]) => ({
      prompt, folder, harness, expected: model.chatTitle({ prompt, folder, harness }),
    })));
    return {
      now: FIXED_NOW,
      streams,
      overrides,
      presets: model.OPERATION_PRESETS,
      labels,
      slots,
      stages,
      runKeys,
      elapsed,
      chatTitles,
    };
  } finally {
    Date.now = realNow;
  }
}

export function cardsFixture() {
  const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const marksState = (marks) => ({
    pinned: [...marks.pinned].sort(byString),
    colors: [...marks.colors.entries()].sort((a, b) => byString(a[0], b[0])),
    closed: [...marks.closed.entries()].sort((a, b) => byString(a[0], b[0])),
  });
  const marksFrom = (spec) => {
    const marks = cards.createCardMarks();
    for (const id of spec.pinned ?? []) marks.pinned.add(id);
    for (const [id, value] of spec.colors ?? []) marks.colors.set(id, value);
    for (const [id, value] of spec.closed ?? []) marks.closed.set(id, value);
    return marks;
  };
  const sessionNode = (id, harness = "claude", turn = 1) => ({
    id: `session:${id}`, kind: "session", parentId: null, session: { harness, turn },
  });
  const callNode = (id, parentId, agent = "deepseek") => ({
    id: `call:${id}`, kind: "call", parentId, call: { info: { agent } },
  });
  const hideTree = (key, ...nodes) => ({ key, rootId: nodes[0]?.id ?? null, nodes });
  const normalizeTree = (tree) => ({
    key: tree.key ?? "",
    rootId: tree.rootId ?? null,
    nodes: tree.nodes.map((node) => ({ id: node.id, parentId: node.parentId ?? null })),
  });
  const closedTreeA = hideTree(
    "a",
    sessionNode("a"),
    callNode("deep", "call:under"),
    callNode("under", "call:top"),
    callNode("top", "session:a"),
    callNode("other", "session:a"),
  );
  const closedTreeB = hideTree("b", sessionNode("b"), callNode("x", "session:b"));
  const loopTree = hideTree(
    "a",
    sessionNode("a"),
    callNode("x", "call:y"),
    callNode("y", "call:x"),
  );
  const hideSpecs = [
    { name: "no closed cards", trees: [closedTreeA, closedTreeB], closed: [] },
    { name: "closed helper hides what is below it", trees: [closedTreeA, closedTreeB], closed: [["call:top", 0]] },
    { name: "closing both removes the chat tree whole", trees: [closedTreeA, closedTreeB], closed: [["call:top", 0], ["session:b", 1]] },
    { name: "parent loops end", trees: [loopTree], closed: [["call:gone", 0]] },
  ];
  const hideClosedCards = hideSpecs.map(({ name, trees, closed }) => {
    const input = trees.map(normalizeTree);
    const expected = cards.hideClosedCards(input, new Map(closed)).map(normalizeTree);
    return { name, trees: input, closed, expected };
  });

  const refreshSpecs = [
    {
      name: "missing marks go but a chat stays closed without a new prompt",
      marks: {
        pinned: ["call:gone"],
        colors: [["call:gone", "blue"], ["session:a", "pink"]],
        closed: [["session:a", 1]],
      },
      nodes: [sessionNode("a", "claude", 1)],
    },
    {
      name: "new prompt returns the chat",
      marks: { closed: [["session:a", 1]] },
      nodes: [sessionNode("a", "claude", 2)],
    },
    {
      name: "closed helper stays closed while it exists",
      marks: { closed: [["call:x", 0]] },
      nodes: [sessionNode("a"), callNode("x", "session:a")],
    },
    {
      name: "missing closed chat marks go",
      marks: {
        pinned: ["session:gone"],
        colors: [["session:gone", "green"]],
        closed: [["session:gone", 2]],
      },
      nodes: [sessionNode("a")],
    },
    {
      name: "no marks stays empty",
      marks: {},
      nodes: [sessionNode("a")],
    },
  ];
  const refreshCardMarks = refreshSpecs.map(({ name, marks, nodes }) => {
    const live = marksFrom(marks);
    cards.refreshCardMarks(live, nodes);
    return {
      name,
      marks,
      nodes,
      expected: marksState(live),
    };
  });

  const menuOptions = (options = {}) => ({
    color: options.color ?? null,
    isPinned: options.isPinned === true,
    isMoved: options.isMoved === true,
    isCollapsed: options.isCollapsed === true,
    hasChildren: options.hasChildren === true,
  });
  const menuNode = (node, options) => {
    const merged = menuOptions(options);
    return {
      node,
      options: merged,
      expected: menu.nodeMenu(node, merged),
    };
  };
  const nodeMenu = [
    menuNode(sessionNode("a"), {}),
    menuNode({ ...sessionNode("a"), folderFull: "/repo" }, { hasChildren: true, isMoved: true }),
    menuNode(sessionNode("a"), { isMoved: true, isPinned: true }),
    menuNode(sessionNode("a"), { color: "blue" }),
    menuNode(sessionNode("a"), { isCollapsed: true, hasChildren: true }),
    menuNode(callNode("x", "session:a", "antigravity"), {}),
    menuNode({ ...callNode("x", "session:a", "deepseek"), folderFull: "C:\\work\\repo" }, {}),
    menuNode(callNode("x", "session:a", "glm"), {}),
    menuNode({ ...sessionNode("a"), runsIn: { pid: 5204 } }, {}),
    menuNode({ ...sessionNode("a"), runsIn: { pid: null } }, {}),
    menuNode({ ...callNode("x", "session:a"), runsIn: { pid: 7 } }, { isMoved: true }),
    ...["codex", "gemini", "", "constructor"].map((harness) => menuNode(sessionNode("a", harness), {})),
    ...["glm", "constructor", ""].map((agent) => menuNode(callNode("x", "session:a", agent), {})),
  ];
  const programMenu = [{ harness: "codex", pid: 42 }, { harness: "codex", pid: null }, { harness: "cursor", pid: 7 }, { harness: "constructor", pid: null }]
    .map((program) => ({ program, expected: menu.programMenu(program) }));
  const canvasMenu = [
    {},
    { closedCount: 1 },
    { closedCount: 3 },
    { finishedRoles: ["debloater", "merger", "test-writer", "auditor", "implementor", "planner", "reader"], canCloseAll: true },
    { closedCount: 2, hasClosedChats: true, canCloseAll: true },
  ].map((parts) => {
    const options = { closedCount: 0, finishedRoles: [], hasClosedChats: false, canCloseAll: false, ...parts };
    return { options, expected: menu.canvasMenu(options) };
  });


  const chat = (id, status) => ({ ...sessionNode(id), callId: null, role: "architect", status, running: status === "working" });
  const helper = (id, parentId, role, status = "done") => ({ ...callNode(id, parentId), callId: id, role, status, running: status === "working" });
  const manyTrees = [
    hideTree(
      "a",
      chat("a", "working"),
      helper("deep", "call:worker", "reader"),
      helper("worker", "session:a", "implementor"),
      helper("above", "session:a", "implementor", "failed"),
      helper("runs", "call:above", "reader", "working"),
      helper("audit", "session:a", "auditor", "timeout"),
    ),
    hideTree("b", chat("b", "closed"), helper("x", "session:b", "reader"), helper("y", "session:b", "debloater", "stopped")),
    hideTree("c", chat("c", "idle")),
    hideTree("d", chat("d", "closed"), helper("p", "call:q", "reader"), helper("q", "call:p", "reader")),
  ];
  const manyCards = [
    { name: "nothing marked" },
    { name: "pinned helpers keep the cards above them", pinned: ["call:deep", "call:y"] },
    { name: "pinned chats", pinned: ["session:a", "session:b"] },
    { name: "closed cards are not closed again", pinned: ["call:audit"], closed: [["session:b", 0], ["call:worker", 0], ["session:d", 0]] },
    { name: "everything is closed", closed: [["session:a", 0], ["session:b", 0], ["session:c", 0], ["session:d", 0]] },
  ].map(({ name, pinned = [], closed = [] }) => {
    const marks = marksFrom({ pinned, closed });
    const closable = cards.closableCards(manyTrees, marks);
    return {
      name,
      pinned,
      closed,
      closable: closable.map((node) => node.id),
      closedChats: closable.filter(cards.isClosedChat).map((node) => node.id),
      options: cards.canvasMenuOptions(manyTrees, marks),
      clear: Object.fromEntries(model.ROLES.map((role) => [role, cards.helpersToClear(manyTrees, marks.pinned, role)])),
    };
  });

  return {
    colors: cards.CARD_COLORS,
    hideClosedCards,
    refreshCardMarks,
    nodeMenu,
    programMenu,
    canvasMenu,
    closedCardsText: cards.CLOSED_CARDS_TEXT,
    manyTrees: manyTrees.map(({ key, rootId, nodes }) => ({
      key,
      rootId,
      nodes: nodes.map(({ id, kind, parentId, callId, role, status, running }) => ({ id, kind, parentId, callId, role, status, running })),
    })),
    manyCards,
  };
}

/** The crew strip and the filter bar of the new look. Helpers are named by their place. */
function frameFixture() {
  const random = seededRandom(20261226);
  const statuses = ["working", "done", "failed", "timeout", "cancelled", "stopped", "unknown"];
  const crews = Array.from({ length: 200 }, (_, index) => {
    const crew = Array.from({ length: index % 14 }, (_, place) => {
      const status = statuses[Math.floor(random() * statuses.length)];
      return { id: String(place), status, running: status === "working" || random() < 0.2 };
    });
    const most = Math.floor(random() * 10);
    const selected = random() < 0.6 ? String(Math.floor(random() * 14)) : null;
    return { crew, most, selected, shown: frame.crewShown(crew, most, selected).map((node) => Number(node.id)) };
  });
  const everyRole = model.ROLES.map((role) => ({ role, status: "failed", subtitle: "panel" }));
  const signs = Object.keys(frame.MENU_SIGNS)
    .flatMap((id) => (id === "collapse" ? ["Show helpers", "Hide helpers"] : ["Do it"]).map((label) => ({ id, label })))
    .map((item) => ({ ...item, ...frame.menuSigns(item) }));
  const zoomSteps = [0, 0.3999, 0.4, 0.4001, 0.6999, 0.7, 0.7001, 1]
    .map((scale) => ({ scale, step: frame.zoomStep(scale) }));
  const teams = Array.from({ length: 200 }, () => {
    const status = ["idle", "idle", "idle", "closed", "working"][Math.floor(random() * 5)];
    const chat = { status, startedAt: 100, steps: Math.floor(random() * 5) };
    const crew = Array.from({ length: Math.floor(random() * 4) }, () => ({
      status: random() < 0.75 ? "done" : statuses[Math.floor(random() * statuses.length)],
      startedAt: 99 + Math.floor(random() * 4),
    }));
    return { chat, crew, isDone: frame.isTeamDone(chat, crew) };
  });
  const joins = ["session", "call"].flatMap((kind) => [-1, 0, 4999, 5000].map((ageMs) => (
    { kind, ageMs, hasJustJoined: frame.hasJustJoined({ kind, startedAt: 10_000 - ageMs }, 10_000) }
  )));
  const filterIds = ["all", ...model.ROLES, "panel", "failed"];
  const filterNode = (role, status, kind = "call", subtitle = "") => ({ role, status, kind, subtitle });
  const filterCase = (nodes, chosen) => ({ nodes, chosen, expected: frame.filterChoices(nodes, chosen) });
  const filterChoices = filterIds.map((chosen) => filterCase([], chosen));
  const sampleNodes = [
    filterNode("architect", "working", "session"),
    filterNode("debloater", "timeout"),
    filterNode("reader", "failed"),
    filterNode("reader", "done"),
    filterNode("reader", "done", "call", "panel"),
    filterNode("reader", "working", "session", "panel"),
    filterNode("auditor", "stopped", "call", "panel"),
  ];
  for (const chosen of filterIds) filterChoices.push(filterCase(sampleNodes, chosen));
  const everyRoleNodes = everyRole.map((node) => ({ ...node, kind: "call" }));
  filterChoices.push(filterCase(everyRoleNodes, "all"), filterCase(everyRoleNodes, "failed"));
  const filterRandom = seededRandom(20261227);
  const filterRoles = ["architect", ...model.ROLES];
  for (let index = 0; index < 40; index += 1) {
    const count = Math.floor(filterRandom() * 12);
    const nodes = Array.from({ length: count }, () => filterNode(
      filterRoles[Math.floor(filterRandom() * filterRoles.length)],
      statuses[Math.floor(filterRandom() * statuses.length)],
      filterRandom() < 0.25 ? "session" : "call",
      filterRandom() < 0.2 ? "panel" : "",
    ));
    filterChoices.push(filterCase(nodes, filterIds[Math.floor(filterRandom() * filterIds.length)]));
  }
  const crewRoles = ["architect", ...model.ROLES];
  const crewLabel = (node) => ({ ...node, expected: frame.crewLabel(node) });
  const crewLabels = crewRoles.flatMap((role) => [
    crewLabel({ role, title: "Find the payment code", statusText: "working" }),
    crewLabel({ role, title: "Find the payment code", statusText: "" }),
    crewLabel({ role, title: "", statusText: "timed out" }),
    crewLabel({ role, statusText: "done" }),
    crewLabel({ role }),
    crewLabel({ role, title: "Mixed case", statusText: "Timed Out" }),
  ]);
  return {
    crews,
    teams,
    joins,
    filters: frame.filterChoices(everyRole, "all").map((choice) => choice.label),
    filterChoices,
    crewLabels,
    signs,
    zoomSteps,
  };
}

/** Headings of a changelog as the page's `plainText` reads them. */
function changelogFixture() {
  const markdown = [
    "# Change log",
    "",
    "## 0.11.0 [notes](https://example.com)",
    "",
    "### [Fixed](https://example.com/fixes)",
    "",
    "## 0.12.0 [docs](https://example.com/docs) (2026-12-25)",
    "",
    "## 0.13.0 [guide](guide.md)",
    "",
    "## 0.14.0 [](https://example.com/raw)",
    "",
    "## 0.15.0 [upper](HTTPS://EXAMPLE.COM) and **bold** `code`",
    "",
    "## 0.16.0 [](guide.md)",
    "",
  ].join("\n");
  return {
    markdown,
    headings: [
      "Change log",
      "0.11.0 notes (https://example.com)",
      "Fixed (https://example.com/fixes)",
      "0.12.0 docs (https://example.com/docs) (2026-12-25)",
      "0.13.0 guide",
      "0.14.0 https://example.com/raw",
      "0.15.0 upper (HTTPS://EXAMPLE.COM) and bold code",
      "0.16.0 guide.md",
    ],
  };
}

/** What the Presets & Pipeline page of the new look says for each preset and for runs in all kinds of states. */
function presetsFixture() {
  const presets = teams.PRESET_TEXTS.map(({ id, name, text }) => {
    const { rows, others } = teams.teamTable(id);
    const withDefaults = (row) => ({ ...row, models: row.models.map(([key, label]) => ({ key, label, default: teams.defaultModel(id, key) })) });
    const team = teams.presetTeam(id);
    return {
      id,
      name,
      text,
      team,
      sentence: teams.teamSentence(team),
      titles: teams.tableTitles(id),
      rows: rows.map(withDefaults),
      others: others.map(withDefaults),
    };
  });
  const slots = (states) => ["glm", "qwen", "neon", "opus"].map((slot, index) => ({ slot, model: slot, ...states[index] }));
  const inHand = { status: "locked", locked: true, findingCount: null, blockingCount: null };
  const missing = { status: "pending", locked: false, findingCount: null, blockingCount: null };
  const found = (findingCount, blockingCount) => ({ status: "locked", locked: true, findingCount, blockingCount });
  const sealed = { unlocked: false, lockedCount: 2, slots: slots([inHand, missing, inHand, missing]) };
  const open = { unlocked: true, lockedCount: 4, slots: slots([found(0, 0), found(1, 0), found(3, 2), found(12, 1)]) };
  const settings = { presetBillboardQwen: { agent: "qwen", model: "qwen4-max", effort: "high" } };
  const stages = ["plan", "implement", "compile", "billboard", "reconcile", "debloat", "verify_push", "ready_to_push", "escalated", "odd"];
  const runs = [
    ...stages.map((stage) => ({ stage, status: "active", patchCycle: 0, debloat: "pending", billboard: sealed })),
    { stage: "reconcile", status: "failed", patchCycle: 1, debloat: "pending", billboard: open, verdict: "Approved after two fixes." },
    { stage: "verify_push", status: "active", patchCycle: 2, debloat: null, billboard: open, verdict: null },
    { stage: "escalated", status: "escalated", escalated: true, patchCycle: 2, debloat: "done", billboard: open, verdict: null },
    { stage: "billboard", status: "active", patchCycle: 3, debloat: "pending" },
  ].map((run) => ({ run, steps: teams.pipelineSteps(run), note: teams.runNote(run), reviews: teams.reviewState(run, settings) }));
  return { presets, settings, runs };
}

const PANEL_STREAMS = (() => {
  const chat = (key, rest = {}) => ({
    type: "session",
    session: {
      key, harness: key.split(":")[0], model: "Opus", effort: "high", folder: "C:\\work\\web-shop\\main", status: "working", turn: 3,
      turnAt: FIXED_NOW - 435_000, startedAt: FIXED_NOW - 900_000, updatedAt: FIXED_NOW - 5000, prompt: "Add a checkout page\nwith saved cards.", ...rest,
    },
  });
  const step = (key, kind, text, rest = {}) => ({ key, kind, text, ...rest });
  const helper = (id, info, rest = {}) => ({
    type: "change",
    change: {
      id, reset: true,
      info: { caller: "claude", session: "claude:shop", agent: "deepseek", folder: "C:\\work\\web-shop\\main", started: FIXED_NOW - 255_000, ...info },
      ...rest,
    },
  });
  const over = (status, rest = {}) => ({ status, at: FIXED_NOW - 60_000, ...rest });
  const program = (id, rest = {}) => ({ id, pid: null, harness: "claude", name: "", source: "mcp", status: "working", description: "", ...rest });
  return {
    shop: [
      { type: "hello", v: 2, version: "0.11.0", platform: "win32", settings: {} },
      chat("claude:shop", { review: { audit: "done", debloat: "missing" } }),
      chat("codex:docs", { status: "idle", turn: 1, model: "", effort: "", prompt: "" }),
      chat("antigravity:old", { status: "closed", turn: 0, folder: "" }),
      helper("reader", { role: "reader", readOnly: true, model: "Gemini", effort: "medium", title: "Find the payment code", prompt: "Where are payments?" }, {
        items: [
          step("1", "tool", "search payment", { state: "done", detail: "3 files" }),
          step("2", "thinking", "It must be in Orders."),
          step("3", "text", "  In src/orders. "),
        ],
        end: over("done", { answer: "In src/orders." }),
      }),
      helper("form", { role: "implementor", readOnly: false, model: "DeepSeek", effort: "high", title: "Build the form", prompt: "Build it." }, {
        doing: "Styling",
        items: [
          step("1", "tool", "npm test", { state: "failed", detail: "Exit code 1" }),
          step("2", "error", "No answer from the model", { detail: "HTTP 500" }),
          step("3", "tool", "", { state: "running" }),
        ],
      }),
      helper("below", { parent: "form", agent: "codex", readOnly: false }, { items: [step("1", "tool", "edit a.js", { state: "running" })], end: over("timeout") }),
      helper("panel-a", { panel: "p1", title: "First opinion" }, { items: [], end: over("failed", { error: "Two tests failed\nand more" }) }),
      helper("panel-b", { panel: "p1", title: "Second opinion", caller: "" }, { items: [], end: over("cancelled", { answer: "Half an answer", error: "Stopped by you" }) }),
      helper("lost", { session: "codex:unknown", caller: "codex", title: "Without its chat" }),
      {
        type: "processes", state: "ready",
        processes: [
          program("mcp:5204", { pid: 5204, chats: ["claude:shop", "antigravity:old"], calls: ["reader"] }),
          program("mcp:7001", { pid: 7001, harness: "deepseek", chats: [], calls: ["form", "gone"] }),
          program("session:codex:docs", { harness: "codex", status: "idle", chats: ["codex:docs"], calls: [] }),
          program("foreign:8100", { pid: 8100, harness: "cursor", name: "Cursor", source: "foreign", status: "unknown", chats: [], calls: [] }),
          program("unknown:1", { pid: 1, harness: "unknown", source: "unknown", status: "idle", description: "Reads the notes", chats: [], calls: [] }),
        ],
      },
      { type: "synced" },
    ],
  };
})();

/** What the details panel of the new look says about every card and program. */
function panelFixture() {
  const streams = Object.entries(PANEL_STREAMS).map(([name, messages]) => {
    const state = model.createState();
    for (const message of messages) model.applyMessage(state, message, FIXED_NOW);
    const ids = [
      ...model.getVisibleTrees(state, "all").flatMap((tree) => tree.nodes.map((node) => node.id)),
      ...state.processes.map(({ id }) => model.processNodeId(id)),
      "call:gone",
      "session:gone",
      "process:gone",
    ];
    const steps = [...state.calls.values()].map((call) => {
      const rows = panel.stepRows(call);
      const searches = [["", "all"], ["", "tool"], ["", "thinking"], ["", "error"], [" FILES ", "all"], ["exit", "tool"], ["exit", "thinking"]];
      return {
        id: call.id,
        rows,
        found: searches.map(([query, kind]) => ({ query, kind, keys: rows.filter((row) => panel.stepMatches(row, query, kind)).map(({ key }) => key) })),
      };
    });
    return { name, messages, contents: ids.map((id) => ({ id, content: panel.panelContent(state, id, FIXED_NOW) })), steps };
  });
  const notes = [[0, 0, false], [0, 0, true], [0, 4, true], [2, 4, false], [4, 4, true]]
    .map(([shown, all, isOver]) => ({ shown, all, isOver, count: panel.stepsCount(shown, all), note: panel.stepsNote(shown, all, isOver) }));
  return { now: FIXED_NOW, kinds: panel.STEP_KINDS, searchFrom: panel.SEARCH_FROM, streams, notes };
}

/** What the Settings page of the new look says, for every state of an update. */
function settingsFixture() {
  const updates = [
    null,
    { currentVersion: "0.11.0" },
    { currentVersion: "0.11.0", checkedAt: FIXED_NOW, available: false },
    { currentVersion: "0.11.0", checkedAt: FIXED_NOW, available: false, message: "This is a copy from Git." },
    { currentVersion: "0.11.0", checkedAt: FIXED_NOW, available: false, warning: "GitHub did not answer.", message: "Not shown" },
    { currentVersion: "0.11.0", checkedAt: FIXED_NOW, available: true, latestVersion: "0.12.0", latestTag: "v0.12.0" },
    { currentVersion: "0.11.0", checkedAt: FIXED_NOW, available: true, latestTag: "v0.12.0-beta", warning: "You changed files of the hub." },
    { checkedAt: FIXED_NOW, available: true },
  ];
  const facts = updates.flatMap((update) => ["", "check", "update", "restart"].map((busy) => ({ update, version: "0.10.9", agentApps: "", busy })));
  facts.push({ update: null, version: "", agentApps: "All 4 agent apps are up to date.", busy: "" });
  return {
    sections: settingsPage.settingSections(true),
    withoutPin: settingsPage.settingSections(false),
    updatesTitle: settingsPage.UPDATES_TITLE,
    updates: facts.map((one) => ({ facts: one, rows: settingsPage.updateRows(one) })),
  };
}

/** What the Plugins page says, with every state of a plugin and an app that is open, offline, empty or silent. */
function pluginsFixture() {
  const plugin = (state, rest = {}) => ({
    id: `is-${state}`, title: `Is ${state}`, description: "What it adds.", version: "1.2.0", state, parts: ["2 skills", "1 role"], source: "a-market", problem: "", ...rest,
  });
  const bare = { description: "", version: "", parts: [], source: "" };
  const hub = [plugin("on"), plugin("off", bare), plugin("changed"), plugin("broken", { problem: "plugin.json is missing." })];
  const apps = [
    { id: "claude", title: "Claude Code", error: "", plugins: [plugin("on", { source: "Built in", parts: [] }), plugin("installed")] },
    { id: "codex", title: "OpenAI Codex", error: "OpenAI Codex did not list its plugins in time.", plugins: [] },
    { id: "deepseek", title: "DeepSeek Harness", error: "", plugins: [] },
  ];
  const lists = [{ hub, apps }, { hub: [], apps: [] }];
  const cases = lists.flatMap((data) => [null, [], ["claude"], ["claude", "codex", "deepseek"]]
    .map((open) => ({ data, open, sections: pluginsPage.pluginSections(data, open) })));
  const notes = [null, ...lists].flatMap((data) => [false, true].flatMap((isLoading) => ["", "Harness Hub answered HTTP 500."]
    .map((error) => ({ data, isLoading, error, note: pluginsPage.pluginsNote({ data, isLoading, error }) }))));
  return { cases, notes };
}

const NOW = Date.UTC(2026, 11, 27, 12);
const MINUTE = 60 * 1000;
const uses = (total, helpers, week, minutesAgo) => ({ total, chats: total - helpers, helpers, week, month: Math.min(total, week * 2), last: NOW - minutesAgo * MINUTE });

function libraryFixture() {
  const names = ["testing", "auditing", "language-notes", "language-notes/rust", "never-used"];
  const all = {
    testing: uses(42, 30, 9, 0.5), "language-notes/rust": uses(42, 0, 12, 59), auditing: uses(7, 7, 0, 60 * 23), "language-notes": uses(1, 0, 1, 60 * 24),
    "was-removed": uses(3, 1, 3, 60 * 24 * 40),
  };
  const boards = [all, {}].flatMap((used) => library.SPANS.map(({ value }) => ({ uses: used, names, span: value, board: library.leaderBoard(used, names, value, NOW) })));
  const texts = [...Object.values(all), null].map((entry) => ({ entry, text: library.usedText(entry, NOW) }));
  const leads = [0, NOW, NOW - 3 * 24 * 60 * MINUTE].flatMap((since) => ["skill", "tool"].map((what) => ({ since, what, text: library.boardLead(what, since, NOW) })));
  const row = (key, isTopic = false) => ({ key, title: key, isTopic, count: 0, isUnsaved: false });
  const folders = [
    { id: "my", title: "My skills", empty: "", rows: [row("my/notes"), row("my/notes/german", true)] },
    { id: "hub", title: "Agent Hub", empty: "", rows: [row("stray", true), row("core"), row("languages"), row("languages/go", true), row("languages/rust", true), row("testing")] },
  ];
  const folds = [[], ["hub"], ["languages"], ["core", "my/notes"], ["my", "hub", "languages"]].map((folded) => ({
    folded, shown: folders.map((folder) => library.shownRows(folder, new Set(folded)).map(({ key, hasTopics }) => ({ key, hasTopics }))),
  }));
  const places = ["my/notes", "my/notes/german", "stray", "languages/rust", "testing", "gone", ""].map((key) => ({ key, places: library.placesAbove(folders, key) }));
  return { now: NOW, spans: library.SPANS.map(({ text }) => ({ text })), boards, texts, leads, folders, folds, places };
}

function skillsFixture() {
  const file = (group, title, rest = {}) => {
    const { topic = "", file: name = topic ? `topics/${topic}.md` : "SKILL.md", ...more } = rest;
    const prefix = group === "hub" ? "" : `${group.replace("plugin:", "")}-`;
    return {
      key: `${group}/${title}/${name}`, group, name: `${prefix}${title}${topic && `/${topic}`}`, title: topic || title, topic, file: name,
      description: topic ? "" : `Use before ${title}.`, bytes: 1500, isCore: false, canRemove: group === "my", ...more,
    };
  };
  const files = [
    file("my", "release-notes"), file("my", "release-notes", { topic: "german" }),
    file("hub", "core", { isCore: true, bytes: 900 }), file("hub", "testing", { bytes: 1280 }), file("hub", "testing", { file: "more.md" }), file("hub", "language-notes", { topic: "rust" }),
    file("plugin:this-computer", "tools"),
  ];
  const groups = [
    { id: "my", title: "My skills", description: "", canAdd: true, locked: "" }, { id: "hub", title: "Agent Hub", description: "", canAdd: false, locked: "" },
    { id: "plugin:this-computer", title: "This computer", description: "", canAdd: false, locked: "It is off." },
  ];
  const used = { since: NOW, tools: {}, skills: { testing: uses(42, 30, 9, 5), "my-release-notes/german": uses(2, 0, 1, 90) } };
  const full = { groups, files, uses: used };
  const bare = { groups: groups.slice(0, 2), files: files.filter(({ group }) => group === "hub"), uses: { since: 0, tools: {}, skills: {} } };
  const draft = (rest) => ({
    key: "new:1", isNew: true, name: "", description: "", text: "", savedText: "", savedDescription: "", hasDescription: true, ...rest,
  });
  const good = { name: "my-notes", description: "Use before notes.", text: "Text" };
  const open = { ...good, key: "hub/testing/SKILL.md", isNew: false, savedText: "Text", savedDescription: "Use before notes." };
  const drafts = [
    {}, good, { ...good, name: "Notes" }, { ...good, name: "a/b/c" }, { ...good, name: "-a" }, { ...good, name: "a".repeat(41) }, { ...good, name: "notes/" }, { ...good, name: "release-notes" },
    { ...good, name: "release-notes/german", hasDescription: false }, { ...good, name: "release-notes/french", description: "", hasDescription: false }, { ...good, name: "other/french" },
    { ...good, description: "  " }, { ...good, description: "ü".repeat(181) }, { ...good, description: ` ${"ü".repeat(180)} ` }, { ...good, text: " \n\t" },
    open, { ...open, text: "Text\n" }, { ...open, description: "" },
  ].map(draft);
  const lists = [full, bare].flatMap((data) => [[], [drafts[1], drafts[0], drafts[16]]].flatMap((opened) => ["", "TEST before", "rust", "nothing like it"]
    .map((query) => ({ data, drafts: opened, query, folders: skillsPage.skillFolders(data, opened, query) }))));
  const dropped = [
    ["notes.md", "# Notes\n\nText\n"], ["SKILL.md", "---\nname: Release Notes\ndescription: \"Use before: notes\"\n---\n\n# Notes\n"], ["readme.MD", "\uFEFFText\r\nMore\rEnd"],
    ["Ärger & Mühe v2.0.md", "x"], ["a.md", "---\nname: 'x'\ndescription: >-\n  Use before\n  releases.\nother:\n  - a\n---\nText"], ["b.md", "---\nname: b\nno end"], ["c.md", ""], ["d.md", "---\n---\n"],
    [`${"long-".repeat(12)}.md`, "x"], ["---.md", "x"], ["noend", "x"], ["e.md", "--- \nname:\ndescription:   \n---\nText\n---\nMore"], ["f.md", '---\nname: "\ndescription: "a\'\n---\n'],
  ].map(([name, text]) => ({ name, text, draft: skillsPage.readDroppedFile(name, text) }));
  const sizes = [["a.md", 5], ["b.MARKDOWN", 262144], ["c.txt", 0], ["big.md", 262145], ["photo.png", 5], ["md", 5]].map(([name, size]) => ({ name, size }));
  const sorted = [sizes, sizes.slice(0, 3), [sizes[3]], [sizes[4]], []].map((given) => {
    const { good: kept, note } = skillsPage.sortDroppedFiles(given);
    return { given, kept: kept.map(({ name }) => name), note };
  });
  return {
    now: NOW, lists, dropped, sorted,
    names: [full, bare].map((data) => ({ data, names: skillsPage.skillNames(data) })),
    facts: files.map((entry) => ({ file: entry, uses: used, text: skillsPage.skillFacts(entry, used, NOW) })),
    problems: drafts.map((entry) => ({ draft: entry, isUnsaved: skillsPage.isUnsaved(entry), problem: skillsPage.draftProblem(entry, files) })),
    sizes: [0, 1, 1023, 1024, 1075, 1076, 1280, 262144].map((bytes) => ({ bytes, text: skillsPage.sizeText(bytes) })),
  };
}

function toolsFixture() {
  const tool = (name, description) => ({ name, title: name.replaceAll("_", " "), description, params: [{ name: "query", description: "What to look for.", isRequired: true }] });
  const data = {
    groups: [
      { id: "search", title: "Search and read", tools: [tool("find_files", "Find files by name."), tool("text_search", "Exact text.")] },
      { id: "helpers", title: "Helpers and panels", tools: [tool("ask_codex", "Ask Codex.")] },
    ],
    uses: { since: NOW, skills: {}, tools: { find_files: uses(12, 2, 3, 1) } },
  };
  return { data, names: toolsPage.toolNames(data), lists: ["", "find", "codex ask", "zzz"].map((query) => ({ query, folders: toolsPage.toolFolders(data, query) })) };
}

function indexesFixture() {
  const index = (id, name, more) => ({
    id: id.repeat(32), name, root: `C:\\Code\\${name}`, state: "ready", files: 918, symbols: 12287, vectors: 14587, pieces: 13671,
    sizeBytes: 56442880, refreshedAt: NOW - 2 * 3600_000, ...more,
  });
  const indexes = [
    index("a", "shop", {}),
    index("b", "Notes", { files: 1, symbols: 1, vectors: 1, pieces: 1, sizeBytes: 700, refreshedAt: null }),
    index("c", "old site", { state: "gone", files: 0, symbols: 999, vectors: 0, pieces: 0, sizeBytes: 1024 ** 2 / 2 }),
    index("d", "dddddddd", { state: "unreadable", root: "", files: 0, symbols: 0, vectors: 0, pieces: 0, sizeBytes: 1234567890, refreshedAt: null }),
    index("e", "twin", { vectors: 14587 }),
  ];
  const map = {
    id: "a".repeat(32), total: 4, groups: [{ name: "src", count: 3, group: 0 }, { name: "Everything else", count: 1, group: 6 }],
    files: [{ path: "src/cart.js", group: 0 }, { path: "docs/a b.md", group: 1 }],
    file: [0, 0, 0, 1], first: [1, 24, 80, 7], last: [23, 24, 120, 9], name: ["", "Cart", "Cart.add", ""],
    nearCount: 2, near: [1, 2, 2, 0, 1, 0, 0, 1], places: [0, 0, 0, 500, -250, 1000, -900, 700, 300, 20, 1100, -40],
    strand: [0, 0, 1, 2], strands: { group: [0, 0, 1], via: [150, -70, 300, -540, 420, 180, 12, 660, -24], end: [250, -125, 500, -900, 700, 300, 20, 1100, -40] },
  };
  const views = [];
  let view = indexesPage.startView();
  const note = (next, width, height) => {
    view = next;
    const points = indexesPage.projectPoints(map.places, view, width, height);
    const [x, y] = [points[4] + 3, points[5] - 2];
    const [start, vias, ends] = [[0, 0, 0], map.strands.via, map.strands.end].map((places) => indexesPage.projectPoints(places, view, width, height));
    const curves = map.strands.group.map((_, strand) => indexesPage.strandCurve(start, vias, ends, strand));
    views.push({ view, width, height, points: [...points], x, y, nearest: [2, 6, 5000].map((reach) => indexesPage.nearestPoint(points, x, y, reach)), curves });
  };
  note(view, 640, 480);
  note(indexesPage.turnView(view, 120, -30), 640, 480);
  note(indexesPage.zoomView(view, 3), 300, 700);
  note(indexesPage.turnView(view, -40, 9000), 300, 700);
  note(indexesPage.zoomView(view, 1000), 640, 480);
  note(indexesPage.glideView(view, [0, 0, 0], indexesPage.middleOf(map, 1), 0.4), 640, 480);
  note(indexesPage.zoomView({ ...view, middle: indexesPage.middleOf(map, 2) }, 0.0001), 640, 480);
  // Moved and zoomed from the same view. The last one runs into the edge.
  const from = { turn: 0.9, tilt: -0.4, zoom: 2, middle: [0.1, -0.2, 0.3] };
  const moves = [[40, 0], [0, -25], [-13, 70], [9000, -9000]].map(([right, down]) => ({ right, down, view: indexesPage.moveView(from, right, down, 640, 480) }));
  const zooms = [[1.5, 320, 240, 1], [1.5, 100, 400, 1.4], [0.5, 600, 20, 0.8], [1000, 300, 200, 1]]
    .map(([factor, x, y, size]) => ({ factor, x, y, size, view: indexesPage.zoomAt(from, factor, [x, y, size], 640, 480) }));
  const radii = [[0, 1], [1, 1], [3500, 1], [7000, 4], [15000, 24]].map(([count, zoom]) => ({ count, zoom, radius: indexesPage.dotRadius(count, zoom) }));
  // Three points in one place: the front one is found.
  const stack = [10, 10, 1, 0.2, 10, 10, 1, 0.8, 10, 10, 0, 1, 10, 10, 1, 0.5];
  return {
    now: NOW, indexes, map, views, from, moves, zooms, radii, stack, stackNearest: indexesPage.nearestPoint(stack, 10, 11, 4),
    lists: ["", "code", "old", "zzz"].map((query) => ({ query, folders: indexesPage.indexFolders({ indexes }, query) })),
    overviews: [[], indexes.slice(0, 1), indexes].map((some) => ({ indexes: some, overview: indexesPage.indexOverview({ indexes: some }, NOW) })),
    facts: indexes.map((one) => ({ facts: indexesPage.indexFacts(one, NOW), notice: indexesPage.indexNotice(one), noMap: indexesPage.noMapText(one) })),
    hint: indexesPage.MAP_HINT,
    leads: [4, 1, 5000].map((total) => ({ total, lead: indexesPage.mapLead({ ...map, total }) })),
    pieces: map.file.map((_, piece) => ({ facts: indexesPage.pieceFacts(map, piece), closest: indexesPage.closestPieces(map, piece), middle: indexesPage.middleOf(map, piece) })),
    numbers: [0, 7, 999, 1000, 14587, 1234567].map((number) => ({ number, text: indexesPage.numberText(number) })),
    sizes: [0, 700, 1536, 1024 ** 2 - 1, 1024 ** 2 * 1.5, 1024 ** 3 * 2].map((bytes) => ({ bytes, text: indexesPage.diskText(bytes) })),
    opening: [-5, 0, 3000, 7000, 14000, 20000].map((ms) => ({ ms, turn: indexesPage.openingTurn(ms) })),
  };
}

function providerFixture() {
  const detectInputs = [
    "deepseek-v3", { model: "deepseek-r1" }, "claude-opus-4-6", { agent: "claude", model: "opus" },
    "gemini-2.5-pro", "gpt-5.4", { agent: "codex" }, "qwen3-max", "glm-5.4",
    { model: "claude-opus", agent: "codex" }, { agent: "antigravity", model: "custom-model" },
    { provider: "ollama" }, { provider: "lm-studio" }, { provider: "deepseek" }, { agent: "qwen" },
    { agent: "glm" }, { agent: "acme", model: "mystery" }, "", null,
    { agent: "deepseek", alibaba: true }, { provider: "google" }, { agent: "lmstudio" },
    { model: "o1-mini" }, { label: "Claude Sonnet" }, { model: "chatglm4" }, { model: "sonnet" },
    { agent: "dsh" }, { label: "Neon 5" }, { model: "openai/model" },
    { label: "LM Studio" },
  ];
  const detect = detectInputs.map((input) => ({ input, expected: providerIcons.providerForModel(input) }));
  const inferCases = [
    ["claude-opus-4-6", ""], ["deepseek-v3", ""], ["gemini-2.5-pro", ""], ["gpt-5.4", ""],
    ["qwen3-max", ""], ["glm-5.4", ""], ["antigravity", ""], ["mystery-model", "claude"],
    ["mystery-model", "nonsense"], ["", "gemini"], ["   ", ""],
  ];
  const infer = inferCases.map(([model, fallback]) => ({
    model, fallback, expected: teams.inferAgentForModel(model, fallback || undefined),
  }));
  const customCases = [
    ["claude-opus-4-6", "", "", ""],
    ["codex:gpt-5.4", "", "", "high"],
    ["gpt-5.4", "claude", "", ""],
    ["mystery-model", "", "gemini", ""],
    ["  qwen3-max  ", "", "", ""],
    ["", "", "", ""],
    ["   ", "", "", ""],
    ["claude opus", "", "", ""],
    ["x".repeat(141), "", "", ""],
    ["bad\u0001model", "", "", ""],
    ["codex:", "", "", ""],
    ["CLAUDE:opus", "", "", ""],
    ["agent:model", "qwen", "", ""],
    ["claude-opus-4-6", "", "", "max"],
  ];
  const custom = customCases.map(([input, selectedAgent, fallbackAgent, existingEffort]) => ({
    input,
    selectedAgent,
    fallbackAgent: fallbackAgent || "deepseek",
    existingEffort,
    expected: teams.buildCustomModelOverride(input, selectedAgent, fallbackAgent || "deepseek", existingEffort),
  }));
  const models = {
    workers: [
      { agent: "claude", model: "opus", label: "Opus 5.5" },
      { agent: "deepseek", provider: "alibaba", model: "deepseek-v3", label: "DeepSeek V3" },
      { agent: "qwen", alibaba: true, label: "Qwen Max" },
    ],
    auditors: [{ agent: "gemini", model: "helium", label: "Helium" }],
    agents: [{ agent: "claude", title: "Claude Code" }],
  };
  const catalog = teams.modelCatalog({ ...models, loading: false });
  const groups = teams.modelChoice("low", "presetWorker", {}, catalog).groups;
  const queries = ["", "opus", "DEEPSEEK-v3", "qwen", "claude code", "nothing-matches", "opus 5.5", "alibaba"];
  const filters = queries.map((query) => ({ query, expected: teams.filterModelGroups(groups, query) }));
  const choiceCases = [
    { preset: "low", key: "presetWorker", settings: {}, provider: "deepseek", agent: "deepseek" },
    {
      preset: "low", key: "presetWorker", settings: { presetWorker: { agent: "claude", model: "opus" } },
      provider: "claude", agent: "claude",
    },
    {
      preset: "low", key: "presetWorker", settings: { presetWorker: { agent: "codex", model: "gpt-5.4" } },
      provider: "openai", agent: "codex",
    },
    {
      preset: "high", key: "presetWorker", settings: { presetWorker: { agent: "gemini", model: "not-offered" } },
      provider: "gemini", agent: "gemini",
    },
    {
      preset: "low", key: "presetWorker", settings: { presetWorker: { agent: "qwen", model: "qwen3" } },
      provider: "qwen", agent: "qwen",
    },
  ].map((one) => ({
    ...one,
    expected: {
      provider: teams.providerForChoice(one.preset, one.key, one.settings, catalog),
      agent: teams.defaultAgentForRole(one.preset, one.key, one.settings),
    },
  }));
  const portableSettings = [
    {
      preset: "low",
      presetWorker: { agent: "deepseek", model: "deepseek-v3", effort: "high", label: "Local label" },
      presetReader: null,
      presetAuditor: { agent: "claude", model: "opus" },
    },
    {},
  ];
  const portable = portableSettings.map((settings) => ({
    settings, expected: JSON.parse(teams.portablePresetJson(settings)),
  }));
  return {
    agents: teams.CUSTOM_AGENTS.map((agent) => ({ ...agent })),
    efforts: [...teams.CUSTOM_EFFORTS],
    plain: providerIcons.PROVIDER_IDS.filter((id) => providerIcons.PROVIDER_META[id].isPlain),
    detect,
    infer,
    custom,
    models,
    groups,
    filters,
    choiceCases,
    portable,
  };
}

export const FIXTURES = {
  "layout.json": layoutFixture,
  "model.json": modelFixture,
  "cards.json": cardsFixture,
  "frame.json": frameFixture,
  "changelog.json": changelogFixture,
  "presets.json": presetsFixture,
  "provider-icons.json": providerFixture,
  "panel.json": panelFixture,
  "settings.json": settingsFixture,
  "plugins.json": pluginsFixture,
  "library.json": libraryFixture,
  "skills.json": skillsFixture,
  "tools.json": toolsFixture,
  "indexes.json": indexesFixture,
};
export const toText = (value) => JSON.stringify(value) + "\n";

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const [name, build] of Object.entries(FIXTURES)) writeFileSync(join(here, name), toText(build()));
}
