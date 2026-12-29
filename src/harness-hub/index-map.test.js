import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { createRandom } from "../../dev/generated-input.js";
import { GROUP_COUNT, MAP_RADIUS, NEAR_COUNT, buildMap, bundleLines, groupFiles } from "./index-map.js";

/** Numbers from 0 to 1, the same ones for the same seed. */
function fractions(seed) {
  const random = createRandom(seed);
  return () => random.int(2 ** 30) / 2 ** 30;
}

function seededVectors(count, dim, seed) {
  const random = fractions(seed);
  return Float32Array.from({ length: count * dim }, () => random() * 2 - 1);
}

function clustersFrom(seed) {
  const random = fractions(seed);
  const dim = 16;
  const clusterCount = 4;
  const perCluster = 30;
  const centers = Array.from({ length: clusterCount }, () => Array.from({ length: dim }, () => random() * 4 - 2));
  const values = new Float32Array(clusterCount * perCluster * dim);
  const labels = [];
  let at = 0;
  for (let cluster = 0; cluster < clusterCount; cluster += 1) {
    for (let n = 0; n < perCluster; n += 1) {
      labels.push(cluster);
      for (let k = 0; k < dim; k += 1) values[at++] = centers[cluster][k] + (random() - 0.5) * 0.2;
    }
  }
  return { values, labels, dim, count: labels.length };
}

function nearClusterShare(map, labels) {
  let same = 0;
  let total = 0;
  for (let i = 0; i < labels.length; i += 1) {
    for (let k = 0; k < map.nearCount; k += 1) {
      total += 1;
      if (labels[map.near[i * map.nearCount + k]] === labels[i]) same += 1;
    }
  }
  return same / total;
}

function mapDistance(places, i, j) {
  let sum = 0;
  for (let axis = 0; axis < 3; axis += 1) sum += (places[i * 3 + axis] - places[j * 3 + axis]) ** 2;
  return Math.sqrt(sum);
}

