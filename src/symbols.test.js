import test from "node:test";
import assert from "node:assert/strict";
import { SYMBOL_LIMITS, extractSymbols, isSymbolLanguage, languageForPath } from "./symbols.js";

test("a regex containing a backtick does not hide following declarations", () => {
  const symbols = extractSymbols("regex.js", "const quote = /`/;\nexport function afterRegex() {}");
  assert.ok(symbols.some(s => s.name === "afterRegex" && s.line === 2));
});

test("JS/TS symbols include classes, methods, functions and type declarations with locations", () => {
  const text = [
    "// export function commented() {}",
    "export class Greeter {",
    "  constructor(name) { this.name = name; }",
    "  async greet(who) {",
    "    const fake = 'function nope() {}';",
    "    return `hi ${who}`;",
    "  }",
    "  arrow = (x) => x;",
    "}",
    "export function helper(a) { return a; }",
    "const parse = async (input) => input;",
    "export interface Options { strict: boolean }",
    "type Mode = 'fast' | 'slow';",
    "export enum Level { Low, High }",
    "",
  ].join("\n");
  const symbols = extractSymbols("src/app.ts", text);
  const named = symbols.map((s) => `${s.kind}:${s.name}@${s.line}:${s.column}`);
  assert.ok(named.includes("class:Greeter@2:14"), named.join(", "));
  assert.ok(named.includes("method:constructor@3:3"), named.join(", "));
  assert.ok(named.includes("method:greet@4:9"), named.join(", "));
  assert.ok(named.includes("function:helper@10:17"), named.join(", "));
  assert.ok(named.includes("function:parse@11:7"), named.join(", "));
  assert.ok(named.includes("interface:Options@12:18"), named.join(", "));
  assert.ok(named.includes("type:Mode@13:6"), named.join(", "));
  assert.ok(named.includes("enum:Level@14:13"), named.join(", "));
  assert.ok(!symbols.some((s) => s.name === "commented" || s.name === "nope" || s.name === "fake"));
  const greet = symbols.find((s) => s.name === "greet");
  assert.equal(greet.container, "Greeter");
});

test("Python symbols distinguish top-level functions from class methods", () => {
  const text = [
    "class Service:",
    "    def run(self):",
    "        pass",
    "    async def reload(self):",
    "        pass",
    "",
    "def main():",
    "    pass",
    "class Other:",
    "    def run(self):",
    "        pass",
    "",
  ].join("\n");
  const symbols = extractSymbols("pkg/service.py", text);
  const named = symbols.map((s) => `${s.kind}:${s.container ?? ""}:${s.name}@${s.line}`);
  assert.deepEqual(named, [
    "class::Service@1",
    "method:Service:run@2",
    "method:Service:reload@4",
    "function::main@7",
    "class::Other@9",
    "method:Other:run@10",
  ]);
  assert.equal(symbols.find((s) => s.name === "run").line, 2);
});

test("common languages extract symbols with line and column locations", () => {
  const cases = [
    ["main.go", "func (r *Repo) Load() {}\nfunc Top() {}\ntype Config struct {}\n",
      ["method:Load@1", "function:Top@2", "struct:Config@3"]],
    ["lib.rs", "pub async fn fetch() {}\npub struct Client {}\npub trait Store {}\nimpl Store for Client {}\n",
      ["function:fetch@1", "struct:Client@2", "trait:Store@3", "impl:Client@4"]],
    ["App.java", "public class App {\n  private static void run() {}\n}\ninterface Port {}\n",
      ["class:App@1", "method:run@2", "class:Port@4"]],
    ["wheel.rb", "class Cart\n  def total\n  end\nend\nmodule Shop\nend\n",
      ["class:Cart@1", "method:total@2", "module:Shop@5"]],
    ["util.php", "<?php\nclass Util {\n  public function help() {}\n}\nfunction top() {}\n",
      ["class:Util@2", "function:help@3", "function:top@5"]],
  ];
  for (const [relPath, text, expected] of cases) {
    assert.equal(isSymbolLanguage(relPath), true, relPath);
    const symbols = extractSymbols(relPath, text);
    const got = symbols.map((s) => `${s.kind}:${s.name}@${s.line}`);
    for (const want of expected) assert.ok(got.includes(want), `${relPath}: expected ${want} in ${got.join(", ")}`);
    for (const symbol of symbols) {
      assert.ok(symbol.line >= 1 && symbol.column >= 1, `${relPath}: bad location`);
      assert.ok(symbol.name.length <= SYMBOL_LIMITS.MAX_NAME_LENGTH);
    }
  }
  assert.equal(languageForPath("README.md"), null);
  assert.deepEqual(extractSymbols("README.md", "function notCode() {}"), []);
});

test("symbol extraction is bounded and ignores malformed or oversized names", () => {
  const lines = Array.from({ length: 1500 }, (_, i) => `function fn${i}() {}`);
  const symbols = extractSymbols("many.js", lines.join("\n"));
  assert.equal(symbols.length, SYMBOL_LIMITS.MAX_SYMBOLS_PER_FILE);
  const longName = `function ${"x".repeat(SYMBOL_LIMITS.MAX_NAME_LENGTH + 10)}() {}`;
  assert.deepEqual(extractSymbols("long.js", longName), []);
});
