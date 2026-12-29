// Made-up indexes for the page (demo-page.js) and for the native window's demo. The vectors are made up too: each folder of
// the shop is a few clouds of points in 32 dimensions. The map is drawn by the real code.
//   node dev/demo-indexes.js     writes the ones of the native window again, after a change to index-map.js
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildMap, bundleLines, groupFiles } from "../src/harness-hub/index-map.js";
import { createRandom } from "./generated-input.js";

const NATIVE_DEMO = new URL("../rust/crates/harness-hub-ui/src/new_look/demo-indexes.json", import.meta.url);
const DIM = 32;
const MINUTE_MS = 60 * 1000;
const PARTS = [
  ["src/cart", ["cart", "totals", "coupons", "stock"], "addToCart removeFromCart cartTotal applyCoupon reserveStock"],
  ["src/payment", ["checkout", "refunds", "invoices", "taxes"], "payOrder refundOrder makeInvoice taxOf chargeCard"],
  ["src/account", ["login", "profile", "addresses"], "signIn signOut saveProfile addAddress resetPassword"],
  ["src/search", ["query", "ranking", "filters"], "searchProducts rankHits applyFilters suggestWords"],
  ["tests", ["cart.test", "payment.test", "account.test"], "makeShop makeOrder expectTotal"],
  ["docs", ["guide", "refunds", "shipping"], ""],
  ["design", ["tokens", "buttons"], ""],
  [".", ["README", "CHANGELOG"], ""],
];

/** The answers of the hub's routes: the list of indexes, and the map of the first one. */
export function makeDemoIndexes(nowMs = Date.now()) {
  const random = createRandom(7);
  const spread = () => (random.int(1000) + random.int(1000) + random.int(1000)) / 1000 - 1.5;
  const files = [];
  const rows = [];
  for (const [folder, names, symbols] of PARTS) {
    const home = Array.from({ length: DIM }, () => spread() * 2);
    for (const name of names) {
      const extension = symbols ? ".js" : ".md";
      const path = `${folder === "." ? "" : `${folder}/`}${name}${extension}`;
      const middle = home.map((value) => value + spread() * 1.1);
      const count = 12 + random.int(26);
      let line = 1;
      for (let i = 0; i < count; i++) {
        const last = line + 6 + random.int(40);
        rows.push({ file: files.length, first: line, last, name: random.pick(symbols.split(" ")), vector: middle.map((value) => value + spread() * 0.7) });
        line = last + 1;
      }
      files.push({ path, count });
    }
  }
  const map = buildMap(Float32Array.from(rows.flatMap(({ vector }) => vector)), rows.length, DIM);
  const { groups, groupOfFile } = groupFiles(files.map(({ path }) => path), files.map(({ count }) => count));
  const index = (letter, name, more) => ({
    id: letter.repeat(32), name, root: `C:\\Code\\${name}`, state: "ready", files: files.length, symbols: 412, vectors: rows.length + files.length,
    pieces: rows.length, sizeBytes: 3_565_158, refreshedAt: nowMs - 12 * MINUTE_MS, ...more,
  });
  return {
    now: nowMs,
    list: {
      indexes: [
        index("a", "online-shop", {}),
        index("b", "handbook", { files: 64, symbols: 0, vectors: 310, pieces: 0, sizeBytes: 900 * 1024, refreshedAt: nowMs - 3 * 24 * 60 * MINUTE_MS }),
        index("c", "old-shop", { state: "gone", vectors: 208, pieces: 0, refreshedAt: nowMs - 41 * 24 * 60 * MINUTE_MS }),
      ],
      readAt: nowMs,
    },
    map: {
      id: "a".repeat(32),
      total: rows.length,
      groups,
      files: files.map(({ path }, number) => ({ path, group: groupOfFile[number] })),
      file: rows.map(({ file }) => file),
      first: rows.map(({ first }) => first),
      last: rows.map(({ last }) => last),
      name: rows.map(({ name }) => name),
      ...map,
      ...bundleLines(map.places, rows.map(({ file }) => groupOfFile[file])),
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(NATIVE_DEMO, `${JSON.stringify(makeDemoIndexes())}\n`);
  console.log(`Wrote ${readFileSync(NATIVE_DEMO).length} bytes`);
}
