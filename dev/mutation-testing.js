// Mutation testing: breaks one source file in small ways and checks that its tests notice.
// It works on copies of the project in a temporary folder and never changes the project itself.
import { spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import ts from "typescript";
import { createRandom } from "./generated-input.js";

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COPIED = ["src", "bin", "dev", "agy", "dsh", "skills", "docs", "examples", "package.json", "agents.config.json"];
const USAGE = "Usage: npm run test:mutation -- src/FILE.js [TEST.js...] [--lines 10-40] [--max 60] [--jobs 2] [--seed 1]";

// A mutant can lose the check that kept it away from real files, programs or computers.
const SIDE_EFFECTS = /node:child_process|cross-spawn|\b(?:rm|rmdir|unlink|rename|cp)(?:Sync)?\(/;

const SWAPS = new Map(Object.entries({
  "===": "!==", "!==": "===", "<": "<=", "<=": "<", ">": ">=", ">=": ">", "&&": "||", "||": "&&", "??": "&&", "+": "-", "-": "+", "*": "/",
}));

/** All small changes to a source text: `{ start, end, text, line, title }`. */
export function findMutants(source) {
  const file = ts.createSourceFile("source.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const mutants = [];
  const add = (node, text, title, start = node.getStart(file), end = node.end) => {
    mutants.push({ start, end, text, line: file.getLineAndCharacterOfPosition(start).line + 1, title });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.getText(file);
      const isText = operator === "+" && [node.left, node.right].some((side) => /^["'`]/.test(side.getText(file)));
      // Brackets, because && and ?? must not stand side by side without them.
      if (SWAPS.has(operator) && !isText) {
        const swapped = SWAPS.get(operator);
        add(node, `((${node.left.getText(file)}) ${swapped} (${node.right.getText(file)}))`, `${operator} becomes ${swapped}`);
      }
    } else if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      add(node, `(${node.operand.getText(file)})`, "! removed");
    } else if (ts.isIfStatement(node)) {
      add(node.expression, "true", "condition always true");
      add(node.expression, "false", "condition always false");
    } else if (ts.isConditionalExpression(node)) {
      add(node, `(${node.whenTrue.getText(file)})`, "always the first choice");
      add(node, `(${node.whenFalse.getText(file)})`, "always the second choice");
    } else if (ts.isNumericLiteral(node) && !ts.isPropertyAssignment(node.parent.parent ?? node)) {
      add(node, `(${node.text} + 1)`, `${node.getText(file)} becomes one more`);
    } else if (node.kind === ts.SyntaxKind.TrueKeyword) add(node, "false", "true becomes false");
    else if (node.kind === ts.SyntaxKind.FalseKeyword) add(node, "true", "false becomes true");
    else if (ts.isAwaitExpression(node)) add(node, `(${node.expression.getText(file)})`, "await removed");
    else if (ts.isThrowStatement(node) || (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression))) {
      add(node, ";", `removed: ${node.getText(file).replace(/\s+/g, " ").slice(0, 60)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return mutants.filter(({ start, end, text }) => source.slice(start, end) !== text);
}

/** Runs the tests in a copy. `failed` holds the names of failed tests, without the entry for a file that did not load. */
function runTests(copy, tests, isolation, timeoutMs) {
  const home = join(copy, ".home");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, AGENT_HUB_WINDOW: "0", FUZZ_SEED: "", FUZZ_ROUNDS: "" };
  delete env.NoDefaultCurrentDirectoryInExePath;
  delete env.NODE_TEST_CONTEXT;
  const options = ["--test", `--test-isolation=${isolation}`, "--test-reporter=tap", `--test-timeout=${timeoutMs}`];
  // A file, because a sandbox may refuse child processes with pipes.
  const outputPath = join(copy, ".output.txt");
  const output = openSync(outputPath, "w");
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [...options, ...tests], { cwd: copy, env, stdio: ["ignore", output, "ignore"] });
    // An endless loop in a mutant also stops the timer of the test runner.
    // Only Windows then reports no exit code: elsewhere the test runner still ends itself with one.
    let isStopped = false;
    const timer = setTimeout(() => { isStopped = true; child.kill(); }, timeoutMs + 1000);
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      const names = [...readFileSync(outputPath, "utf8").matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((match) => match[1].trim());
      done({ code, isStopped: isStopped || code === null, failed: names.filter((name) => !name.endsWith(".test.js")) });
    });
  }).finally(() => closeSync(output));
}

function makeCopy(project, base, index) {
  const copy = join(base, String(index));
  for (const name of COPIED) {
    if (existsSync(join(project, name))) cpSync(join(project, name), join(copy, name), { recursive: true });
  }
  return copy;
}

/** Makes the packages available to all copies in `base`: with one link or, where a sandbox refuses links, as a copy. */
function addPackages(project, base) {
  const [source, target] = [project, base].map((folder) => join(folder, "node_modules"));
  if (!existsSync(source)) return;
  try {
    symlinkSync(source, target, "junction");
  } catch {
    // Without onnxruntime-node: it is most of the size, and tests use a fake model.
    cpSync(source, target, { recursive: true, filter: (path) => !path.endsWith("onnxruntime-node") });
  }
}

/** Deletes all copies. The link goes first, so that nothing can follow it into the real packages. */
function removeCopies(base) {
  const packages = join(base, "node_modules");
  if (lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(packages);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/**
 * Tests `file` with `tests` (paths inside the project). `lines` limits it to `[first, last]`, for
 * example the changed ones. Returns `{ total, tested, caught, notLoaded, survived }`.
 */
export async function testMutants({ project = PROJECT, file, tests, lines = [1, Infinity], max = 60, jobs = 2, seed = 1, timeoutMs: givenTimeoutMs }) {
  const source = readFileSync(join(project, file), "utf8");
  if (SIDE_EFFECTS.test(source)) {
    throw new Error(`${file} starts programs or deletes, moves or copies files. A mutant of it could damage real files, so it is not tested here.`);
  }
  const mutants = findMutants(source).filter(({ line }) => line >= lines[0] && line <= lines[1]);
  const random = createRandom(seed);
  const chosen = [...mutants];
  while (chosen.length > max) chosen.splice(random.int(chosen.length), 1);
  const result = { total: mutants.length, tested: chosen.length, caught: 0, notLoaded: 0, survived: [] };

  const survivors = new Set();
  const base = mkdtempSync(join(tmpdir(), "hub-mutation-"));
  const copies = [];
  try {
    addPackages(project, base);
    for (let index = 0; index < Math.max(1, Math.min(jobs, chosen.length)); index += 1) copies.push(makeCopy(project, base, index));
    let isolation = "process";
    let startedAt = performance.now();
    let unchanged = await runTests(copies[0], tests, isolation, 120_000);
    if (unchanged.code !== 0 && !unchanged.failed.length) {
      // The files did not even start, as in a sandbox without child processes: run them in one process.
      isolation = "none";
      startedAt = performance.now();
      unchanged = await runTests(copies[0], tests, isolation, 120_000);
    }
    if (unchanged.code !== 0) throw new Error(`The tests fail without any change: ${unchanged.failed.join(", ") || "a test file did not load"}.`);
    const timeoutMs = givenTimeoutMs ?? Math.round(10_000 + (performance.now() - startedAt) * 5);
    await Promise.all(copies.map(async (copy) => {
      for (let mutant; (mutant = chosen.shift());) {
        writeFileSync(join(copy, file), source.slice(0, mutant.start) + mutant.text + source.slice(mutant.end));
        const { code, isStopped, failed } = await runTests(copy, tests, isolation, timeoutMs);
        if (code === 0) survivors.add(mutant);
        else if (failed.length || isStopped) result.caught += 1;
        else result.notLoaded += 1;
      }
    }));
  } finally {
    removeCopies(base);
  }
  // In the order of the source: the copies finish in any order.
  result.survived = mutants.filter((mutant) => survivors.has(mutant)).map(({ line, title }) => ({ line, title }));
  return result;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { lines: { type: "string" }, max: { type: "string" }, jobs: { type: "string" }, seed: { type: "string" } },
  });
  const { lines, ...counts } = values;
  const range = lines?.split("-").map(Number);
  const numbers = Object.entries(counts).map(([name, text]) => [name, Number(text)]);
  if (range && (range.length !== 2 || !(range[0] >= 1) || !(range[1] >= range[0]))) throw new Error(USAGE);
  if (!positionals.length || numbers.some(([, value]) => !Number.isInteger(value) || value < 1)) throw new Error(USAGE);
  const [file, ...tests] = positionals.map((path) => relative(PROJECT, resolve(path)).split(sep).join("/"));
  if (file.startsWith("..") || !file.endsWith(".js") || file.endsWith(".test.js")) throw new Error(USAGE);
  const result = await testMutants({ file, tests: tests.length ? tests : [file.replace(/\.js$/, ".test.js")], lines: range, ...Object.fromEntries(numbers) });
  for (const { line, title } of result.survived) console.log(`survived ${file}:${line} ${title}`);
  console.log(`${result.tested} of ${result.total} mutants tested: ${result.caught} caught, ${result.survived.length} survived, ${result.notLoaded} did not load`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
