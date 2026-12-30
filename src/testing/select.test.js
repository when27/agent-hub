import test from "node:test";
import assert from "node:assert/strict";
import { buildGraph } from "../code-graph.js";
import { forRounds } from "../../dev/generated-input.js";
import { selectTests } from "./select.js";

const nodeTest = (...lines) => ['import test from "node:test";', ...lines].join("\n") + "\n";
const node = (path, reason, distance, via, cwd = "") => ({ adapter: "node", path, cwd, reason, distance, via });
const cargo = (packageName, path, reason, distance, via) => ({ adapter: "cargo", packageName, path, cwd: "", reason, distance, via });
const plan = (targets, gaps = [], untested = [], farther = 0) => ({ targets, gaps, untested, farther });
const changed = (newPath) => ({ status: "modified", newPath });

function makeProject(texts) {
  const files = new Set(Object.keys(texts));
  const readText = (path) => (Object.hasOwn(texts, path) ? texts[path] : null);
  const relations = (path) => texts[path].split("\n").flatMap((line, index) =>
    [...line.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)].map((match) => ({ kind: "import", target: match[1], line: index + 1 })));
  const graph = buildGraph([...files].map((path) => ({ path, symbols: [], relations: relations(path) })));
  return { graph, files, readText };
}

const selectResult = (texts, entries, depth = 10) => selectTests({ ...makeProject(texts), entries, depth });

const CARGO_FILES = {
  "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n', "Cargo.lock": "",
  "crates/core/Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
  "crates/app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\ncore = { path = "../core" }\n',
  "crates/core/src/lib.rs": "pub fn core() {}\n", "crates/app/src/main.rs": "fn main() {}\n",
};

