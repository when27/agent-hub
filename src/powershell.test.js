import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { AST_LIMITS, AstIndex } from "./ast-index.js";
import { extractPowerShell } from "./powershell.js";

function findSymbol(result, name, kind) {
  return result.symbols.find((symbol) => symbol.name === name && (!kind || symbol.kind === kind));
}

test("PowerShell declarations handle names, scopes, nesting and parameter styles", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "& {",
      "    Function Expand-Download {",
      "        return 1",
      "    }",
      "    FUNCTION global:Get-Sha256([string]$Path,",
      "        [string]$Other) {",
      "        $x = @{ A = 1 }",
      "        return $x",
      "    }",
      "    function script:Plain-Name {",
      "        function Nested {",
      "            return '}'",
      "        }",
      "        return Nested",
      "    }",
      "    function Next-Line",
      "    {",
      "        param([string]$Value)",
      "        return $Value",
      "    }",
      "    filter Only-Odd {",
      "        $_ % 2",
      "    }",
      "    workflow Build-Thing {",
      "        Write-Output 'x'",
      "    }",
      "}",
    ].join("\n");
    const result = await index.analyze("tools/build.ps1", text);
    const expand = findSymbol(result, "Expand-Download");
    assert.deepEqual(expand, {
      name: "Expand-Download",
      kind: "function",
      line: 2,
      column: 14,
      startLine: 2,
      endLine: 4,
    });
    const sha = findSymbol(result, "Get-Sha256");
    assert.equal(sha.kind, "function");
    assert.equal(sha.line, 5);
    assert.equal(sha.startLine, 5);
    assert.equal(sha.endLine, 9);
    assert.equal(sha.container, undefined);
    const plain = findSymbol(result, "Plain-Name");
    assert.equal(plain.line, 10);
    assert.equal(plain.startLine, 10);
    assert.equal(plain.endLine, 15);
    const nested = findSymbol(result, "Nested");
    assert.equal(nested.kind, "function");
    assert.equal(nested.container, "Plain-Name");
    assert.equal(nested.line, 11);
    assert.equal(nested.startLine, 11);
    assert.equal(nested.endLine, 13);
    const nextLine = findSymbol(result, "Next-Line");
    assert.equal(nextLine.startLine, 16);
    assert.equal(nextLine.endLine, 20);
    const onlyOdd = findSymbol(result, "Only-Odd");
    assert.equal(onlyOdd.kind, "function");
    assert.equal(onlyOdd.line, 21);
    assert.equal(onlyOdd.endLine, 23);
    const workflow = findSymbol(result, "Build-Thing");
    assert.equal(workflow.kind, "function");
    assert.equal(workflow.line, 24);
    assert.equal(workflow.endLine, 26);
    assert.equal(result.symbols.some((symbol) => symbol.name === "global" || symbol.name === "script"), false);
    assert.ok(result.chunks.some((chunk) => chunk.symbolName === "Expand-Download" && chunk.startLine === 2 && chunk.endLine === 4));
  } finally {
    index.close();
  }
});

test("PowerShell masking ignores comments, strings, here-strings and $( ) subexpressions", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "function Complex {",
      "    $single = 'function Hidden-Single { }'",
      '    $double = "close } and `" function Hidden-Double { }"',
      '    $quote = "say ""hi"" } still string"',
      '    $sub = "value $(if ($x) { \'}\' }) tail }"',
      "    $hash = a#b # function Hidden-Comment { }",
      "    <# function Hidden-Block {",
      "       } #>",
      "    $here = @'",
      "function Hidden-Here1 {",
      "}",
      "'@",
      '    $here2 = @"',
      "} function Hidden-Here2 {",
      '"@',
      "    if ($true) {",
      "        return 1",
      "    }",
      "}",
      "function After {",
      "    return 2",
      "}",
    ].join("\n");
    const result = await index.analyze("tools/complex.ps1", text);
    const names = result.symbols.map((symbol) => symbol.name);
    assert.deepEqual(names, ["Complex", "After"]);
    const complex = findSymbol(result, "Complex");
    assert.equal(complex.startLine, 1);
    assert.equal(complex.endLine, 19);
    const after = findSymbol(result, "After");
    assert.equal(after.startLine, 20);
    assert.equal(after.endLine, 22);
    assert.equal(result.chunks.find((chunk) => chunk.symbolName === "Complex").endLine, 19);
  } finally {
    index.close();
  }
});

