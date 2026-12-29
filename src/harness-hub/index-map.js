// The map of an index: a place in space for every piece of text, so that pieces with a similar meaning lie close together.
// Straight projection (PCA) alone keeps few neighbours of 384 dimensions together, so it only gives the starting places.
// Then neighbours pull each other closer and everything else is pushed apart, as in UMAP. Numbers in, numbers out: the
// same vectors always give the same map.

const START_DIMS = 32;
const SAMPLE = 2000;
const TURNS = 15;
const CANDIDATES = 48;
const NEIGHBOURS = 12;
const ROUNDS = 100;
const PUSHES = 4;
const LONGEST_STEP = 4;
const START_RADIUS = 10;

/** How many of the closest pieces the map names for each piece. */
export const NEAR_COUNT = 5;
/** A place is a whole number. This one is the edge of the map; a few pieces lie outside. */
export const MAP_RADIUS = 1000;
const FARTHEST = 1.2;

/** The hub's own small generator (mulberry32), because Math.random() can't be given a start. */
function makeRandom(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function dot(left, right) {
  let sum = 0;
  for (let i = 0; i < left.length; i++) sum += left[i] * right[i];
  return sum;
}

/** Makes the rows stand at right angles with length 1. A row that adds no direction of its own becomes zero. */
function straighten(rows) {
  rows.forEach((row, index) => {
    for (const other of rows.slice(0, index)) {
      const share = dot(row, other);
      for (let i = 0; i < row.length; i++) row[i] -= share * other[i];
    }
    const length = Math.sqrt(dot(row, row));
    for (let i = 0; i < row.length; i++) row[i] = length > 1e-9 ? row[i] / length : 0;
  });
}

function subtractMean(vectors, count, dim) {
  const mean = new Float64Array(dim);
  for (let i = 0; i < vectors.length; i++) mean[i % dim] += vectors[i] / count;
  return vectors.map((value, i) => value - mean[i % dim]);
}

/** The `size` directions in which the vectors differ most, from an even sample of them. */
function mainDirections(centred, count, dim, size, random) {
  const spread = new Float64Array(dim * dim);
  const sample = Math.min(count, SAMPLE);
  for (let s = 0; s < sample; s++) {
    const at = Math.floor((s * count) / sample) * dim;
    for (let a = 0; a < dim; a++) {
      const value = centred[at + a];
      for (let b = a; b < dim; b++) spread[a * dim + b] += value * centred[at + b];
    }
  }
  for (let a = 0; a < dim; a++) for (let b = 0; b < a; b++) spread[a * dim + b] = spread[b * dim + a];

  let directions = Array.from({ length: size }, () => Float64Array.from({ length: dim }, () => random() - 0.5));
  straighten(directions);
  for (let turn = 0; turn < TURNS; turn++) {
    directions = directions.map((direction) => Float64Array.from(direction, (_, a) => dot(spread.subarray(a * dim, (a + 1) * dim), direction)));
    straighten(directions);
  }
  return directions;
}

function project(centred, count, dim, directions) {
  const size = directions.length;
  const out = new Float32Array(count * size);
  for (let i = 0; i < count; i++) {
    const vector = centred.subarray(i * dim, (i + 1) * dim);
    for (let k = 0; k < size; k++) out[i * size + k] = dot(vector, directions[k]);
  }
  return out;
}

function distance(points, size, i, j) {
  let sum = 0;
  for (let k = 0; k < size; k++) sum += (points[i * size + k] - points[j * size + k]) ** 2;
  return sum;
}

/** The nearest `width` others of each point, compared in few dimensions, nearest first. */
function findCandidates(points, count, size, width) {
  const ids = new Int32Array(count * width);
  const distances = new Float32Array(count * width).fill(Infinity);
  const put = (i, j, far) => {
    const first = i * width;
    let at = first + width - 1;
    if (far >= distances[at]) return;
    for (; at > first && distances[at - 1] > far; at--) {
      distances[at] = distances[at - 1];
      ids[at] = ids[at - 1];
    }
    distances[at] = far;
    ids[at] = j;
  };
  const early = Math.min(8, size); // the first dimensions differ most, and are often enough to say no
  for (let i = 0; i < count; i++) {
    const a = i * size;
    const lastOfI = i * width + width - 1;
    for (let j = i + 1; j < count; j++) {
      const b = j * size;
      let far = 0;
      for (let k = 0; k < early; k++) {
        const gap = points[a + k] - points[b + k];
        far += gap * gap;
      }
      if (far >= distances[lastOfI] && far >= distances[j * width + width - 1]) continue;
      for (let k = early; k < size; k++) {
        const gap = points[a + k] - points[b + k];
        far += gap * gap;
      }
      put(i, j, far);
      put(j, i, far);
    }
  }
  return ids;
}

/** The nearest `width` others of each point by the whole vectors, nearest first, with how strongly each one pulls. */
function findNeighbours(centred, count, dim, points, size, width) {
  const candidateWidth = Math.min(CANDIDATES, count - 1);
  const candidates = findCandidates(points, count, size, candidateWidth);
  const ids = new Int32Array(count * width);
  const pulls = new Float32Array(count * width);
  for (let i = 0; i < count; i++) {
    const near = Array.from(candidates.subarray(i * candidateWidth, (i + 1) * candidateWidth), (id) => ({ id, far: Math.sqrt(distance(centred, dim, i, id)) }))
      .sort((left, right) => left.far - right.far || left.id - right.id)
      .slice(0, width);
    const nearest = near[0].far;
    const usual = near.reduce((sum, { far }) => sum + far - nearest, 0) / width;
    near.forEach(({ id, far }, k) => {
      ids[i * width + k] = id;
      pulls[i * width + k] = usual > 0 ? Math.exp((nearest - far) / usual) : 1;
    });
  }
  return { ids, pulls };
}

/** `force` for two points whose distance squared is `far`, but never a step longer than LONGEST_STEP. */
const limitForce = (force, far) => (force * force * far > LONGEST_STEP ** 2 ? (Math.sign(force) * LONGEST_STEP) / Math.sqrt(far) : force);

/** Moves `places` (three numbers for each point) until neighbours lie together. */
function arrange(places, count, { ids, pulls }, width, random) {
  for (let round = 0; round < ROUNDS; round++) {
    const pace = 1 - round / ROUNDS;
    for (let i = 0; i < count; i++) {
      const a = i * 3;
      for (let k = 0; k < width; k++) {
        if (random() > pulls[i * width + k]) continue;
        const b = ids[i * width + k] * 3;
        let x = places[a] - places[b];
        let y = places[a + 1] - places[b + 1];
        let z = places[a + 2] - places[b + 2];
        let far = x * x + y * y + z * z;
        const pull = limitForce((-2 * pace) / (1 + far), far);
        places[a] += x * pull;
        places[a + 1] += y * pull;
        places[a + 2] += z * pull;
        places[b] -= x * pull;
        places[b + 1] -= y * pull;
        places[b + 2] -= z * pull;
        for (let push = 0; push < PUSHES; push++) {
          const c = Math.floor(random() * count) * 3;
          if (c === a) continue;
          x = places[a] - places[c];
          y = places[a + 1] - places[c + 1];
          z = places[a + 2] - places[c + 2];
          far = x * x + y * y + z * z;
          const force = limitForce((2 * pace) / ((0.001 + far) * (1 + far)), far);
          places[a] += x * force;
          places[a + 1] += y * force;
          places[a + 2] += z * force;
        }
      }
    }
  }
}

function valueAt(sorted, share) {
  return sorted[Math.round((sorted.length - 1) * share)];
}

/** Whole numbers around 0 that fill a ball of MAP_RADIUS. The farthest few are brought in, so that they don't make the rest small. */
function fitToBall(places, count) {
  const middle = [0, 1, 2].map((axis) => {
    const sorted = Float32Array.from({ length: count }, (_, i) => places[i * 3 + axis]).sort();
    return (valueAt(sorted, 0.01) + valueAt(sorted, 0.99)) / 2;
  });
  const centred = places.map((value, i) => value - middle[i % 3]);
  const lengths = Float32Array.from({ length: count }, (_, i) => Math.hypot(...centred.subarray(i * 3, i * 3 + 3)));
  const radius = valueAt(lengths.slice().sort(), 0.99) || 1;
  return Array.from(centred, (value, i) => {
    const length = lengths[Math.floor(i / 3)] / radius;
    const share = length > FARTHEST ? FARTHEST / length : 1;
    return Math.round((value / radius) * share * MAP_RADIUS);
  });
}

/**
 * `vectors` has `count` rows of `dim` numbers. Returns three whole numbers for each row in `places` and the numbers of its
 * `nearCount` closest rows in `near`, closest first.
 */
export function buildMap(vectors, count, dim) {
  if (count < 2) return { places: new Array(count * 3).fill(0), near: [], nearCount: 0 };
  const random = makeRandom(1);
  const centred = subtractMean(vectors, count, dim);
  const size = Math.max(3, Math.min(START_DIMS, dim));
  const points = project(centred, count, dim, mainDirections(centred, count, dim, size, random));
  const width = Math.min(NEIGHBOURS, count - 1);
  const neighbours = findNeighbours(centred, count, dim, points, size, width);

  const places = Float32Array.from({ length: count * 3 }, (_, i) => points[Math.floor(i / 3) * size + (i % 3)]);
  const largest = places.reduce((most, value) => Math.max(most, Math.abs(value)), 0) || 1;
  // Equal pieces would start in one place and never part, so everyone gets a tiny nudge.
  for (let i = 0; i < places.length; i++) places[i] = (places[i] / largest) * START_RADIUS + (random() - 0.5) * 0.01;
  arrange(places, count, neighbours, width, random);

  const nearCount = Math.min(NEAR_COUNT, width);
  const near = [];
  for (let i = 0; i < count; i++) near.push(...neighbours.ids.subarray(i * width, i * width + nearCount));
  return { places: fitToBall(places, count), near, nearCount };
}

/** About so many pieces share a strand, and about so many bundles of strands leave the middle. */
const STRAND_PIECES = 16;
const BUNDLES = 30;
const CLUSTER_ROUNDS = 10;
/** How far out strands of one bundle run together, as a share of the way. */
const BUNDLED = 0.6;

/** Splits `pieces` into at most `count` clusters (k-means), each with its `pieces` and its `middle`. */
function cluster(places, pieces, count, random) {
  const placeOf = (piece) => places.slice(piece * 3, piece * 3 + 3);
  const farFrom = (piece, [x, y, z]) => (places[piece * 3] - x) ** 2 + (places[piece * 3 + 1] - y) ** 2 + (places[piece * 3 + 2] - z) ** 2;
  let middles = [placeOf(pieces[0])];
  const far = pieces.map(() => Infinity);
  while (middles.length < count) { // each next one starts at a piece that is likely far from those before
    pieces.forEach((piece, i) => { far[i] = Math.min(far[i], farFrom(piece, middles.at(-1))); });
    let left = random() * far.reduce((sum, value) => sum + value, 0);
    const next = far.findIndex((value) => (left -= value) < 0);
    middles.push(placeOf(pieces[Math.max(0, next)]));
  }
  let parts;
  for (let round = 0; round < CLUSTER_ROUNDS; round++) {
    parts = middles.map(() => []);
    for (const piece of pieces) {
      let nearest = 0;
      let best = Infinity;
      for (let i = 0; i < middles.length; i++) {
        const distance = farFrom(piece, middles[i]);
        if (distance < best) [nearest, best] = [i, distance];
      }
      parts[nearest].push(piece);
    }
    parts = parts.filter((part) => part.length > 0);
    middles = parts.map((part) => [0, 1, 2].map((axis) => part.reduce((sum, piece) => sum + places[piece * 3 + axis], 0) / part.length));
  }
  return parts.map((part, i) => ({ pieces: part, middle: middles[i] }));
}

/**
 * The lines from the middle of the map to every piece. Thousands of straight ones would be a fog. So pieces of one folder that
 * lie together share a strand, and strands that go the same way first run together, like those of a cable. Returns the number of
 * each piece's strand in `strand`, and for the `strands` their folder's number, where they bend (`via`) and where they end.
 */
export function bundleLines(places, groupOfPiece) {
  const random = makeRandom(1);
  const strand = groupOfPiece.map(() => 0);
  const strands = { group: [], via: [], end: [] };
  for (const [group, pieces] of Map.groupBy(groupOfPiece.keys(), (piece) => groupOfPiece[piece])) {
    for (const bundle of cluster(places, pieces, Math.ceil((pieces.length / strand.length) * BUNDLES), random)) {
      for (const twig of cluster(places, bundle.pieces, Math.ceil(bundle.pieces.length / STRAND_PIECES), random)) {
        for (const piece of twig.pieces) strand[piece] = strands.group.length;
        strands.group.push(group);
        strands.via.push(...bundle.middle.map((value) => Math.round(value * BUNDLED)));
        strands.end.push(...twig.middle.map(Math.round));
      }
    }
  }
  return { strand, strands };
}

/** How many folders of a map have a colour of their own. */
export const GROUP_COUNT = 6;
const TOP_NAME = "Files at the top";
const REST_NAME = "Everything else";

const folderOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/**
 * The folders that the map tells apart by colour. `counts` says how many pieces each file has. A folder with a large share is
 * split into the folders in it, because one colour for nearly everything would say nothing. Returns `groups` with name, count
 * and number (`group`), largest first and the rest last, and the number of each file's group in `groupOfFile`.
 */
export function groupFiles(paths, counts) {
  const total = counts.reduce((sum, count) => sum + count, 0);
  const chosen = new Set(paths.map((path) => folderOf(path).split("/")[0]));
  const groupFolder = (path) => {
    let folder = folderOf(path);
    while (!chosen.has(folder)) folder = folderOf(folder);
    return folder;
  };
  const measure = () => {
    const found = new Map();
    paths.forEach((path, i) => {
      const folder = groupFolder(path);
      const entry = found.get(folder) ?? { folder, count: 0, inner: new Set() };
      entry.count += counts[i];
      const rest = folderOf(path).slice(folder.length).split("/").filter(Boolean);
      if (folder !== "" && rest.length > 0) entry.inner.add(`${folder}/${rest[0]}`);
      found.set(folder, entry);
    });
    return [...found.values()].sort((left, right) => right.count - left.count || (left.folder < right.folder ? -1 : 1));
  };
  let found = measure();
  for (let split = found[0]; split; found = measure()) {
    split = found.find(({ count, inner }) => count > total / GROUP_COUNT && [...inner].some((folder) => !chosen.has(folder)));
    split?.inner.forEach((folder) => chosen.add(folder));
  }
  const named = found.slice(0, GROUP_COUNT);
  const numbers = new Map(named.map(({ folder }, index) => [folder, index]));
  const groups = named.map(({ folder, count }, group) => ({ name: folder || TOP_NAME, count, group }));
  const rest = found.slice(GROUP_COUNT).reduce((sum, { count }) => sum + count, 0);
  if (rest > 0) groups.push({ name: REST_NAME, count: rest, group: GROUP_COUNT });
  return { groups, groupOfFile: paths.map((path) => numbers.get(groupFolder(path)) ?? GROUP_COUNT) };
}
