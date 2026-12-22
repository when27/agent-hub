// Repeatable generated input for fuzz and property tests. FUZZ_ROUNDS and FUZZ_SEED choose other runs.

/** Random choices from a seed (mulberry32). */
export function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (count) => Math.floor(next() * count);
  return { int, chance: (share) => next() < share, pick: (list) => list[int(list.length)] };
}

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number.`);
  return value;
}

/** Runs `check(random, round)` many times and returns how often. A failure names the seed that repeats exactly that round. */
export async function forRounds(rounds, check, { seed = 20261221 } = {}) {
  const firstSeed = numberFromEnv("FUZZ_SEED", seed);
  const count = numberFromEnv("FUZZ_ROUNDS", rounds);
  for (let round = 0; round < count; round += 1) {
    try {
      await check(createRandom(firstSeed + round), round);
    } catch (error) {
      throw new Error(`Repeat with FUZZ_SEED=${firstSeed + round} FUZZ_ROUNDS=1: ${error?.message ?? error}`, { cause: error });
    }
  }
  return count;
}

const ODD_TEXT = ["", " ", "\0", "\r\n", "\u202e", "\ud800", "é", "日本", "😀", "__proto__", "../..", "C:\\", "%00", "null", "-1", "1e999", "\"", "`", "{", "["];

/** The text with one to three pieces cut, repeated, swapped, replaced or added. */
export function damageText(random, text) {
  let result = text;
  for (let step = random.int(3); step >= 0; step -= 1) {
    const start = random.int(result.length + 1);
    const end = Math.min(result.length, start + random.int(12));
    const piece = result.slice(start, end);
    const change = random.pick([
      () => "", () => piece + piece, () => [...piece].reverse().join(""), () => random.pick(ODD_TEXT),
      () => piece + random.pick(ODD_TEXT), () => String.fromCharCode(random.int(0x250)) + piece.slice(1),
    ]);
    result = random.chance(0.05) ? result.slice(0, start) : result.slice(0, start) + change() + result.slice(end);
  }
  return result;
}

/** Any JSON value: mostly small, sometimes nested. */
export function randomJson(random, depth = 3) {
  const simple = [null, true, false, 0, -1, 0.5, 1e21, Number.MAX_SAFE_INTEGER, "x".repeat(300), ...ODD_TEXT];
  if (depth === 0 || random.chance(0.6)) return random.pick(simple);
  const items = Array.from({ length: random.int(4) }, () => randomJson(random, depth - 1));
  return random.chance(0.5) ? items : JSON.parse(`{${items.map((item) => `${JSON.stringify(random.pick(ODD_TEXT))}:${JSON.stringify(item)}`)}}`);
}

/** A copy of a JSON value in which one value was replaced, removed, added or renamed. The input stays unchanged. */
export function damageJson(random, value) {
  const root = { value: structuredClone(value) };
  const places = [];
  const visit = (parent) => {
    for (const key of Object.keys(parent)) {
      places.push([parent, key]);
      if (parent[key] !== null && typeof parent[key] === "object") visit(parent[key]);
    }
  };
  visit(root);
  const [parent, key] = random.pick(places);
  const isRoot = parent === root;
  const put = (name, item) => Object.defineProperty(parent, name, { value: item, enumerable: true, configurable: true, writable: true });
  const change = random.int(isRoot ? 1 : 4);
  if (change === 0) put(key, randomJson(random));
  else if (Array.isArray(parent)) {
    if (change === 1) parent.splice(Number(key), 1);
    else parent.splice(Number(key), 0, change === 2 ? randomJson(random) : structuredClone(parent[key]));
  } else {
    if (change === 2) put(random.pick(ODD_TEXT), randomJson(random));
    else {
      if (change === 3) put(damageText(random, key), parent[key]);
      delete parent[key];
    }
  }
  return root.value;
}
