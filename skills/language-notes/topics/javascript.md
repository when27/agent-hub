# JavaScript and Node.js

Check: `node --check file.js`, `node --test`, the project's linter.

**Traps**
- `sort()` compares as text: use `sort((a, b) => a - b)` for numbers. `sort`, `reverse` and `splice` change the array; `toSorted`, `toReversed`, `toSpliced` and `with` (Node 20+) return a copy.
- `forEach` ignores promises. Use `for...of` with `await`, or `Promise.all(items.map(...))` with a limit when there are many items.
- A promise nobody awaits ends the Node process when it fails. `return await` inside `try` is needed for `catch` to see the error.
- `||` replaces `0`, `""` and `false`; `??` replaces only `null` and `undefined`.
- `typeof null` is `"object"`. `NaN !== NaN`: use `Number.isNaN`. `Number("")` is `0`. `parseInt("08px")` is `8`.
- Integers are exact up to 2^53 - 1. `<<`, `|` and `~` cut to 32 bits signed; `>>> 0` makes the result unsigned.
- `length`, `slice` and indexing count UTF-16 units: an emoji is 2. `[...text]` splits by code point, `Intl.Segmenter` by visible character.
- A `RegExp` with `g` or `y` keeps `lastIndex` between `test` calls.
- `JSON.stringify` drops `undefined` and functions, turns `NaN` into `null` and throws on `BigInt` and cycles.
- Objects used as maps: `"constructor" in {}` is true. Use `Map`, `Object.create(null)` or `Object.hasOwn`.
- `new Date("2026-01-05")` is UTC, `new Date("2026-01-05T00:00")` is local time. Months count from 0.

**Node.js**
- ES modules have no `__dirname`; use `import.meta.dirname` (20.11+) or `fileURLToPath(import.meta.url)`. Relative imports need the file extension.
- On Windows, `import()` of an absolute path needs `pathToFileURL(path).href`.
- `spawn` with a list of arguments and no `shell`. Windows `.cmd` files (npm, npx) need a shell or cross-spawn, and then quoting matters.
- `fetch` does not fail on status 404 or 500: check `response.ok`. Give it `signal: AbortSignal.timeout(ms)`.
- `require()` of an ES module works from 22.12 when it has no top-level `await`. Built in: `node:test`, `node:sqlite` (22.5+), `parseArgs`, `structuredClone`, `fs.glob` (22+), type stripping of `.ts` files (default from 23.6 and 22.18).
- `process.exit()` can cut off output that is still being written to a pipe. Set `process.exitCode` and let the program end.