test("selectTests reports every reason with its exact via chain", () => {
  const rows = [
    [{ "test/edited.test.js": nodeTest() }, changed("test/edited.test.js"), [node("test/edited.test.js", "edited_test", 0, ["test/edited.test.js"])]],
    [{ "src/calc.js": "", "src/calc.test.js": nodeTest() }, changed("src/calc.js"),
      [node("src/calc.test.js", "matching_test_file", 0.5, ["src/calc.test.js", "src/calc.js"])]],
    [{ "src/a.js": "", "test/imports-a.test.js": nodeTest('import "../src/a.js";') }, changed("src/a.js"),
      [node("test/imports-a.test.js", "imports_changed_file", 1, ["test/imports-a.test.js", "src/a.js"])]],
    [{ "bin/hub.js": "", "test/spawns-hub.test.js": nodeTest('const target = join(root, "bin", "hub.js");') }, changed("bin/hub.js"),
      [node("test/spawns-hub.test.js", "names_changed_file", 1, ["test/spawns-hub.test.js", "bin/hub.js"])]],
    [{ "src/a.js": "", "src/mid.js": 'import "./a.js";\n', "test/deep-a.test.js": nodeTest('import "../src/mid.js";') }, changed("src/a.js"),
      [node("test/deep-a.test.js", "reaches_changed_file", 2, ["test/deep-a.test.js", "src/mid.js", "src/a.js"])]],
    [CARGO_FILES, changed("crates/core/src/lib.rs"), [
      cargo("core", "crates/core", "changed_package", 0, ["core"]),
      cargo("app", "crates/app", "dependent_package", 1, ["app", "core"]),
    ]],
    [CARGO_FILES, changed("Cargo.lock"), [
      cargo("app", "crates/app", "workspace_config", 1, ["app"]), cargo("core", "crates/core", "workspace_config", 1, ["core"]),
    ]],
  ];
  for (const [texts, entry, targets] of rows) assert.deepEqual(selectResult(texts, [entry]), plan(targets), entry.newPath);
});
test("selectTests orders targets by distance and then path", () => {
  const texts = {
    "src/direct.js": "", "src/unique.js": "", "src/match.js": "", "src/deep.js": "", "src/mid.js": 'import "./deep.js";\n',
    "test/edited.test.js": nodeTest(), "test/match.test.js": nodeTest(),
    "test/a-name.test.js": nodeTest('const p = join(root, "src", "unique.js");'),
    "test/z-import.test.js": nodeTest('import "../src/direct.js";'),
    "test/deep-way.test.js": nodeTest('import "../src/mid.js";'),
  };
  const entries = [changed("src/direct.js"), changed("src/unique.js"), changed("src/deep.js"), changed("src/match.js"), changed("test/edited.test.js")];
  assert.deepEqual(selectResult(texts, entries), plan([
    node("test/edited.test.js", "edited_test", 0, ["test/edited.test.js"]),
    node("test/match.test.js", "matching_test_file", 0.5, ["test/match.test.js", "src/match.js"]),
    node("test/a-name.test.js", "names_changed_file", 1, ["test/a-name.test.js", "src/unique.js"]),
    node("test/z-import.test.js", "imports_changed_file", 1, ["test/z-import.test.js", "src/direct.js"]),
    node("test/deep-way.test.js", "reaches_changed_file", 2, ["test/deep-way.test.js", "src/mid.js", "src/deep.js"]),
  ]));
});
test("a test reaching a file several ways is listed once by the shortest way, and an import cycle ends", () => {
  const shortest = selectResult({
    "src/a.js": "", "src/mid.js": 'import "./a.js";\n',
    "src/a.test.js": nodeTest('import "./a.js";'),
    "test/many.test.js": nodeTest('import "../src/a.js";\nimport "../src/mid.js";'),
  }, [changed("src/a.js")]);
  assert.deepEqual(shortest, plan([
    node("src/a.test.js", "matching_test_file", 0.5, ["src/a.test.js", "src/a.js"]),
    node("test/many.test.js", "imports_changed_file", 1, ["test/many.test.js", "src/a.js"]),
  ]));
  const cycle = selectResult({
    "src/a.js": 'import "./b.js";\n', "src/b.js": 'import "./a.js";\n',
    "test/cycle.test.js": nodeTest('import "../src/b.js";'),
  }, [changed("src/a.js")]);
  assert.deepEqual(cycle, plan([node("test/cycle.test.js", "reaches_changed_file", 2, ["test/cycle.test.js", "src/b.js", "src/a.js"])]));
});
test("depth cuts targets into farther, keeps the nearest level and ignores tests already in the plan", () => {
  const chain = {
    "src/a.js": "", "src/b.js": 'import "./a.js";\n', "src/c.js": 'import "./b.js";\n',
    "test/d1.test.js": nodeTest('import "../src/a.js";'), "test/d2.test.js": nodeTest('import "../src/b.js";'),
    "test/d3.test.js": nodeTest('import "../src/c.js";'),
  };
  const entry = [changed("src/a.js")];
  for (const [depth, paths, farther] of [
    [0, ["test/d1.test.js"], 2], [1, ["test/d1.test.js"], 2],
    [2, ["test/d1.test.js", "test/d2.test.js"], 1], [3, ["test/d1.test.js", "test/d2.test.js", "test/d3.test.js"], 0],
  ]) {
    const result = selectResult(chain, entry, depth);
    assert.deepEqual(result.targets.map((target) => target.path), paths, `depth ${depth}`);
    assert.equal(result.farther, farther, `depth ${depth}`);
    assert.deepEqual(result.gaps, [], `depth ${depth}`);
  }
  const farOnly = {
    "src/a.js": "", "src/b.js": 'import "./a.js";\n', "src/c.js": 'import "./b.js";\n',
    "test/d2.test.js": nodeTest('import "../src/b.js";'), "test/d2b.test.js": nodeTest('import "../src/b.js";'),
    "test/d3.test.js": nodeTest('import "../src/c.js";'),
  };
  for (const depth of [0, 1]) {
    assert.deepEqual(selectResult(farOnly, entry, depth), plan([
      node("test/d2.test.js", "reaches_changed_file", 2, ["test/d2.test.js", "src/b.js", "src/a.js"]),
      node("test/d2b.test.js", "reaches_changed_file", 2, ["test/d2b.test.js", "src/b.js", "src/a.js"]),
    ], [], [], 1), `nearest level at depth ${depth}`);
  }
  const shared = selectResult({
    "src/a.js": "", "src/b.js": "", "src/mid1.js": 'import "./a.js";\n', "src/mid2.js": 'import "./mid1.js";\n',
    "test/close-a.test.js": nodeTest('import "../src/a.js";'),
    "test/shared.test.js": nodeTest('import "../src/b.js";\nimport "../src/mid2.js";'),
  }, [changed("src/a.js"), changed("src/b.js")], 1);
  assert.deepEqual(shared, plan([
    node("test/close-a.test.js", "imports_changed_file", 1, ["test/close-a.test.js", "src/a.js"]),
    node("test/shared.test.js", "imports_changed_file", 1, ["test/shared.test.js", "src/b.js"]),
  ]));
});
test("string names count, duplicate basenames use the folder on the same line and long lines are ignored", () => {
  const texts = {
    "bin/hub.js": 'import "../lib/util.js";\n', "lib/util.js": "",
    "test/spawn-hub.test.js": nodeTest('const target = join(root, "bin", "hub.js");'),
  };
  assert.deepEqual(selectResult(texts, [changed("bin/hub.js")]), plan([
    node("test/spawn-hub.test.js", "names_changed_file", 1, ["test/spawn-hub.test.js", "bin/hub.js"]),
  ]));
  assert.deepEqual(selectResult(texts, [changed("lib/util.js")]), plan([
    node("test/spawn-hub.test.js", "reaches_changed_file", 2, ["test/spawn-hub.test.js", "bin/hub.js", "lib/util.js"]),
  ]));
  const indexes = {
    "alpha/index.js": "", "beta/index.js": "",
    "test/alpha-reader.test.js": nodeTest('const p = join(root, "alpha", "index.js");'),
    "test/beta-reader.test.js": nodeTest('const p = join(root, "beta", "index.js");'),
  };
  for (const [file, testPath] of [["alpha/index.js", "test/alpha-reader.test.js"], ["beta/index.js", "test/beta-reader.test.js"]]) {
    assert.deepEqual(selectResult(indexes, [changed(file)]), plan([node(testPath, "names_changed_file", 1, [testPath, file])]), file);
  }
  const long = { "src/generated.js": "", "test/long.test.js": nodeTest(`const padding = "${"a".repeat(2100)}"; const p = join(root, "src", "generated.js");`) };
  assert.deepEqual(selectResult(long, [changed("src/generated.js")]), plan([], [{ reason: "no_test_found", path: "src/generated.js" }]));
});
test("deleted files are found through importing files, renamed files under both names and deleted tests by gap", () => {
  assert.deepEqual(selectResult({ "test/uses-gone.test.js": nodeTest('import "../src/gone.js";') }, [{ status: "deleted", oldPath: "src/gone.js" }]),
    plan([node("test/uses-gone.test.js", "imports_changed_file", 1, ["test/uses-gone.test.js", "src/gone.js"])]));
  assert.deepEqual(selectResult({
    "src/new.js": "", "test/new-way.test.js": nodeTest('import "../src/new.js";'),
    "test/old-way.test.js": nodeTest('import "../src/old.js";'),
  }, [{ status: "renamed", oldPath: "src/old.js", newPath: "src/new.js" }]), plan([
    node("test/new-way.test.js", "imports_changed_file", 1, ["test/new-way.test.js", "src/new.js"]),
    node("test/old-way.test.js", "imports_changed_file", 1, ["test/old-way.test.js", "src/old.js"]),
  ]));
  assert.deepEqual(selectResult({ "test/b.test.js": nodeTest() }, [{ status: "deleted", oldPath: "test/a.test.js" }]),
    plan([], [{ reason: "test_deleted", path: "test/a.test.js" }]));
});
test("manifests, untested files, documents and fake or helper tests give the right gaps and targets", () => {
  for (const path of ["package.json", "pkg/package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"]) {
    assert.deepEqual(selectResult({ [path]: "" }, [changed(path)]), plan([], [{ reason: "package_changed", path }]), path);
  }
  assert.deepEqual(selectResult({ "src/lone.js": "export const lone = 1;\n" }, [changed("src/lone.js")]),
    plan([], [{ reason: "no_test_found", path: "src/lone.js" }]));
  for (const path of ["README.md", "docs/guide.md", "notes.txt", "assets/logo.png", "LICENSE"]) {
    assert.deepEqual(selectResult({ [path]: "" }, [changed(path)]), plan([], [], [path]), path);
  }
  assert.deepEqual(selectResult({
    "docs/spec.md": "# spec\n", "test/docs.test.js": nodeTest('const doc = join(root, "docs", "spec.md");'),
  }, [changed("docs/spec.md")]), plan([node("test/docs.test.js", "names_changed_file", 1, ["test/docs.test.js", "docs/spec.md"])]));
  const fake = { "src/a.js": "export const a = 1;\n", "src/a.test.js": 'import assert from "node:assert/strict";\nimport "./a.js";\n' };
  for (const file of ["src/a.js", "src/a.test.js"]) {
    assert.deepEqual(selectResult(fake, [changed(file)]), plan([], [{ reason: "no_test_found", path: file }]), file);
  }
  assert.deepEqual(selectResult({
    "test/helper.js": "export function helper() { return 1; }\n", "test/cases.test.js": nodeTest('import "./helper.js";'),
    "test/standalone.test.js": nodeTest(),
  }, [changed("test/helper.js")]), plan([node("test/cases.test.js", "imports_changed_file", 1, ["test/cases.test.js", "test/helper.js"])]));
});
test("a package test script with extra flags gives custom_test_script once per package and nested cwd", () => {
  const plain = {
    "package.json": '{"scripts":{"test":"node --test"}}', "pkg/package.json": '{"scripts":{"test":"node --test test/*.js"}}',
    "src/a.js": "", "src/a.test.js": nodeTest(), "pkg/src/b.js": "", "pkg/src/b.test.js": nodeTest(),
  };
  assert.deepEqual(selectResult(plain, [changed("src/a.js"), changed("pkg/src/b.js")]), plan([
    node("pkg/src/b.test.js", "matching_test_file", 0.5, ["pkg/src/b.test.js", "pkg/src/b.js"], "pkg"),
    node("src/a.test.js", "matching_test_file", 0.5, ["src/a.test.js", "src/a.js"]),
  ]));
  const flagged = {
    ...plain, "package.json": '{"scripts":{"test":"node --test --experimental-test-coverage"}}',
    "pkg/package.json": '{"scripts":{"test":"node --test && echo done"}}', "src/c.js": "", "src/c.test.js": nodeTest(),
  };
  const custom = selectResult(flagged, [changed("src/a.js"), changed("src/c.js"), changed("pkg/src/b.js")]);
  assert.deepEqual(custom.gaps, [
    { reason: "custom_test_script", path: "package.json" }, { reason: "custom_test_script", path: "pkg/package.json" },
  ]);
  assert.deepEqual(custom.targets.map(({ path, cwd }) => [path, cwd]), [
    ["pkg/src/b.test.js", "pkg"], ["src/a.test.js", ""], ["src/c.test.js", ""],
  ]);
});

