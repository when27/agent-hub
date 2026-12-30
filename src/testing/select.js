// Which tests a change can affect, and why. Decides from the project index and file contents and starts nothing.
import { posix } from "node:path";
import { resolveLocalImport } from "../code-graph.js";
import { isTestFile } from "../symbol-map.js";
import * as cargo from "./cargo/index.js";
import * as node from "./node/index.js";

const SCRIPT = /\.[cm]?[jt]sx?$/i;
const NODE_TEST_NAME = /(?:^|\/)(?:test|test-[^/]*|[^/]*[-_]test)\.[cm]?js$/i;
const DOCUMENT = /(?:\.(?:md|markdown|txt|rst|adoc|png|jpe?g|gif|svg|ico|webp)|(?:^|\/)(?:LICEN[CS]E|NOTICE|AUTHORS)[^/]*)$/i;
// A string that ends in a file name: join(root, "bin", "hub.js"), new URL("./page.html", ...), "src/worker.js".
const NAMED_FILE = /(["'`])([^"'`\r\n]{0,200}?)([\w@.-]{1,80}\.[A-Za-z][A-Za-z0-9]{0,7})\1/g;
const REASONS = { import: "imports_changed_file", name: "names_changed_file", folder: "lists_folder" };
const LISTING = /\b(?:readdir|opendir|glob)(?:Sync)?\s*\(/g;
const ASSIGNMENT = /(?<![\w$])([\w$]+)\s*=(?![=>])/g;
const STRING = /(["'`])([^"'`\r\n]{0,200}?)\1/g;
const VARIABLE = /[\w$]+(?![\w$]*\s*[.(])/g; // not the "path" and "join" of path.join(root)
const OWN_FILE = /\bimport\.meta\.(?:url|filename)\b|\b__filename\b/;
const OWN_FOLDER = /\bimport\.meta\.dirname\b|\b__dirname\b/;
const ELSEWHERE = /(?<!at)te?mp(?!l)|state|home|cache/i; // folders that a script makes or finds outside the project
const SOME_ROOT = "?"; // stands for a folder that the script does not say, most often the project's own
const MAX_LISTED_FILES = 100; // a script that walks half the project says nothing about one file of it

/** The two folders above a file: a listed folder holds the files themselves, or one folder for each thing with files in it. */
const foldersAbove = (path) => [posix.dirname(path), posix.dirname(posix.dirname(path))].filter((folder) => folder !== ".");

/** The expression that starts here, up to the comma, semicolon or closing bracket that ends it. */
function expressionAt(line, start) {
  let depth = 0, quote = "";
  const end = Math.min(line.length, start + 300);
  for (let at = start; at < end; at += 1) {
    const character = line[at];
    if (quote) quote = character === quote ? "" : quote;
    else if ("\"'`".includes(character)) quote = character;
    else if ("([{".includes(character)) depth += 1;
    else if (")]}".includes(character)) depth -= 1;
    if (depth < 0 || (!quote && !depth && ",;".includes(character))) return line.slice(start, at);
  }
  return line.slice(start, end);
}

/** The folders that an expression such as join(HERE, "..", "parts") can mean, by following the script's own variables. */
function placesOf(expression, from, definitions, depth = 0) {
  const code = expression.replace(STRING, " ");
  const names = [...expression.matchAll(STRING)].map(([, , text]) => text.replace(/[^/]*\*.*$/, ""));
  const variable = (code.match(VARIABLE) ?? []).find((word) => definitions.has(word));
  let bases = [SOME_ROOT];
  if (OWN_FILE.test(code) || OWN_FOLDER.test(code)) {
    const ups = (code.match(/\bdirname\s*\(/g) ?? []).length - (OWN_FILE.test(code) ? 1 : 0);
    bases = [posix.join(posix.dirname(from), ...Array(Math.max(0, ups)).fill(".."))];
  } else if (ELSEWHERE.test(variable ? code.replaceAll(variable, " ") : code)) {
    return [];
  } else if (variable && depth < 3) {
    bases = definitions.get(variable).flatMap((definition) => placesOf(definition, from, definitions, depth + 1));
  }
  return bases.map((base) => posix.join(base, ...names).replace(/(?<=.)\/$/, ""));
}

/** The project folders that a script lists. Whatever it loads from there is in no import. */
function listedFolders(from, text, fileCounts) {
  const found = new Set();
  if (text.search(LISTING) === -1) return found;
  const definitions = new Map(), listed = new Set();
  for (const line of text.split("\n")) {
    if (line.length > 2000) continue;
    for (const match of line.matchAll(LISTING)) listed.add(expressionAt(line, match.index + match[0].length));
    for (const match of line.matchAll(ASSIGNMENT)) {
      const known = definitions.get(match[1]) ?? [];
      if (known.length < 4) definitions.set(match[1], [...known, expressionAt(line, match.index + match[0].length)]);
    }
  }
  for (const place of [...listed].flatMap((expression) => placesOf(expression, from, definitions))) {
    const isSure = !place.startsWith(`${SOME_ROOT}/`);
    const folder = isSure ? place : place.slice(2);
    if (!isSure && !folder.includes("/")) continue; // "src" alone can be a folder anywhere, often in a test's own project
    if ((fileCounts.get(folder) ?? 0) <= MAX_LISTED_FILES) found.add(folder); // none: its last file was deleted
  }
  return found;
}

/**
 * What scripts name in strings: { byName: Map(file name -> Map(script -> the lines with it)), byFolder: Map(folder -> scripts that
 * list it) }. That is how tests start programs, and how programs load their parts.
 */
function namedPlaces(files, readText) {
  const byName = new Map(), byFolder = new Map(), fileCounts = new Map();
  for (const folder of [...files].flatMap(foldersAbove)) fileCounts.set(folder, (fileCounts.get(folder) ?? 0) + 1);
  for (const from of files) {
    if (!SCRIPT.test(from)) continue;
    const text = readText(from);
    if (!text) continue;
    for (const folder of listedFolders(from, text, fileCounts)) byFolder.set(folder, [...(byFolder.get(folder) ?? []), from]);
    for (const line of text.split("\n")) {
      if (line.length > 2000) continue; // generated code
      for (const [, , , name] of line.matchAll(NAMED_FILE)) {
        if (!byName.has(name)) byName.set(name, new Map());
        const lines = byName.get(name);
        lines.set(from, `${lines.get(from) ?? ""}\n${line}`);
      }
    }
  }
  return { byName, byFolder };
}

/** Who uses a file: [{ path, how }], by import, by naming it or by listing its folder. Works for a file that is gone, too. */
function createUserLookup(graph, files, readText) {
  const { byName, byFolder } = namedPlaces(files, readText);
  const baseNames = new Map();
  for (const file of files) baseNames.set(posix.basename(file), (baseNames.get(posix.basename(file)) ?? 0) + 1);
  return (path) => {
    const users = new Map();
    for (const { importerPath } of graph.reverseImports.get(path) ?? []) users.set(importerPath, "import");
    if (!files.has(path)) {
      const gone = new Set([path]); // the graph no longer resolves an import of it
      for (const [importer, imports] of graph.importsByFile) {
        if (imports.some(({ target, resolved }) => !resolved && resolveLocalImport(importer, target, gone) === path)) users.set(importer, "import");
      }
    }
    const name = posix.basename(path), folder = posix.basename(posix.dirname(path));
    const isUnique = (baseNames.get(name) ?? 0) <= 1;
    for (const [from, lines] of byName.get(name) ?? []) {
      // Several files are called index.js: then the folder has to stand on the same line.
      if (from !== path && !users.has(from) && (isUnique || (folder !== "." && lines.includes(folder)))) users.set(from, "name");
    }
    for (const from of foldersAbove(path).flatMap((above) => byFolder.get(above) ?? [])) {
      if (from !== path && !users.has(from)) users.set(from, "folder");
    }
    return [...users].map(([user, how]) => ({ path: user, how }));
  };
}

/** The tests that reach one file, each with the shortest way to it: Map(test -> { distance, via, how }). */
function testsReaching(start, usersOf, isTest) {
  const seen = new Map([[start, { distance: 0, via: [start], how: null }]]);
  const found = new Map();
  for (const [path, here] of seen) { // a Map also visits what is added during the loop, so this goes level by level
    if (here.distance > 0 && isTest(path)) found.set(path, here);
    for (const user of usersOf(path)) {
      if (!seen.has(user.path)) {
        seen.set(user.path, { distance: here.distance + 1, via: [user.path, ...here.via], how: here.distance ? here.how : user.how });
      }
    }
  }
  return found;
}

const withoutTestPart = (path) => path.replace(/[.-](?:test|spec)(?=\.[^./]+$)/i, "").replace(SCRIPT, "");
const stemOf = (path) => posix.basename(withoutTestPart(path)).toLowerCase();

/** Whether a test is the one written for a file: a.test.js next to a.js, or in a test folder. */
function isMatchingTest(test, path) {
  if (!SCRIPT.test(path) || stemOf(test) !== stemOf(path)) return false;
  const [testFolder, folder] = [posix.dirname(test), posix.dirname(path)];
  return testFolder === folder || (stemOf(path) !== "index" && /(?:^|\/)(?:__tests__|tests?)(?:\/|$)/.test(testFolder));
}

/** The folder of the package a file belongs to, "" for the project itself. */
export function packageFolder(path, files) {
  for (let folder = posix.dirname(path); ; folder = posix.dirname(folder)) {
    if (folder === ".") return "";
    if (files.has(`${folder}/package.json`)) return folder;
  }
}

/**
 * entries: changed files as { status, oldPath, newPath }. files: Set of all project files. readText(path) gives text or null.
 * depth: how many steps away a test may be. Almost every test of a project reaches almost every file in the end, so a plan
 * without a limit is the whole suite; a file without a test that near gets its nearest ones.
 * Returns { targets: [{ adapter, path | packageName, cwd, reason, distance, via }], gaps: [{ reason, path? }], untested, farther }.
 * `untested` names documents and pictures that no test mentions: no reason to doubt the plan. `farther` counts tests left out.
 */
export function selectTests({ graph, files, readText, entries, depth }) {
  const targets = new Map();
  const farther = new Set();
  const gaps = [];
  const untested = [];
  const add = (key, target) => {
    const known = targets.get(key);
    if (!known || target.distance < known.distance) targets.set(key, target);
  };
  const isNodeTest = (path) => (isTestFile(path) || NODE_TEST_NAME.test(path)) && node.isRunnable(path, readText(path) ?? "");
  const nodeTests = new Set([...files].filter(isNodeTest));
  const addNode = (path, evidence) => add(path, { adapter: node.id, path, cwd: packageFolder(path, files), ...evidence });
  const usersOf = createUserLookup(graph, files, readText);
  const { workspaces, problems } = cargo.readWorkspaces({ files: [...files], readText });

  const nameOf = ({ oldPath, newPath }) => newPath ?? oldPath;
  // In one order, so that a test which reaches two changed files always names the same one.
  for (const entry of [...entries].sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : 1))) {
    const { status, oldPath, newPath } = entry;
    const shown = nameOf(entry);
    let isCovered = false;
    if (status === "deleted" && (isTestFile(oldPath) || NODE_TEST_NAME.test(oldPath))) {
      gaps.push({ reason: "test_deleted", path: oldPath });
      isCovered = true;
    }
    for (const path of new Set([newPath, oldPath].filter(Boolean))) {
      if (nodeTests.has(path)) {
        addNode(path, { reason: "edited_test", distance: 0, via: [path] });
        isCovered = true;
      }
      for (const test of nodeTests) {
        if (test === path || !isMatchingTest(test, path)) continue;
        addNode(test, { reason: "matching_test_file", distance: 0.5, via: [test, path] });
        isCovered = true;
      }
      const reaching = testsReaching(path, usersOf, (name) => nodeTests.has(name));
      const [nearest] = [...reaching.values()]; // it goes level by level, so the first one is the nearest
      for (const [test, { distance, via, how }] of reaching) {
        isCovered = true;
        if (distance > Math.max(depth, nearest.distance)) {
          farther.add(test);
          continue;
        }
        const reason = distance > 1 ? "reaches_changed_file" : REASONS[how];
        addNode(test, { reason, distance, via });
      }
      const cargoHit = cargo.packagesFor(workspaces, path);
      for (const { name, dir, reason, via } of cargoHit?.packages ?? []) {
        const { workspace } = cargoHit;
        const distance = reason === "changed_package" ? 0 : reason === "dependent_package" ? via.length - 1 : 1;
        add(`${workspace.dir}:${name}`, {
          adapter: cargo.id, packageName: name, path: dir, cwd: workspace.dir, reason, distance, via: via.length ? [...via].reverse() : [name],
        });
        isCovered = true;
      }
    }
    if (posix.basename(shown) === "package.json" || /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(shown)) {
      gaps.push({ reason: "package_changed", path: shown }); // versions of packages can break anything
    } else if (!isCovered && DOCUMENT.test(shown)) untested.push(shown);
    else if (!isCovered) gaps.push({ reason: "no_test_found", path: shown });
  }
  const isCargoUsed = [...targets.values()].some(({ adapter }) => adapter === cargo.id);
  if (isCargoUsed) for (const { path, reason } of problems) gaps.push({ reason, path });
  for (const cwd of [...new Set([...targets.values()].filter(({ adapter }) => adapter === node.id).map((target) => target.cwd))].sort()) {
    const manifest = posix.join(cwd, "package.json");
    if (!node.isPlainTestScript(testScript(readText(manifest)))) gaps.push({ reason: "custom_test_script", path: manifest });
  }
  return {
    targets: [...targets.values()].sort((a, b) => a.distance - b.distance || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    gaps, untested,
    farther: [...farther].filter((test) => !targets.has(test)).length,
  };
}

/** The test script of a package.json, or undefined. */
export function testScript(text) {
  try {
    return JSON.parse(text)?.scripts?.test;
  } catch {
    return undefined; // no package.json, or a broken one that npm could not run either
  }
}