test("PowerShell class methods and enum declarations stay nested under their class", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "class Greeter {",
      "    [string]$Name",
      "    Greeter([string]$Name) {",
      "        $this.Name = $Name",
      "    }",
      "    hidden static [void] Run([string]$Who) {",
      "        return",
      "    }",
      "    [int] Get()",
      "    {",
      "        return 1",
      "    }",
      "}",
      "enum Color {",
      "    Red",
      "    Blue",
      "}",
    ].join("\n");
    const result = await index.analyze("tools/classes.ps1", text);
    const greeter = findSymbol(result, "Greeter", "class");
    assert.equal(greeter.line, 1);
    assert.equal(greeter.startLine, 1);
    assert.equal(greeter.endLine, 13);
    const constructor = result.symbols.find((symbol) => symbol.kind === "method" && symbol.line === 3);
    assert.equal(constructor.name, "Greeter");
    assert.equal(constructor.container, "Greeter");
    assert.equal(constructor.startLine, 3);
    assert.equal(constructor.endLine, 5);
    const run = findSymbol(result, "Run", "method");
    assert.equal(run.container, "Greeter");
    assert.equal(run.line, 6);
    assert.equal(run.endLine, 8);
    assert.equal(run.column, 26);
    const get = findSymbol(result, "Get", "method");
    assert.equal(get.container, "Greeter");
    assert.equal(get.line, 9);
    assert.equal(get.startLine, 9);
    assert.equal(get.endLine, 12);
    const color = findSymbol(result, "Color", "enum");
    assert.equal(color.line, 14);
    assert.equal(color.startLine, 14);
    assert.equal(color.endLine, 17);
    assert.equal(result.symbols.filter((symbol) => symbol.name === "Greeter").length, 2);
  } finally {
    index.close();
  }
});

test("PowerShell declarations need command position and a direct body, and constructors that call base keep their name", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "New-Item -Type class Foo",
      "if ($x) {",
      "    return 1",
      "}",
      "Show-Help function Foo",
      "function Real {",
      "    return 1",
      "}",
      "function NoBody",
      "class NoBodyClass",
      "class Dog : Animal {",
      "    Dog([string]$n) : base($n) {",
      "        $this.Name = $n",
      "    }",
      "    [void] Run() {",
      "        return",
      "    }",
      "}",
      "enum Size : byte {",
      "    Small",
      "}",
    ].join("\n");
    const result = await index.analyze("tools/strict.ps1", text);
    assert.equal(findSymbol(result, "Foo"), undefined);
    assert.equal(findSymbol(result, "NoBody"), undefined);
    assert.equal(findSymbol(result, "NoBodyClass"), undefined);
    assert.equal(findSymbol(result, "base"), undefined);
    const real = findSymbol(result, "Real", "function");
    assert.equal(real.startLine, 6);
    assert.equal(real.endLine, 8);
    const dog = findSymbol(result, "Dog", "class");
    assert.equal(dog.startLine, 11);
    assert.equal(dog.endLine, 18);
    const constructor = result.symbols.find((symbol) => symbol.kind === "method" && symbol.line === 12);
    assert.equal(constructor.name, "Dog");
    assert.equal(constructor.column, 5);
    assert.equal(constructor.container, "Dog");
    assert.equal(constructor.startLine, 12);
    assert.equal(constructor.endLine, 14);
    const run = findSymbol(result, "Run", "method");
    assert.equal(run.container, "Dog");
    assert.equal(run.endLine, 17);
    const size = findSymbol(result, "Size", "enum");
    assert.equal(size.startLine, 19);
    assert.equal(size.endLine, 21);
  } finally {
    index.close();
  }
});

test("PowerShell unclosed braces and malformed input end at the file end without throwing", async () => {
  const index = new AstIndex();
  try {
    const broken = await index.analyze("tools/broken.ps1", "function Broken {\n  if ($true) {\n    Write-Note 'x'");
    const symbol = findSymbol(broken, "Broken");
    assert.equal(symbol.startLine, 1);
    assert.equal(symbol.endLine, 3);
    assert.ok(broken.chunks.every((chunk) => chunk.endLine <= 3));

    const unclosedClass = await index.analyze("tools/unclosed-class.ps1", "class Broken {\n  [void] Run() {\n    return\n");
    const run = findSymbol(unclosedClass, "Run", "method");
    assert.equal(run.container, "Broken");
    assert.equal(run.endLine, 3);

    for (const text of [
      "function A {}\n  $s = \"unterminated\n  x",
      "function A {}\n  <# unclosed comment\nfunction Hidden {}",
      "function A {}\n  $h = @'\nfunction Hidden {}\n",
      "function A {}\n  $v = \"$(if ($x) {\n",
    ]) {
      const result = await index.analyze("tools/malformed.ps1", text);
      assert.ok(Array.isArray(result.symbols));
      assert.ok(Array.isArray(result.chunks));
      assert.ok(Array.isArray(result.relations));
    }
    const commentOnly = await index.analyze("tools/comment.ps1", "<# unclosed\nfunction Hidden {}");
    assert.deepEqual(commentOnly.symbols, []);
  } finally {
    index.close();
  }
});

