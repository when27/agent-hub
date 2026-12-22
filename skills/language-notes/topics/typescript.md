# TypeScript

Check: `npx tsc --noEmit`, plus the project's linter. Load `language-notes/javascript` too for run-time behavior.

**Traps**
- Types vanish at run time. Data from `JSON.parse`, `fetch` or a file is not checked by `as User`; validate it (zod, valibot or a type guard) and type it `unknown` until then.
- `as` silences errors, `satisfies` (4.9+) checks a value and keeps its narrow type. Prefer `satisfies` for constants.
- Excess properties are an error only for object literals assigned directly, not through a variable.
- `Object.keys(value)` is `string[]`, on purpose. `array[0]` has type `T`, not `T | undefined`, unless `noUncheckedIndexedAccess` is on.
- `enum` makes code; a union of literals or `as const` object usually fits better. Under `erasableSyntaxOnly` (5.8+, needed for Node's type stripping) enums, parameter properties and namespaces with code are errors.
- `{}` means "anything but null and undefined", not an empty object. `Function`, `Object` and `any` switch off checking.
- Narrowing is lost inside callbacks for `let` variables; copy into a `const`.
- `catch (error)` gives `unknown` under `strict`: test `error instanceof Error`.
- `import type` for types only: with `verbatimModuleSyntax` or `isolatedModules` a mixed import can fail or stay in the output.
- `private` is only checked by the compiler; `#name` is private at run time.
- Method parameters are compared loosely (bivariant), function properties strictly. Declare callbacks as `onChange: (value: T) => void`.

**Modules**
- `module: "nodenext"`: relative imports need `.js` even when the file is `.ts`, and `package.json` `"type"` decides between ES modules and CommonJS. With a bundler use `moduleResolution: "bundler"`.
- `paths` in `tsconfig.json` changes only type lookup. The bundler or Node needs its own setting.

**Useful types:** `Record`, `Pick`, `Omit` (does not check that the key exists), `Awaited`, `ReturnType`, `NonNullable`, `Extract`. Exhaustive switch: assign the rest to `never` in `default`.
