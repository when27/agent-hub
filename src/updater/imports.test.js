// On a new computer the setup opens before npm packages are there, so what it loads may not need any.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { root } from "./platform.js";

const IMPORT = /(?:^|[;}\s])(?:import|export)\s*(?:[\w*${}\s,]*?\sfrom\s*)?["']([^"']+)["']/g;

/** Every file that loading `file` loads with it, and how it got there. */
function loadedWith(file, found = new Map(), from = "") {
  if (found.has(file)) return found;
  found.set(file, from);
  for (const [, name] of readFileSync(file, "utf8").matchAll(IMPORT)) {
    if (name.startsWith("node:")) continue;
    const next = name.startsWith(".") ? resolve(dirname(file), name) : name;
    if (name.startsWith(".")) loadedWith(next, found, file);
    else found.set(name, file);
  }
  return found;
}

const show = (path) => relative(root, path).replaceAll("\\", "/");

const ENTRIES = [
  "bin/updater.js",
  ...["app-server", "app", "gui", "clients", "auto-update", "request", "phase", "release-check"]
    .map((name) => `src/updater/${name}.js`),
];

for (const entry of ENTRIES) {
  test(`${entry} needs no npm package`, () => {
    const loaded = loadedWith(resolve(root, entry));
    assert.ok(loaded.size > 3, "the imports were not found");
    for (const [path, from] of loaded) assert.ok(existsSync(path), `${show(from)} imports the package ${path}`);
  });
}

test("the agent apps can be updated from a copy without the window", () => {
  for (const entry of ["src/updater/clients.js", "src/updater/auto-update.js"]) {
    for (const [path, from] of loadedWith(resolve(root, entry))) {
      assert.doesNotMatch(show(path), /^src\/harness-hub\//, `${show(from)} imports a part of the window`);
    }
  }
});