test("PowerShell calls use declared spelling, sender callers and ignore comments and strings", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "function Write-Note([string]$Message) { }",
      "function Expand-Download { }",
      "function Get-Sha256 { }",
      "function Run-All {",
      "    Expand-Download",
      "    get-sha256 x",
      "    Write-Note 'x'",
      "    $value = Test-Path x",
      "    if (Test-Link x) { Write-Note 'y' }",
      "    Expand-Download | Write-Note",
      "    & { Expand-Download }",
      "    $this.Name = 'Test-Path'",
      "    return Expand-Download",
      "}",
      "Test-Link x",
      "Import-Module ./module.psm1",
      "& ./module.psm1",
      "# Expand-Download",
      "$s = 'Write-Note'",
    ].join("\n");
    const result = await index.analyze("tools/calls.ps1", text);
    const calls = result.relations.filter((relation) => relation.kind === "call");
    assert.deepEqual(result.relations.filter((relation) => !calls.includes(relation)).map(({ kind, target }) => [kind, target]), [["import", "./module.psm1"]]);
    assert.ok(calls.every((relation) => !/[\u0000-\u001f\u007f]/.test(relation.target)));
    for (const relation of calls) {
      const keys = Object.keys(relation).sort();
      const expected = relation.caller === undefined
        ? ["column", "kind", "line", "target"]
        : ["caller", "column", "kind", "line", "target"];
      assert.deepEqual(keys, expected);
    }
    const at = (line, target) => calls.find((relation) => relation.line === line && relation.target === target);
    assert.deepEqual(at(5, "Expand-Download"), {
      kind: "call", target: "Expand-Download", caller: "Run-All", line: 5, column: 5,
    });
    assert.equal(at(6, "Get-Sha256").caller, "Run-All");
    assert.equal(at(7, "Write-Note").caller, "Run-All");
    assert.equal(at(8, "Test-Path").caller, "Run-All");
    assert.ok(at(9, "Test-Link"));
    assert.ok(at(9, "Write-Note"));
    assert.ok(at(10, "Expand-Download"));
    assert.ok(at(10, "Write-Note"));
    assert.ok(at(11, "Expand-Download"));
    assert.ok(at(13, "Expand-Download"));
    assert.equal(at(15, "Test-Link").caller, undefined);
    assert.equal(calls.some((relation) => relation.target === "Name"), false);
    assert.equal(calls.some((relation) => relation.target === "Import-Module"), false);
    assert.equal(calls.some((relation) =>
      relation.line === 16 || relation.line === 17 || relation.line === 18 || relation.line === 19), false);
    assert.equal(calls.filter((relation) => relation.line === 6).length, 1);

    const capped = new AstIndex({ maxRelationsPerFile: 3 });
    try {
      const many = Array.from({ length: 30 }, (_, i) => `    Test-Path x${i}`).join("\n");
      const cappedResult = await capped.analyze("tools/many.ps1", `function Run {\n${many}\n}`);
      assert.equal(cappedResult.relations.length, 3);
    } finally {
      capped.close();
    }
  } finally {
    index.close();
  }
});