const randomGraph = (random) => {
  const modules = Array.from({ length: 2 + random.int(4) }, (_, index) => `m${index}.js`);
  const tests = Array.from({ length: 1 + random.int(3) }, (_, index) => `t${index}.test.js`);
  const edges = new Map();
  const addEdge = (from, to) => {
    if (from === to) return;
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
  };
  for (const from of modules) for (const to of modules) if (random.chance(0.25)) addEdge(from, to);
  for (const from of tests) for (const to of modules) if (random.chance(0.35)) addEdge(from, to);
  const importsOf = (path) => [...(edges.get(path) ?? [])].map((target) => `import "./${target}";`).join("\n");
  const files = Object.fromEntries(modules.map((path) => [path, importsOf(path) + "\n"]));
  for (const path of tests) files[path] = `import test from "node:test";\n${importsOf(path)}\n`;
  return { files, modules, tests, edges };
};

function referenceReach(changedPath, edges, tests) {
  const importers = new Map();
  for (const [from, targets] of edges) for (const to of targets) {
    if (!importers.has(to)) importers.set(to, []);
    importers.get(to).push(from);
  }
  for (const list of importers.values()) list.sort();
  const distance = new Map([[changedPath, 0]]), parent = new Map(), queue = [changedPath];
  for (let head = 0; head < queue.length; head += 1) {
    for (const importer of importers.get(queue[head]) ?? []) {
      if (distance.has(importer)) continue;
      distance.set(importer, distance.get(queue[head]) + 1);
      parent.set(importer, queue[head]);
      queue.push(importer);
    }
  }
  const reached = new Map();
  for (const name of tests) {
    if (!distance.has(name)) continue;
    const via = [name];
    while (via.at(-1) !== changedPath) via.push(parent.get(via.at(-1)));
    reached.set(name, { distance: distance.get(name), via });
  }
  return reached;
}

