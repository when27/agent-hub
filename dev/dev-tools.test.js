import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRandom, damageJson, damageText, forRounds, randomJson } from "./generated-input.js";
import { findMutants, testMutants } from "./mutation-testing.js";

test("the same seed gives the same input, and damaging a value leaves the original alone", () => {
  const make = (seed) => {
    const random = createRandom(seed);
    return Array.from({ length: 50 }, () => [randomJson(random), damageText(random, "some text"), damageJson(random, { a: [1, { b: null }] })]);
  };
  assert.deepEqual(make(5), make(5));
  assert.notDeepEqual(make(5), make(6));
  const original = { list: [1, 2, { deep: true }], text: "x" };
  const before = structuredClone(original);
  let changed = 0;
  for (let seed = 0; seed < 300; seed += 1) if (JSON.stringify(damageJson(createRandom(seed), original)) !== JSON.stringify(before)) changed += 1;
  assert.deepEqual(original, before);
  assert.ok(changed > 270, `${changed} of 300 were changed`);
});

test("a failing round names the seed that repeats it", async (t) => {
  for (const name of ["FUZZ_SEED", "FUZZ_ROUNDS"]) {
    const saved = process.env[name];
    delete process.env[name];
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
  }
  const seen = [];
  const check = (random) => { const value = random.int(1000); seen.push(value); assert.ok(value % 7 !== 3, `bad ${value}`); };
  const error = await forRounds(1000, check, { seed: 11 }).then(() => undefined, (reason) => reason);
  const [, seed] = /^Repeat with FUZZ_SEED=(\d+) FUZZ_ROUNDS=1: bad \d+$/.exec(error.message);
  const failing = seen.at(-1);
  seen.length = 0;
  Object.assign(process.env, { FUZZ_SEED: seed, FUZZ_ROUNDS: "1" });
  await assert.rejects(forRounds(1000, check), new RegExp(`: bad ${failing}$`));
  assert.deepEqual(seen, [failing]);
});

test("mutants change conditions, limits, guards and waits, but not text or imports", () => {
  const titles = (source) => findMutants(source).map(({ title }) => title);
  assert.deepEqual(titles("if (a < 3) throw new Error('x');"), ["condition always true", "condition always false", "< becomes <=", "3 becomes one more", "removed: throw new Error('x');"]);
  assert.deepEqual(titles("import a from 'a';\nconst text = 'a' + b;"), []);
  assert.deepEqual(titles("const x = !(await go()) && (y ?? true);"), ["&& becomes ||", "! removed", "await removed", "?? becomes &&", "true becomes false"]);
});

function smallProject(t, code, testCode) {
  const project = mkdtempSync(join(tmpdir(), "hub-mutation-project-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "package.json"), '{"type":"module"}');
  writeFileSync(join(project, "src/age.js"), code);
  writeFileSync(join(project, "src/age.test.js"), `import assert from "node:assert/strict"; import { test } from "node:test"; import { isAdult } from "./age.js";\n${testCode}`);
  return project;
}
const mutationFolders = () => readdirSync(tmpdir()).filter((name) => /^hub-mutation-(?!project-)/.test(name));

test("a weak test lets a mutant survive, a good one catches all, and the project stays as it was", async (t) => {
  const code = "export const isAdult = (age) => age >= 18;\n";
  const before = mutationFolders();
  const weak = smallProject(t, code, 'test("adult", () => assert.equal(isAdult(40), true));');
  const run = (project) => testMutants({ project, file: "src/age.js", tests: ["src/age.test.js"] });
  assert.deepEqual(await run(weak), {
    total: 2, tested: 2, caught: 0, notLoaded: 0, survived: [{ line: 1, title: ">= becomes >" }, { line: 1, title: "18 becomes one more" }],
  });
  const good = smallProject(t, code, 'test("adult", () => assert.deepEqual([17, 18].map(isAdult), [false, true]));');
  assert.deepEqual(await run(good), { total: 2, tested: 2, caught: 2, notLoaded: 0, survived: [] });
  const twoLines = smallProject(t, `${code}export const isChild = (age) => age < 13;\n`, 'test("adult", () => assert.equal(isAdult(40), true));');
  const { total, survived } = await testMutants({ project: twoLines, file: "src/age.js", tests: ["src/age.test.js"], lines: [2, 2] });
  assert.deepEqual([total, survived.map(({ line }) => line)], [2, [2, 2]], "only the chosen lines");
  assert.equal(readFileSync(join(weak, "src/age.js"), "utf8"), code);
  assert.deepEqual(mutationFolders(), before, "no copy is left behind");
});

test("a mutant that never ends counts as caught", async (t) => {
  const code = "export const isAdult = (age) => { const years = []; while (years.length !== age) years.push(age); return years.length > 17; };\n";
  assert.ok(findMutants(code).some(({ title }) => title === "removed: years.push(age);"), "without this call the loop never ends");
  const project = smallProject(t, code, 'test("adult", () => assert.deepEqual([17, 18].map(isAdult), [false, true]));');
  const { caught, survived } = await testMutants({ project, file: "src/age.js", tests: ["src/age.test.js"], jobs: 2, timeoutMs: 1500 });
  assert.deepEqual([caught, survived], [4, []]);
});

test("files that could touch something real are refused, and so are tests that already fail", async (t) => {
  const run = (project) => testMutants({ project, file: "src/age.js", tests: ["src/age.test.js"] });
  for (const code of ['import { spawn } from "node:child_process";', 'import { rmSync } from "node:fs"; rmSync("x");']) {
    await assert.rejects(run(smallProject(t, code, "")), /could damage real files/);
  }
  const failing = smallProject(t, "export const isAdult = (age) => age > 1;", 'test("child", () => assert.equal(isAdult(5), false));');
  await assert.rejects(run(failing), /^Error: The tests fail without any change: child\.$/);
});