test("PowerShell calls in $( ) inside strings and here-strings are found, and the text around them is not", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "function Get-Name { }",
      "function Show-All {",
      "    Write-Host \"Hi $(Get-Name x) and $((Get-Date).Year), Get-Hidden\"",
      "    $deep = \"a $(if ($x) { \"b $(Get-Inner \"}\") c\" } else { 'Get-Quoted' }) } d\"",
      "    $text = @\"",
      "} Get-Hidden \"quoted\" $(Get-Here",
      ") `$(Get-Escaped) }",
      "\"@",
      "    $plain = \"`$(Get-Escaped) \"\"$(Get-Doubled)\"\" \"",
      "    $raw = '$(Get-Single)'",
      "}",
      "Get-Name"
    ].join("\n");
    const result = await index.analyze("tools/strings.ps1", text);
    assert.deepEqual(result.symbols.map((symbol) => [symbol.name, symbol.startLine, symbol.endLine]), [["Get-Name", 1, 1], ["Show-All", 2, 11]]);
    assert.deepEqual(result.relations.map((relation) => [relation.line, relation.column, relation.target, relation.caller]), [
      [3, 5, "Write-Host", "Show-All"], [3, 22, "Get-Name", "Show-All"], [3, 41, "Get-Date", "Show-All"],
      [4, 33, "Get-Inner", "Show-All"], [6, 25, "Get-Here", "Show-All"], [9, 35, "Get-Doubled", "Show-All"],
      [12, 1, "Get-Name", undefined],
    ]);
    // A string without an end hides the rest, also the code in it.
    const cut = await index.analyze("tools/cut.ps1", 'Get-First\n$a = "x $(Get-Second) \nGet-Third');
    assert.deepEqual(cut.relations.map((relation) => relation.target), ["Get-First"]);
    // Many strings inside each other neither overflow the stack nor take long.
    const depth = 50_000;
    const deep = await index.analyze("tools/deep.ps1", '"$('.repeat(depth) + "Get-Deep" + ')"'.repeat(depth));
    assert.deepEqual(deep.relations.map((relation) => relation.target), ["Get-Deep"]);
  } finally {
    index.close();
  }
});

test("PowerShell skips non-call names in hashtables, method headers and enum bodies", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "function Reset { }",
      "class Box {",
      "  Reset() { }",
      "}",
      "enum Mode {",
      "  Reset = 1",
      "}",
      "enum Plain {",
      "  Reset",
      "}",
      "function Caller {",
      "  $x = Reset",
      "  Reset -Force",
      "  Q = @{",
      "    Reset = 'a'",
      "  }",
      "}",
    ].join("\n");
    const result = await index.analyze("tools/noncalls.ps1", text);
    const calls = result.relations;
    assert.deepEqual(calls.filter(relation => relation.line === 12).map(relation => relation.target), ["Reset"]);
    assert.deepEqual(calls.filter(relation => relation.line === 13).map(relation => relation.target), ["Reset"]);
    for (const line of [3, 6, 9, 15]) {
      assert.equal(calls.some(relation => relation.line === line), false, `line ${line}: ${JSON.stringify(calls)}`);
    }
    assert.equal(calls.some(relation => relation.target === "Box" || relation.target === "Mode" ||
      relation.target === "Plain"), false);
  } finally {
    index.close();
  }
});

test("PowerShell accepts dotted function, filter and workflow names and calls to them", async () => {
  const index = new AstIndex();
  try {
    const text = [
      "function Db.Connect { }",
      "filter Db.Odd { }",
      "workflow Db.Build { }",
      "function Caller {",
      "  Db.Connect -Force",
      "  Db.Odd",
      "  Db.Build",
      "}",
    ].join("\n");
    const result = await index.analyze("tools/dotted.ps1", text);
    assert.deepEqual(
      result.symbols.filter(symbol => symbol.kind === "function").map(symbol => symbol.name),
      ["Db.Connect", "Db.Odd", "Db.Build", "Caller"],
    );
    assert.deepEqual(result.relations.map(relation => relation.target), ["Db.Connect", "Db.Odd", "Db.Build"]);
    assert.ok(result.relations.every(relation => relation.caller === "Caller"));
  } finally {
    index.close();
  }
});

test("real packaging/install.ps1 keeps Expand-Download as one passage with the right end line", async () => {
  const index = new AstIndex({ maxChunksPerFile: 256, maxRelationsPerFile: 8000 });
  try {
    const install = fs.readFileSync(fileURLToPath(new URL("../packaging/install.ps1", import.meta.url)), "utf8");
    // The functions in this file are indented by four spaces, and so are their closing brackets.
    const lines = install.split(/\r?\n/);
    const linesOf = (name) => {
      const start = lines.findIndex((line) => line.startsWith(`    function ${name}(`));
      return [start + 1, lines.indexOf("    }", start) + 1];
    };
    const [startLine, endLine] = linesOf("Expand-Download");
    assert.ok(startLine > 0 && endLine > startLine + 20);
    const result = await index.analyze("packaging/install.ps1", install);
    const expand = findSymbol(result, "Expand-Download");
    assert.equal(expand.line, startLine);
    assert.equal(expand.startLine, startLine);
    assert.equal(expand.endLine, endLine);
    const passages = result.chunks.filter((chunk) => chunk.symbolName === "Expand-Download");
    assert.equal(passages.length, 1);
    assert.equal(passages[0].startLine, startLine);
    assert.equal(passages[0].endLine, endLine);
    assert.match(passages[0].text, /Get-Sha256/);
    assert.match(passages[0].text, /checksum did not match/i);
    assert.equal(findSymbol(result, "Install-Runtime").endLine, linesOf("Install-Runtime")[1]);
    assert.ok(result.chunks.some((chunk) => chunk.symbolName === "Install-Runtime"));
    assert.ok(result.symbols.some((symbol) => symbol.name === "Expand-Download" && symbol.kind === "function"));
    const relation = result.relations.find((item) =>
      item.target === "Get-Sha256" && item.caller === "Expand-Download");
    assert.ok(relation);
    assert.equal(index.stats().languages, 0);
    assert.equal(index.stats().parses, 0);
  } finally {
    index.close();
  }
});

