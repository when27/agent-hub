import test from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { forRounds, damageJson, randomJson } from "../../../../dev/generated-input.js";
import { formatSettings, mergeSettings } from "./merge.js";

const differentFrom = (values, make) => {
  for (let tries = 0; tries < 20; tries += 1) {
    const next = make();
    if (values.every((value) => !isDeepStrictEqual(next, value))) return next;
  }
  return ["changed"];
};

/** Arrays, null and primitives are joined as one value; plain objects are joined key by key. */
const atomicValue = (random) => {
  const value = randomJson(random);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? [value] : value;
};

test("a value the user changed always wins and an untouched value follows the new version", async () => {
  await forRounds(1500, (random, round) => {
    const baseValue = randomJson(random);
    const userValue = differentFrom([baseValue], () => atomicValue(random));
    const newValue = differentFrom([baseValue, userValue], () => atomicValue(random));
    const other = randomJson(random);
    const base = { nested: { value: baseValue, other } };
    const mine = { nested: { value: userValue, other } };
    const theirs = { nested: { value: newValue, other } };
    const hint = `round ${round}: ${JSON.stringify([base, mine, theirs])}`;
    const bothChanged = mergeSettings(base, mine, theirs);
    assert.deepEqual(bothChanged.value.nested.value, userValue, hint);
    assert.deepEqual(bothChanged.taken, [], hint);
    assert.deepEqual(bothChanged.conflicts, ["nested.value"], hint);
    assert.deepEqual(mergeSettings(base, mine, base), { value: mine, taken: [], conflicts: [] }, hint);
    const fromNew = mergeSettings(base, base, theirs);
    assert.deepEqual(fromNew.value, theirs, hint);
    assert.deepEqual(fromNew.conflicts, [], hint);
  });
});

test("joining damaged copies of arbitrary JSON keeps inputs, round-trips and is idempotent", async () => {
  await forRounds(1500, (random, round) => {
    const base = randomJson(random);
    const mine = damageJson(random, base);
    const theirs = damageJson(random, base);
    const snapshot = JSON.stringify([base, mine, theirs]);
    const hint = `round ${round}: ${snapshot}`;
    const result = mergeSettings(base, mine, theirs);
    assert.equal(JSON.stringify([base, mine, theirs]), snapshot, hint);
    assert.deepEqual(mergeSettings(base, base, theirs).value, theirs, hint);
    assert.deepEqual(mergeSettings(base, mine, base), { value: mine, taken: [], conflicts: [] }, hint);
    assert.deepEqual(JSON.parse(formatSettings(result.value)), result.value, hint);
    assert.deepEqual(mergeSettings(base, result.value, theirs).value, result.value, hint);
    assert.deepEqual(mergeSettings(theirs, result.value, theirs).value, result.value, hint);
    for (const path of result.taken) assert.ok(!result.conflicts.includes(path), hint);
  });
});

test("settings added by the user are kept, even under names like __proto__ and constructor", async () => {
  const names = ["added", "__proto__", "constructor", "prototype", "x y", "é", "", "a.b"];
  await forRounds(1500, (random, round) => {
    const base = { a: randomJson(random), b: randomJson(random), c: randomJson(random) };
    const name = random.pick(names);
    const added = randomJson(random);
    const mine = Object.fromEntries([...Object.entries(base), [name, added]]);
    const theirs = { ...base, a: differentFrom([base.a], () => atomicValue(random)), fresh: randomJson(random) };
    const snapshot = JSON.stringify([base, mine, theirs]);
    const hint = `round ${round}: ${snapshot}`;
    const before = Object.getOwnPropertyNames(Object.prototype).sort();
    const { value, conflicts } = mergeSettings(base, mine, theirs);
    assert.equal(JSON.stringify([base, mine, theirs]), snapshot, hint);
    assert.equal(Object.hasOwn(value, name), true, hint);
    assert.deepEqual(Object.getOwnPropertyDescriptor(value, name).value, added, hint);
    assert.deepEqual(value.a, theirs.a, hint);
    assert.deepEqual(value.b, base.b, hint);
    assert.deepEqual(value.c, base.c, hint);
    assert.deepEqual(value.fresh, theirs.fresh, hint);
    assert.deepEqual(conflicts, [], hint);
    assert.equal(Object.getPrototypeOf(value), Object.prototype, hint);
    assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before, hint);
    const reparsed = JSON.parse(formatSettings(value));
    assert.deepEqual(Object.getOwnPropertyDescriptor(reparsed, name).value, added, hint);
    assert.equal(Object.getPrototypeOf(reparsed), Object.prototype, hint);
    assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before, hint);
  });
});