function groupFilesInWorker(paths, counts, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      import { parentPort, workerData } from "node:worker_threads";
      const { groupFiles } = await import(workerData.moduleUrl);
      parentPort.postMessage(groupFiles(workerData.paths, workerData.counts));
    `, {
      eval: true,
      workerData: { moduleUrl: new URL("./index-map.js", import.meta.url).href, paths, counts },
    });
    let done = false;
    const finish = (settle, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate().finally(() => settle(value));
    };
    const timer = setTimeout(() => finish(reject, new Error("groupFiles did not finish")), timeoutMs);
    worker.once("message", (value) => finish(resolve, value));
    worker.once("error", (error) => finish(reject, error));
    worker.once("exit", (code) => {
      if (code !== 0) finish(reject, new Error(`worker stopped with code ${code}`));
    });
  });
}

test("buildMap gives finite whole places and valid near lists in edge cases", () => {
  const cases = [
    { name: "no pieces", count: 0, dim: 4, vectors: new Float32Array(0) },
    { name: "one piece", count: 1, dim: 4, vectors: Float32Array.from([1, 2, 3, 4]) },
    { name: "two identical pieces", count: 2, dim: 4, vectors: Float32Array.from([1, 2, 3, 4, 1, 2, 3, 4]) },
    { name: "three zero pieces", count: 3, dim: 4, vectors: new Float32Array(12) },
    { name: "dimension below 32", count: 4, dim: 5, vectors: seededVectors(4, 5, 11) },
    { name: "dimension above 32", count: 4, dim: 40, vectors: seededVectors(4, 40, 12) },
  ];
  for (const { name, count, dim, vectors } of cases) {
    const map = buildMap(vectors, count, dim);
    assert.equal(map.places.length, count * 3, name);
    assert.ok(map.places.every(Number.isFinite), name);
    assert.ok(map.places.every(Number.isInteger), name);
    assert.ok(map.places.every((value) => Math.abs(value) <= MAP_RADIUS * 2), name);
    if (count < 2) {
      assert.equal(map.nearCount, 0, name);
      assert.deepEqual(map.near, [], name);
      continue;
    }
    assert.equal(map.nearCount, Math.min(NEAR_COUNT, count - 1), name);
    assert.equal(map.near.length, count * map.nearCount, name);
    for (let piece = 0; piece < count; piece += 1) {
      const near = map.near.slice(piece * map.nearCount, (piece + 1) * map.nearCount);
      assert.equal(near.includes(piece), false, `${name}: piece ${piece} names itself`);
      assert.equal(new Set(near).size, near.length, `${name}: piece ${piece} repeats a neighbour`);
      assert.ok(near.every((id) => Number.isInteger(id) && id >= 0 && id < count), name);
    }
  }
});

test("buildMap gives the same answer for the same input", () => {
  const vectors = seededVectors(12, 8, 21);
  const original = vectors.slice();
  const first = buildMap(vectors, 12, 8);
  const second = buildMap(vectors, 12, 8);
  assert.deepEqual(second, first);
  assert.deepEqual(vectors, original);
});

test("buildMap keeps clear clusters together on the map and when pieces are shuffled", () => {
  const { values, labels, dim, count } = clustersFrom(42);
  const map = buildMap(values, count, dim);
  assert.equal(map.nearCount, NEAR_COUNT);
  const share = nearClusterShare(map, labels);
  assert.ok(share >= 0.95, `same-cluster share ${share}`);

  let within = 0;
  let withinPairs = 0;
  let between = 0;
  let betweenPairs = 0;
  let nearestSame = 0;
  for (let i = 0; i < count; i += 1) {
    let closestSame = Infinity;
    let closestOther = Infinity;
    for (let j = 0; j < count; j += 1) {
      if (i === j) continue;
      const distance = mapDistance(map.places, i, j);
      if (labels[i] === labels[j]) closestSame = Math.min(closestSame, distance);
      else closestOther = Math.min(closestOther, distance);
      if (j > i) {
        if (labels[i] === labels[j]) {
          within += distance;
          withinPairs += 1;
        } else {
          between += distance;
          betweenPairs += 1;
        }
      }
    }
    if (closestSame < closestOther) nearestSame += 1;
  }
  assert.ok(within / withinPairs * 2 < between / betweenPairs, "within-cluster points lie closer on the map");
  assert.ok(nearestSame / count >= 0.95, "most points have a same-cluster nearest neighbour");

  const order = labels.map((_, index) => index);
  const shuffle = fractions(7);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(shuffle() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const shuffledValues = new Float32Array(count * dim);
  const shuffledLabels = new Array(count);
  order.forEach((oldIndex, newIndex) => {
    shuffledLabels[newIndex] = labels[oldIndex];
    shuffledValues.set(values.subarray(oldIndex * dim, (oldIndex + 1) * dim), newIndex * dim);
  });
  const shuffledMap = buildMap(shuffledValues, count, dim);
  const shuffledShare = nearClusterShare(shuffledMap, shuffledLabels);
  assert.ok(shuffledShare >= 0.95, `same-cluster share after shuffling ${shuffledShare}`);
});

test("buildMap near matches an exhaustive search on a seeded set", () => {
  const count = 20;
  const dim = 12;
  const vectors = seededVectors(count, dim, 123);
  const map = buildMap(vectors, count, dim);
  let matched = 0;
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const distances = [];
    for (let j = 0; j < count; j += 1) {
      if (i === j) continue;
      let far = 0;
      for (let k = 0; k < dim; k += 1) far += (vectors[i * dim + k] - vectors[j * dim + k]) ** 2;
      distances.push({ id: j, far });
    }
    distances.sort((left, right) => left.far - right.far || left.id - right.id);
    const expected = new Set(distances.slice(0, map.nearCount).map(({ id }) => id));
    for (let k = 0; k < map.nearCount; k += 1) {
      total += 1;
      if (expected.has(map.near[i * map.nearCount + k])) matched += 1;
    }
  }
  assert.ok(total > 0);
  assert.ok(matched / total >= 0.9, `matched ${matched} of ${total}`);
});

test("groupFiles names files at the top and splits one large folder", () => {
  const top = groupFiles(["README.md", "src/a.js", "src/b.js"], [1, 1, 1]);
  assert.deepEqual(top.groups, [
    { name: "src", count: 2, group: 0 },
    { name: "Files at the top", count: 1, group: 1 },
  ]);
  assert.deepEqual(top.groupOfFile, [1, 0, 0]);

  const split = groupFiles(
    ["src/a.js", "src/sub/b.js", "src/sub/c.js", "src/sub/d.js", "other/e.js"],
    [1, 1, 1, 1, 1],
  );
  assert.deepEqual(split.groups, [
    { name: "src/sub", count: 3, group: 0 },
    { name: "other", count: 1, group: 1 },
    { name: "src", count: 1, group: 2 },
  ]);
  assert.deepEqual(split.groupOfFile, [2, 0, 0, 0, 1]);
});

test("groupFiles puts folders beyond GROUP_COUNT into Everything else", () => {
  const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const paths = names.map((name) => `${name}/file.js`);
  const counts = names.map((_, index) => index + 1);
  const result = groupFiles(paths, counts);
  assert.deepEqual(result.groups, [
    { name: "h", count: 8, group: 0 },
    { name: "g", count: 7, group: 1 },
    { name: "f", count: 6, group: 2 },
    { name: "e", count: 5, group: 3 },
    { name: "d", count: 4, group: 4 },
    { name: "c", count: 3, group: 5 },
    { name: "Everything else", count: 3, group: GROUP_COUNT },
  ]);
  assert.equal(result.groups.at(-1).group, GROUP_COUNT);
  assert.equal(
    result.groups.reduce((sum, { count }) => sum + count, 0),
    counts.reduce((sum, count) => sum + count, 0),
  );
  const existing = new Set(result.groups.map(({ group }) => group));
  assert.equal(result.groupOfFile.length, paths.length);
  assert.ok(result.groupOfFile.every((group) => existing.has(group)));
  assert.deepEqual(result.groupOfFile, [6, 6, 5, 4, 3, 2, 1, 0]);
});

test("groupFiles finishes on a path with an empty folder", async () => {
  const result = await groupFilesInWorker(["src//nested/file.js"], [1]);
  assert.deepEqual(result, {
    groups: [{ name: "src", count: 1, group: 0 }],
    groupOfFile: [0],
  });
});

test("bundleLines gives every piece a strand of its folder that ends in the middle of its pieces", () => {
  for (const [count, spread] of [[0, 0], [1, 900], [7, 0], [40, 1000], [2000, 1000]]) {
    const random = fractions(count + 1);
    const places = Array.from({ length: count * 3 }, () => Math.round((random() * 2 - 1) * spread));
    const groups = Array.from({ length: count }, () => Math.floor(random() ** 2 * GROUP_COUNT));
    const lines = bundleLines(places, groups);
    const { strand, strands } = lines;
    const label = `${count} pieces`;
    assert.equal(strand.length, count, label);
    assert.equal(strands.via.length, strands.group.length * 3, label);
    assert.ok([...strands.via, ...strands.end].every((value) => Number.isInteger(value) && Math.abs(value) <= spread), label);
    strand.forEach((number, piece) => assert.equal(strands.group[number], groups[piece], label));
    const middles = strands.group.flatMap((_, number) => {
      const own = groups.keys().filter((piece) => strand[piece] === number).toArray();
      return [0, 1, 2].map((axis) => Math.round(own.reduce((sum, piece) => sum + places[piece * 3 + axis], 0) / own.length));
    });
    assert.deepEqual(strands.end.map((value) => value + 0), middles.map((value) => value + 0), label);
    assert.deepEqual(bundleLines(places, groups), lines, `${label}, a second time`);
    if (count === 2000) assert.ok(strands.group.length > count / 32 && strands.group.length < count / 8, `${strands.group.length} strands`);
  }
});

test("pieces that lie far apart never share a strand", () => {
  const random = fractions(5);
  const corners = [-900, 900].flatMap((x) => [-900, 900].flatMap((y) => [-900, 900].map((z) => [x, y, z])));
  const cornerOf = Array.from({ length: 160 }, () => Math.floor(random() * corners.length));
  const places = cornerOf.flatMap((corner) => corners[corner].map((value) => value + Math.round(random() * 60)));
  const { strand } = bundleLines(places, cornerOf.map(() => 0));
  const cornersOf = Map.groupBy(cornerOf.keys(), (piece) => strand[piece]).values().map((pieces) => new Set(pieces.map((piece) => cornerOf[piece])).size);
  assert.ok(cornersOf.every((count) => count === 1));
});
