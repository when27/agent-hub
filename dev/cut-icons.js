// Cuts the icons of the new look out of Phosphor (MIT licence) into two small fonts, and writes the names both windows
// use for them. Run it after changing a list below; the page and the native window then have the same icons.
//   In an empty folder outside this project: npm install --ignore-scripts @phosphor-icons/web@2.1.2 subset-font@2.10.0
//   node dev/cut-icons.js <that folder>
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Our name, then the name Phosphor has for it where that differs. */
const ICONS = {
  // Filled: on badges, for states and the marks of a card.
  fill: {
    crown: "crown-simple", book: "book-open", route: "path", hammer: "", magnifier: "magnifying-glass", flask: "", merge: "git-merge", broom: "",
    compass: "", checklist: "list-checks", gavel: "",
    working: "caret-double-right", done: "check-circle", failed: "warning-octagon", timeout: "hourglass-medium", cancelled: "x-circle",
    stopped: "stop-circle", closed: "archive", unknown: "question", spark: "sparkle",
    mark: "tree-structure", pinned: "push-pin",
    // The open page in the sidebar. The canvas has the mark.
    "users-open": "users-three", "puzzle-open": "puzzle-piece", "skills-open": "graduation-cap", "tools-open": "toolbox", "indexes-open": "database", "rea-open": "microscope", "terminal-open": "terminal-window", "scroll-open": "scroll", "gear-open": "gear-six", "wrench-open": "wrench",
  },
  // Bold: in menus, buttons and fields. The hollow circle is the one state that is not filled.
  bold: {
    idle: "circle",
    tree: "tree-structure", users: "users-three", puzzle: "puzzle-piece", skills: "graduation-cap", tools: "toolbox", indexes: "database", rea: "microscope", trophy: "", file: "file-text", trash: "", offline: "plugs", terminal: "terminal-window", scroll: "", gear: "gear-six", wrench: "", window: "app-window",
    close: "x", copy: "", check: "", search: "magnifying-glass", "caret-down": "", "caret-left": "", "caret-right": "", "caret-up": "",
    parent: "arrow-up", locate: "crosshair", update: "arrow-circle-up", sidebar: "sidebar-simple", clear: "eraser", arrange: "squares-four",
    fit: "corners-out", plus: "", minus: "", keyboard: "", eye: "", refresh: "arrow-clockwise", reset: "arrow-counter-clockwise",
    pin: "push-pin", highlight: "highlighter", folder: "", latest: "arrow-down",
  },
};

const tools = process.argv[2];
if (!tools) {
  console.error("Usage: node dev/cut-icons.js <folder with @phosphor-icons/web and subset-font>");
  process.exit(1);
}
const load = createRequire(join(resolve(tools), "package.json"));
const subsetFont = load("subset-font");
const root = fileURLToPath(new URL("../", import.meta.url));

const found = [];
for (const [style, names] of Object.entries(ICONS)) {
  const file = `Phosphor-${style === "fill" ? "Fill" : "Bold"}`;
  const folder = join(resolve(tools), "node_modules/@phosphor-icons/web/src", style);
  const css = readFileSync(join(folder, "style.css"), "utf8");
  const icons = Object.entries(names).map(([name, original]) => {
    const code = new RegExp(`\\.ph-${style}\\.ph-${original || name}:before\\s*\\{\\s*content:\\s*"\\\\([0-9a-f]+)"`).exec(css)?.[1];
    if (!code) throw new Error(`Phosphor has no ${style} icon "${original || name}".`);
    return { name, code, style };
  });
  const text = String.fromCodePoint(...icons.map(({ code }) => Number.parseInt(code, 16)));
  const cut = await subsetFont(readFileSync(join(folder, `${file}.ttf`)), text, { targetFormat: "truetype" });
  writeFileSync(join(root, "src/harness-hub/page/fonts", `${file}-cut.ttf`), cut);
  console.log(`${style}: ${icons.length} icons, ${cut.length} bytes`);
  found.push(...icons);
}

const isFill = ({ style }) => style === "fill";
writeFileSync(join(root, "src/harness-hub/page/new-look/icons.css"), [
  "/* Made by dev/cut-icons.js. The native window has the same names in rust/crates/harness-hub-ui/src/new_look/icon.rs. */",
  `${found.filter(isFill).map(({ name }) => `.icon-${name}`).join(",\n")} {\n  font-family: "Phosphor Fill";\n}\n`,
  ...found.map(({ name, code }) => `.icon-${name}::before { content: "\\${code}"; }`),
  "",
].join("\n"));

const constant = (name) => name.toUpperCase().replaceAll("-", "_");
writeFileSync(join(root, "rust/crates/harness-hub-ui/src/new_look/icon.rs"), [
  "//! Made by `dev/cut-icons.js`. The page has the same names in `src/harness-hub/page/new-look/icons.css`.",
  "",
  "use super::theme::Icon;",
  "",
  ...found.map(({ name, code, style }) => `pub const ${constant(name)}: Icon = Icon::${style}("\\u{${code}}");`),
  "",
  "/// Every icon with its name.",
  `pub const ALL: [(&str, Icon); ${found.length}] = [`,
  ...found.map(({ name }) => `    ("${name}", ${constant(name)}),`),
  "];",
  "",
].join("\n"));