test("random import graphs match a reference search and a larger depth never loses a target", async () => {
  await forRounds(20, (random, round) => {
    const { files, modules, tests, edges } = randomGraph(random);
    const changedPath = random.pick(modules), reached = referenceReach(changedPath, edges, tests);
    const nearest = reached.size ? Math.min(...[...reached.values()].map((entry) => entry.distance)) : Infinity;
    const project = makeProject(files);
    let previous = [];
    for (let depth = 0; depth <= 4; depth += 1) {
      const result = selectTests({ ...project, entries: [changed(changedPath)], depth });
      const limit = Math.max(depth, nearest);
      const expected = [...reached].filter(([, entry]) => entry.distance <= limit)
        .map(([path, entry]) => node(path, entry.distance > 1 ? "reaches_changed_file" : "imports_changed_file", entry.distance, entry.via))
        .sort((left, right) => left.distance - right.distance || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      const label = `round ${round}, depth ${depth}, changed ${changedPath}`;
      assert.deepEqual(result.targets, expected, label);
      assert.deepEqual(result.gaps, reached.size ? [] : [{ reason: "no_test_found", path: changedPath }], label);
      assert.deepEqual(result.untested, [], label);
      assert.equal(result.farther, [...reached.values()].filter((entry) => entry.distance > limit).length, label);
      for (const target of previous) assert.deepEqual(result.targets.find((item) => item.path === target.path), target, `${label}: keeps ${target.path}`);
      previous = result.targets;
    }
  });
});
test("random import graphs give the same plan in any file and entry order", async () => {
  await forRounds(20, (random, round) => {
    const { files, modules, tests } = randomGraph(random);
    const pool = [...modules, ...tests], entries = [];
    for (let left = 2 + random.int(2); left > 0 && pool.length; left -= 1) entries.push(changed(pool.splice(random.int(pool.length), 1)[0]));
    const project = makeProject(files);
    const run = (fileSet, entryList) => selectTests({ ...project, files: fileSet, entries: entryList, depth: 2 });
    const base = run(project.files, entries), label = `round ${round}`;
    assert.deepEqual(run(new Set([...project.files].reverse()), entries), base, `${label}: files order`);
    assert.deepEqual(run(project.files, [...entries].reverse()), base, `${label}: entries order`);
  });
});

test("a script that lists a folder of the project uses the files in it", () => {
  const loader = (code) => ({
    "lib/pieces/one/index.js": "", "lib/pieces/one/extra.json": "{}", "lib/pieces/two.js": "", "lib/pieces/deep/er/x.js": "", "lib/elsewhere/two.js": "",
    "lib/load.js": code, "test/load-parts.test.js": nodeTest('import "../lib/load.js";'),
  });
  const found = [node("test/load-parts.test.js", "reaches_changed_file", 2, ["test/load-parts.test.js", "lib/load.js", "CHANGED"])];
  const pick = (code, path) => {
    const { targets, gaps } = selectResult(loader(code), [changed(path)]);
    return { targets: targets.map((target) => ({ ...target, via: target.via.map((step) => (step === path ? "CHANGED" : step)) })), gaps: gaps.length };
  };
  for (const code of [
    'export function load(folder = join(root, "lib", "pieces")) {\n  return fs.readdirSync(folder, { withFileTypes: true });\n}\n',
    'const HERE = fileURLToPath(new URL("./pieces/", import.meta.url));\nfor await (const entry of await opendir(HERE)) {}\n',
    'const names = await readdir(join(import.meta.dirname, "pieces"));\n',
    'const names = readdirSync("lib/pieces");\n',
    'const HERE = dirname(fileURLToPath(import.meta.url));\nconst folder = join(HERE, "..", "lib", "pieces");\nreaddirSync(folder);\n',
    'const root = dirname(dirname(fileURLToPath(import.meta.url)));\nconst all = globSync(join(root, "lib/pieces/**/*.js"));\n',
    'const homePages = join(import.meta.dirname, "pieces");\nreaddirSync(homePages);\n', // the word "home" in a name proves nothing
  ]) {
    for (const path of ["lib/pieces/one/index.js", "lib/pieces/two.js"]) assert.deepEqual(pick(code, path), { targets: found, gaps: 0 }, `${path}\n${code}`);
    for (const path of ["lib/pieces/deep/er/x.js", "lib/elsewhere/two.js"]) assert.deepEqual(pick(code, path), { targets: [], gaps: 1 }, `${path}\n${code}`);
  }
  for (const code of [
    'const target = join(root, "lib", "pieces");\nfs.readdirSync(temporary);\n', // it lists something else
    'const target = join(root, "lib", "pieces");\n',
    'const names = readdirSync(join(folder, "pieces"));\n', // one word can be a folder anywhere
    'const names = readdirSync(join(stateDir, "lib", "pieces"));\n',
    'const work = mkdtempSync(join(tmpdir(), "x-"));\nconst copy = join(work, "app");\nreaddirSync(join(copy, "lib", "pieces"));\n',
    'const target = join(root, "lib", "pieces");\nreaddirSync(folder).map((name) => target + name);\n',
    'let a = b;\nlet b = a;\nreaddirSync(a);\n',
    `const names = readdirSync("lib/pieces");${" ".repeat(2000)}\n`,
  ]) assert.deepEqual(pick(code, "lib/pieces/two.js"), { targets: [], gaps: 1 }, code.slice(0, 80));
});

test("a script can list its own folder, a test can do it itself, and a removed file still counts", () => {
  const lister = "const HERE = dirname(fileURLToPath(import.meta.url));\nexport const names = readdirSync(HERE);\n";
  const texts = {
    "tools/a.js": "", "tools/list.js": lister,
    "checks/listing.test.js": nodeTest('const names = readdirSync(join(import.meta.dirname, "..", "tools"));'),
  };
  const expected = [node("checks/listing.test.js", "lists_folder", 1, ["checks/listing.test.js", "tools/a.js"])];
  assert.deepEqual(selectResult(texts, [changed("tools/a.js")]).targets, expected);
  delete texts["tools/a.js"];
  assert.deepEqual(selectResult(texts, [{ status: "deleted", oldPath: "tools/a.js" }]).targets, expected);
  delete texts["tools/list.js"]; // the folder is empty now
  assert.deepEqual(selectResult(texts, [{ status: "deleted", oldPath: "tools/a.js" }]).targets, expected);
  const own = { "tools/a.js": "", "tools/list.js": lister, "checks/own.test.js": nodeTest('import "../tools/list.js";') };
  assert.deepEqual(selectResult(own, [changed("tools/a.js")]).targets.map(({ via }) => via), [["checks/own.test.js", "tools/list.js", "tools/a.js"]]);
});

test("a script that walks a folder with very many files says nothing about one of them", () => {
  for (const [count, targets] of [[100, 1], [101, 0]]) {
    const texts = { "checks/walks.test.js": nodeTest('const names = readdirSync(join(import.meta.dirname, "../src"));') };
    for (let index = 0; index < count; index += 1) texts[`src/${index}.js`] = "";
    assert.equal(selectResult(texts, [changed("src/7.js")]).targets.length, targets, `${count} files`);
  }
});