test("PowerShell scanner stays fast and bounded on large input", async () => {
  const index = new AstIndex({ maxChunksPerFile: 40, maxRelationsPerFile: 2000 });
  try {
    const lines = [];
    for (let i = 0; i < 1500; i += 1) {
      lines.push(`function Fn-${String(i).padStart(4, "0")} { return ${i} }`);
    }
    lines.push('$big = "', "function Hidden-Function { }", '} "', "@'", "function Hidden-Here {", "'@");
    const text = lines.join("\n");
    const started = performance.now();
    const result = await index.analyze("tools/large.ps1", text);
    const elapsed = performance.now() - started;
    assert.ok(result.symbols.length <= AST_LIMITS.MAX_SYMBOLS_PER_FILE);
    assert.equal(result.symbols.length, AST_LIMITS.MAX_SYMBOLS_PER_FILE);
    assert.ok(result.chunks.length <= AST_LIMITS.MAX_CHUNKS_PER_FILE);
    assert.ok(result.relations.length <= AST_LIMITS.MAX_RELATIONS_PER_FILE);
    assert.equal(result.symbols.some((symbol) => symbol.name.startsWith("Hidden")), false);
    assert.ok(elapsed < 2000, `large PowerShell scan took ${elapsed}ms`);
    assert.equal(index.stats().languages, 0);
    assert.equal(index.stats().parses, 0);
  } finally {
    index.close();
  }
});

test("dot-sourcing and modules are imports when the text names the file", () => {
  const imports = (...lines) => extractPowerShell(lines.join("\n")).relations.filter(({ kind }) => kind === "import");
  assert.deepEqual(imports(
    "using module ./Types.psm1",
    "using namespace System.IO",
    ". ./plain.ps1",
    '. "$PSScriptRoot\\lib\\quoted.ps1" -Quiet',
    ". (Join-Path $PSScriptRoot 'joined.ps1')",
    "Import-Module -Name Pester; Import-Module $env:MODULE",
    ". $file; . Get-Thing; . './*.ps1'",
    "function Start-All { . ./inner.ps1 }",
    "# . ./comment.ps1",
    "$x = ' . ./text.ps1'; $y.Value ./no.ps1",
  ), [
    { kind: "import", target: "./Types.psm1", line: 1, column: 1 },
    { kind: "import", target: "./plain.ps1", line: 3, column: 1 },
    { kind: "import", target: "$PSScriptRoot\\lib\\quoted.ps1", line: 4, column: 1 },
    { kind: "import", target: "$PSScriptRoot/joined.ps1", line: 5, column: 1 },
    { kind: "import", target: "Pester", line: 6, column: 1 },
    { kind: "import", target: "./inner.ps1", caller: "Start-All", line: 8, column: 22 },
  ]);
  assert.deepEqual(imports(
    "Import-Module -Force ./one.psm1", "Import-Module -Scope Global -Name ./two.psm1 -Force", "Import-Module -Prefix My './three.psm1'",
    "Import-Module # note", "using module # note", ". #./no.ps1", "Import-Module -Unknown ./no.psm1", ". <# x #> ./no.ps1",
    '. "$(Split-Path $x)/a/$y)/no.ps1"', '. "$(Split-Path (Get-Item (One)))/four.ps1"',
  ).map(({ target, line }) => [target, line]), [["./one.psm1", 1], ["./two.psm1", 2], ["./three.psm1", 3], ["$(Split-Path (Get-Item (One)))/four.ps1", 10]]);
  assert.deepEqual(imports("function Import-Module { }", "Import-Module ./a.psm1"), []);
  assert.deepEqual(extractPowerShell(". ./a.ps1\n. ./b.ps1", { MAX_RELATIONS_PER_FILE: 1 }).relations.length, 1);
  assert.deepEqual(imports(`. ./${"a".repeat(300)}.ps1`), []);
});
